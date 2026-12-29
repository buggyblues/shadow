//! Session reconciliation. State is authoritative in PostgreSQL; attachment
//! state is disposable. Guests cache their most recent completed job.
use crate::*;
use engine::{Node, Work};
use std::collections::{HashMap, HashSet};
use tokio::task::JoinHandle;

type ReadBlock = (Value, tokio::sync::oneshot::Sender<Value>);
pub(super) type Reader = tokio::sync::mpsc::Sender<ReadBlock>;
struct Running {
    job: Option<i64>,
    kind: String,
    task: JoinHandle<Result<Value>>,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn session(
    node: &Arc<Node>,
    token: &str,
    last: &mut Instant,
    known: &mut Vec<Work>,
    fenced: &mut HashMap<String, String>,
) -> Result<()> {
    let mut socket = timeout(Duration::from_secs(2), control::connect_node()).await??;
    let reply = timeout(Duration::from_secs(3), control::exchange(
        &mut socket,
        &json!({
            "op":"register","acceptWake":true,"guestImage":node.image,"version":VERSION,"token":token,"node":node.name,"driver":node.driver,
            "runtimes":node.runtimes,"features":node.features,"diskTenant":node.disk_tenant,"diskPool":node.disk_pool.as_ref().map(|p|p.public()),"cpu":node.cpu,"mem":node.mem,"slots":node.slots
        }),
    )).await??;
    let epoch = reply["epoch"].as_i64().context("registration refused")?;
    let link = transport::Link::new(node.clone(), socket, epoch);
    let (reader, mut reads) = tokio::sync::mpsc::channel::<ReadBlock>(16);
    let mut waiting = Vec::new();
    let mut running: HashMap<String, Running> = HashMap::new();
    let mut sampler = engine::samples::Sampler::default();
    let mut checked: HashMap<String, Instant> = HashMap::new();
    let mut sources = engine::sources::Links::default();
    loop {
        let mut acks = Vec::new();
        let mut active = Vec::new();
        let done: Vec<_> = running
            .iter()
            .filter(|(_, r)| r.task.is_finished())
            .take(6)
            .map(|(key, _)| key.clone())
            .collect();
        for key in done {
            let mut entry = running.remove(&key).unwrap();
            let result = (&mut entry.task).await?;
            match result {
                Ok(ack) => {
                    checked.insert(key, Instant::now());
                    acks.push(ack)
                }
                Err(err) => {
                    eprintln!("environment {key} {}: {err}", entry.kind);
                    if entry.kind != "removing" {
                        if let Some(w) = known.iter().find(|w| w.tag() == key) {
                            let mut a = w.report("failure");
                            a["error"] = json!(match err.to_string().as_str() {
                                "disk_missing" => "disk_missing",
                                "guest_lost" => "guest_lost",
                                "guest_oom" => "guest_oom",
                                "disk_in_use" => "disk_in_use",
                                "disk_ownership_mismatch" => "disk_ownership_mismatch",
                                _ => "runtime_failure",
                            });
                            acks.push(a);
                        }
                    }
                }
            }
        }
        active.extend(running.values().filter_map(|r| r.job));
        while waiting.len() < 4 {
            if let Ok(item) = reads.try_recv() {
                waiting.push(item)
            } else {
                break;
            }
        }
        let requests: Vec<_> = waiting.iter().map(|(req, _)| req).collect();
        let samples = if node.driver == "native" {
            sampler.collect(known, &checked)
        } else {
            Vec::new()
        };
        let q = json!({"op":"beat","epoch":epoch,"version":VERSION,"active":active,"acks":acks,"reads":requests,"samples":samples});
        let reply = timeout(Duration::from_secs(2), link.exchange(q)).await??;
        ensure!(reply["epoch"] == epoch, "registration lost");
        for (i, (_, tx)) in waiting.drain(..).enumerate() {
            let _ = tx.send(reply["blocks"][i].clone());
        }
        *last = Instant::now();
        let list: Vec<Work> = serde_json::from_value(reply["items"].clone())?;
        let live: HashSet<_> = list.iter().map(Work::tag).collect();
        fenced.retain(|k, _| live.contains(k));
        running.retain(|k, _| live.contains(k));
        checked.retain(|k, _| live.contains(k));
        known.clone_from(&list);
        let resources = list.iter().try_fold((0u64, 0u64), |(cpu, mem), w| {
            Some((cpu.checked_add(w.cpu)?, mem.checked_add(w.mem)?))
        });
        let over = resources.is_none_or(|(cpu, mem)| cpu > node.cpu || mem > node.mem);
        if over {
            sources = engine::sources::Links::default();
        } else {
            sources.refresh(node, &list);
        }
        let mut jobs = running.values().filter(|r| r.job.is_some()).count() as u64;
        for mut w in list {
            let key = w.tag();
            if w.state == "removing" {
                if running.get(&key).is_some_and(|r| r.kind == "ready") {
                    running.remove(&key);
                }
            } else if over || !node.runtimes.contains(&w.runtime) {
                continue;
            }
            if running.contains_key(&key) {
                continue;
            }
            let job = w.job_id();
            if job.is_some() {
                if jobs >= node.slots {
                    continue;
                }
                jobs += 1;
            } else if w.state == "failed"
                || w.state == "ready"
                    && w.workspace.is_none()
                    && checked.get(&key).is_some_and(|t| {
                        t.elapsed()
                            < Duration::from_secs(
                                if w.interactive || w.service.is_some() || w.disk.is_some() {
                                    2
                                } else {
                                    10
                                },
                            )
                    })
            {
                continue;
            }
            // Consume exactly one local receipt for this generation and CID.
            w.stopped_locally = fenced
                .remove(&key)
                .is_some_and(|id| w.cid.as_ref() == Some(&id));
            let engine = node.clone();
            let reader = reader.clone();
            let kind = w.state.clone();
            let completed = link.wake.clone();
            let task = tokio::spawn(async move {
                let budget = if w.workspace.is_some() && w.storage_mib > 0 {
                    180
                } else {
                    45
                };
                let result = match timeout(Duration::from_secs(budget), engine.act(&w, reader))
                    .await
                {
                    Ok(result) => result,
                    Err(_)
                        if w.workspace
                            .as_ref()
                            .is_some_and(|request| request["action"] == "save") =>
                    {
                        let mut ack = w.report("workspace");
                        ack["cid"] = json!(w.cid);
                        ack["result"] = json!({"seq":w.workspace.as_ref().context("missing save sequence")?["seq"],"ok":false,"error":"save_timeout"});
                        Ok(ack)
                    }
                    Err(err) => Err(err.into()),
                };
                completed.notify_one();
                result
            });
            running.insert(key, Running { job, kind, task });
        }
        // Reuse the authenticated heartbeat connection. Foreground receipts
        // and health checks never wait for an entire asset to be delivered.
        tokio::select! {
            Some(block)=reads.recv()=>waiting.push(block),
            _=link.wake.notified()=>{},
            _=sleep(Duration::from_millis(if !running.is_empty(){45}else if known.is_empty(){300}else{95}))=>{}
        }
    }
}
pub async fn run() -> Result<()> {
    let _lock = service_lock("node")?;
    let node = Arc::new(Node::load().await?);
    let token = read("node.token")?;
    let mut last = Instant::now();
    let mut known = vec![];
    let mut fenced = HashMap::new();
    loop {
        if let Err(err) = session(&node, &token, &mut last, &mut known, &mut fenced).await {
            eprintln!("node transport: {err}")
        }
        if last.elapsed() > Duration::from_secs(12) {
            for w in &known {
                if let Ok(Ok(Some(id))) = timeout(Duration::from_secs(2), node.stop(w)).await {
                    fenced.insert(w.tag(), id);
                }
            }
        }
        sleep(Duration::from_millis(250)).await;
    }
}

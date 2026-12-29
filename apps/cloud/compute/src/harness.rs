//! Integration driver, only compiled for the P7 fixture. Starts and signals
//! its own child processes. No SSH operations or access to application data.
use crate::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    process::{Child, Command, Stdio},
};
use tokio::task::JoinSet;
const TENANTS: [&str; 2] = ["alpha", "beta"];
struct Service {
    mode: &'static str,
    child: Child,
}
impl Service {
    fn spawn(mode: &'static str) -> Result<Self> {
        let f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(format!("{mode}.log"))?;
        let child = Command::new(env::current_exe()?)
            .args(["--home", ".", "service", mode])
            .stderr(Stdio::from(f))
            .spawn()?;
        Ok(Self { mode, child })
    }
    fn stop(&mut self) -> Result<()> {
        self.child.kill()?;
        self.child.wait()?;
        Ok(())
    }
    fn restart(&mut self) -> Result<()> {
        *self = Self::spawn(self.mode)?;
        Ok(())
    }
    fn usage(&self) -> Value {
        let data =
            fs::read_to_string(format!("/proc/{}/status", self.child.id())).unwrap_or_default();
        let mem = |k: &str| {
            data.lines()
                .find_map(|l| l.strip_prefix(k))
                .and_then(|s| s.split_whitespace().next()?.parse::<u64>().ok())
        };
        json!({"rssKiB":mem("VmRSS:"),"peakKiB":mem("VmHWM:")})
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
struct Suite {
    controller: Service,
    scheduler: Service,
    node: Service,
    _guard: fs::File,
    prefix: String,
}
fn token(name: &str) -> Result<String> {
    read(&format!("{name}.token"))
}
async fn raw(name: &str, q: Value) -> Result<Value> {
    control::client_request(&token(name)?, q).await
}
async fn call(name: &str, q: Value) -> Result<Value> {
    let role = q["op"].clone();
    let r = raw(name, q).await?;
    ensure!(
        r.get("error").is_none(),
        "{name} {role} failed: {}",
        r["error"]
    );
    Ok(r)
}
async fn admin(q: Value) -> Result<Value> {
    call("admin", q).await
}
async fn until(name: &str, q: Value, pred: impl Fn(&Value) -> bool) -> Result<Value> {
    let start = Instant::now();
    loop {
        if let Ok(v) = raw(name, q.clone()).await {
            if v.get("error").is_none() && pred(&v) {
                return Ok(v);
            }
            ensure!(
                start.elapsed().as_secs() < 90,
                "{} condition failed: {}",
                q["op"],
                v["state"]
            );
        }
        ensure!(
            start.elapsed().as_secs() < 90,
            "{} transport timeout",
            q["op"]
        );
        sleep(Duration::from_millis(80)).await;
    }
}
async fn tenant(t: &str, weight: i32, pending: i32) -> Result<()> {
    admin(json!({"op":"tenant.put","tenant":t,"weight":weight,"pending":pending,"allowRunc":true}))
        .await?;
    Ok(())
}
async fn pause(v: bool, limit: i32) -> Result<()> {
    admin(json!({"op":"cluster.configure","paused":v,"limit":limit})).await?;
    Ok(())
}
async fn slots(n: i32) -> Result<()> {
    admin(json!({"op":"node.slots","node":"vm1","slots":n})).await?;
    Ok(())
}
async fn wait_job(t: &str, id: i64) -> Result<Value> {
    until(t, json!({"op":"task.get","id":id}), |r| {
        !matches!(r["state"].as_str(), Some("queued" | "running"))
    })
    .await
}
async fn submit(t: &str, c: &str, k: &str, tool: &str, input: Value) -> Result<i64> {
    let v = call(
        t,
        json!({"op":"task.submit","computer":c,"key":k,"tool":tool,"input":input}),
    )
    .await?;
    v["id"].as_i64().context("job id")
}
async fn tool(t: &str, c: &str, op: &str, input: Value) -> Result<Value> {
    let id = submit(t, c, &random_token(), op, input).await?;
    let j = wait_job(t, id).await?;
    ensure!(
        j["state"] == "succeeded",
        "{op}: {} {}",
        j["state"],
        j["issue"]
    );
    Ok(j["result"].clone())
}
async fn wait_ready(t: &str, name: &str) -> Result<Value> {
    until(t, json!({"op":"computer.get","computer":name}), |r| {
        r["online"] == true
    })
    .await
}
async fn destroy(t: &str, name: &str) -> Result<()> {
    call(
        t,
        json!({"op":"computer.delete","computer":name,"confirm":name}),
    )
    .await?;
    until(t, json!({"op":"computer.get","computer":name}), |v| {
        v["state"] == "deleted"
    })
    .await?;
    Ok(())
}
async fn startup() -> Result<Suite> {
    ensure!(
        read("fixture-only")? == read("instance")?,
        "isolated fixture required"
    );
    let node: engine::Node = serde_json::from_str(&read("node.json")?)?;
    ensure!(
        node.driver == "p7-lab" && node.name == "vm1",
        "P7 node required"
    );
    let guard = fs::File::create("supervisor.lock")?;
    guard
        .try_lock()
        .context("another cluster process is running")?;
    store::migrate().await?;
    let controller = Service::spawn("controller")?;
    let scheduler = Service::spawn("scheduler")?;
    until("admin", json!({"op":"cluster.status"}), |s| {
        s["schedulerOnline"] == true
    })
    .await?;
    let nodes = admin(json!({"op":"node.list"})).await?;
    if nodes["items"].as_array().context("items")?.is_empty() {
        admin(json!({"op":"node.put","node":"vm1","sharedPreview":true,"runtimes":["systrap","runc"],"digest":digest(token("node")?)})).await?;
    }
    let child = Service::spawn("node")?;
    until("admin", json!({"op":"node.list"}), |r| {
        r["items"][0]["online"] == true
    })
    .await?;
    pause(false, 64).await?;
    for t in TENANTS {
        tenant(t, 1, 16).await?;
        if raw(t, json!({"op":"whoami"})).await?["role"] != "project" {
            admin(json!({"op":"project.issue","rotate":true,"tenant":t,"project":"demo","digest":digest(token(t)?)})).await?;
        }
        let computers = call(t, json!({"op":"computer.list"})).await?;
        for c in computers["items"].as_array().context("computer list")? {
            destroy(t, c["name"].as_str().context("name")?).await?;
        }
    }
    Ok(Suite {
        controller,
        scheduler,
        node: child,
        _guard: guard,
        prefix: random_token()[..8].to_string(),
    })
}
fn quantile(mut values: Vec<i64>, pct: usize) -> i64 {
    values.sort_unstable();
    values[(values.len() * pct).div_ceil(100) - 1]
}
async fn requests(
    items: Vec<(String, Value)>,
    services: &Suite,
) -> Result<(Vec<(String, Value)>, Value)> {
    let n = items.len();
    let begin = Instant::now();
    let mut connects = JoinSet::new();
    for (t, mut q) in items {
        q["token"] = json!(token(&t)?);
        connects.spawn(async move { Ok::<_, anyhow::Error>((t, q, control::connect().await?)) });
    }
    let mut sockets = vec![];
    while let Some(x) = connects.join_next().await {
        sockets.push(x??)
    }
    let connect_ms = begin.elapsed().as_millis();
    let mut sends = JoinSet::new();
    let at = Instant::now();
    for (t, q, mut s) in sockets {
        sends.spawn(async move {
            let start = Instant::now();
            let v = control::exchange(&mut s, &q).await?;
            Ok::<_, anyhow::Error>((t, v, s, start.elapsed().as_micros() as i64))
        });
    }
    let mut lat = vec![];
    let mut responses = vec![];
    let mut open = vec![];
    while let Some(result) = sends.join_next().await {
        let (t, v, s, us) = result??;
        lat.push(us);
        responses.push((t, v));
        open.push(s)
    }
    let ms = at.elapsed().as_millis();
    let stats = json!({"clients":n,"connectMs":connect_ms,"batchMs":ms,"p95us":quantile(lat.clone(),95),"p99us":quantile(lat,99),
    "controller":services.controller.usage(),"scheduler":services.scheduler.usage(),"node":services.node.usage()});
    drop(open);
    Ok((responses, stats))
}
impl Suite {
    fn machine(&self, tag: &str, i: usize) -> String {
        format!("{}-{tag}-{i}", self.prefix)
    }
    async fn create(&self, tag: &str, runtimes: [&str; 2]) -> Result<u128> {
        let at = Instant::now();
        for (i, t) in TENANTS.iter().enumerate() {
            for slot in 0..2 {
                let c = self.machine(tag, slot);
                let a = call(
                    t,
                    json!({"op":"computer.create","computer":c,"runtime":runtimes[i]}),
                )
                .await?;
                ensure!(a["runtime"] == runtimes[i], "runtime");
            }
        }
        for t in TENANTS {
            for slot in 0..2 {
                wait_ready(t, &self.machine(tag, slot)).await?;
            }
        }
        Ok(at.elapsed().as_millis())
    }
    async fn clear(&self, tag: &str) -> Result<()> {
        let mut tasks = JoinSet::new();
        for t in TENANTS {
            for slot in 0..2 {
                let c = self.machine(tag, slot);
                tasks.spawn(async move { destroy(t, &c).await });
            }
        }
        while let Some(task) = tasks.join_next().await {
            task??;
        }
        let status = admin(json!({"op":"cluster.status"})).await?;
        ensure!(
            status["computers"] == 0 && status["running"] == 0 && status["queued"] == 0,
            "leak"
        );
        Ok(())
    }
    fn burst(
        &self,
        tag: &str,
        t: &str,
        count: usize,
        tool: &str,
        group: &str,
    ) -> Vec<(String, Value)> {
        (0..count)
            .map(|i| {
                (
                    t.to_string(),
                    json!({"op":"task.submit","computer":self.machine(tag,i%2),
      "key":format!("{}-{tag}-{group}-{i}",self.prefix),"tool":tool,"input":{}}),
                )
            })
            .collect()
    }
    async fn replay(
        &self,
        ids: &[(String, Value)],
        tool_name: &str,
    ) -> Result<(Vec<Value>, String)> {
        let mut done = Vec::new();
        for (t, row) in ids {
            let id = row["id"].as_i64().context("id")?;
            let j = call(t, json!({"op":"task.get","id":id})).await?;
            ensure!(
                j["state"] == "succeeded",
                "job {id} {} {}",
                j["state"],
                j["issue"]
            );
            if tool_name == "agent.verify" {
                ensure!(
                    j["result"]["frames"] == 48
                        && j["result"]["patch"]
                            .as_str()
                            .is_some_and(|s| s.starts_with("0a4408c567579e3b")),
                    "artifact mismatch"
                );
            }
            done.push(json!({"tenant":t,"id":id,"seq":j["dispatch"],"computer":j["computer"],"cpuUs":j["cpu_us"],
          "peak":j["peak_bytes"],"wait":j["waitMs"],"run":j["runMs"],"binding":j["result"]["binding"]}));
        }
        done.sort_by_key(|v| v["seq"].as_i64().unwrap());
        let order = done
            .iter()
            .map(|v| if v["tenant"] == "alpha" { 'A' } else { 'B' })
            .collect();
        Ok((done, order))
    }
    async fn run_group(
        &self,
        tag: &str,
        tool_name: &str,
        group: &str,
        weight: i32,
        active: i32,
    ) -> Result<()> {
        let clients = 128;
        let cap = 16;
        slots(active).await?;
        tenant("alpha", 1, cap).await?;
        tenant("beta", weight, cap).await?;
        pause(true, cap * 2 + 1).await?;
        let mut input = self.burst(tag, "alpha", clients * 3 / 4, tool_name, group);
        input.extend(self.burst(tag, "beta", clients / 4, tool_name, group));
        let (responses, stats) = requests(input, self).await?;
        let mut counts = BTreeMap::new();
        let mut admitted = Vec::new();
        let mut refused = 0;
        for (t, v) in responses {
            if v["state"] == "queued" {
                *counts.entry(t.clone()).or_insert(0i32) += 1;
                admitted.push((t, v))
            } else {
                ensure!(
                    v["error"] == "tenant_full" && v["retryAfterMs"].as_i64().unwrap_or(0) > 0,
                    "unexpected {v}"
                );
                refused += 1;
            }
        }
        ensure!(
            counts.len() == 2 && counts.values().all(|c| *c == cap),
            "reservation mismatch"
        );
        let (who, one) = &admitted[0];
        let c = self.machine(
            tag,
            one["request_key"]
                .as_str()
                .unwrap()
                .rsplit('-')
                .next()
                .unwrap()
                .parse::<usize>()?
                % 2,
        );
        let dupe =
            json!({"op":"task.submit","computer":c,"key":one["request_key"],"tool":tool_name});
        let v = call(who, dupe.clone()).await?;
        ensure!(
            v["replayed"] == true && v["id"] == one["id"],
            "duplicate admission"
        );
        let start = Instant::now();
        pause(false, 64).await?;
        let mut high = 0;
        loop {
            let k = admin(json!({"op":"cluster.status"})).await?;
            let a = k["running"].as_i64().context("running")?;
            high = high.max(a);
            ensure!(a <= i64::from(active), "excess running");
            if a == 0 && k["queued"] == 0 {
                break;
            }
            ensure!(start.elapsed().as_secs() < 150, "queue stall");
            sleep(Duration::from_millis(90)).await;
        }
        let wall = start.elapsed().as_millis();
        let (done, order) = self.replay(&admitted, tool_name).await?;
        let unique: BTreeSet<_> = done.iter().map(|j| j["seq"].as_i64().unwrap()).collect();
        ensure!(unique.len() == done.len(), "duplicate dispatch");
        if active == 1 {
            let head = &order[..18];
            let b = head.matches('B').count();
            ensure!(
                (b as i32 - 18 * weight / (weight + 1)).abs() <= 1,
                "unfair order {order}"
            );
        }
        let result = call(who, dupe).await?;
        ensure!(
            result["state"] == "succeeded" && result["replayed"] == true,
            "lost receipt"
        );
        let mut wait = vec![];
        let mut run = vec![];
        let mut end = vec![];
        for j in &done {
            wait.push(j["wait"].as_i64().context("wait")?);
            run.push(j["run"].as_i64().context("run")?);
            end.push(wait.last().unwrap() + run.last().unwrap());
        }
        println!(
            "{}",
            json!({"scenario":group,"runtime":tag,"admission":stats,"accepted":counts,"refused":refused,"order":order,
        "weightB":weight,"slots":active,"observedActive":high,"wallMs":wall,"waitP95":quantile(wait,95),
        "runP95":quantile(run,95),"endP95":quantile(end,95),"jobs":done})
        );
        Ok(())
    }
}
#[path = "product_bench.rs"]
mod product;
pub async fn run(plan: &str) -> Result<()> {
    if plan == "products" {
        return product::run().await;
    }
    let mut suite = startup().await?;
    match plan {
        "runc" | "systrap" => {
            let startup = suite.create(plan, [plan, plan]).await?;
            println!(
                "{}",
                json!({"scenario":"create","runtime":plan,"readyMs":startup})
            );
            suite.run_group(plan, "agent.verify", "load", 1, 4).await?;
            suite.clear(plan).await?;
        }
        "retry" | "retry-swap" | "backoff" | "backoff-swap" => {
            suite
                .create(
                    plan,
                    if !plan.ends_with("-swap") {
                        ["runc", "systrap"]
                    } else {
                        ["systrap", "runc"]
                    },
                )
                .await?;
            let result = suite.retry(plan).await;
            suite.clear(plan).await?;
            result?;
        }
        "reserve" => {
            suite.create(plan, ["runc", "systrap"]).await?;
            suite.reservations(plan).await?;
            suite.clear(plan).await?;
        }
        "saturated" | "shared" => {
            ensure!(
                (plan == "shared") == control::shared_fixture(),
                "use tools/lab.sh for ingress comparison"
            );
            suite.create(plan, ["runc", "systrap"]).await?;
            suite.saturation(plan).await?;
            suite.clear(plan).await?;
        }
        "meter" => {
            suite.meter().await?;
        }
        "artifacts" => {
            suite.create(plan, ["runc", "systrap"]).await?;
            suite.artifacts(plan).await?;
        }
        "assets" => {
            suite.create(plan, ["runc", "systrap"]).await?;
            suite.assets(plan).await?;
            suite.clear(plan).await?;
        }
        "live" | "swap" => {
            let order = if plan == "live" {
                ["runc", "systrap"]
            } else {
                ["systrap", "runc"]
            };
            suite.create(plan, order).await?;
            suite.live(plan).await?;
            suite.clear(plan).await?;
        }
        "mixed" | "reversed" => {
            let order = if plan == "mixed" {
                ["runc", "systrap"]
            } else {
                ["systrap", "runc"]
            };
            suite.create(plan, order).await?;
            suite
                .run_group(plan, "agent.verify", "weighted_load", 2, 1)
                .await?;
            suite
                .run_group(plan, "agent.verify", "mixed_load", 1, 4)
                .await?;
            suite.clear(plan).await?;
        }
        "fair" => {
            suite.create(plan, ["runc", "systrap"]).await?;
            suite
                .run_group(plan, "project.digest", "equal", 1, 1)
                .await?;
            suite
                .run_group(plan, "project.digest", "weighted", 2, 1)
                .await?;
            suite.clear(plan).await?;
        }
        "fault" | "lifecycle" => {
            suite.create(plan, ["runc", "systrap"]).await?;
            if plan == "fault" {
                suite.failures(plan).await?;
            } else {
                suite.functional(plan).await?;
            }
            suite.clear(plan).await?;
        }
        _ => return Err(anyhow!("unknown plan")),
    }
    println!("{}", json!({"scenario":"complete","plan":plan}));
    Ok(())
}
async fn expect(user: &str, q: Value, code: &str) -> Result<()> {
    let op = q["op"].clone();
    let v = raw(user, q).await?;
    ensure!(
        v["error"] == code,
        "{op}: expected {code}, got {}",
        v["error"]
    );
    Ok(())
}
async fn idle() -> Result<()> {
    until("admin", json!({"op":"cluster.status"}), |v| {
        v["queued"] == 0 && v["running"] == 0
    })
    .await?;
    Ok(())
}
impl Suite {
    async fn functional(&mut self, tag: &str) -> Result<()> {
        let c = self.machine(tag, 0);
        let other = self.machine(tag, 1);
        expect("admin",json!({"op":"project.issue","tenant":"alpha","project":"demo","digest":digest(random_token())}),"rotation_required").await?;
        expect(
            "admin",
            json!({"op":"node.put","node":"vm1","digest":digest(random_token())}),
            "rotation_required",
        )
        .await?;
        let mut grant = control::connect().await?;
        let identity = json!({"token":token("alpha")?,"op":"whoami"});
        ensure!(
            control::exchange(&mut grant, &identity).await?["tenant"] == "alpha",
            "grant identity"
        );
        expect("alpha", json!({"op":"tenant.list"}), "denied").await?;
        expect(
            "alpha",
            json!({"op":"computer.get","tenant":"beta","computer":c}),
            "denied",
        )
        .await?;
        expect(
            "alpha",
            json!({"op":"computer.delete","computer":c}),
            "confirmation_required",
        )
        .await?;
        expect(
            "alpha",
            json!({"op":"computer.create","computer":"over","runtime":"runc"}),
            "quota",
        )
        .await?;
        expect(
            "beta",
            json!({"op":"computer.create","computer":c,"runtime":"runc"}),
            "conflict",
        )
        .await?;
        let path = "docs/readme.md";
        for (t, rt) in [("alpha", "runc"), ("beta", "systrap")] {
            let s = tool(t, &c, "system.info", json!({})).await?;
            ensure!(
                s["kernel"].as_str().context("kernel")?.contains("gvisor") == (rt == "systrap")
                    && s["hasDocker"] == false,
                "wrong runtime"
            );
            let put = tool(t, &c, "file.put", json!({"name":path,"text":t})).await?;
            ensure!(put["sha256"] == digest(t), "put");
            let get = tool(t, &c, "file.get", json!({"name":path})).await?;
            ensure!(get["sha256"] == digest(t), "sibling leak");
            ensure!(
                tool(t, &other, "file.list", json!({})).await? == json!([]),
                "unexpected files"
            );
        }
        let id = submit(
            "alpha",
            &c,
            &random_token(),
            "file.get",
            json!({"name":"../escape"}),
        )
        .await?;
        ensure!(
            wait_job("alpha", id).await?["issue"] == "invalid_name",
            "path accepted"
        );
        expect("beta", json!({"op":"task.get","id":id}), "not_found").await?;
        call("alpha", json!({"op":"computer.hold","computer":c})).await?;
        expect(
            "alpha",
            json!({"op":"task.submit","computer":c,"key":"onhold","tool":"file.list"}),
            "human_control",
        )
        .await?;
        call("alpha", json!({"op":"computer.release","computer":c})).await?;
        call(
            "alpha",
            json!({"op":"snapshot.create","computer":c,"snapshot":"start"}),
        )
        .await?;
        tool(
            "alpha",
            &c,
            "file.put",
            json!({"name":path,"text":"modified"}),
        )
        .await?;
        call("alpha", json!({"op":"computer.sleep","computer":c})).await?;
        until("alpha", json!({"op":"computer.get","computer":c}), |v| {
            v["state"] == "sleeping"
        })
        .await?;
        call(
            "alpha",
            json!({"op":"snapshot.restore","computer":c,"snapshot":"start","confirm":"start"}),
        )
        .await?;
        call("alpha", json!({"op":"computer.start","computer":c})).await?;
        let resumed = wait_ready("alpha", &c).await?;
        ensure!(
            resumed["generation"] == 2
                && tool("alpha", &c, "file.get", json!({"name":path})).await?["sha256"]
                    == digest("alpha"),
            "restore"
        );
        let k = random_token();
        pause(true, 1).await?;
        let task = json!({"op":"task.submit","computer":c,"key":k,"tool":"file.list","waitMs":500});
        let id = call("alpha", task.clone()).await?["id"]
            .as_i64()
            .context("expired id")?;
        let mut diff = task;
        diff["tool"] = json!("system.info");
        expect("alpha", diff, "conflict").await?;
        expect(
            "beta",
            json!({"op":"task.submit","computer":c,"key":k,"tool":"file.list"}),
            "cluster_full",
        )
        .await?;
        ensure!(
            wait_job("alpha", id).await?["state"] == "expired",
            "deadline"
        );
        pause(false, 64).await?;
        admin(json!({"op":"node.drain","node":"vm1"})).await?;
        expect(
            "alpha",
            json!({"op":"task.submit","computer":c,"key":random_token(),"tool":"system.info"}),
            "draining",
        )
        .await?;
        admin(json!({"op":"node.resume","node":"vm1"})).await?;
        let live = submit("beta", &c, &random_token(), "agent.verify", json!({})).await?;
        until("beta", json!({"op":"task.get","id":live}), |v| {
            v["state"] == "running"
        })
        .await?;
        call("beta", json!({"op":"task.cancel","id":live})).await?;
        ensure!(
            wait_job("beta", live).await?["state"] == "cancelled",
            "cancel"
        );
        wait_ready("beta", &c).await?;
        let live = submit("alpha", &c, &random_token(), "agent.verify", json!({})).await?;
        until("alpha", json!({"op":"task.get","id":live}), |v| {
            v["state"] == "running"
        })
        .await?;
        let mut grant = control::connect().await?;
        ensure!(
            control::exchange(&mut grant, &identity).await?["tenant"] == "alpha",
            "grant identity"
        );
        admin(json!({"op":"project.revoke","tenant":"alpha","project":"demo"})).await?;
        ensure!(
            control::exchange(&mut grant, &identity).await?["error"] == "denied",
            "revoke"
        );
        until("admin", json!({"op":"cluster.status"}), |v| {
            v["pendingRemoval"] == 0
        })
        .await?;
        ensure!(
            tool("beta", &c, "file.get", json!({"name":path})).await?["sha256"] == digest("beta"),
            "revoke affected sibling"
        );
        let fresh = random_token();
        admin(
            json!({"op":"project.issue","tenant":"alpha","project":"demo","digest":digest(&fresh)}),
        )
        .await?;
        ensure!(
            control::exchange(&mut grant, &identity).await?["error"] == "denied",
            "rotation"
        );
        fs::write("alpha.token", fresh)?;
        ensure!(
            wait_job("alpha", live).await?["state"] == "cancelled",
            "grant cancellation"
        );
        println!(
            "{}",
            json!({"scenario":"lifecycle","restore":true,"fileIsolation":true,"credentialRotation":true,"cancel":true,"deadline":true,"drain":true,"globalCap":true})
        );
        Ok(())
    }
    async fn failures(&mut self, tag: &str) -> Result<()> {
        slots(4).await?;
        pause(true, 64).await?;
        let mut input = self.burst(tag, "alpha", 64, "agent.verify", "crash");
        input.extend(self.burst(tag, "beta", 64, "agent.verify", "crash"));
        let (rows, stats) = requests(input, self).await?;
        let admitted = rows
            .into_iter()
            .filter(|(_, v)| v["state"] == "queued")
            .collect::<Vec<_>>();
        ensure!(admitted.len() == 32, "admission");
        self.scheduler.stop()?;
        let begin = Instant::now();
        pause(false, 64).await?;
        sleep(Duration::from_millis(300)).await;
        ensure!(
            admin(json!({"op":"cluster.status"})).await?["queued"] == 32,
            "lost durable queue"
        );
        let at = Instant::now();
        self.scheduler.restart()?;
        until("admin", json!({"op":"cluster.status"}), |v| {
            v["running"] == 4
        })
        .await?;
        let sched = at.elapsed().as_millis();
        sleep(Duration::from_millis(400)).await;
        let current = admin_epoch().await?;
        let at = Instant::now();
        self.controller.stop()?;
        sleep(Duration::from_millis(300)).await;
        self.controller.restart()?;
        until("admin", json!({"op":"node.list"}), |v| {
            v["items"][0]["online"] == true
                && v["items"][0]["epoch"].as_i64().unwrap_or(0) > current
        })
        .await?;
        for t in TENANTS {
            for i in 0..2 {
                wait_ready(t, &self.machine(tag, i)).await?;
            }
        }
        let ctrl = at.elapsed().as_millis();
        until("admin", json!({"op":"cluster.status"}), |v| {
            v["running"].as_i64().unwrap_or(0) >= 2
        })
        .await?;
        let epoch = admin_epoch().await?;
        self.node.stop()?;
        let at = Instant::now();
        until("admin", json!({"op":"node.list"}), |v| {
            v["items"][0]["online"] == false
        })
        .await?;
        let offline = at.elapsed().as_millis();
        expect("alpha",json!({"op":"task.submit","computer":self.machine(tag,0),"key":random_token(),"tool":"file.list"}),"offline").await?;
        let at = Instant::now();
        self.node.restart()?;
        until("admin", json!({"op":"node.list"}), |v| {
            v["items"][0]["online"] == true && v["items"][0]["epoch"].as_i64().unwrap_or(0) > epoch
        })
        .await?;
        for t in TENANTS {
            for i in 0..2 {
                let state = wait_ready(t, &self.machine(tag, i)).await?;
                ensure!(state["generation"] == 1, "unexpected replacement");
            }
        }
        let node = at.elapsed().as_millis();
        idle().await?;
        let wall = begin.elapsed().as_millis();
        let (done, order) = self.replay(&admitted, "agent.verify").await?;
        let mut bindings = BTreeMap::new();
        for job in &done {
            let bs = bindings
                .entry(job["computer"].as_i64().unwrap())
                .or_insert_with(BTreeSet::new);
            bs.insert(job["binding"].as_str().context("binding")?);
        }
        ensure!(
            bindings.len() == 4
                && bindings.values().all(|b| b.len() == 1)
                && bindings.values().flatten().collect::<BTreeSet<_>>().len() == 4,
            "binding collision"
        );
        let retried=call(&admitted[0].0,json!({"op":"task.submit","computer":self.machine(tag,admitted[0].1["request_key"].as_str().unwrap().rsplit('-').next().unwrap().parse::<usize>()?%2),"key":admitted[0].1["request_key"],"tool":"agent.verify"})).await?;
        ensure!(
            retried["replayed"] == true && retried["id"] == admitted[0].1["id"],
            "lost dedupe"
        );
        println!(
            "{}",
            json!({"scenario":"failover","wallMs":wall,"admission":stats,"schedulerMs":sched,"controllerMs":ctrl,"offlineMs":offline,"nodeMs":node,"order":order,"jobs":done})
        );
        Ok(())
    }
}
async fn admin_epoch() -> Result<i64> {
    let node = until("admin", json!({"op":"node.list"}), |v| {
        v["items"][0]["epoch"].is_number()
    })
    .await?;
    node["items"][0]["epoch"].as_i64().context("epoch")
}
impl Suite {
    // Real service remains unpaused throughout. Each wave creates fresh
    // independent TLS connections and sends a 3:1 mix with a queue of 8 each.
    async fn live(&self, tag: &str) -> Result<()> {
        slots(4).await?;
        for t in TENANTS {
            tenant(t, 1, 8).await?;
        }
        pause(false, 16).await?;
        let mut records = Vec::new();
        let mut accepted = Vec::new();
        let start = Instant::now();
        let mut high = 0;
        for i in 0..8 {
            let group = format!("wave-{i}");
            let mut items = self.burst(tag, "alpha", 192, "agent.verify", &group);
            items.extend(self.burst(tag, "beta", 64, "agent.verify", &group));
            let (replies, admission) = requests(items, self).await?;
            let mut counts = BTreeMap::new();
            for (t, v) in replies {
                let reason = if v["state"] == "queued" {
                    accepted.push((t.clone(), v.clone()));
                    "accepted"
                } else {
                    let reason = v["error"].as_str().context("unknown reply")?;
                    ensure!(
                        matches!(reason, "tenant_full" | "cluster_full" | "overloaded")
                            && v["retryAfterMs"].as_i64().unwrap_or(0) > 0,
                        "admission error {reason}"
                    );
                    reason
                };
                *counts.entry(format!("{t}.{reason}")).or_insert(0) += 1;
            }
            let s = admin(json!({"op":"cluster.status"})).await?;
            let tenants = admin(json!({"op":"tenant.list"})).await?;
            let mut used = Vec::new();
            for t in tenants["items"].as_array().context("tenants")? {
                ensure!(
                    t["running"].as_i64().unwrap() <= 2
                        && t["queued"].as_i64().unwrap() <= 8
                        && t["reservedCpu"] == 1000
                        && t["reservedMem"] == 288,
                    "tenant budget"
                );
                used.push(json!({"tenant":t["name"],"running":t["running"],"queued":t["queued"]}));
            }
            let active = s["running"].as_i64().context("running")?;
            ensure!(
                active <= 4 && s["queued"].as_i64().unwrap() <= 16,
                "node budget"
            );
            high = high.max(active);
            records.push(json!({"wave":i,"elapsedMs":start.elapsed().as_millis(),"admission":admission,"counts":counts,"usage":used}));
            if i < 7 {
                sleep(Duration::from_millis(400)).await;
            }
        }
        idle().await?;
        let wall = start.elapsed().as_millis();
        let (done, order) = self.replay(&accepted, "agent.verify").await?;
        for t in TENANTS {
            ensure!(
                done.iter().filter(|j| j["tenant"] == t).count() >= 8,
                "starvation"
            );
        }
        let ids: BTreeSet<_> = done.iter().map(|j| j["id"].as_i64().unwrap()).collect();
        ensure!(
            ids.len() == done.len() && high == 4,
            "lost task or insufficient load"
        );
        let requests = 8 * 256;
        println!(
            "{}",
            json!({"scenario":"live","runtime":tag,"requests":requests,"accepted":done.len(),
          "refused":requests-done.len(),"waves":records,"order":order,"jobs":done,"wallMs":wall,"observedActive":high})
        );
        Ok(())
    }
}
impl Suite {
    async fn saturation(&mut self, tag: &str) -> Result<()> {
        let dedicated = tag == "saturated";
        let available = || -> Result<u64> {
            let mem = fs::read_to_string("/proc/meminfo")?;
            mem.lines()
                .find_map(|l| {
                    l.strip_prefix("MemAvailable:")?
                        .split_whitespace()
                        .next()?
                        .parse()
                        .ok()
                })
                .context("memory headroom")
        };
        ensure!(available()? > 900 * 1024, "insufficient test headroom");
        let base = admin_epoch().await?;
        for t in TENANTS {
            tenant(t, 1, 8).await?;
        }
        slots(4).await?;
        pause(true, 16).await?;
        // Keep one admin channel open before the burst. Only this account can
        // read counters or release scheduling while all public slots are busy.
        let mut audit = control::connect().await?;
        let adm = token("admin")?;
        let status = json!({"op":"cluster.status","token":adm});
        let check = control::exchange(&mut audit, &status).await?;
        ensure!(
            check["pressure"]["dedicatedNodeChannel"] == dedicated,
            "wrong listener"
        );
        let mut clients = Vec::new();
        let at = Instant::now();
        let mut workers = JoinSet::new();
        let a = self.burst(tag, "alpha", 239, "agent.verify", "pressure");
        let b = self.burst(tag, "beta", 239, "agent.verify", "pressure");
        for (t, mut q) in a.into_iter().zip(b).flat_map(|(a, b)| [a, b]) {
            q["token"] = json!(token(&t)?);
            workers.spawn(async move { Ok::<_, anyhow::Error>((t, q, control::connect().await?)) });
            if workers.len() >= 48 {
                while let Some(v) = workers.join_next().await {
                    clients.push(v??);
                }
            }
        }
        while let Some(v) = workers.join_next().await {
            clients.push(v??);
        }
        let connect_ms = at.elapsed().as_millis();
        ensure!(clients.len() == 478, "client count");
        let mut work = JoinSet::new();
        for (t, q, mut ws) in clients {
            work.spawn(async move {
                let at = Instant::now();
                let response = control::exchange(&mut ws, &q).await?;
                Ok::<_, anyhow::Error>((ws, t, q, response, at.elapsed().as_micros() as i64))
            });
        }
        let mut latencies = vec![];
        let mut held = Vec::new();
        let mut ids = Vec::new();
        let mut retry = vec![];
        let mut reasons = BTreeMap::new();
        while let Some(v) = work.join_next().await {
            let (socket, t, q, r, dt) = v??;
            latencies.push(dt);
            held.push(socket);
            if r["state"] == "queued" {
                retry.push(q);
                ids.push((t, r));
            } else {
                let code = r["error"].as_str().context("refusal")?;
                ensure!(
                    matches!(code, "tenant_full" | "cluster_full" | "overloaded")
                        && r["retryAfterMs"].as_u64().unwrap_or_default() > 0,
                    "bad refusal {code}"
                );
                *reasons.entry(code.to_owned()).or_insert(0_i64) += 1;
            }
        }
        for t in TENANTS {
            ensure!(
                ids.iter().filter(|(who, _)| who == t).count() == 8,
                "tenant starvation"
            );
        }
        let resume = json!({"op":"cluster.configure","paused":false,"token":adm});
        ensure!(
            control::exchange(&mut audit, &resume).await?["ok"] == true,
            "resume"
        );
        let start = Instant::now();
        loop {
            let v = control::exchange(&mut audit, &status).await?;
            if v["running"] == 4 {
                break;
            }
            ensure!(start.elapsed().as_secs() < 5, "could not start jobs");
            sleep(Duration::from_millis(25)).await;
        }
        sleep(Duration::from_millis(125)).await;
        self.node.stop()?;
        sleep(Duration::from_millis(100)).await;
        held.push(control::connect().await?);
        ensure!(held.len() + 1 == 480, "client count");
        let snapshot = control::exchange(&mut audit, &status).await?;
        let p = &snapshot["pressure"];
        ensure!(
            p["clients"] == 480
                && p["accepted"] == 16
                && p["backpressure"] == 462
                && p["unavailable"] == 0,
            "pressure counters {p}"
        );
        ensure!(
            control::connect().await.is_err(),
            "connection limit not enforced"
        );
        let at = Instant::now();
        self.node.restart()?;
        let mut reconnect = None;
        let mut offline = false;
        let mut expired = false;
        let mut min_mem = available()?;
        let mut newest = Value::Null;
        // A fixed observation window in both arms. Never hold connections for
        // the node's 12s shutdown deadline or modify another service.
        while at.elapsed().as_millis() < 4200 {
            newest = control::exchange(&mut audit, &status).await?;
            let node =
                control::exchange(&mut audit, &json!({"op":"node.list","token":adm})).await?;
            if newest["nodes"] == 0 {
                offline = true;
                expired |= at.elapsed().as_millis() >= 3000;
            }
            let item = &node["items"][0];
            if reconnect.is_none()
                && item["online"] == true
                && item["epoch"].as_i64().unwrap_or(0) > base
                && newest["ready"] == 4
            {
                reconnect = Some(at.elapsed().as_millis());
            }
            ensure!(
                newest["pressure"]["clients"] == 480
                    && newest["running"].as_u64().context("run")? <= 4,
                "client loss"
            );
            min_mem = min_mem.min(available()?);
            sleep(Duration::from_millis(65)).await;
        }
        let window = at.elapsed().as_millis();
        let controller = self.controller.usage();
        let node = self.node.usage();
        drop(held);
        drop(audit);
        if reconnect.is_none() {
            until("admin", json!({"op":"node.list"}), |v| {
                v["items"][0]["online"] == true
                    && v["items"][0]["epoch"].as_i64().unwrap_or(0) > base
            })
            .await?;
            for t in TENANTS {
                for i in 0..2 {
                    wait_ready(t, &self.machine(tag, i)).await?;
                }
            }
        }
        let recovered = reconnect.unwrap_or_else(|| at.elapsed().as_millis());
        ensure!(
            reconnect.is_some() == dedicated && expired != dedicated,
            "unexpected recovery dedicated={dedicated} ready={reconnect:?} offline={offline} expired={expired} base={base} window={window}"
        );
        idle().await?;
        let (jobs, order) = self.replay(&ids, "agent.verify").await?;
        let mut seen = BTreeSet::new();
        for ((t, receipt), q) in ids.iter().zip(retry) {
            let r=call(t,json!({"op":"task.submit","computer":q["computer"],"key":q["key"],"tool":"agent.verify"})).await?;
            ensure!(
                r["replayed"] == true
                    && r["id"] == receipt["id"]
                    && seen.insert(r["dispatch"].as_i64().context("dispatch")?),
                "duplicate dispatch"
            );
        }
        let final_status = admin(json!({"op":"cluster.status"})).await?;
        ensure!(
            final_status["pressure"]["replays"] == 16,
            "untracked replays"
        );
        for t in TENANTS {
            for i in 0..2 {
                ensure!(
                    wait_ready(t, &self.machine(tag, i)).await?["generation"] == 1,
                    "unexpected generation"
                );
            }
        }
        println!(
            "{}",
            json!({"scenario":"saturation","dedicated":dedicated,"submitted":478,"refused":reasons,"connectMs":connect_ms,
           "p95us":quantile(latencies.clone(),95),"p99us":quantile(latencies,99),"order":order,"jobs":jobs,"onlineAtLimit":reconnect.is_some(),
           "observedOffline":offline,"offlineBeyondTtl":expired,"readyMs":recovered,"holdMs":window,"pressure":newest["pressure"],
           "controller":controller,"node":node,"minAvailableKiB":min_mem,"replays":16,"verifiedGeneration":true})
        );
        Ok(())
    }
    async fn meter(&self) -> Result<()> {
        // Same two live computers throughout the measured overlap. Use deltas
        // so past trials in this fixture do not affect the reported shares.
        let pc = self.machine("meter", 0);
        let q = json!({"op":"usage","hourlyPrice":"0.25"});
        let total = |v: &Value, key: &str| v[key].as_f64().context("missing metering total");
        let share = |v: &Value, t: &str| -> Result<f64> {
            let mut s = 0.0;
            for row in v["items"].as_array().context("usage rows")? {
                if row["tenant"] == t {
                    s += total(row, "allocated_node_seconds")?
                }
            }
            Ok(s)
        };
        let mut initial = vec![];
        for (i, t) in TENANTS.into_iter().enumerate() {
            call(t,json!({"op":"computer.create","computer":pc,"runtime":(["runc","systrap"][i]),"cpu":([500,1000][i])})).await?;
            let c = wait_ready(t, &pc).await?;
            ensure!(c["cpu"] == [500, 1000][i], "CPU request");
            initial.push(c["id"].clone());
            expect(t, q.clone(), "denied").await?;
        }
        ensure!(initial[0] != initial[1], "tenant isolation");
        let start = admin(q.clone()).await?;
        let (alpha, beta) = tokio::try_join!(
            tool("alpha", &pc, "agent.verify", json!({})),
            tool("beta", &pc, "agent.verify", json!({}))
        )?;
        ensure!(
            alpha["frames"] == 48 && beta["frames"] == 48,
            "render not verified"
        );
        sleep(Duration::from_millis(1100)).await;
        let end = admin(q.clone()).await?;
        let diff = |key: &str| -> Result<f64> { Ok(total(&end, key)? - total(&start, key)?) };
        let wall = diff("busyNodeSeconds")?;
        let cpu_a = share(&end, "alpha")? - share(&start, "alpha")?;
        let cpu_b = share(&end, "beta")? - share(&start, "beta")?;
        let reserved = diff("reservedSeconds")?;
        ensure!(
            wall >= 1.0
                && (reserved - wall * 2.0).abs() <= 0.003
                && (cpu_a - wall / 3.0).abs() < 0.006
                && (cpu_b - wall * 2.0 / 3.0).abs() < 0.006
                && (diff("allocatedNodeSeconds")? - wall).abs() < 0.003
                && (diff("allocatedCost")? - wall * 0.25 / 3600.0).abs() < 0.000002,
            "share mismatch"
        );
        for t in TENANTS {
            destroy(t, &pc).await?;
        }
        let closed = admin(q.clone()).await?;
        let mut seconds = 0.0;
        let mut cost = 0.0;
        for t in TENANTS {
            let scoped =
                admin(json!({"op":"usage","tenant":t,"project":"demo","hourlyPrice":"0.25"}))
                    .await?;
            ensure!(
                scoped["items"]
                    .as_array()
                    .context("rows")?
                    .iter()
                    .all(|x| x["tenant"] == t && x["project"] == "demo"),
                "usage scope"
            );
            ensure!(
                (share(&closed, t)? - total(&scoped, "allocatedNodeSeconds")?).abs() < 0.00001,
                "allocation changed"
            );
            seconds += total(&scoped, "allocatedNodeSeconds")?;
            cost += total(&scoped, "allocatedCost")?;
        }
        ensure!(
            (seconds - total(&closed, "busyNodeSeconds")?).abs() < 0.00001
                && (cost - total(&closed, "busyNodeCost")?).abs() < 0.0000001,
            "closed total"
        );
        let none = admin(json!({"op":"usage","tenant":"absent"})).await?;
        ensure!(
            none["items"] == json!([])
                && none["allocatedCost"].is_null()
                && none["allocatedNodeSeconds"] == 0,
            "missing price"
        );
        println!(
            "{}",
            json!({"scenario":"meter","cpuMilli":[500,1000],"runtime":["runc","systrap"],
           "reservedMs":(reserved*1000.0).round() as i64,"busyMs":(wall*1000.0).round() as i64,
           "tenantMs":[(cpu_a*1000.0).round() as i64,(cpu_b*1000.0).round() as i64],
           "exampleHourlyPrice":0.25,"estimateMicros":(diff("allocatedCost")?*1000000.0).round() as i64,
           "filteredCostsMatch":true,"deniedProjectMeter":true})
        );
        Ok(())
    }
    async fn artifacts(&self, tag: &str) -> Result<()> {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let source = B64.decode(png)?;
        let checksum = digest(&source);
        slots(4).await?;
        pause(true, 64).await?;
        let mut jobs = vec![];
        for (i, t) in TENANTS.into_iter().enumerate() {
            for index in 0..2 {
                let pc = self.machine(tag, index);
                let upload = call(
                    t,
                    json!({"op":"asset.begin","asset":"frame.png","computer":pc,
                    "bytes":source.len(),"sha256":checksum}),
                )
                .await?;
                let id = &upload["id"];
                call(
                    t,
                    json!({"op":"asset.part","asset":"frame.png","computer":pc,"upload":id,
                    "offset":0,"data":png,"sha256":checksum}),
                )
                .await?;
                call(
                    t,
                    json!({"op":"asset.finish","asset":"frame.png","computer":pc,"upload":id}),
                )
                .await?;
                let job = submit(
                    t,
                    &pc,
                    &random_token(),
                    "media.preview",
                    json!({"asset":"frame.png","sha256":checksum}),
                )
                .await?;
                jobs.push((i, t, job, id.clone()));
            }
        }
        let at = Instant::now();
        pause(false, 64).await?;
        idle().await?;
        let wall = at.elapsed().as_millis();
        let mut versions = BTreeSet::new();
        let mut approvals = vec![];
        for (i, t, id, source_id) in jobs {
            let job = wait_job(t, id).await?;
            ensure!(
                job["state"] == "succeeded" && job["result"].get("data").is_none(),
                "preview task state {} issue {}",
                job["state"],
                job["issue"]
            );
            let key = &job["result"]["artifact"];
            let request = json!({"op":"artifact.get","id":key});
            expect(TENANTS[1 - i], request.clone(), "not_found").await?;
            let item = call(t, request).await?;
            ensure!(
                item["status"] == "pending"
                    && item["source"]["sha256"] == checksum
                    && item["source"]["id"] == source_id
                    && item["runtime"] == ["runc", "systrap"][i]
                    && item["attempt"] == job["dispatch"]
                    && item["job"] == id,
                "preview provenance"
            );
            let review = json!({"op":"artifact.approve","id":key,"sha256":item["sha256"]});
            expect(TENANTS[1 - i], review.clone(), "not_found").await?;
            let first = call(t, review.clone()).await?;
            let replay = call(t, review).await?;
            ensure!(
                first["version"] == replay["version"]
                    && replay["replayed"] == true
                    && versions.insert((t, first["version"].as_i64().context("version")?)),
                "review replay"
            );
            approvals.push((t, first, job));
        }
        self.clear(tag).await?;
        let mut rows = vec![];
        for (t, item, job) in approvals {
            let id = &item["id"];
            let receipt = call(
                t,
                json!({"op":"artifact.read","id":id,"sha256":item["sha256"]}),
            )
            .await?;
            let jpg = B64.decode(receipt["data"].as_str().context("missing asset")?)?;
            ensure!(
                jpg.starts_with(&[0xff, 0xd8, 0xff])
                    && item["bytes"] == jpg.len()
                    && item["sha256"] == digest(&jpg)
                    && item["version"] == receipt["version"],
                "approved copy"
            );
            let removed = call(
                t,
                json!({"op":"artifact.remove","id":id,"sha256":item["sha256"],"confirm":id}),
            )
            .await?;
            ensure!(removed["status"] == "removed", "delete preview");
            rows.push(json!({"tenant":t,"runtime":item["runtime"],"tool":item["tool_version"],"bytes":jpg.len(),
                "runMs":job["runMs"],"cpuUs":job["cpu_us"],"peakBytes":job["peak_bytes"],
                "verified":true,"replayed":true,"crossTenantDenied":true,"retainedAfterDeletion":true}));
        }
        println!(
            "{}",
            json!({"scenario":"artifacts","parallelWallMs":wall,"results":rows})
        );
        Ok(())
    }
    async fn assets(&self, tag: &str) -> Result<()> {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        slots(4).await?;
        pause(true, 64).await?;
        let size = CHUNK * 16 + 19;
        let upload_start = Instant::now();
        let mut work = vec![];
        for (n, t) in TENANTS.into_iter().enumerate() {
            for index in 0..2 {
                let computer = self.machine(tag, index);
                let data = vec![(n * 2 + index + 1) as u8; size];
                let expected = digest(&data);
                let begin=call(t,json!({"op":"asset.begin","asset":"shared.bin","computer":computer,"bytes":size,"sha256":expected})).await?;
                let mut channel = control::connect().await?;
                let token = token(t)?;
                for (i, part) in data.chunks(CHUNK).enumerate() {
                    let request = json!({"op":"asset.part","token":token,"asset":"shared.bin","computer":computer,"upload":begin["id"],"offset":i*CHUNK,"data":B64.encode(part),"sha256":digest(part)});
                    let reply = control::exchange(&mut channel, &request).await?;
                    ensure!(reply["received"] == i * CHUNK + part.len(), "chunk loss");
                }
                let manifest=call(t,json!({"op":"asset.finish","computer":computer,"asset":"shared.bin","upload":begin["id"]})).await?;
                ensure!(
                    manifest["sha256"] == expected && manifest["complete"] == true,
                    "assembly"
                );
                let job = submit(
                    t,
                    &computer,
                    &random_token(),
                    "asset.digest",
                    json!({"asset":"shared.bin","sha256":expected}),
                )
                .await?;
                work.push((t, job, expected));
            }
        }
        let upload_ms = upload_start.elapsed().as_millis();
        let start = Instant::now();
        pause(false, 64).await?;
        idle().await?;
        let wall_ms = start.elapsed().as_millis();
        let mut rows = vec![];
        for (t, id, expected) in work {
            let j = wait_job(t, id).await?;
            ensure!(
                j["state"] == "succeeded"
                    && j["result"]["sha256"] == expected
                    && j["result"]["bytes"] == size,
                "crossed artifact"
            );
            rows.push(json!({"tenant":t,"runtime":if t=="alpha"{"runc"}else{"systrap"},"runMs":j["runMs"],"cpuUs":j["cpu_us"],"peakBytes":j["peak_bytes"],"checked":true}));
        }
        println!(
            "{}",
            json!({"scenario":"assets","bytesPerComputer":size,"serialUploadMs":upload_ms,"parallelWallMs":wall_ms,"results":rows})
        );
        Ok(())
    }
}

// The noisy tenant arrives before its peer. Same global queue, identical jobs.
// Repeat with roles reversed. No dispatch occurs until both waves are counted.
impl Suite {
    async fn reservations(&self, tag: &str) -> Result<()> {
        let cap = 12;
        slots(4).await?;
        pause(true, cap).await?;
        for (round, (first, second, reserve)) in [
            ("alpha", "beta", 0),
            ("alpha", "beta", 4),
            ("beta", "alpha", 0),
            ("beta", "alpha", 4),
        ]
        .into_iter()
        .enumerate()
        {
            pause(true, cap).await?;
            for t in TENANTS {
                admin(json!({"op":"tenant.put","tenant":t,"pending":16,"allowRunc":true,"reservedPending":reserve})).await?;
            }
            if reserve > 0 {
                expect(
                    "admin",
                    json!({"op":"cluster.configure","limit":7}),
                    "reservation_conflict",
                )
                .await?;
                expect("admin",json!({"op":"tenant.put","tenant":first,"pending":16,"allowRunc":true,"reservedPending":9}),"reservation_conflict").await?;
                expect("admin",json!({"op":"tenant.put","tenant":first,"pending":2,"allowRunc":true,"reservedPending":3}),"invalid_reservation").await?;
            }
            let before = admin(json!({"op":"cluster.status"})).await?;
            ensure!(
                before["reservedQueue"] == reserve * 2
                    && before["unusedReservedQueue"] == reserve * 2,
                "policy"
            );
            let mut ids = vec![];
            let mut waves = vec![];
            for (i, (t, n)) in [(first, 192), (second, 64)].into_iter().enumerate() {
                let inputs = self.burst(tag, t, n, "agent.verify", &format!("round{round}"));
                let (responses, stats) = requests(inputs, self).await?;
                let mut admitted = 0;
                let mut blocked = 0;
                let code = if i == 0 && reserve > 0 {
                    "capacity_reserved"
                } else {
                    "cluster_full"
                };
                for (who, r) in responses {
                    ensure!(who == t, "tenant");
                    if r["state"] == "queued" {
                        admitted += 1;
                        ids.push((who, r));
                    } else {
                        ensure!(
                            r["error"] == code && r["retryAfterMs"] == 1000,
                            "expected {code}, got {}",
                            r["error"]
                        );
                        blocked += 1;
                    }
                }
                let after = admin(json!({"op":"cluster.status"})).await?;
                ensure!(
                    admitted == if i == 0 { cap - reserve } else { reserve }
                        && after["unusedReservedQueue"] == if i == 0 { reserve } else { 0 }
                        && after["queued"] == ids.len()
                        && after["queue_cap"] == cap,
                    "reserved queue"
                );
                waves.push(json!({"tenant":t,"admission":stats,"accepted":admitted,"rejected":blocked,"error":code,
                                  "queued":after["queued"],"unusedReserved":after["unusedReservedQueue"]}));
            }
            let started = Instant::now();
            pause(false, cap).await?;
            idle().await?;
            let wall = started.elapsed().as_millis();
            let (jobs, order) = self.replay(&ids, "agent.verify").await?;
            ensure!(jobs.len() == cap as usize, "lost jobs");
            println!(
                "{}",
                json!({"scenario":"reservation","first":first,"queueCap":cap,"reserveEach":reserve,
                "waves":waves,"jobs":jobs,"order":order,"wallMs":wall})
            );
        }
        for t in TENANTS {
            tenant(t, 1, 16).await?;
        }
        pause(false, 64).await
    }
}

// A closed group of real clients. They keep a single authenticated transport,
// use a bounded exponential delay after an explicit rejection, and poll the
// accepted ID. Wall times include backoff and the last status observation.
impl Suite {
    async fn retry(&self, tag: &str) -> Result<()> {
        slots(2).await?;
        for t in TENANTS {
            admin(json!({"op":"tenant.put","tenant":t,"pending":8,"reservedPending":4,"allowRunc":true})).await?;
        }
        pause(false, 12).await?;
        let mut items = self.burst(tag, "alpha", 96, "agent.verify", "retry");
        items.extend(self.burst(tag, "beta", 32, "agent.verify", "retry"));
        let connect_at = Instant::now();
        let mut connects = JoinSet::new();
        for (t, mut q) in items {
            q["token"] = json!(token(&t)?);
            connects
                .spawn(async move { Ok::<_, anyhow::Error>((t, q, control::connect().await?)) });
        }
        let mut connected = vec![];
        while let Some(res) = connects.join_next().await {
            connected.push(res??)
        }
        let connect_ms = connect_at.elapsed().as_millis();
        let mut clients = JoinSet::new();
        let start = Instant::now();
        let longer_backoff = tag.starts_with("backoff");
        for (t, q, mut ws) in connected {
            clients.spawn(async move{
                let mut blocked=BTreeMap::new();
                let mut retries=0;
                let mut times=vec![];
                let accepted=loop{
                    ensure!(start.elapsed().as_secs()<420,"admission timeout");
                    let sent=Instant::now();
                    let r=control::exchange(&mut ws,&q).await?;
                    times.push(sent.elapsed().as_micros() as i64);
                    if r["state"]=="queued"{break r;}
                    let reason=r["error"].as_str().context("unexpected state")?;
                    ensure!(matches!(reason,"tenant_full"|"cluster_full"|"overloaded"|"capacity_reserved"),"unexpected {reason}");
                    let retry_ms=r["retryAfterMs"].as_u64().filter(|x|*x>0).context("missing retry delay")?;
                    *blocked.entry(reason.to_string()).or_insert(0_i64)+=1;
                    let delay=if longer_backoff {retry_delay(&r,retries).context("unsupported retry")?}
                       else{(retry_ms*(1_u64<<retries.min(2))).min(2000)+rand::random_range(0..=150_u64)};
                    retries+=1;
                    sleep(Duration::from_millis(delay)).await;
                };
                let admitted=start.elapsed().as_millis();
                let duplicate=control::exchange(&mut ws,&q).await?;
                ensure!(duplicate["id"]==accepted["id"] && duplicate["replayed"]==true,"lost idempotency");
                let query=json!({"op":"task.get","token":q["token"],"id":accepted["id"]});
                let mut polls=0;
                loop{
                    ensure!(start.elapsed().as_secs()<480,"completion timeout");
                    sleep(Duration::from_millis(250)).await;
                    let status=control::exchange(&mut ws,&query).await?;
                    polls+=1;
                    ensure!(status["id"]==accepted["id"],"wrong task");
                    if status["state"]=="succeeded"{break;}
                    ensure!(status["state"]=="queued" || status["state"]=="running","terminal failure");
                }
                let observed=json!({"admittedMs":admitted,"observedMs":start.elapsed().as_millis(),"retries":retries,
                                    "refusals":blocked,"polls":polls});
                Ok::<_,anyhow::Error>((t,accepted,observed,times))
            });
        }
        let mut peak_running = 0;
        let mut peak_queue = 0;
        let mut observed = BTreeMap::new();
        let mut ids = vec![];
        let mut latencies = vec![];
        let mut samples = vec![];
        let mut probe = tokio::time::interval(Duration::from_millis(500));
        let mut min_free = u64::MAX;
        while !clients.is_empty() {
            tokio::select! {
                Some(result)=clients.join_next()=>{
                    let (t,ack,receipt,times)=result??;
                    let id=ack["id"].as_i64().context("id")?;
                    ensure!(observed.insert(id,receipt).is_none(),"duplicate id");
                    ids.push((t,ack));
                    latencies.extend(times);
                }
                _=probe.tick()=>{
                    let mem=fs::read_to_string("/proc/meminfo")?;
                    let avail:u64=mem.lines().find_map(|l|l.strip_prefix("MemAvailable:")?.split_whitespace().next()?.parse().ok()).context("available memory")?;
                    ensure!(avail>600*1024,"insufficient headroom");
                    min_free=min_free.min(avail);
                    let status=admin(json!({"op":"cluster.status"})).await?;
                    let running=status["running"].as_i64().context("running")?;
                    let queue=status["queued"].as_i64().context("queued")?;
                    ensure!(running<=2 && queue+status["unusedReservedQueue"].as_i64().context("reserve")?<=12 && status["ready"]==4,"budget");
                    peak_running=peak_running.max(running);
                    peak_queue=peak_queue.max(queue);
                    if samples.last().is_none_or(|v:&Value|start.elapsed().as_millis()>=v["elapsedMs"].as_u64().unwrap() as u128+5000){
                        samples.push(json!({"elapsedMs":start.elapsed().as_millis(),"running":running,"queued":queue,"finished":ids.len(),
                          "controller":self.controller.usage(),"scheduler":self.scheduler.usage(),"node":self.node.usage()}));
                    }
                }
            }
        }
        let wall = start.elapsed().as_millis();
        let (mut jobs, order) = self.replay(&ids, "agent.verify").await?;
        for j in &mut jobs {
            j["client"] = observed
                .remove(&j["id"].as_i64().context("id")?)
                .context("observation")?;
        }
        let unique: BTreeSet<_> = jobs.iter().map(|j| j["seq"].as_i64().unwrap()).collect();
        ensure!(
            jobs.len() == 128 && unique.len() == 128 && peak_running == 2,
            "missing results"
        );
        println!(
            "{}",
            json!({"scenario":"retry","runtime":tag,"clients":128,"connectMs":connect_ms,"wallMs":wall,
          "admissionRequests":latencies.len(),"admissionP95us":quantile(latencies.clone(),95),"admissionP99us":quantile(latencies,99),
          "peakQueue":peak_queue,"peakActive":peak_running,"minAvailableKiB":min_free,"samples":samples,
          "jobs":jobs,"order":order})
        );
        for t in TENANTS {
            tenant(t, 1, 16).await?;
        }
        pause(false, 64).await
    }
}

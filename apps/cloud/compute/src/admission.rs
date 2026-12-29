//! Task admission is a single transaction. The controller supplies no policy
//! fields from a caller, only the original request. The DB returns either an
//! authenticated replay/error, or a locked view of the current resource usage.
use super::*;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot};
use tokio_postgres::{Client, Statement};

#[derive(Debug, Deserialize)]
struct Capacity {
    limit: u64,
    used: u64,
}
impl Capacity {
    fn exhausted(&self) -> bool {
        self.limit != 0 && self.used >= self.limit
    }
}
#[derive(Debug, Deserialize)]
struct Facts {
    state: String,
    desired: String,
    human: bool,
    online: bool,
    draining: bool,
    available: bool,
    asset: bool,
    previews: Capacity,
    project_queue: Capacity,
    tenant_queue: Capacity,
    cluster_queue: Capacity,
    reserved_others: u64,
    project_budget: Capacity,
    tenant_budget: Capacity,
}

#[derive(Debug, PartialEq)]
struct Refusal(&'static str, u32);
impl Refusal {
    fn reply(self) -> Value {
        json!({"error":self.0,"retryAfterMs":self.1})
    }
}
impl Facts {
    fn admit(&self) -> Result<(), Refusal> {
        let q = &self.cluster_queue;
        let tests = [
            (self.previews.exhausted(), "artifact_quota", 0),
            (!self.asset, "asset_unavailable", 0),
            (
                self.state != "ready" || self.desired != "running",
                "not_ready",
                500,
            ),
            (self.human, "human_control", 0),
            (!self.online, "offline", 1000),
            (!self.available, "tool_unavailable", 0),
            (self.draining, "draining", 0),
            (self.project_queue.exhausted(), "project_full", 500),
            (self.tenant_queue.exhausted(), "tenant_full", 500),
            (q.limit == 0 || q.exhausted(), "cluster_full", 1000),
            (
                q.used.saturating_add(self.reserved_others) >= q.limit,
                "capacity_reserved",
                1000,
            ),
            (self.project_budget.exhausted(), "project_budget", 0),
            (self.tenant_budget.exhausted(), "budget", 0),
        ];
        if let Some((_, code, ms)) = tests.into_iter().find(|v| v.0) {
            return Err(Refusal(code, ms));
        }
        Ok(())
    }
}

pub fn validate_selection(q: &Value, op: &str) -> Result<(), Value> {
    let invalid = || json!({"error":"invalid_context"});
    let names = match op {
        "computer.picker" => "op context tool",
        "computer.bindings" => "op after",
        "computer.unbind" => "op context id",
        "task.dispatch" => "op context computer preset tool input key waitMs",
        _ => "op context computer preset tool input",
    };
    if !q
        .as_object()
        .is_some_and(|obj| obj.keys().all(|k| names.split_whitespace().any(|s| s == k)))
    {
        return Err(invalid());
    }
    if op == "computer.bindings" {
        return q
            .get("after")
            .is_none_or(|v| v.as_i64().is_some_and(|id| id >= 0))
            .then_some(())
            .ok_or_else(invalid);
    }
    if !q["context"].as_str().is_some_and(identifier) {
        return Err(invalid());
    }
    if op == "computer.unbind" {
        return q["id"]
            .as_i64()
            .is_some_and(|n| n > 0)
            .then_some(())
            .ok_or_else(invalid);
    }
    if op == "computer.picker"
        && !matches!(
            q["tool"].as_str(),
            Some("system.info" | "file.list" | "project.digest")
        )
    {
        return Err(json!({"error":"tool_denied"}));
    }
    if !q["tool"].as_str().is_some_and(valid_tool) {
        return Err(json!({"error":"tool_denied"}));
    }
    if q.get("computer")
        .is_some_and(|v| !v.as_str().is_some_and(identifier))
        || q.get("preset")
            .is_some_and(|v| !v.as_str().is_some_and(|s| catalog::ids().contains(&s)))
        || q.get("input")
            .is_some_and(|v| !v.is_object() || v.to_string().len() > 150000)
    {
        return Err(invalid());
    }
    Ok(())
}

fn validate(q: &Value) -> Result<(), Refusal> {
    let tool = q["tool"]
        .as_str()
        .filter(|s| valid_tool(s))
        .ok_or(Refusal("tool_denied", 0))?;
    if !q["key"].as_str().is_some_and(identifier)
        || q.get("input")
            .is_some_and(|v| !v.is_object() || v.to_string().len() > 150000)
        || q.get("waitMs")
            .is_some_and(|n| !n.as_u64().is_some_and(|v| (100..=3600000).contains(&v)))
    {
        return Err(Refusal("invalid_task", 0));
    }
    if matches!(tool, "input.read" | "report.create") && !document_input(tool, &q["input"]) {
        return Err(Refusal("invalid_input", 0));
    }
    if tool == "file.put" {
        let v = &q["input"];
        if !matches!(
            (v.get("data"), v.get("text")),
            (Some(Value::String(_)), None) | (None, Some(Value::String(_)))
        ) {
            return Err(Refusal("invalid_input", 0));
        }
    }
    Ok(())
}

// Amortize commit/fsync when requests overlap, without a timer or a stale
// reservation snapshot. Each decision sees the earlier writes in its batch.
const BATCH_LIMIT: usize = 16;
struct Request {
    hash: String,
    body: Value,
    answer: oneshot::Sender<Value>,
}
struct Worker {
    db: Client,
    snapshot: Statement,
    insert: Statement,
}
pub struct Admission {
    queue: mpsc::Sender<Request>,
}
impl Admission {
    pub async fn connect() -> Result<Self> {
        let db =
            Arc::try_unwrap(store::connect_db("nc_controller").await?).expect("private client");
        let snapshot = db.prepare("select compute.request($1,$2)").await?;
        let insert = db.prepare("select compute.commit_task($1,$2)").await?;
        let (queue, incoming) = mpsc::channel(metrics::REQUESTS);
        tokio::spawn(
            Worker {
                db,
                snapshot,
                insert,
            }
            .run(incoming),
        );
        Ok(Self { queue })
    }
    pub async fn submit(&self, hash: &str, q: &Value) -> Result<Value> {
        if let Err(e) = validate(q) {
            return Ok(e.reply());
        }
        self.reserve(hash, q).await
    }
    pub async fn message(&self, hash: &str, q: &Value) -> Result<Value> {
        let name = q["name"].as_str().unwrap_or_default();
        let session = q["session"].as_str().unwrap_or_default();
        let key = q["key"].as_str().unwrap_or_default();
        let text = q["text"].as_str().unwrap_or_default();
        if !workload::service_name(name)
            || !identifier(session)
            || !identifier(key)
            || text.is_empty()
            || text.len() > 8192
            || text.contains('\0')
        {
            return Ok(json!({"error":"invalid_event"}));
        }
        let mut request = json!({"op":"task.submit","computer":name,"tool":"bot.turn","key":key,
           "input":{"session":session,"text":text,"key":key,"bot":name}});
        let edge = q["op"] == "endpoint.event";
        if edge {
            request["endpointHost"] = q["host"].clone();
        }
        let result = self.reserve(hash, &request).await?;
        if result["error"].is_string() {
            return Ok(result);
        }
        let mut reply = json!({"id":result["id"],"key":key,"state":result["state"],"replayed":result["replayed"]==true});
        if edge {
            reply["reply"] = result["result"]["reply"].clone();
        }
        Ok(reply)
    }
    async fn reserve(&self, hash: &str, q: &Value) -> Result<Value> {
        let (answer, reply) = oneshot::channel();
        let request = Request {
            hash: hash.into(),
            body: q.clone(),
            answer,
        };
        match self.queue.try_send(request) {
            Ok(()) => Ok(reply.await?),
            Err(mpsc::error::TrySendError::Full(_)) => Ok(Refusal("overloaded", 250).reply()),
            Err(mpsc::error::TrySendError::Closed(_)) => Err(anyhow!("admission is down")),
        }
    }
}
impl Worker {
    async fn run(mut self, mut incoming: mpsc::Receiver<Request>) {
        let mut pending = Vec::with_capacity(BATCH_LIMIT);
        while incoming.recv_many(&mut pending, BATCH_LIMIT).await > 0 {
            pending.retain(|v| !v.answer.is_closed());
            if pending.is_empty() {
                continue;
            }
            match self.apply(&pending).await {
                Ok(replies) => {
                    // Only communicate decisions after the durable commit.
                    for (v, result) in pending.drain(..).zip(replies) {
                        let _ = v.answer.send(result);
                    }
                }
                Err(_) => {
                    // Isolate malformed DB input. Replays are keyed, including
                    // the case where only a commit acknowledgement was lost.
                    for v in pending.drain(..) {
                        if !v.answer.is_closed() {
                            let result = self
                                .apply(std::slice::from_ref(&v))
                                .await
                                .ok()
                                .and_then(|mut replies| replies.pop())
                                .unwrap_or_else(|| Refusal("unavailable", 500).reply());
                            let _ = v.answer.send(result);
                        }
                    }
                }
            }
        }
    }
    async fn apply(&mut self, pending: &[Request]) -> Result<Vec<Value>> {
        let tx = self.db.transaction().await?;
        let mut replies = Vec::with_capacity(pending.len());
        for v in pending {
            let hash = &v.hash;
            let q = &v.body;
            let answer: Value = tx
                .query_one(&self.snapshot, &[&hash, &q])
                .await?
                .try_get(0)?;
            let result = if let Some(raw) = answer.get("_admission") {
                let current: Facts = serde_json::from_value(raw.clone())?;
                match current.admit() {
                    Ok(()) => tx.query_one(&self.insert, &[&hash, &q]).await?.try_get(0)?,
                    Err(e) => e.reply(),
                }
            } else {
                ensure!(
                    answer["error"].is_string() || answer["replayed"] == true,
                    "unexpected task context"
                );
                answer
            };
            replies.push(result);
        }
        tx.commit().await?;
        Ok(replies)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn available() -> Facts {
        let free = || Capacity { used: 0, limit: 0 };
        Facts {
            state: "ready".into(),
            desired: "running".into(),
            human: false,
            online: true,
            draining: false,
            available: true,
            asset: true,
            previews: free(),
            project_queue: free(),
            tenant_queue: Capacity { limit: 16, used: 0 },
            cluster_queue: Capacity { limit: 12, used: 7 },
            reserved_others: 4,
            project_budget: free(),
            tenant_budget: free(),
        }
    }
    #[test]
    fn may_fill_last_unreserved_position() {
        let mut f = available();
        assert!(f.admit().is_ok());
        f.cluster_queue.used += 1;
        assert_eq!(f.admit(), Err(Refusal("capacity_reserved", 1000)));
        f.reserved_others = 0;
        assert!(f.admit().is_ok());
        f.cluster_queue.used = 12;
        assert_eq!(f.admit(), Err(Refusal("cluster_full", 1000)));
        f.tenant_queue.used = 16;
        assert_eq!(f.admit(), Err(Refusal("tenant_full", 500)));
        f.project_queue = Capacity { used: 4, limit: 4 };
        assert_eq!(f.admit(), Err(Refusal("project_full", 500)));
    }
    #[test]
    fn refuse_before_accounting() {
        let mut f = available();
        f.project_budget = Capacity { limit: 8, used: 9 };
        assert_eq!(f.admit(), Err(Refusal("project_budget", 0)));
        f.draining = true;
        assert_eq!(f.admit(), Err(Refusal("draining", 0)));
        f.online = false;
        assert_eq!(f.admit(), Err(Refusal("offline", 1000)));
        f.human = true;
        assert_eq!(f.admit(), Err(Refusal("human_control", 0)));
        f.desired = "deleted".into();
        assert_eq!(f.admit(), Err(Refusal("not_ready", 500)));
    }
    #[test]
    fn validate_submission_shape() {
        let mut q =
            json!({"op":"task.submit","tool":"file.put","key":"job1","input":{"text":"hello"}});
        assert!(validate(&q).is_ok());
        for val in [
            json!({}),
            json!({"data":3}),
            json!({"text":"a","data":null}),
            json!({"text":"x","data":""}),
        ] {
            q["input"] = val;
            assert_eq!(validate(&q), Err(Refusal("invalid_input", 0)));
        }
        q["tool"] = json!("file.list");
        q["waitMs"] = json!("100");
        assert_eq!(validate(&q), Err(Refusal("invalid_task", 0)));
    }
}

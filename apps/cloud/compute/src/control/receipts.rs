//! A bounded latency optimization. Only database-accepted job IDs may wake a
//! subscriber. No credential, output or authorization ever crosses this channel.
use super::*;
use tokio::sync::{broadcast, Semaphore, SemaphorePermit};

const LISTENERS: usize = 64;
const EVENTS: usize = 256;
const MAX_MS: u64 = 1500;

pub(super) struct Receipts {
    channel: broadcast::Sender<u64>,
    limit: Semaphore,
}

pub(super) struct Watch<'a> {
    _permit: SemaphorePermit<'a>,
    events: broadcast::Receiver<u64>,
    budget: Duration,
    event: Option<(String, String, String)>,
}

impl Default for Receipts {
    fn default() -> Self {
        Self {
            channel: broadcast::channel(EVENTS).0,
            limit: Semaphore::new(LISTENERS),
        }
    }
}

impl Receipts {
    // Subscribe before submission. This option does not affect operation
    // identity, the scheduling deadline, admission locks or the durable body.
    pub(super) fn watch(&self, request: &mut Value) -> Result<Option<Watch<'_>>> {
        if !matches!(
            request["op"].as_str(),
            Some("task.dispatch" | "endpoint.event")
        ) {
            return Ok(None);
        }
        let Some(value) = request.as_object_mut().and_then(|q| q.remove("observeMs")) else {
            return Ok(None);
        };
        let ms = value
            .as_u64()
            .filter(|n| *n <= MAX_MS)
            .context("invalid observation window")?;
        if ms == 0 {
            return Ok(None);
        }
        Ok(self.limit.try_acquire().ok().map(|permit| Watch {
            _permit: permit,
            events: self.channel.subscribe(),
            budget: Duration::from_millis(ms),
            event: (request["op"] == "endpoint.event").then(|| {
                let own = |k: &str| request[k].as_str().unwrap_or_default().to_owned();
                (own("name"), own("host"), own("key"))
            }),
        }))
    }
    pub(super) fn publish(&self, reply: &mut Value) {
        let Some(ids) = reply
            .as_object_mut()
            .and_then(|r| r.remove("committedJobs"))
        else {
            return;
        };
        if let Some(ids) = ids.as_array() {
            for id in ids.iter().filter_map(Value::as_u64) {
                let _ = self.channel.send(id);
            }
        }
    }
}

impl Watch<'_> {
    async fn notified(&mut self, id: u64) -> bool {
        while let Ok(done) = self.events.recv().await {
            if done == id {
                return true;
            }
        }
        // A lagging client can always reconcile the original request.
        false
    }
    pub(super) async fn latest(mut self, backend: &Backend, hash: &str, submitted: Value) -> Value {
        if !matches!(submitted["state"].as_str(), Some("queued" | "running")) {
            return submitted;
        }
        let Some(id) = submitted["id"].as_u64() else {
            return submitted;
        };
        let observed = timeout(self.budget, async {
            if !self.notified(id).await {
                return None;
            }
            // Read through the ordinary auth and pressure checks after the
            // write commits. Even a stale notification cannot return data.
            let mut row = if let Some((name, domain, event)) = self.event.as_ref() {
                let _permit = backend.pressure.limit.try_acquire().ok()?;
                backend
                    .db
                    .query_one(
                        "select compute.endpoint_reply($1,$2,$3,$4)",
                        &[&hash, name, domain, event],
                    )
                    .await
                    .ok()?
                    .try_get::<_, Option<Value>>(0)
                    .ok()??
            } else {
                backend
                    .dispatch(hash, json!({"op":"task.get","id":id}), false)
                    .await
            };
            if row["id"] == id && row.get("error").is_none() {
                if submitted["replayed"] == true {
                    row["replayed"] = json!(true);
                }
                Some(row)
            } else {
                // A failed read cannot turn an accepted submission into an
                // apparent rejection. Never substitute a result or resubmit.
                None
            }
        })
        .await;
        observed.ok().flatten().unwrap_or(submitted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> Value {
        json!({"op":"task.dispatch","key":"r","observeMs":500})
    }
    #[tokio::test]
    async fn no_reply_data_crosses_observers() {
        let events = Receipts::default();
        let mut req = request();
        let mut watch = events.watch(&mut req).unwrap().unwrap();
        assert_eq!(req, json!({"op":"task.dispatch","key":"r"}));
        let mut beat = json!({"committedJobs":[4,"7",9],"items":[]});
        events.publish(&mut beat);
        assert_eq!(beat, json!({"items":[]}));
        assert!(watch.notified(9).await);
        assert!(timeout(Duration::from_millis(5), watch.notified(7))
            .await
            .is_err());
        for i in 0..=EVENTS {
            events.publish(&mut json!({"committedJobs":[i]}))
        }
        assert!(!watch.notified(1).await);
    }
    #[test]
    fn bounded_optional_subscription() {
        let events = Receipts::default();
        for bad in [
            json!(null),
            json!(-1),
            json!(1501),
            json!(0.5),
            json!("500"),
        ] {
            assert!(events
                .watch(&mut json!({"op":"task.dispatch","observeMs":bad}))
                .is_err());
        }
        let held: Vec<_> = (0..LISTENERS)
            .map(|_| events.watch(&mut request()).unwrap().unwrap())
            .collect();
        assert!(events.watch(&mut request()).unwrap().is_none());
        drop(held);
        assert!(events.watch(&mut request()).unwrap().is_some());
        assert!(events
            .watch(&mut json!({"op":"task.dispatch","observeMs":0}))
            .unwrap()
            .is_none());
    }
}

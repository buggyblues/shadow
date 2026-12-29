//! Private data plane. One node WSS carries control traffic, many app
//! requests and interactive byte streams. Routes are resolved server-side
//! for each actor. Dropping an epoch cancels its pending streams.
pub mod sessions;
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tokio::sync::{mpsc, Semaphore};
use tokio_postgres::Client;

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Route {
    node: String,
    epoch: i64,
    unit: i64,
    generation: i64,
    version: i64,
    #[serde(rename = "projectRevision")]
    revision: i64,
}
type Sender = mpsc::Sender<Value>;
struct Registered {
    supports_wake: bool,
    epoch: i64,
    tx: Sender,
    routes: Mutex<HashMap<u64, Sender>>,
    counter: AtomicU64,
}
#[derive(Default, Clone)]
pub struct Hub(Arc<Mutex<HashMap<String, Arc<Registered>>>>);
pub struct Connection {
    hub: Hub,
    node: String,
    registration: Arc<Registered>,
    pub outgoing: mpsc::Receiver<Value>,
}
pub struct Stream {
    id: u64,
    registration: Arc<Registered>,
    pub incoming: mpsc::Receiver<Value>,
    interactive: bool,
}
impl Drop for Connection {
    fn drop(&mut self) {
        let mut map = self.hub.0.lock().unwrap();
        if map
            .get(&self.node)
            .is_some_and(|c| Arc::ptr_eq(c, &self.registration))
        {
            map.remove(&self.node);
        }
        self.registration.routes.lock().unwrap().clear();
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.registration.routes.lock().unwrap().remove(&self.id);
        if self.interactive {
            let _ = self
                .registration
                .tx
                .try_send(json!({"op":"link","id":self.id,"type":"close"}));
        }
    }
}
impl Connection {
    pub fn receive(&self, reply: Value) -> Result<()> {
        let id = reply["id"].as_u64().context("channel id")?;
        let mut map = self.registration.routes.lock().unwrap();
        if let Some(dest) = map.get(&id) {
            let closed = reply["type"] == "close";
            // A stalled consumer cannot pin a heartbeat or allocate unbounded
            // memory. Close its channel and let it reconnect explicitly.
            if dest.try_send(reply).is_err() || closed {
                map.remove(&id);
            }
        }
        Ok(())
    }
}
impl Hub {
    pub(crate) fn wake(&self, name: &str) {
        if let Some(link) = self.0.lock().unwrap().get(name) {
            if link.supports_wake && link.tx.capacity() > 16 {
                let _ = link.tx.try_send(json!({"op":"wake","epoch":link.epoch}));
            }
        }
    }
    pub fn register(&self, name: String, epoch: i64, supports_wake: bool) -> Result<Connection> {
        let (tx, outgoing) = mpsc::channel(96);
        let registration = Arc::new(Registered {
            supports_wake,
            tx,
            epoch,
            routes: Mutex::new(HashMap::new()),
            counter: AtomicU64::new(1),
        });
        let mut map = self.0.lock().unwrap();
        ensure!(
            map.get(&name).is_none_or(|v| v.epoch < epoch),
            "stale registration"
        );
        if let Some(old) = map.insert(name.clone(), registration.clone()) {
            old.routes.lock().unwrap().clear();
        }
        Ok(Connection {
            hub: self.clone(),
            node: name,
            registration,
            outgoing,
        })
    }
    pub fn open(&self, target: &Route, mode: &str, request: Value) -> Result<Stream> {
        let registration = self
            .0
            .lock()
            .unwrap()
            .get(&target.node)
            .filter(|v| v.epoch == target.epoch)
            .cloned()
            .context("offline")?;
        let id = registration.counter.fetch_add(1, Ordering::Relaxed);
        let interactive = mode != "web";
        let (tx, incoming) = mpsc::channel(if interactive { 24 } else { 1 });
        {
            let mut map = registration.routes.lock().unwrap();
            ensure!(map.len() < 96, "saturated");
            map.insert(id, tx);
        }
        let link = Stream {
            id,
            registration,
            incoming,
            interactive,
        };
        link.registration.tx.try_send(json!({"op":"link","id":id,"type":mode,"unit":target.unit,"generation":target.generation,
            "version":target.version,"request":request})).map_err(|_|anyhow!("saturated"))?;
        Ok(link)
    }
}
pub async fn target(db: &Client, hash: &str, kind: &str, name: &str) -> Result<Option<Route>> {
    let raw: Option<Value> = db
        .query_one(
            "select compute.route_target($1,$2,$3)",
            &[&hash, &kind, &name],
        )
        .await?
        .try_get(0)?;
    Ok(raw.map(serde_json::from_value).transpose()?)
}
// Preserve room for commands, independent releases and interactive input.
// A full queue is rejected before dispatch. Lost responses are never
// classified as retryable because an HTTP write might have taken effect.
pub const WEB_ACTIVE: usize = 24;
pub const WEB_TOTAL: usize = 128;
struct Gate {
    total: Semaphore,
    active: Semaphore,
}
impl Default for Gate {
    fn default() -> Self {
        Self {
            total: Semaphore::new(WEB_TOTAL),
            active: Semaphore::new(WEB_ACTIVE),
        }
    }
}

#[derive(Default)]
struct Gates(Mutex<HashMap<i64, std::sync::Weak<Gate>>>);
impl Gates {
    fn for_unit(&self, unit: i64) -> Arc<Gate> {
        let mut m = self.0.lock().unwrap();
        if let Some(gate) = m.get(&unit).and_then(|w| w.upgrade()) {
            return gate;
        }
        m.retain(|_, v| v.strong_count() > 0);
        let g = Arc::new(Gate::default());
        m.insert(unit, Arc::downgrade(&g));
        g
    }
}
pub struct WebPool {
    db: Arc<Client>,
    route: tokio_postgres::Statement,
    valid: tokio_postgres::Statement,
    endpoint: tokio_postgres::Statement,
    gates: Gates,
}
impl WebPool {
    pub async fn connect() -> Result<Self> {
        let db = store::connect_db("nc_controller").await?;
        Ok(Self {
            route: db
                .prepare("select compute.route_target($1,'app',$2)")
                .await?,
            valid: db
                .prepare("select 1 from compute.project_scope($1) where revision=$2")
                .await?,
            endpoint: db
                .prepare("select compute.endpoint_route($1,$2,$3,$4,$5)")
                .await?,
            gates: Gates::default(),
            db,
        })
    }
    async fn endpoint(
        &self,
        hash: &str,
        name: &str,
        edge: (&str, bool),
        check: Option<i64>,
    ) -> Result<Option<Value>> {
        Ok(self
            .db
            .query_one(&self.endpoint, &[&hash, &name, &edge.0, &edge.1, &check])
            .await?
            .try_get(0)?)
    }
    async fn select(
        &self,
        hash: &str,
        name: &str,
        edge: Option<(&str, bool)>,
    ) -> Result<Option<Route>> {
        let raw: Option<Value> = if let Some(edge) = edge {
            self.endpoint(hash, name, edge, None).await?
        } else {
            self.db
                .query_one(&self.route, &[&hash, &name])
                .await?
                .try_get(0)?
        };
        Ok(raw.map(serde_json::from_value).transpose()?)
    }
    pub async fn request(&self, hub: &Hub, hash: &str, q: &Value) -> Result<Value> {
        let db = &self.db;
        let name = q["name"].as_str().unwrap_or_default();
        if !workload::service_name(name) {
            return Ok(json!({"error":"invalid_name"}));
        }
        let mut params =
            json!({"method":"GET","path":"/","data":"","contentType":"application/octet-stream"});
        for key in ["path", "method", "data", "contentType"] {
            if let Some(v) = q.get(key) {
                params[key] = v.clone();
            }
        }
        if !serde_json::from_value::<web_request::WebRequest>(params.clone())
            .is_ok_and(|w| w.validate().is_ok())
        {
            return Ok(json!({"error":"invalid_web_request"}));
        }
        let edge = (q["op"] == "endpoint.fetch").then(|| {
            (
                q["host"].as_str().unwrap_or_default(),
                !matches!(params["method"].as_str(), Some("GET" | "HEAD")),
            )
        });
        let Some(selected) = self.select(hash, name, edge).await? else {
            if let Some(endpoint) = edge {
                return Ok(
                    if self
                        .endpoint(hash, name, endpoint, Some(0))
                        .await?
                        .is_some()
                    {
                        json!({"error":"offline"})
                    } else {
                        json!({"error":"denied"})
                    },
                );
            }
            let allowed = db
                .query_opt("select 1 from compute.project_scope($1)", &[&hash])
                .await?
                .is_some();
            return Ok(if allowed {
                json!({"error":"offline"})
            } else {
                json!({"error":"denied"})
            });
        };
        let gate = self.gates.for_unit(selected.unit);
        let Ok(_pending) = gate.total.try_acquire() else {
            return Ok(overloaded());
        };
        let _active = match gate.active.try_acquire() {
            Ok(active) => active,
            Err(_) => {
                let Ok(Ok(active)) =
                    timeout(Duration::from_millis(650), gate.active.acquire()).await
                else {
                    return Ok(overloaded());
                };
                // A revoke, rollout or a new node epoch can cross a queue wait.
                if self.select(hash, name, edge).await?.as_ref() != Some(&selected) {
                    return Ok(json!({"error":"stale_target"}));
                }
                active
            }
        };
        let mut stream = match hub.open(&selected, "web", params) {
            Ok(stream) => stream,
            Err(_) => return Ok(json!({"error":"overloaded","retryAfterMs":250})),
        };
        let Some(result) = stream.incoming.recv().await else {
            return Ok(json!({"error":"upstream_closed"}));
        };
        if result["type"] == "busy"
            && result["unit"] == selected.unit
            && result["generation"] == selected.generation
        {
            return Ok(overloaded());
        }
        if result["unit"] != selected.unit
            || result["generation"] != selected.generation
            || result["type"] != "reply"
        {
            return Ok(json!({"error":"upstream_closed"}));
        }
        let valid = if let Some(endpoint) = edge {
            self.endpoint(hash, name, endpoint, Some(selected.revision))
                .await?
                == Some(Value::Bool(true))
        } else {
            db.query_opt(&self.valid, &[&hash, &selected.revision])
                .await?
                .is_some()
        };
        if !valid {
            return Ok(json!({"error":"denied"}));
        }
        let Ok(response) =
            serde_json::from_value::<web_request::WebResponse>(result["response"].clone())
        else {
            return Ok(json!({"error":"upstream_unavailable"}));
        };
        ensure!(
            (200..=599).contains(&response.status)
                && response.content_type.len() <= 192
                && response.data.len() <= web_request::MAX_RESPONSE.div_ceil(3) * 4
                && B64.decode(&response.data)?.len() <= web_request::MAX_RESPONSE,
            "bad web response"
        );
        Ok(
            json!({"status":response.status,"contentType":response.content_type,"data":response.data,"version":selected.version}),
        )
    }
}
pub fn overloaded() -> Value {
    json!({"error":"overloaded","retryAfterMs":250})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn wake_is_optional_and_never_displaces_the_reserved_queue() {
        let hub = Hub::default();
        let mut old = hub.register("host".into(), 17, false).unwrap();
        hub.wake("host");
        assert!(old.outgoing.try_recv().is_err());
        let mut live = hub.register("host".into(), 18, true).unwrap();
        hub.wake("elsewhere");
        assert!(live.outgoing.try_recv().is_err());
        for _ in 0..200 {
            hub.wake("host");
        }
        assert!(live.outgoing.capacity() >= 16);
        assert_eq!(
            live.outgoing.recv().await.unwrap(),
            json!({"op":"wake","epoch":18})
        );
        assert!(old.outgoing.try_recv().is_err());
    }

    #[tokio::test]
    async fn web_capacity_is_owned_by_one_release_and_reclaimed() {
        let map = Gates::default();
        {
            let one = map.for_unit(10);
            let mut live = Vec::new();
            for _ in 0..WEB_ACTIVE {
                live.push(one.active.try_acquire().unwrap());
            }
            assert!(map.for_unit(10).active.try_acquire().is_err());
            assert!(map.for_unit(11).active.try_acquire().is_ok());
            let queued = one.total.try_acquire_many(WEB_TOTAL as u32).unwrap();
            assert!(map.for_unit(10).total.try_acquire().is_err());
            drop(queued);
            live.pop();
            assert!(map.for_unit(10).active.try_acquire().is_ok());
        }
        let next = map.for_unit(23);
        assert_eq!(map.0.lock().unwrap().len(), 1);
        assert_eq!(next.active.available_permits(), WEB_ACTIVE);
    }
    #[tokio::test]
    async fn retiring_epoch_cannot_address_new_streams() {
        let route = Route {
            node: "one".into(),
            unit: 4,
            generation: 2,
            epoch: 1,
            version: 3,
            revision: 4,
        };
        let hub = Hub::default();
        let old = hub.register("one".into(), 1, false).unwrap();
        let mut a = hub.open(&route, "web", Value::Null).unwrap();
        let new = hub.register("one".into(), 2, false).unwrap();
        assert!(a.incoming.recv().await.is_none());
        assert!(hub.open(&route, "web", Value::Null).is_err());
        let r = Route { epoch: 2, ..route };
        let mut b = hub.open(&r, "web", Value::Null).unwrap();
        old.receive(json!({"id":1,"type":"reply","response":"old"}))
            .unwrap();
        drop(old);
        new.receive(json!({"id":1,"type":"reply","response":"current"}))
            .unwrap();
        assert_eq!(b.incoming.recv().await.unwrap()["response"], "current");
        assert!(hub.open(&r, "web", Value::Null).is_ok());
    }
}

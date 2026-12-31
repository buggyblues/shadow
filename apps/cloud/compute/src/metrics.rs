//! Bounded, process-local counters. No operation payloads, names or tokens.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use tokio::sync::Semaphore;

pub const CLIENT_CONNECTIONS: usize = 480;
pub const NODE_CONNECTIONS: usize = 16;
pub const REQUESTS: usize = 256;
pub const APP_REQUESTS: usize = 192;

pub struct Pressure {
    pub clients: Arc<Semaphore>,
    pub nodes: Arc<Semaphore>,
    pub limit: Semaphore,
    pub apps: Semaphore,
    app_outcomes: [AtomicU64; 4],
    since: Instant,
    dropped: [AtomicU64; 2],
    outcomes: [AtomicU64; 5],
}
impl Default for Pressure {
    fn default() -> Self {
        Self {
            clients: Arc::new(Semaphore::new(CLIENT_CONNECTIONS)),
            nodes: Arc::new(Semaphore::new(NODE_CONNECTIONS)),
            limit: Semaphore::new(REQUESTS),
            apps: Semaphore::new(APP_REQUESTS),
            app_outcomes: Default::default(),
            since: Instant::now(),
            dropped: Default::default(),
            outcomes: Default::default(),
        }
    }
}
impl Pressure {
    pub fn drop_connection(&self, node: bool) {
        self.dropped[usize::from(node)].fetch_add(1, Relaxed);
    }
    pub fn observe_web(&self, reply: &Value) {
        let outcome = match reply["error"].as_str() {
            None => 0,
            Some("overloaded") => 1,
            Some("upstream_closed" | "upstream_unavailable") => 2,
            Some(_) => 3,
        };
        self.app_outcomes[outcome].fetch_add(1, Relaxed);
    }
    pub fn observe(&self, reply: &Value) {
        let index = match reply.get("error").and_then(Value::as_str) {
            None if reply["replayed"] == true => 1,
            None => 0,
            Some("unavailable") => 4,
            Some(_) if reply["retryAfterMs"].as_u64().unwrap_or(0) > 0 => 2,
            Some(_) => 3,
        };
        self.outcomes[index].fetch_add(1, Relaxed);
    }
    pub fn snapshot(&self, isolated: bool) -> Value {
        let [responses, throttled, uncertain, declined] =
            self.app_outcomes.each_ref().map(|v| v.load(Relaxed));
        let [accepted, replays, backpressure, rejected, unavailable] =
            self.outcomes.each_ref().map(|n| n.load(Relaxed));
        json!({"uptimeSeconds":self.since.elapsed().as_secs(),"dedicatedNodeChannel":isolated,
            "clients":CLIENT_CONNECTIONS-self.clients.available_permits(),"clientLimit":CLIENT_CONNECTIONS,
            "nodeConnections":NODE_CONNECTIONS-self.nodes.available_permits(),"nodeLimit":if isolated {NODE_CONNECTIONS}else{0},
            "droppedClients":self.dropped[0].load(Relaxed),"droppedNodes":self.dropped[1].load(Relaxed),
            "inflight":REQUESTS-self.limit.available_permits(),"requestLimit":REQUESTS,
            "appResponses":responses,"appThrottled":throttled,"appUncertain":uncertain,"appDeclined":declined,
            "appInflight":APP_REQUESTS-self.apps.available_permits(),"appLimit":APP_REQUESTS,
            "accepted":accepted,"replays":replays,"backpressure":backpressure,"rejected":rejected,"unavailable":unavailable})
    }
}
/// Plain numeric series for a textfile collector. Deliberately omit unbounded labels.
pub fn exposition(data: &Value) -> Result<String> {
    use std::fmt::Write;
    let mut result = String::new();
    for (section, spec) in [
        (
            data,
            &[
                ("queued", "queued_jobs"),
                ("queue_cap", "queue_limit"),
                ("running", "running_jobs"),
                ("ready", "ready_computers"),
                ("pending", "pending_computers"),
                ("pendingRemoval", "removing_computers"),
                ("oldestQueuedMs", "oldest_queued_milliseconds"),
                ("controllerTerm", "controller_term"),
                ("schedulerTerm", "scheduler_term"),
                ("schedulerOnline", "scheduler_online"),
                ("paused", "scheduler_paused"),
                ("nodes", "online_nodes"),
                ("reservedQueue", "reserved_queue_positions"),
                ("unusedReservedQueue", "unused_reserved_queue_positions"),
            ][..],
        ),
        (
            &data["pressure"],
            &[
                ("uptimeSeconds", "controller_uptime_seconds"),
                ("clients", "client_connections"),
                ("clientLimit", "client_connection_limit"),
                ("nodeConnections", "node_connections"),
                ("nodeLimit", "node_connection_limit"),
                ("inflight", "inflight_requests"),
                ("requestLimit", "request_limit"),
                ("dedicatedNodeChannel", "dedicated_node_channel"),
                ("droppedClients", "client_connections_dropped_total"),
                ("droppedNodes", "node_connections_dropped_total"),
                ("appResponses", "app_responses_total"),
                ("appThrottled", "app_throttled_total"),
                ("appUncertain", "app_uncertain_total"),
                ("appDeclined", "app_declined_total"),
                ("appInflight", "app_inflight"),
                ("appLimit", "app_limit"),
                ("accepted", "tasks_accepted_total"),
                ("replays", "task_replays_total"),
                ("backpressure", "tasks_throttled_total"),
                ("rejected", "tasks_rejected_total"),
                ("unavailable", "tasks_unavailable_total"),
            ][..],
        ),
    ] {
        for &(field, label) in spec {
            let n = section[field]
                .as_u64()
                .or_else(|| section[field].as_bool().map(u64::from))
                .context("missing metric")?;
            let kind = if label.ends_with("_total") {
                "counter"
            } else {
                "gauge"
            };
            writeln!(
                &mut result,
                "# TYPE ninoid_compute_{label} {kind}\nninoid_compute_{label} {n}"
            )?;
        }
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counters_do_not_mix_replays_or_unknown_outcomes() {
        let p = Pressure::default();
        for row in [
            json!({"state":"queued"}),
            json!({"replayed":true}),
            json!({"error":"denied"}),
            json!({"error":"tenant_full","retryAfterMs":500}),
            json!({"error":"unavailable","retryAfterMs":500}),
        ] {
            p.observe(&row);
        }
        p.observe_web(&json!({"status":404}));
        p.observe_web(&json!({"error":"overloaded"}));
        p.observe_web(&json!({"error":"upstream_closed"}));
        p.observe_web(&json!({"error":"denied"}));
        let v = p.snapshot(true);
        for k in [
            "appResponses",
            "appThrottled",
            "appUncertain",
            "appDeclined",
        ] {
            assert_eq!(v[k], 1);
        }
        assert_eq!(v["appLimit"], 192);
        for k in [
            "accepted",
            "replays",
            "backpressure",
            "rejected",
            "unavailable",
        ] {
            assert_eq!(v[k], 1);
        }
        assert_eq!(v["clientLimit"], 480);
        assert_eq!(v["clients"], 0);
        assert!(exposition(&json!({})).is_err());
    }
}

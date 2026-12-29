//! Post-commit hints, never a task transport. Only a node name or an empty
//! string is sent. Notifications use separate statements *after* commit so a
//! lost event or an unavailable notification queue cannot roll back a write.
use super::*;
use std::sync::OnceLock;
use tokio::sync::Notify;
use tokio_postgres::AsyncMessage;

static SCHEDULE: Notify = Notify::const_new();
static WORK: Notify = Notify::const_new();
static GATEWAY: OnceLock<gateway::Hub> = OnceLock::new();

pub(super) fn message(msg: AsyncMessage) {
    if let AsyncMessage::Notification(n) = msg {
        match n.channel() {
            "ninoid_jobs" if n.payload().is_empty() => SCHEDULE.notify_one(),
            "ninoid_assign" if identifier(n.payload()) => {
                if let Some(hub) = GATEWAY.get() {
                    hub.wake(n.payload());
                }
            }
            _ => {}
        }
    }
}

pub(super) async fn scheduled() {
    SCHEDULE.notified().await
}

pub(crate) fn queued() {
    WORK.notify_one()
}

pub(crate) async fn subscribe(db: Arc<Client>, hub: gateway::Hub) -> Result<()> {
    GATEWAY
        .set(hub)
        .map_err(|_| anyhow!("duplicate node gateway"))?;
    db.batch_execute("LISTEN ninoid_assign").await?;
    tokio::spawn(async move {
        loop {
            WORK.notified().await;
            // A burst of concurrent requests needs one scheduling snapshot.
            if db.batch_execute("NOTIFY ninoid_jobs").await.is_err() {
                sleep(Duration::from_millis(50)).await;
            }
        }
    });
    Ok(())
}

pub(super) async fn assigned(db: &Client, nodes: &[String]) {
    if !nodes.is_empty() {
        let _ = db
            .query(
                "select pg_notify('ninoid_assign',target) from unnest($1::text[]) as target",
                &[&nodes],
            )
            .await;
    }
}

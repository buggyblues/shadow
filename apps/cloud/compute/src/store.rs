//! Dedicated local PostgreSQL database. Services use restricted login roles.
use crate::*;
use tokio_postgres::{Client, NoTls};

mod managed;
pub use managed::probe as database_probe;
pub(crate) mod leader;
pub(crate) mod pulse;

pub async fn connect_db(role: &str) -> Result<Arc<Client>> {
    let db = managed::connect(role).await?;
    leader::bind(role, &db).await?;
    Ok(db)
}

pub async fn migrate() -> Result<()> {
    let _lock = service_lock("migrate")?;
    let mut db = Arc::try_unwrap(connect_db("postgres").await?).expect("new database connection");
    let tx = db.transaction().await?;
    tx.batch_execute("select pg_advisory_xact_lock(20261226,1);")
        .await?;
    for role in ["nc_controller", "nc_scheduler"] {
        let password = read(&format!("{role}.password"))?;
        ensure!(
            password.len() == 64 && password.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid service password file"
        );
        if tx
            .query_opt("select 1 from pg_roles where rolname=$1", &[&role])
            .await?
            .is_none()
        {
            tx.batch_execute(&format!("CREATE ROLE {role} LOGIN PASSWORD '{password}'"))
                .await?;
        }
    }
    for sql in [
        include_str!("../sql/schema.sql"),
        include_str!("../sql/service.sql"),
        include_str!("../sql/endpoint.sql"),
        include_str!("../sql/access.sql"),
        include_str!("../sql/assets.sql"),
        include_str!("../sql/drive.sql"),
        include_str!("../sql/artifacts.sql"),
        include_str!("../sql/usage.sql"),
        include_str!("../sql/budget.sql"),
        include_str!("../sql/admin.sql"),
        include_str!("../sql/policy.sql"),
        include_str!("../sql/bindings.sql"),
        include_str!("../sql/client.sql"),
        include_str!("../sql/provision.sql"),
        include_str!("../sql/scheduler.sql"),
        include_str!("../sql/hosting.sql"),
        include_str!("../sql/endpoint_route.sql"),
        include_str!("../sql/node.sql"),
    ] {
        tx.batch_execute(sql).await?;
    }
    let name = read("cluster")?;
    ensure!(identifier(&name), "invalid cluster name");
    let admin = digest(read("admin.token")?);
    tx.execute("insert into compute.cluster(name,admin_hash) values($1,$2) on conflict(singleton) do nothing",&[&name,&admin]).await?;
    ensure!(
        tx.query_opt(
            "select 1 from compute.cluster where name=$1 and admin_hash=$2 and version=1",
            &[&name, &admin]
        )
        .await?
        .is_some(),
        "cluster, owner or schema version mismatch"
    );
    tx.execute("update compute.cluster set tick=null,tick_term=null", &[])
        .await?;
    tx.commit().await?;
    Ok(())
}
pub async fn scheduler() -> Result<()> {
    let _lock = supervisor::role_lock("scheduler")?;
    leader::elect("nc_scheduler").await?;
    let mut conn =
        Arc::try_unwrap(connect_db("nc_scheduler").await?).expect("scheduler connection");
    conn.batch_execute("LISTEN ninoid_jobs").await?;
    let snapshot = conn.prepare("select compute.scheduling_snapshot()").await?;
    let apply = conn.prepare("select compute.apply_plan($1)").await?;
    let mut fallback = 45_u64;
    loop {
        let tx = conn.transaction().await?;
        let raw: Option<Value> = tx.query_one(&snapshot, &[]).await?.try_get(0)?;
        hosting::reconcile(&tx).await?;
        let idle = raw.is_none();
        let mut count = 0i32;
        let mut targets = Vec::new();
        if let Some(raw) = raw {
            let state = serde_json::from_value::<scheduler::Snapshot>(raw)?;
            let plan = state.plan();
            if !plan.is_empty() {
                targets = plan.targets();
                let encoded = serde_json::to_value(&plan)?;
                count = tx.query_one(&apply, &[&encoded]).await?.try_get(0)?;
                ensure!(
                    count >= 0 && count as usize <= plan.len(),
                    "invalid scheduler receipt"
                );
            }
        }
        tx.commit().await?;
        if count > 0 {
            pulse::assigned(&conn, &targets).await;
        }
        // Avoid a constant high transaction rate on idle clusters. A lost
        // notification caps the idle sleep between transactions at 240 ms.
        fallback = if count > 0 {
            10
        } else if idle {
            (fallback * 2).clamp(45, 240)
        } else {
            45
        };
        tokio::select! {
            _=pulse::scheduled()=>{fallback=45},
            _=sleep(Duration::from_millis(fallback))=>{}
        }
    }
}

//! A candidate can only enter the service after a committed DB-issued term.
//! A dedicated connection holds the process identity. Other connections bind
//! the exact same term or fail. No work is accepted on a standby.
use super::*;
use std::sync::{Mutex, OnceLock};

struct Term {
    role: &'static str,
    number: i64,
    confirmed: Mutex<Instant>,
}
static CURRENT: OnceLock<Term> = OnceLock::new();
const MAX_AGE: Duration = Duration::from_secs(3);
const RPC: Duration = Duration::from_millis(1500);

fn lease(role: &str) -> Result<&'static Term> {
    let leader = CURRENT.get().context("no service term")?;
    ensure!(
        role == leader.role && leader.confirmed.lock().unwrap().elapsed() < MAX_AGE,
        "inactive compute service"
    );
    Ok(leader)
}

pub(crate) fn controller() -> Result<i64> {
    Ok(lease("nc_controller")?.number)
}

pub(super) async fn bind(role: &str, db: &Client) -> Result<()> {
    if role == "postgres" {
        return Ok(());
    }
    let term = lease(role)?.number;
    db.query_one(
        "select set_config('ninoid.service_term',$1,false)",
        &[&term.to_string()],
    )
    .await?;
    db.query_one("select compute.require_service($1)", &[&role])
        .await?;
    Ok(())
}

pub(crate) async fn elect(role: &'static str) -> Result<i64> {
    ensure!(
        matches!(role, "nc_controller" | "nc_scheduler"),
        "unexpected service"
    );
    let owner = managed::connect(role).await?;
    owner.batch_execute("SET lock_timeout='2200ms'").await?;
    let label = format!("ninoid-leader-{}", std::process::id());
    owner
        .query_one("select set_config('application_name',$1,false)", &[&label])
        .await?;
    let (number, since) = loop {
        let began = Instant::now();
        let won: Option<i64> = timeout(
            Duration::from_secs(4),
            owner.query_one("select compute.claim_service()", &[]),
        )
        .await??
        .try_get(0)?;
        if let Some(id) = won {
            ensure!(
                id > 0 && began.elapsed() < MAX_AGE,
                "term was not confirmed promptly"
            );
            break (id, began);
        }
        sleep(Duration::from_millis(200)).await;
    };
    CURRENT
        .set(Term {
            role,
            number,
            confirmed: Mutex::new(since),
        })
        .map_err(|_| anyhow!("already elected"))?;
    let announcement = format!("active {role} term={number} pid={}\n", std::process::id());
    let _ = std::io::Write::write_all(&mut std::io::stderr(), announcement.as_bytes());
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_millis(650)).await;
            let Ok(active) = lease(role) else { break };
            let began = Instant::now();
            let refreshed = timeout(
                RPC,
                owner.query_one("select compute.renew_service($1)", &[&number]),
            )
            .await;
            if !matches!(refreshed,Ok(Ok(r)) if r.try_get::<_,bool>(0).unwrap_or(false))
                || lease(role).is_err()
            {
                break;
            }
            *active.confirmed.lock().unwrap() = began;
        }
        // Do not reconnect a service with an old term, even when its process
        // resumes late with a live socket. A new process must contest again.
        eprintln!("lost {role} term={number}");
        std::process::exit(2);
    });
    Ok(number)
}

//! Single-host convenience supervisor. For production use separate service
//! accounts and an external supervisor with the same three subcommands.
use super::*;
mod relay;
const SLOT: &str = "NINOID_SUPERVISED_CANDIDATE";
pub(super) fn paired() -> bool {
    env::var_os(SLOT).is_some()
}
pub(super) fn role_lock(role: &str) -> Result<fs::File> {
    match env::var(SLOT).as_deref() {
        Err(env::VarError::NotPresent) | Ok("a") => service_lock(role),
        Ok("b") => service_lock(&format!("{role}-standby")),
        _ => Err(anyhow!("invalid candidate slot")),
    }
}
use std::{
    collections::VecDeque,
    process::{Child, Command, Stdio},
};
use tokio::signal::unix::{signal, SignalKind};

struct Daemon {
    role: &'static str,
    child: Child,
    slot: Option<&'static str>,
}
impl Daemon {
    fn launch(
        role: &'static str,
        slot: Option<&'static str>,
        routes: Option<&relay::Routes>,
    ) -> Result<Self> {
        let mut cmd = Command::new(env::current_exe()?);
        cmd.args(["--home", ".", "service", role])
            .stdin(Stdio::null())
            .env_remove(SLOT);
        if let Some(name) = slot {
            cmd.env(SLOT, name);
        }
        if routes.is_some() && role == "controller" {
            cmd.stdout(Stdio::piped());
        }
        let mut daemon = Self {
            role,
            slot,
            child: cmd.spawn()?,
        };
        eprintln!("started {role} pid={}", daemon.child.id());
        if let Some(pipe) = daemon.child.stdout.take() {
            routes.context("missing local ingress")?.candidate(pipe)?;
        }
        Ok(daemon)
    }
}
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
pub async fn run(standby: bool) -> Result<()> {
    let lock = fs::File::create("supervisor.lock")?;
    lock.try_lock()
        .context("another supervisor owns this cluster")?;
    let mut stop = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let routes = if standby {
        Some(relay::Routes::start().await?)
    } else {
        None
    };
    let mut children = vec![];
    for role in ["controller", "scheduler"] {
        children.push(Daemon::launch(
            role,
            standby.then_some("a"),
            routes.as_ref(),
        )?);
        if standby {
            children.push(Daemon::launch(role, Some("b"), routes.as_ref())?);
        }
    }
    if std::path::Path::new("node.json").is_file() {
        children.push(Daemon::launch("node", None, None)?);
    } else {
        eprintln!("controller-only home; no node.json");
    }
    let mut attempts = VecDeque::<Instant>::new();
    loop {
        tokio::select! {
           _=stop.recv()=>break,
           _=interrupt.recv()=>break,
           _=sleep(Duration::from_millis(250))=>{}
        }
        for d in &mut children {
            if let Some(exit) = d.child.try_wait()? {
                eprintln!("{} exited {exit}", d.role);
                attempts.retain(|t| t.elapsed() < Duration::from_secs(60));
                ensure!(attempts.len() < 12, "too many restarts in 60 seconds");
                attempts.push_back(Instant::now());
                sleep(Duration::from_millis(
                    250 * (1 + attempts.len().min(6)) as u64,
                ))
                .await;
                *d = Daemon::launch(d.role, d.slot, routes.as_ref())?;
            }
        }
    }
    eprintln!("stopping compute processes; drain running computers first for a clean shutdown");
    Ok(())
}

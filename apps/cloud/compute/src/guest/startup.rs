//! User-controlled service for a trusted, local development home. The only
//! installer is a program run by the user in their own Linux session. No
//! commands, host paths or secrets travel through the node protocol.
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{Read, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

const HOME: &str = "/workspace";
const SLOT: &str = "/workspace/.ninoid-service";
const LIMIT: usize = 32768;
const WINDOW: Duration = Duration::from_secs(60);
const MAX_ATTEMPTS: usize = 4;

pub(super) fn read(path: &Path, installed: bool) -> Result<Vec<u8>> {
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = file.metadata()?;
    ensure!(
        m.is_file()
            && m.nlink() == 1
            && m.len() <= LIMIT as u64
            && (!installed || (m.uid() == 1000 && m.mode() & 0o7777 == 0o600)),
        "invalid_service_file"
    );
    let mut body = Vec::new();
    (&mut file).take(LIMIT as u64 + 1).read_to_end(&mut body)?;
    ensure!(
        !body.is_empty()
            && body.len() <= LIMIT
            && !body.contains(&0)
            && body.len() == m.len() as usize,
        "invalid_service_script"
    );
    std::str::from_utf8(&body)?;
    Ok(body)
}

fn install(root: &Path, body: &[u8]) -> Result<()> {
    replace(root, ".ninoid-service", body)
}
pub(super) fn replace(root: &Path, slot: &str, body: &[u8]) -> Result<()> {
    let staged = root.join(format!(".ninoid-new-{}", ninoid_cloud::random_token()));
    let mut f = File::options()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(&staged)?;
    let result = (|| {
        f.write_all(body)?;
        f.sync_all()?;
        fs::rename(&staged, root.join(slot))?;
        File::open(root)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(staged);
    }
    result
}

pub fn cli(args: &[String]) -> Result<()> {
    ensure!(
        crate::workspace::local_home(),
        "Requires a dedicated Linux development disk"
    );
    match args {
        [op, source] if op == "install" => {
            let body = read(Path::new(source), false)?;
            install(Path::new(HOME), &body)?;
            println!("Installed. The computer will supervise this foreground Bash script until disabled.");
        }
        [op] if op == "disable" => {
            match fs::remove_file(SLOT) {
                Ok(()) => File::open(HOME)?.sync_all()?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            println!("Disabled.");
        }
        [op] if op == "show" => {
            let script = read(Path::new(SLOT), true)?;
            println!("Installed script SHA-256 {}", ninoid_cloud::digest(script));
        }
        _ => bail!("Usage: ninoid-service install SCRIPT | disable | show"),
    }
    Ok(())
}

#[derive(Default)]
struct Attempts(VecDeque<Instant>);
impl Attempts {
    fn next(&mut self, now: Instant) -> Option<Duration> {
        while self
            .0
            .front()
            .is_some_and(|t| now.duration_since(*t) >= WINDOW)
        {
            self.0.pop_front();
        }
        if self.0.len() >= MAX_ATTEMPTS {
            return None;
        }
        let backoff = if self.0.is_empty() {
            Duration::ZERO
        } else {
            Duration::from_millis(500 << (self.0.len() - 1))
        };
        self.0.push_back(now);
        Some(backoff)
    }
}

static STATUS: OnceLock<Mutex<Value>> = OnceLock::new();
pub fn status() -> Value {
    STATUS
        .get()
        .and_then(|s| s.lock().ok().map(|x| x.clone()))
        .unwrap_or(Value::Null)
}
fn notify(state: &str, starts: u32, exit: Option<i32>) {
    if let Some(s) = STATUS.get() {
        if let Ok(mut v) = s.lock() {
            *v = json!({"state":state,"starts":starts,"exit":exit});
        }
    }
}

fn launch(script: Vec<u8>) -> Result<Child> {
    spawn(command(), script)
}
pub(super) fn command() -> Command {
    let mut cmd = Command::new("/bin/bash");
    cmd.args(["--noprofile", "--norc", "-es"])
        .env_clear()
        .env("LANG", "C.UTF-8")
        .env("HOME", HOME)
        .env("PATH", "/workspace/.local/bin:/usr/local/bin:/usr/bin:/bin")
        .current_dir(HOME)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}
pub(super) fn spawn(mut cmd: Command, script: Vec<u8>) -> Result<Child> {
    let mut child = cmd.spawn()?;
    let mut sink = child.stdin.take().context("service_stdin")?;
    thread::spawn(move || {
        let _ = sink.write_all(&script);
    });
    Ok(child)
}

pub(super) fn stop_group(id: u32) {
    // This code runs only in the isolated PID-1 guest. The child was started
    // in its own process group. Never address another group or PID namespace.
    if std::process::id() != 1 || id < 2 || id > i32::MAX as u32 {
        return;
    }
    let group = -(id as i32);
    // SAFETY: a pid_t created from a checked child ID, no borrowed memory.
    unsafe {
        libc::kill(group, libc::SIGKILL);
    }
    for _ in 0..140 {
        // Reap only this group's orphans. PID 1 also owns unrelated utilities.
        // SAFETY: waitpid permits a null status pointer.
        if unsafe { libc::waitpid(group, std::ptr::null_mut(), libc::WNOHANG) } <= 0 {
            break;
        }
    }
}

pub fn supervise() {
    if std::process::id() != 1 || !crate::workspace::local_home() {
        return;
    }
    if STATUS
        .set(Mutex::new(
            json!({"state":"disabled","starts":0,"exit":null}),
        ))
        .is_err()
    {
        return;
    }
    thread::spawn(move || {
        let mut previous = None;
        let mut running: Option<Child> = None;
        let mut attempts = Attempts::default();
        let mut starts = 0u32;
        let mut exit = None;
        let mut retry_at: Option<Instant> = None;
        loop {
            let configured = match read(Path::new(SLOT), true) {
                Ok(bytes) => Some(bytes),
                Err(error)
                    if error
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
                {
                    None
                }
                Err(_) => Some(vec![]),
            };
            let now = Instant::now();
            let mut schedule = false;
            if previous != configured {
                if let Some(mut child) = running.take() {
                    stop_group(child.id());
                    let _ = child.wait();
                }
                previous = configured;
                attempts = Attempts::default();
                retry_at = None;
                exit = None;
                starts = 0;
                match &previous {
                    None => notify("disabled", 0, None),
                    Some(body) if body.is_empty() => notify("invalid", 0, None),
                    Some(_) => schedule = true,
                }
            }
            if let Some(mut child) = running.take() {
                match child.try_wait() {
                    Ok(None) => running = Some(child),
                    result => {
                        stop_group(child.id());
                        exit = result.ok().flatten().and_then(|status| status.code());
                        schedule = true;
                    }
                }
            }
            if schedule {
                retry_at = attempts.next(now).map(|delay| now + delay);
                notify(
                    match retry_at {
                        None => "failed",
                        Some(t) if t > now => "backoff",
                        _ => "starting",
                    },
                    starts,
                    exit,
                );
            }
            if retry_at.is_some_and(|t| t <= now) {
                if let Some(script) = &previous {
                    starts = starts.saturating_add(1);
                    running = launch(script.clone()).ok();
                    notify(
                        if running.is_some() {
                            "running"
                        } else {
                            "failed"
                        },
                        starts,
                        exit,
                    );
                }
                retry_at = None;
            }
            thread::sleep(Duration::from_millis(250));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finite_crash_budget_and_recovery() {
        let t = Instant::now();
        let mut a = Attempts::default();
        for n in [0, 500, 1000, 2000] {
            assert_eq!(a.next(t), Some(Duration::from_millis(n)));
        }
        assert!(a.next(t + Duration::from_secs(59)).is_none());
        assert_eq!(a.next(t + WINDOW), Some(Duration::ZERO));
    }
    #[test]
    fn installation_is_atomic_and_bounded() {
        let d = std::env::temp_dir().join(format!("ninoid-svc-{}", ninoid_cloud::random_token()));
        fs::create_dir(&d).unwrap();
        let path = d.join(".ninoid-service");
        install(&d, b"exec sleep 1").unwrap();
        assert_eq!(read(&path, false).unwrap(), b"exec sleep 1");
        install(&d, b"exec sleep 2").unwrap();
        assert_eq!(read(&path, false).unwrap(), b"exec sleep 2");
        for bad in [vec![], vec![0], vec![b'a'; LIMIT + 1]] {
            fs::write(&path, bad).unwrap();
            assert!(read(&path, false).is_err());
        }
        let link = d.join("alias");
        std::os::unix::fs::symlink(".ninoid-service", &link).unwrap();
        assert!(read(&link, false).is_err());
        fs::remove_dir_all(d).unwrap();
    }
}

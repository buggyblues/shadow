//! Foreground jobs on an explicitly mounted, private development home.
//! Persist the cursor and run ID before spawning a user process. Recovery
//! never retries an ambiguous run. A later due time remains independent.
use crate::startup;
use anyhow::{bail, ensure, Context, Result};
use ninoid_cloud::{digest, identifier, random_token};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    process::Child,
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const HOME: &str = "/workspace";
const STORE: &str = ".ninoid-schedules.json";
const MAX_RECORD: usize = 4 * 1024 * 1024;
const MAX_PLANS: usize = 8;
const HISTORY: usize = 8;
const MAX_OUTPUT: usize = 2048;
const MAX_INTERVAL: u64 = 30 * 86400;
const USAGE:&str="Usage: ninoid-schedule install NAME (--every 15m | --daily 09:30) SCRIPT [--timeout 5m] | list | run NAME | history NAME | disable NAME | enable NAME | remove NAME. Daily times use UTC.";

fn clock() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum State {
    Running,
    Cancelling,
    Succeeded,
    Failed,
    TimedOut,
    Interrupted,
    Cancelled,
}
impl State {
    fn live(self) -> bool {
        matches!(self, Self::Running | Self::Cancelling)
    }
    fn failed(self) -> bool {
        matches!(self, Self::Failed | Self::TimedOut | Self::Interrupted)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Run {
    id: String,
    slot: u64,
    started: u64,
    manual: bool,
    skipped: u64,
    status: State,
    exit: Option<i32>,
    duration_ms: Option<u64>,
    output: String,
    truncated: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Plan {
    id: String,
    enabled: bool,
    script: String,
    seconds: u64,
    daily: Option<u64>,
    timeout: u64,
    next: u64,
    manual: Option<u64>,
    history: Vec<Run>,
}
type Plans = BTreeMap<String, Plan>;

fn parse_duration(value: &str) -> Result<u64> {
    let n = value
        .strip_suffix(['s', 'm', 'h', 'd'])
        .context("expected 10s, 15m, 1h or 1d")?;
    ensure!(n.bytes().all(|b| b.is_ascii_digit()), "invalid duration");
    let unit = match value.as_bytes().last() {
        Some(b'm') => 60,
        Some(b'h') => 3600,
        Some(b'd') => 86400,
        _ => 1,
    };
    n.parse::<u64>()?
        .checked_mul(unit)
        .context("duration overflow")
}
fn parse_daily(text: &str) -> Result<u64> {
    let (hour, min) = text.split_once(':').context("expected HH:MM UTC")?;
    ensure!(
        hour.len() == 2
            && min.len() == 2
            && hour.bytes().chain(min.bytes()).all(|b| b.is_ascii_digit()),
        "expected HH:MM UTC"
    );
    let (h, m) = (hour.parse::<u64>()?, min.parse::<u64>()?);
    ensure!(h < 24 && m < 60, "expected HH:MM UTC");
    Ok(h * 3600 + m * 60)
}
fn valid_name(name: &str) -> bool {
    identifier(name) && name.len() <= 40
}
impl Plan {
    fn validate(&self) -> Result<()> {
        ensure!(
            self.id.len() == 64 && self.id.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid schedule identity"
        );
        ensure!(
            (5..=MAX_INTERVAL).contains(&self.seconds) && (1..=3600).contains(&self.timeout),
            "interval must be 5s..30d, timeout 1s..1h"
        );
        ensure!(
            self.daily
                .is_none_or(|d| d < 86400 && self.seconds == 86400),
            "invalid daily interval"
        );
        ensure!(
            !self.script.is_empty() && self.script.len() <= 32768 && !self.script.contains('\0'),
            "invalid script"
        );
        ensure!(
            self.history.len() <= HISTORY && self.history.iter().skip(1).all(|r| !r.status.live()),
            "invalid history"
        );
        Ok(())
    }
    fn schedule(&mut self, now: u64) {
        self.next = if let Some(offset) = self.daily {
            let t = now / 86400 * 86400 + offset;
            if t > now {
                t
            } else {
                t + 86400
            }
        } else {
            now + self.seconds
        };
    }
    fn live(&self) -> bool {
        self.history.first().is_some_and(|r| r.status.live())
    }
    fn due(&self) -> Option<u64> {
        (self.enabled && !self.live()).then(|| self.manual.unwrap_or(self.next))
    }
    fn claim(&mut self, now: u64) -> Result<Run> {
        ensure!(self.due().is_some_and(|t| t <= now), "not due");
        let (slot, skipped, manual, id) = if let Some(t) = self.manual.take() {
            (t, 0, true, random_token())
        } else {
            let missed = (now - self.next) / self.seconds;
            let slot = self.next + missed * self.seconds;
            self.next = slot + self.seconds;
            (slot, missed, false, digest(format!("{}-{slot}", self.id)))
        };
        let run = Run {
            id,
            slot,
            manual,
            skipped,
            started: now,
            status: State::Running,
            exit: None,
            duration_ms: None,
            output: String::new(),
            truncated: false,
        };
        self.history.insert(0, run.clone());
        self.history.truncate(HISTORY);
        Ok(run)
    }
    fn summary(&self, name: &str) -> Value {
        json!({"name":name,"enabled":self.enabled,"everySeconds":self.seconds,
            "dailyUtc":self.daily.map(|d|format!("{:02}:{:02}",d/3600,d/60%60)),
            "next":self.enabled.then_some(self.next),"manualPending":self.manual.is_some(),
            "timeoutSeconds":self.timeout,"sha256":digest(&self.script),
            "last":self.history.first().map(|r|json!({"id":r.id,"started":r.started,"status":r.status,"exit":r.exit}))})
    }
}

fn read(root: &Path) -> Result<Plans> {
    let file = match File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(STORE))
    {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Plans::new()),
        Err(e) => return Err(e.into()),
    };
    let m = file.metadata()?;
    ensure!(
        m.is_file()
            && m.uid() == fs::metadata(root)?.uid()
            && m.mode() & 0o7777 == 0o600
            && m.nlink() == 1
            && m.len() <= MAX_RECORD as u64,
        "invalid schedule storage"
    );
    let mut raw = Vec::new();
    file.take(MAX_RECORD as u64 + 1).read_to_end(&mut raw)?;
    ensure!(raw.len() as u64 == m.len(), "short schedule storage");
    let plans: Plans = serde_json::from_slice(&raw)?;
    ensure!(
        plans.len() <= MAX_PLANS && plans.keys().all(|name| valid_name(name)),
        "invalid plan count or name"
    );
    for p in plans.values() {
        p.validate()?;
    }
    Ok(plans)
}
fn save(root: &Path, plans: &Plans) -> Result<()> {
    let data = serde_json::to_vec(plans)?;
    ensure!(data.len() <= MAX_RECORD, "schedule storage full");
    startup::replace(root, STORE, &data)
}
fn lock(root: &Path) -> Result<File> {
    // The directory inode survives replacement of the JSON file.
    let dir = File::open(root)?;
    let start = Instant::now();
    loop {
        match dir.try_lock() {
            Ok(()) => return Ok(dir),
            Err(fs::TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(1) => {
                thread::sleep(Duration::from_millis(10))
            }
            Err(e) => return Err(e.into()),
        }
    }
}
fn command(root: &Path, args: &[String], now: u64) -> Result<Value> {
    let _guard = lock(root)?;
    let mut plans = read(root)?;
    let (op, rest) = args.split_first().context(USAGE)?;
    if op == "list" && rest.is_empty() {
        return Ok(json!(plans
            .iter()
            .map(|(name, p)| p.summary(name))
            .collect::<Vec<_>>()));
    }
    let (name, args) = rest.split_first().context(USAGE)?;
    ensure!(valid_name(name), "invalid plan name");
    let output = if op == "install" {
        let [mode, value, file, more @ ..] = args else {
            bail!(USAGE)
        };
        let timeout = match more {
            [] => 300,
            [flag, val] if flag == "--timeout" => parse_duration(val)?,
            _ => bail!(USAGE),
        };
        ensure!(
            !plans.contains_key(name),
            "disable and remove the old schedule before replacing it"
        );
        ensure!(plans.len() < MAX_PLANS, "eight schedules per computer");
        let (seconds, daily) = match mode.as_str() {
            "--every" => (parse_duration(value)?, None),
            "--daily" => (86400, Some(parse_daily(value)?)),
            _ => bail!(USAGE),
        };
        let script = String::from_utf8(startup::read(Path::new(file), false)?)?;
        let mut p = Plan {
            id: random_token(),
            enabled: true,
            script,
            seconds,
            daily,
            timeout,
            next: 0,
            manual: None,
            history: vec![],
        };
        p.validate()?;
        p.schedule(now);
        let answer = p.summary(name);
        plans.insert(name.clone(), p);
        answer
    } else {
        ensure!(args.is_empty(), USAGE);
        let p = plans.get_mut(name).context("unknown schedule")?;
        match op.as_str() {
            "history" => return Ok(json!(p.history)),
            "disable" => {
                p.enabled = false;
                p.manual = None;
                if let Some(run) = p.history.first_mut().filter(|r| r.status.live()) {
                    run.status = State::Cancelling;
                }
            }
            "enable" => {
                ensure!(!p.enabled && !p.live(), "active schedule");
                p.enabled = true;
                let old = p.next;
                p.schedule(now);
                p.next = p.next.max(old);
            }
            "run" => {
                ensure!(
                    p.enabled && !p.live() && p.manual.is_none(),
                    "disabled or already busy"
                );
                p.manual = Some(now);
            }
            "remove" => ensure!(!p.enabled && !p.live(), "disable the schedule first"),
            _ => bail!(USAGE),
        }
        let answer = p.summary(name);
        if op == "remove" {
            plans.remove(name);
        }
        answer
    };
    save(root, &plans)?;
    Ok(output)
}
pub fn cli(args: &[String]) -> Result<()> {
    ensure!(
        crate::workspace::local_home(),
        "Requires a dedicated Linux development disk"
    );
    println!("{}", command(Path::new(HOME), args, clock()?)?);
    Ok(())
}

struct Active {
    name: String,
    id: String,
    child: Child,
    start: Instant,
    limit: Duration,
    reader: io::PipeReader,
    output: Vec<u8>,
    truncated: bool,
    stopped: bool,
}
impl Active {
    fn launch(name: &str, p: &Plan, run: &Run) -> Result<Self> {
        let (reader, writer) = io::pipe()?;
        // SAFETY: fcntl is called on the live read end, without pointers.
        // Nonblocking draining bounds memory and never waits on descendants.
        let fd = reader.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        ensure!(
            flags >= 0 && unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == 0,
            "log pipe"
        );
        let mut command = startup::command();
        command
            .env("NINOID_RUN_ID", &run.id)
            .env("NINOID_SCHEDULE", name)
            .env("NINOID_SLOT_UTC", run.slot.to_string())
            .env("NINOID_SKIPPED", run.skipped.to_string())
            .env(
                "NINOID_TRIGGER",
                if run.manual { "manual" } else { "schedule" },
            )
            .stdout(writer.try_clone()?)
            .stderr(writer);
        let child = startup::spawn(command, p.script.as_bytes().to_vec())?;
        Ok(Self {
            name: name.to_string(),
            id: run.id.clone(),
            child,
            start: Instant::now(),
            limit: Duration::from_secs(p.timeout),
            reader,
            output: vec![],
            truncated: false,
            stopped: false,
        })
    }
    fn drain(&mut self) {
        let mut buf = [0u8; 8192];
        for _ in 0..32 {
            let count = match self.reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(c) => c,
            };
            let take = count.min(MAX_OUTPUT - self.output.len());
            self.output.extend_from_slice(&buf[..take]);
            self.truncated |= take < count;
        }
    }
    fn stop(&mut self) {
        if !self.stopped {
            startup::stop_group(self.child.id());
            let _ = self.child.wait();
            self.stopped = true;
        }
    }
    fn poll(&mut self, run: &mut Run) -> Result<bool> {
        self.drain();
        let status = if run.status == State::Cancelling {
            State::Cancelled
        } else if let Some(status) = self.child.try_wait()? {
            run.exit = status.code();
            if status.success() {
                State::Succeeded
            } else {
                State::Failed
            }
        } else if self.start.elapsed() >= self.limit {
            State::TimedOut
        } else {
            return Ok(false);
        };
        self.stop();
        self.drain();
        run.status = status;
        run.duration_ms = Some(self.start.elapsed().as_millis() as u64);
        run.output = String::from_utf8_lossy(&self.output).into_owned();
        run.truncated = self.truncated;
        Ok(true)
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        self.stop();
    }
}

static STATUS: OnceLock<Mutex<Value>> = OnceLock::new();

fn update_status(plans: &Plans) -> Value {
    let enabled = plans.values().filter(|p| p.enabled).count();
    let failures = plans
        .values()
        .filter(|p| p.history.first().is_some_and(|r| r.status.failed()))
        .count();
    json!({"total":plans.len(),"enabled":enabled,"failed":failures,"running":plans.values().any(Plan::live),
        "next":plans.values().filter_map(Plan::due).min(),"invalid":false})
}
pub fn status() -> Value {
    STATUS
        .get()
        .and_then(|s| s.lock().ok().map(|s| s.clone()))
        .unwrap_or(Value::Null)
}

fn step(root: &Path, now: u64, active: &mut Option<Active>) -> Result<Value> {
    let _guard = lock(root)?;
    let mut plans = read(root)?;
    let mut changed = false;
    let mut matched = false;
    for (name, plan) in &mut plans {
        if let Some(run) = plan.history.first_mut().filter(|r| r.status.live()) {
            if let Some(job) = active
                .as_mut()
                .filter(|j| j.name == *name && j.id == run.id)
            {
                matched = true;
                if job.poll(run)? {
                    *active = None;
                    changed = true;
                }
            } else {
                // The previous instance did not persist a final result.
                run.status = State::Interrupted;
                changed = true;
            }
        }
    }
    if !matched {
        *active = None;
    }
    if changed {
        save(root, &plans)?;
    }
    if active.is_none() {
        let next = plans
            .iter()
            .filter_map(|(name, p)| p.due().filter(|s| *s <= now).map(|t| (t, name.clone())))
            .min();
        if let Some((_, name)) = next {
            let run = plans
                .get_mut(&name)
                .context("schedule disappeared")?
                .claim(now)?;
            // Durably claim before launching. Missed intervals coalesce to
            // the latest scheduled slot. A manual run never moves the cursor.
            save(root, &plans)?;
            match Active::launch(&name, &plans[&name], &run) {
                Ok(job) => *active = Some(job),
                Err(_) => {
                    let record = &mut plans.get_mut(&name).context("missing schedule")?.history[0];
                    record.status = State::Failed;
                    record.output = "Unable to launch script".to_owned();
                    save(root, &plans)?;
                }
            }
        }
    }
    Ok(update_status(&plans))
}

pub fn supervise() {
    if std::process::id() != 1 || !crate::workspace::local_home() {
        return;
    }
    if STATUS
        .set(Mutex::new(update_status(&Plans::new())))
        .is_err()
    {
        return;
    }
    thread::spawn(move || {
        let mut active = None;
        loop {
            let state=clock().and_then(|now|step(Path::new(HOME),now,&mut active)).unwrap_or_else(|_|{
                active=None;
                json!({"total":0,"enabled":0,"failed":0,"running":false,"next":null,"invalid":true})
            });
            if let Some(mut s) = STATUS.get().and_then(|s| s.lock().ok()) {
                *s = state;
            }
            thread::sleep(Duration::from_millis(if active.is_some() {
                100
            } else {
                400
            }));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn sample() -> Plan {
        Plan {
            id: "b".repeat(64),
            enabled: true,
            script: "true".into(),
            seconds: 60,
            daily: None,
            timeout: 5,
            next: 100,
            manual: None,
            history: vec![],
        }
    }
    #[test]
    fn deterministic_cursor_advances_before_launch() {
        let mut p = sample();
        assert!(p.claim(99).is_err());
        let job = p.claim(231).unwrap();
        assert_eq!((job.slot, job.skipped, p.next), (220, 2, 280));
        assert_eq!(job.id, sample().claim(220).unwrap().id);
        assert!(p.claim(300).is_err());
        p.history[0].status = State::Interrupted;
        assert!(p.claim(279).is_err());
        p.manual = Some(260);
        let manual = p.claim(262).unwrap();
        assert!(manual.manual);
        assert_eq!(p.next, 280);
        p.history[0].status = State::Succeeded;
        assert_ne!(p.claim(280).unwrap().id, job.id);
    }
    #[test]
    fn utc_boundary_and_invalid_input() {
        let mut p = sample();
        p.daily = Some(parse_daily("09:30").unwrap());
        p.schedule(34200);
        assert_eq!(p.next, 86400 + 34200);
        p.schedule(34199);
        assert_eq!(p.next, 34200);
        for bad in ["9:30", "10:77", "24:00", "aa:01"] {
            assert!(parse_daily(bad).is_err());
        }
        for bad in ["-1s", "15", "999999999999999999d", "10ms"] {
            assert!(parse_duration(bad).is_err());
        }
        assert_eq!(parse_duration("1h").unwrap(), 3600);
    }
    #[test]
    fn persistent_commands_and_crash_recovery() {
        let root = std::env::temp_dir().join(format!("nc-schedule-{}", random_token()));
        fs::create_dir(&root).unwrap();
        let path = root.join("once");
        fs::write(&path, "echo done").unwrap();
        let cmd = |text: &str| {
            command(
                &root,
                &text.split(' ').map(str::to_owned).collect::<Vec<_>>(),
                1,
            )
        };
        assert!(cmd(&format!("install x --every 2s {}", path.display())).is_err());
        cmd(&format!("install x --every 1m {}", path.display())).unwrap();
        assert!(cmd("remove x").is_err());
        cmd("run x").unwrap();
        assert!(cmd("run x").is_err());
        let mut plans = read(&root).unwrap();
        let receipt = plans.get_mut("x").unwrap().claim(2).unwrap();
        save(&root, &plans).unwrap();
        assert_eq!(step(&root, 3, &mut None).unwrap()["failed"], 1);
        let old = cmd("history x").unwrap();
        assert_eq!(old[0]["status"], "interrupted");
        assert_eq!(old[0]["id"], receipt.id);
        assert_eq!(cmd("list").unwrap()[0]["next"], 61);
        cmd("disable x").unwrap();
        assert!(cmd("run x").is_err());
        cmd("remove x").unwrap();
        fs::remove_file(root.join(STORE)).unwrap();
        symlink("once", root.join(STORE)).unwrap();
        assert!(cmd("list").is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

//! Bounded, observational Linux development home accounting. Passive readings
//! never grant space or block guest RPC. Host totals and names stay private.
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::{self, File, Metadata, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const MAX_ENTRIES: usize = 32_768;
const MAX_DEPTH: usize = 32;
const MAX_BYTES: u64 = (1 << 53) - 1;
const INTERVAL: Duration = Duration::from_secs(8);
const BUDGET: Duration = Duration::from_millis(120);
const FRESH: Duration = Duration::from_secs(12);

#[derive(Default, Debug)]
struct Gauge {
    allocated: u64,
    logical: u64,
    files: usize,
    partial: bool,
}

struct Walk {
    root: u64,
    seen: HashSet<u64>,
    remaining: usize,
    deadline: Instant,
    gauge: Gauge,
}

fn open(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

impl Walk {
    fn count(&mut self, entry: &Metadata) -> bool {
        if entry.dev() != self.root {
            self.gauge.partial = true;
            return false;
        }
        if !self.seen.insert(entry.ino()) {
            return false;
        }
        let g = &mut self.gauge;
        g.allocated = g
            .allocated
            .saturating_add(entry.blocks().saturating_mul(512));
        if entry.is_file() {
            g.files += 1;
            g.logical = g.logical.saturating_add(entry.len());
        }
        if g.logical > MAX_BYTES || g.allocated > MAX_BYTES {
            g.logical = g.logical.min(MAX_BYTES);
            g.allocated = g.allocated.min(MAX_BYTES);
            g.partial = true;
        }
        entry.is_dir()
    }

    fn visit(&mut self, dir: &File, depth: usize) -> io::Result<()> {
        if depth > MAX_DEPTH {
            self.gauge.partial = true;
            return Ok(());
        }
        // Pin every parent by descriptor. A rename may make the estimate
        // partial but can never turn an ancestor into an interpolated link.
        for item in fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))? {
            if self.remaining == 0 || Instant::now() >= self.deadline {
                self.gauge.partial = true;
                break;
            }
            self.remaining -= 1;
            let child = item?.path();
            let Ok(before) = fs::symlink_metadata(&child) else {
                self.gauge.partial = true;
                continue;
            };
            if !self.count(&before) {
                continue;
            }
            let next = open(&child).and_then(|handle| {
                let after = handle.metadata()?;
                if (after.dev(), after.ino()) != (self.root, before.ino()) {
                    return Err(io::Error::other("changed directory"));
                }
                self.visit(&handle, depth + 1)
            });
            self.gauge.partial |= next.is_err();
        }
        Ok(())
    }
}

fn sample(path: &Path, cap: usize, deadline: Instant) -> io::Result<Gauge> {
    let root = open(path)?;
    let m = root.metadata()?;
    let mut walk = Walk {
        root: m.dev(),
        seen: HashSet::new(),
        remaining: cap,
        deadline,
        gauge: Gauge::default(),
    };
    walk.count(&m);
    walk.visit(&root, 0)?;
    Ok(walk.gauge)
}

static LATEST: OnceLock<Mutex<Option<(Instant, Gauge)>>> = OnceLock::new();

pub fn start() {
    if !crate::workspace::local_home() {
        return;
    }
    let data = LATEST.get_or_init(|| Mutex::new(None));
    // A stalled filesystem can obstruct one worker only. No new worker is
    // scheduled on each request and the previous reading expires on its own.
    let _ = std::thread::Builder::new()
        .name("home-meter".into())
        .spawn(move || loop {
            let when = Instant::now();
            let current = sample(Path::new("/workspace"), MAX_ENTRIES, when + BUDGET).ok();
            if let Ok(mut latest) = data.lock() {
                *latest = current.map(|g| (when, g));
            }
            std::thread::sleep(INTERVAL);
        });
}

pub fn status() -> Value {
    let Some(data) = LATEST.get().and_then(|l| l.try_lock().ok()) else {
        return Value::Null;
    };
    let Some((when, g)) = data.as_ref() else {
        return Value::Null;
    };
    let age = when.elapsed();
    if age > FRESH {
        return Value::Null;
    }
    json!({"allocatedBytes":g.allocated,"logicalBytes":g.logical,"files":g.files,
           "partial":g.partial,"ageMs":age.as_millis() as u64})
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn deduplicates_hard_links_and_does_not_follow_symlinks() {
        let root = std::env::temp_dir().join(format!("disk-check-{}", rand::random::<u64>()));
        fs::create_dir(&root).unwrap();
        let home = root.join("home");
        fs::create_dir(&home).unwrap();
        fs::create_dir(home.join("sub")).unwrap();
        fs::write(root.join("hidden"), b"not charged").unwrap();
        let path = home.join("sub/file");
        fs::write(&path, b"one").unwrap();
        fs::hard_link(&path, home.join("hard")).unwrap();
        symlink("../hidden", home.join("soft")).unwrap();
        symlink("..", home.join("parent")).unwrap();
        File::create(home.join("sparse"))
            .unwrap()
            .set_len(1 << 30)
            .unwrap();
        let expiry = Instant::now() + Duration::from_secs(2);
        let out = sample(&home, MAX_ENTRIES, expiry).unwrap();
        assert_eq!(out.files, 2);
        assert!(!out.partial);
        assert_eq!(out.logical, (1 << 30) + 3);
        assert!(out.allocated < 1 << 20);
        assert!(sample(&home, 1, expiry).unwrap().partial);
        assert!(sample(&home, MAX_ENTRIES, Instant::now()).unwrap().partial);
        assert!(sample(&home.join("parent"), MAX_ENTRIES, expiry).is_err());
        fs::remove_dir_all(&root).unwrap();
    }
}

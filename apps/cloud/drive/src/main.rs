//! Private lease-scoped service. The gateway sends exactly 32 key bytes
//! followed by single-byte heartbeats, barriers or a clean shutdown request.
//! No Linux capabilities and no Docker socket are needed by this process.
mod archive;
#[cfg(target_os = "linux")]
mod mount;
mod store;
#[cfg(test)]
mod tests;

use anyhow::{bail, ensure, Result};
use std::{
    io::{self, Read, Write},
    path::Path,
};
use store::Store;

fn report(state: &str, db: &Store) -> Result<()> {
    report_usage(state, db.stats()?)
}

fn report_usage(state: &str, usage: store::Stats) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &serde_json::json!({"state":state,"usage":usage}))?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn serve(disk: Store, mountpoint: &Path) -> Result<()> {
    use fuser::MountOption::*;
    use std::{
        fs,
        os::unix::fs::MetadataExt,
        sync::{mpsc, Arc, Mutex},
        thread,
        time::{Duration, Instant},
    };
    ensure!(
        mountpoint.is_absolute()
            && mountpoint.canonicalize()? == mountpoint
            && mountpoint.ends_with("export/projects")
    );
    let export = mountpoint.parent().unwrap();
    let m = fs::symlink_metadata(export)?;
    ensure!(m.is_dir() && m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o777 == 0o555);
    ensure!(fs::read_dir(export)?.count() == 1 && fs::read_dir(mountpoint)?.next().is_none());
    let db = Arc::new(Mutex::new(disk));
    let mut config = fuser::Config::default();
    config.mount_options = vec![
        FSName("ninoid".to_owned()),
        Subtype("ninoid".to_owned()),
        DefaultPermissions,
        NoDev,
        NoSuid,
        NoAtime,
        RW,
        Exec,
    ];
    config.n_threads = Some(1);
    let session = fuser::spawn_mount(mount::Drive::new(db.clone()), mountpoint, &config)?;
    ensure!(fs::metadata(mountpoint)?.dev() != m.dev());
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        let mut b = [0u8; 1];
        while io::stdin().read_exact(&mut b).is_ok() {
            if tx.send(b[0]).is_err() {
                break;
            }
        }
    });
    let lock = || db.lock().map_err(|_| anyhow::anyhow!("closed"));
    report("ready", &*lock()?)?;
    let mut pulse = Instant::now();
    let mut garbage = false;
    let clean = loop {
        let next = rx.recv_timeout(Duration::from_millis(if garbage { 10 } else { 50 }));
        if pulse.elapsed() > Duration::from_secs(6) {
            break false;
        }
        let mut s = lock()?;
        match next {
            Ok(b'.') => pulse = Instant::now(),
            Ok(b'F') => {
                s.flush()?;
                report("saved", &s)?;
            }
            Ok(b'Q') => break true,
            Err(mpsc::RecvTimeoutError::Timeout) => garbage = s.reclaim()?,
            _ => break false,
        }
        if s.failed {
            bail!("unhealthy volume")
        }
        if s.due() {
            s.flush()?
        }
    };
    {
        let mut s = lock()?;
        s.flush()?;
        // Close access even when a stale Docker mount still pins the old
        // superblock. New leases use a different, empty export directory.
        s.failed = true;
    }
    let detached = session.umount_and_join();
    ensure!(clean && detached.is_ok());
    report("closed", &*lock()?)?;
    Ok(())
}
#[cfg(not(target_os = "linux"))]
fn serve(_: Store, _: &Path) -> Result<()> {
    bail!("mount requires Linux")
}

fn run() -> Result<()> {
    #[cfg(target_os = "linux")]
    unsafe {
        ensure!(libc::geteuid() != 0);
        libc::umask(0o077);
        let limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        ensure!(libc::setrlimit(libc::RLIMIT_CORE, &limit) == 0);
        ensure!(libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) == 0);
    }
    let a: Vec<_> = std::env::args().collect();
    if a.len() == 4 && a[1] == "retire" {
        let bytes = archive::retire(Path::new(&a[2]), &a[3])?;
        println!("{bytes}");
        return Ok(());
    }
    ensure!(
        a.len() == 7 && matches!(a[1].as_str(), "init" | "check" | "stats")
            || a.len() == 8
                && matches!(
                    a[1].as_str(),
                    "mount" | "backup" | "recover" | "verify-backup"
                )
    );
    let mut secret = zeroize::Zeroizing::new([0u8; 32]);
    io::stdin().read_exact(secret.as_mut())?;
    // Rehearse recovery from the sealed archive without opening the live DB.
    // The parent in verify mode is the node's private volume root.
    let parent = Path::new(&a[2]);
    let scratch = if a[1] == "verify-backup" {
        Some(
            tempfile::Builder::new()
                .prefix(".verify-")
                .tempdir_in(parent)?,
        )
    } else {
        None
    };
    let dir = scratch.as_ref().map_or(parent, |tmp| tmp.path());
    if a[1] == "recover" || scratch.is_some() {
        archive::recover(
            dir,
            Path::new(&a[7]),
            &a[3],
            a[4].parse()?,
            a[5].parse()?,
            a[6].parse()?,
            &secret,
        )?;
    }
    let db = Store::open(
        dir,
        &a[3],
        a[4].parse()?,
        a[5].parse()?,
        a[6].parse()?,
        &secret,
        a[1] == "init",
    )?;
    drop(secret);
    if a[1] == "mount" {
        return serve(db, Path::new(&a[7]));
    }
    if a[1] == "backup" {
        archive::backup(&db, Path::new(&a[2]), Path::new(&a[7]))?;
    }
    if a[1] == "check" {
        db.verify()?
    }
    let usage = db.stats()?;
    drop(db);
    if let Some(tmp) = scratch {
        tmp.close()?;
    }
    report_usage(&a[1], usage)
}
fn main() {
    if run().is_err() {
        eprintln!("ninoid-drive unavailable");
        std::process::exit(1)
    }
}

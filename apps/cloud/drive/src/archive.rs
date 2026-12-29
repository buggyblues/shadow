//! Offline copies never pass through a guest, expose a plaintext tree, or
//! overwrite an existing disk. A committed sequence names a single archive.
use crate::store::{lock_directory, Store};
use anyhow::{ensure, Result};
use std::{
    fs::{self, File, OpenOptions, Permissions},
    io,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
};
use tempfile::{Builder, NamedTempFile};

fn copy_sealed(from: &Path, dest: &mut File, max: u64) -> Result<()> {
    let mut input = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(from)?;
    let m = input.metadata()?;
    ensure!(
        m.is_file()
            && m.nlink() == 1
            && m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o077 == 0
            && (4096..=max).contains(&m.len())
    );
    ensure!(io::copy(&mut input, dest)? == m.len());
    dest.sync_all()?;
    Ok(())
}

fn ceiling(capacity: u64) -> u64 {
    capacity + capacity / 2 + (64 << 20)
}

pub fn backup(store: &Store, dir: &Path, archive: &Path) -> Result<()> {
    let _guard = lock_directory(archive)?;
    store.prepare_copy()?;
    let usage = store.stats()?;
    let path = archive.join(format!("{}.db", usage.seq));
    let mut temp = NamedTempFile::new_in(archive)?;
    copy_sealed(
        &dir.join("disk.db"),
        temp.as_file_mut(),
        ceiling(usage.capacity),
    )?;
    temp.persist_noclobber(path)?;
    File::open(archive)?.sync_all()?;
    Ok(())
}

pub fn recover(
    dir: &Path,
    archive: &Path,
    tag: &str,
    mib: u64,
    files: u64,
    seq: u64,
    key: &[u8; 32],
) -> Result<()> {
    ensure!((16..=65536).contains(&mib));
    let _live = lock_directory(dir)?;
    let _archive = lock_directory(archive)?;
    // Never overlay even an empty, damaged or partial existing database.
    for item in fs::read_dir(dir)? {
        ensure!(item?.file_name() == "writer.lock");
    }
    let stage = Builder::new().prefix(".recover-").tempdir_in(dir)?;
    fs::set_permissions(stage.path(), Permissions::from_mode(0o700))?;
    let source = archive.join(format!("{seq}.db"));
    let candidate = stage.path().join("disk.db");
    {
        let mut temp = OpenOptions::new()
            .create_new(true)
            .mode(0o600)
            .write(true)
            .open(&candidate)?;
        copy_sealed(&source, &mut temp, ceiling(mib << 20))?;
    }
    {
        let copy = Store::open(stage.path(), tag, mib, files, seq, key, false)?;
        ensure!(copy.stats()?.seq == seq);
        copy.prepare_copy()?;
    }
    // Both paths are on the same filesystem and protected by writer.lock.
    File::open(&candidate)?.sync_all()?;
    fs::rename(candidate, dir.join("disk.db"))?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

/// Called only after the gateway locks a committed disk retirement. Never
/// recurse, delete an archive, follow a link, or infer ownership from age.
pub fn retire(root: &Path, id: &str) -> Result<u64> {
    ensure!(
        id.len() == 36
            && id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
                }
            })
    );
    let owner = unsafe { libc::geteuid() };
    let private = fs::symlink_metadata(root)?;
    ensure!(
        root.is_absolute()
            && root.canonicalize()? == root
            && root.parent().is_some()
            && private.is_dir()
            && private.uid() == owner
            && private.mode() & 0o7777 == 0o700
    );
    let dir = root.join(id);
    let meta = match fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        result => result?,
    };
    ensure!(meta.is_dir() && meta.dev() == private.dev());
    let _guard = lock_directory(&dir)?;
    let mut reclaimed = 0;
    for item in fs::read_dir(&dir)? {
        let item = item?;
        ensure!(matches!(
            item.file_name().to_str(),
            Some("writer.lock" | "disk.db" | "disk.db-wal" | "disk.db-shm" | "disk.db-journal")
        ));
        let m = fs::symlink_metadata(item.path())?;
        ensure!(m.is_file() && m.nlink() == 1 && m.uid() == owner && m.mode() & 0o077 == 0);
        reclaimed += m.blocks() * 512;
    }
    for name in [
        "disk.db-shm",
        "disk.db-wal",
        "disk.db-journal",
        "disk.db",
        "writer.lock",
    ] {
        match fs::remove_file(dir.join(name)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            result => result?,
        }
    }
    fs::remove_dir(dir)?;
    File::open(root)?.sync_all()?;
    Ok(reclaimed)
}

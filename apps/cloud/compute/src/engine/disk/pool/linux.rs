//! Kernel ABI for x86_64 / aarch64 Linux. Project quotas count all processes
//! and all write paths, including sparse files, compilers and SSH sessions.
use super::*;
use std::{io, os::fd::AsRawFd, os::unix::fs::PermissionsExt};

// linux/fs.h, struct fsxattr. Linux project quota units are 1 KiB.
const GET: libc::c_ulong = 0x801c581f;
const SET: libc::c_ulong = 0x401c5820;
const INHERIT: u32 = 0x200;
const PROJECT: i32 = 2;
const FIRST: u32 = 910_000;
#[repr(C)]
#[derive(Default)]
struct Attributes {
    flags: u32,
    extent: u32,
    extents: u32,
    project: u32,
    cow_extent: u32,
    pad: [u8; 8],
}
const _: () = assert!(std::mem::size_of::<Attributes>() == 28);

fn syscall(n: libc::c_long) -> Result<()> {
    if n < 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}
fn attributes(dir: &File, attr: &mut Attributes, op: libc::c_ulong) -> Result<()> {
    // SAFETY: both ioctls take the same initialized 28-byte C struct.
    syscall(unsafe { libc::ioctl(dir.as_raw_fd(), op, attr) } as _).context("project_inheritance")
}
fn capacity(dir: &File) -> Result<libc::statvfs> {
    // SAFETY: the OS fills the statvfs structure before we inspect any field.
    let mut data = unsafe { std::mem::zeroed() };
    syscall(unsafe { libc::fstatvfs(dir.as_raw_fd(), &mut data) } as _)?;
    Ok(data)
}
fn quota(dir: &File, id: u32, cmd: i32, d: &mut libc::dqblk) -> Result<()> {
    // SAFETY: quotactl_fd receives an open directory, a valid PRJQUOTA
    // command and a writable Linux dqblk for the lifetime of this call.
    syscall(unsafe {
        libc::syscall(
            libc::SYS_quotactl_fd,
            dir.as_raw_fd(),
            libc::QCMD(cmd, PROJECT),
            id,
            d,
        )
    })
    .context("project_quota_unavailable")
}
fn make(path: &Path, mode: u32, owner: u32) -> Result<File> {
    fs::create_dir(path)?;
    let dir = File::open(path)?;
    // SAFETY: only newly-created, privately held descriptors are changed.
    syscall(unsafe {
        libc::fchown(
            dir.as_raw_fd(),
            owner,
            if owner == GUEST { GUEST } else { 0 },
        )
    } as _)?;
    dir.set_permissions(fs::Permissions::from_mode(mode))?;
    dir.sync_all()?;
    Ok(dir)
}
pub(super) fn meter(pool: &Pool, i: u16) -> Result<Meter> {
    let dir = File::open(pool.slot(i))?;
    let mut attr = Attributes::default();
    attributes(&dir, &mut attr, GET)?;
    let data = capacity(&dir)?;
    ensure!(
        attr.project == FIRST + i as u32
            && attr.flags & INHERIT != 0
            && data.f_blocks.checked_mul(data.f_frsize) == Some(pool.mib * 1048576)
            && data.f_files == pool.inodes,
        "disk_limits_mismatch"
    );
    Ok(Meter {
        bytes: data.f_blocks.saturating_sub(data.f_bfree) * data.f_frsize,
        inodes: data.f_files.saturating_sub(data.f_ffree),
    })
}
pub(super) fn initialize(pool: &Pool) -> Result<()> {
    ensure!(unsafe { libc::geteuid() } == 0, "operator_root_required");
    let root = File::open(&pool.root)?;
    root.try_lock().context("pool_busy")?;
    for file in fs::read_dir(&pool.root)? {
        let file = file?;
        ensure!(
            file.file_name() == "lost+found"
                && file.file_type()?.is_dir()
                && fs::read_dir(file.path())?.next().is_none(),
            "nonempty_disk_pool"
        );
    }
    let data = capacity(&root)?;
    let count = pool.slots as u64 + 1;
    ensure!(
        data.f_bavail.saturating_mul(data.f_frsize) / 5 * 4 >= count * pool.mib * 1048576
            && data.f_favail / 5 * 4 >= count * pool.inodes,
        "insufficient_pool_capacity"
    );
    // Do not alter quotas on a filesystem that already has assigned projects.
    for i in 0..count {
        let mut d: libc::dqblk = unsafe { std::mem::zeroed() };
        if let Err(error) = quota(&root, FIRST + i as u32, libc::Q_GETQUOTA, &mut d) {
            // XFS returns ENOENT for an unallocated quota record.
            if pool.filesystem == "xfs"
                && error
                    .downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
            {
                continue;
            }
            return Err(error);
        }
        ensure!(
            d.dqb_curspace == 0
                && d.dqb_curinodes == 0
                && d.dqb_bhardlimit == 0
                && d.dqb_ihardlimit == 0
                && d.dqb_bsoftlimit == 0
                && d.dqb_isoftlimit == 0,
            "project_already_used"
        );
    }
    for i in 0..=pool.slots {
        let path = pool.slot(i);
        let dir = make(&path, 0o755, 0)?;
        let mut attr = Attributes::default();
        attributes(&dir, &mut attr, GET)?;
        attr.project = FIRST + i as u32;
        attr.flags |= INHERIT;
        attributes(&dir, &mut attr, SET)?;
        let mut d: libc::dqblk = unsafe { std::mem::zeroed() };
        d.dqb_bhardlimit = pool.mib * 1024;
        d.dqb_ihardlimit = pool.inodes;
        d.dqb_valid = libc::QIF_BLIMITS | libc::QIF_ILIMITS;
        quota(&dir, attr.project, libc::Q_SETQUOTA, &mut d)?;
        let mut actual: libc::dqblk = unsafe { std::mem::zeroed() };
        quota(&dir, attr.project, libc::Q_GETQUOTA, &mut actual)?;
        ensure!(
            actual.dqb_bhardlimit == d.dqb_bhardlimit && actual.dqb_ihardlimit == d.dqb_ihardlimit,
            "disk_limits_mismatch"
        );
        let stage = make(&pool.stage(i), 0o711, GUEST)?;
        make(&pool.stage(i).join("home"), 0o700, GUEST)?;
        stage.sync_all()?;
        dir.sync_all()?;
        pool.meter(i)?;
    }
    let leases = make(&pool.root.join("leases"), 0o700, 0)?;
    for i in 0..=pool.slots {
        let inode = directory(&pool.stage(i).join("home"), GUEST, 0o700)?;
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(pool.root.join("leases").join(i.to_string()))?;
        f.write_all(&serde_json::to_vec(&Owner::Free { inode, last: None })?)?;
        // SAFETY: the operator owns the newly created file descriptor.
        syscall(unsafe { libc::fchown(f.as_raw_fd(), pool.owner, 0) } as _)?;
        f.sync_all()?;
    }
    syscall(unsafe { libc::fchown(leases.as_raw_fd(), pool.owner, 0) } as _)?;
    leases.sync_all()?;
    let mut manifest = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o400)
        .open(pool.root.join(MANIFEST))?;
    manifest.write_all(&serde_json::to_vec(pool)?)?;
    manifest.set_permissions(fs::Permissions::from_mode(0o444))?;
    manifest.sync_all()?;
    root.sync_all()?;
    Ok(())
}

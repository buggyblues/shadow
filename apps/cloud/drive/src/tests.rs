use crate::store::*;
use std::{
    fs,
    os::unix::fs::{FileExt, PermissionsExt},
    path::PathBuf,
};
use tempfile::{tempdir, TempDir};

struct Fixture {
    _tmp: TempDir,
    dir: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let tmp = tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        Self { _tmp: tmp, dir }
    }
    fn open(&self, id: u8, min: u64, create: bool) -> anyhow::Result<Store> {
        Store::open(
            &self.dir,
            &format!("{id:064x}"),
            16,
            64,
            min,
            &[0x4d; 32],
            create,
        )
    }
    fn init(&self) -> Store {
        self.open(1, 0, true).unwrap()
    }
}

#[test]
fn identity_lock_sequence_missing_and_encryption() {
    let f = Fixture::new();
    assert!(f.open(1, 0, false).is_err());
    let mut s = f.init();
    assert!(f.open(1, 0, false).is_err());
    let a = s
        .create(1, b"private-repo-probe", FILE, 0o600, None)
        .unwrap();
    s.write(a.id, 0, b"workstation-data-canary").unwrap();
    s.flush().unwrap();
    let floor = s.stats().unwrap().seq;
    assert!(floor > 0);
    drop(s);
    assert!(f.open(2, 0, false).is_err());
    assert!(f.open(1, floor + 1, false).is_err());
    assert!(f.open(1, 0, true).is_err());
    assert!(Store::open(
        &f.dir,
        &format!("{:064x}", 1),
        16,
        64,
        floor,
        &[0xa1; 32],
        false
    )
    .is_err());
    let bytes = fs::read(f.dir.join("disk.db")).unwrap();
    for secret in [
        &b"private-repo-probe"[..],
        b"workstation-data-canary",
        b"SQLite format 3",
    ] {
        assert!(!bytes.windows(secret.len()).any(|x| x == secret));
    }
    let s = f.open(1, floor, false).unwrap();
    s.verify().unwrap();
    assert_eq!(s.read(a.id, 0, 80).unwrap(), b"workstation-data-canary")
}
#[test]
fn tamper_is_not_silently_reinitialized() {
    let f = Fixture::new();
    drop(f.init());
    let path = f.dir.join("disk.db");
    let bytes = fs::read(&path).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .write_all_at(&[bytes[507] ^ 1], 507)
        .unwrap();
    assert!(f.open(1, 0, false).is_err());
    assert!(f.open(1, 0, true).is_err());
}
#[test]
fn bounds_are_atomic_and_reusable() {
    let f = Fixture::new();
    let mut s = f.init();
    let id = s.create(1, b"x", FILE, 0o600, None).unwrap().id;
    s.write(id, 0, b"kept").unwrap();
    assert_eq!(s.write(id, 16 << 20, b"x"), Err(Fault(libc::ENOSPC)));
    assert_eq!(s.read(id, 0, 5).unwrap(), b"kept");
    for n in 0..62 {
        s.hardlink(id, 1, format!("x{n}").as_bytes()).unwrap();
    }
    assert_eq!(s.stats().unwrap().entries, 64);
    assert_eq!(s.stats().unwrap().used, 4);
    assert_eq!(
        s.create(1, b"no", FILE, 0o644, None).unwrap_err(),
        Fault(libc::ENOSPC)
    );
    s.remove(1, b"x0", false).unwrap();
    s.create(1, b"ok", FILE, 0o644, None).unwrap();
    s.flush().unwrap();
    s.verify().unwrap();
}
#[test]
fn atomic_replace_keeps_open_descriptors() {
    let f = Fixture::new();
    let mut s = f.init();
    let old = s.create(1, b"x", FILE, 0o600, None).unwrap().id;
    let new = s.create(1, b"lock", FILE, 0o751, None).unwrap().id;
    s.acquire(old).unwrap();
    s.write(old, 0, b"old").unwrap();
    s.write(new, 0, b"new").unwrap();
    assert_eq!(
        s.rename(1, b"lock", 1, b"x", true),
        Err(Fault(libc::EEXIST))
    );
    s.rename(1, b"lock", 1, b"x", false).unwrap();
    assert_eq!(s.lookup(1, b"x").unwrap(), new);
    assert_eq!(s.read(old, 0, 3).unwrap(), b"old");
    s.release(old).unwrap();
    assert_eq!(s.read(old, 0, 3), Err(Fault(libc::ENOENT)));
    assert_eq!(s.stats().unwrap().used, 3);
    s.flush().unwrap();
    drop(s);
    let s = f.open(1, 1, false).unwrap();
    assert_eq!(s.attr(new).unwrap().mode, 0o751);
    assert_eq!(s.read(new, 0, 4).unwrap(), b"new");
    s.verify().unwrap();
}
#[test]
fn names_links_and_no_host_resolution() {
    let f = Fixture::new();
    let mut s = f.init();
    let a = s.create(1, b".git", DIR, 0o700, None).unwrap().id;
    let b = s.create(a, b"objects", DIR, 0o700, None).unwrap().id;
    assert_eq!(
        s.rename(1, b".git", b, b"child", false),
        Err(Fault(libc::EINVAL))
    );
    assert_eq!(s.remove(1, b".git", true), Err(Fault(libc::ENOTEMPTY)));
    for bad in [&b"../machine"[..], b".", b"..", b"\0bad", b"a/b"] {
        assert!(s.create(a, bad, FILE, 0o600, None).is_err())
    }
    let target = b"../../only-inside-guest";
    let symlink = s
        .create(b, b"\xff-link", LINK, 0o777, Some(target))
        .unwrap();
    assert_eq!(s.target(symlink.id).unwrap(), target);
    assert!(!f.dir.join("only-inside-guest").exists());
    assert_eq!(s.directory(b, 0).unwrap()[0].name, b"\xff-link");
    s.rename(a, b"objects", 1, b"target", false).unwrap();
    assert_eq!(s.parent(b).unwrap(), 1);
    assert_eq!(s.attr(a).unwrap().nlink, 2);
    assert_eq!(s.attr(1).unwrap().nlink, 4);
    assert!(s.hardlink(a, b, b"cycle").is_err());
    s.flush().unwrap();
    s.verify().unwrap();
}
#[test]
fn sparse_and_truncation_do_not_leak_old_blocks() {
    let f = Fixture::new();
    let mut s = f.init();
    let id = s.create(1, b"pack", FILE, 0o600, None).unwrap().id;
    s.write(id, CHUNK as u64 - 3, b"abcdef").unwrap();
    assert_eq!(s.read(id, CHUNK as u64 - 5, 8).unwrap(), b"\0\0abcdef");
    for size in [CHUNK as u64 - 1, CHUNK as u64 + 5] {
        s.change(
            id,
            Change {
                size: Some(size),
                ..Default::default()
            },
        )
        .unwrap();
    }
    assert_eq!(s.read(id, CHUNK as u64 - 3, 8).unwrap(), b"ab\0\0\0\0\0\0");
    s.change(
        id,
        Change {
            size: Some(0),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(s.read(id, 0, 100).unwrap().is_empty());
    s.flush().unwrap();
    s.verify().unwrap();
}

#[test]
fn encrypted_archive_requires_the_same_binding_current_checkpoint_and_empty_target() {
    use crate::archive::{backup, recover};
    let f = Fixture::new();
    let a = Fixture::new();
    let out = Fixture::new();
    let mut s = f.init();
    let key = [0x4d; 32];
    let tag = format!("{:064x}", 1);
    let src = s.create(1, b"development", FILE, 0o700, None).unwrap().id;
    s.write(src, 0, b"local-session-marker").unwrap();
    assert!(backup(&s, &f.dir, &a.dir).is_err()); // never copy a live batch
    s.flush().unwrap();
    backup(&s, &f.dir, &a.dir).unwrap();
    let seq = s.stats().unwrap().seq;
    let data = fs::read(a.dir.join(format!("{seq}.db"))).unwrap();
    assert!(!data.windows(20).any(|w| w == b"local-session-marker"));
    assert!(backup(&s, &f.dir, &a.dir).is_err());
    let load = |dest: &Fixture, key: &[u8; 32], epoch| {
        recover(&dest.dir, &a.dir, &tag, 16, 64, epoch, key)
    };
    assert!(load(&f, &key, seq).is_err());
    assert!(load(&out, &[0x34; 32], seq).is_err());
    assert!(recover(&out.dir, &a.dir, &format!("{:064x}", 2), 16, 64, seq, &key).is_err());
    assert!(!out.dir.join("disk.db").exists());
    fs::write(a.dir.join(format!("{}.db", seq + 1)), &data).unwrap();
    fs::set_permissions(
        a.dir.join(format!("{}.db", seq + 1)),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    assert!(load(&out, &key, seq + 1).is_err());
    load(&out, &key, seq).unwrap();
    assert!(load(&out, &key, seq).is_err());
    let restored = out.open(1, seq, false).unwrap();
    assert_eq!(restored.read(src, 0, 64).unwrap(), b"local-session-marker");
    let damaged = Fixture::new();
    let file = fs::OpenOptions::new()
        .write(true)
        .open(a.dir.join(format!("{seq}.db")))
        .unwrap();
    file.write_at(&[data[5010] ^ 0x80], 5010).unwrap();
    file.sync_all().unwrap();
    assert!(load(&damaged, &key, seq).is_err());
    assert!(!damaged.dir.join("disk.db").exists());
}

#[test]
fn truncate_rewrite_and_interrupt_reclamation() {
    let f = Fixture::new();
    let mut s = f.init();
    let id = s.create(1, b"large", FILE, 0o600, None).unwrap().id;
    let data = vec![0x59; 52 * CHUNK];
    s.write(id, 0, &data).unwrap();
    let cut = CHUNK as u64 + 37;
    let resize = |s: &mut Store, size| {
        s.change(
            id,
            Change {
                size: Some(size),
                ..Default::default()
            },
        )
        .unwrap()
    };
    resize(&mut s, cut);
    resize(&mut s, data.len() as u64);
    let mut expect = vec![0; data.len()];
    expect[..cut as usize].fill(0x59);
    let pos = CHUNK * 31 + 5;
    s.write(id, pos as u64, b"new").unwrap();
    expect[pos..pos + 3].copy_from_slice(b"new");
    assert_eq!(s.read(id, 0, data.len() as u32).unwrap(), expect);
    assert!(s.reclaim().unwrap());
    let seq = s.stats().unwrap().seq;
    drop(s);
    let mut s = f.open(1, seq, false).unwrap();
    assert_eq!(s.read(id, 0, data.len() as u32).unwrap(), expect);
    resize(&mut s, (CHUNK * 23 + 75) as u64);
    resize(&mut s, data.len() as u64);
    expect[CHUNK * 23 + 75..].fill(0);
    s.write(id, (pos + 2) as u64, b"X").unwrap();
    expect[pos + 2] = b'X';
    s.write(id, (37 * CHUNK) as u64, &vec![0xff; CHUNK])
        .unwrap();
    expect[37 * CHUNK..38 * CHUNK].fill(0xff);
    while s.reclaim().unwrap() {}
    assert_eq!(s.read(id, 0, data.len() as u32).unwrap(), expect);
    s.verify().unwrap();
}

#[test]
fn large_unlink_and_crashed_unlinked_descriptors_do_not_reappear() {
    let f = Fixture::new();
    let mut s = f.init();
    let mut orphan = 0;
    for name in [b'a', b'b'] {
        let id = s.create(1, &[name], FILE, 0o600, None).unwrap().id;
        s.write(id, 0, &vec![0xf5; CHUNK * 48]).unwrap();
        if name == b'b' {
            s.acquire(id).unwrap();
            orphan = id
        }
        s.remove(1, &[name], false).unwrap();
    }
    assert_eq!(s.stats().unwrap().used, (CHUNK * 48) as u64);
    assert!(s.reclaim().unwrap());
    assert_eq!(s.read(orphan, 0, 5).unwrap(), [0xf5; 5]);
    let seq = s.stats().unwrap().seq;
    drop(s);
    let mut s = f.open(1, seq, false).unwrap();
    assert_eq!(s.stats().unwrap().used, 0);
    assert!(s.lookup(1, b"a").is_err());
    assert!(s.lookup(1, b"b").is_err());
    let id = s.create(1, b"a", FILE, 0o600, None).unwrap().id;
    s.write(id, 0, b"survivor").unwrap();
    let mut rounds = 0;
    while s.reclaim().unwrap() {
        rounds += 1
    }
    assert!(rounds >= 5);
    assert_eq!(s.stats().unwrap().entries, 2);
    assert_eq!(s.stats().unwrap().used, 8);
    assert_eq!(s.read(id, 0, 12).unwrap(), b"survivor");
    s.verify().unwrap();
}

#[test]
fn retirement_refuses_writers_links_and_unexpected_files() {
    use crate::archive::retire;
    let root = Fixture::new();
    let id = "13edb184-5d33-4bcb-8c12-7f7cc0a868a1";
    let dir = root.dir.join(id);
    fs::create_dir(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let s = Store::open(&dir, &format!("{:064x}", 31), 16, 64, 0, &[91; 32], true).unwrap();
    assert!(retire(&root.dir, id).is_err());
    assert!(retire(&root.dir, "..").is_err());
    drop(s);
    fs::write(dir.join("new-format"), "data").unwrap();
    assert!(retire(&root.dir, id).is_err());
    fs::remove_file(dir.join("new-format")).unwrap();
    fs::hard_link(dir.join("disk.db"), root.dir.join("held")).unwrap();
    assert!(retire(&root.dir, id).is_err());
    fs::remove_file(root.dir.join("held")).unwrap();
    std::os::unix::fs::symlink(dir.join("disk.db"), dir.join("disk.db-wal")).unwrap();
    assert!(retire(&root.dir, id).is_err());
    assert!(dir.join("disk.db").exists());
    fs::remove_file(dir.join("disk.db-wal")).unwrap();
    assert!(retire(&root.dir, id).unwrap() > 0);
    assert_eq!(retire(&root.dir, id).unwrap(), 0);
}

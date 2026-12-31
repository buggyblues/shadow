//! A single writer owns each encrypted disk. Rows contain opaque byte names,
//! not paths. Never materialize a guest path or follow a link on the host.
use anyhow::{ensure, Result as AnyResult};
use rusqlite::{ffi, params, Connection, OpenFlags, OptionalExtension, Params, Row};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

pub const FILE: i64 = 1;
pub const DIR: i64 = 2;
pub const LINK: i64 = 3;
pub const ROOT: u64 = 1;
pub const CHUNK: usize = 65536;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fault(pub i32);
impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "filesystem errno {}", self.0)
    }
}
impl std::error::Error for Fault {}
impl From<rusqlite::Error> for Fault {
    fn from(e: rusqlite::Error) -> Self {
        use rusqlite::Error as E;
        Self(match e {
            E::QueryReturnedNoRows => libc::ENOENT,
            E::SqliteFailure(err, _) => match err.extended_code.get() {
                ffi::SQLITE_CONSTRAINT_CHECK | ffi::SQLITE_FULL => libc::ENOSPC,
                ffi::SQLITE_CONSTRAINT_UNIQUE => libc::EEXIST,
                ffi::SQLITE_BUSY | ffi::SQLITE_LOCKED => libc::EBUSY,
                _ => libc::EIO,
            },
            _ => libc::EIO,
        })
    }
}
pub type Result<T> = std::result::Result<T, Fault>;

#[derive(Debug, Clone)]
pub struct Attr {
    pub id: u64,
    pub kind: i64,
    pub mode: u16,
    pub size: u64,
    pub at: i64,
    pub mt: i64,
    pub ct: i64,
    pub nlink: u32,
}
#[derive(Default)]
pub struct Change {
    pub mode: Option<u16>,
    pub size: Option<u64>,
    pub at: Option<i64>,
    pub mt: Option<i64>,
}
pub struct Entry {
    pub cookie: u64,
    pub name: Vec<u8>,
    pub ino: u64,
    pub kind: i64,
}
#[derive(Serialize, Debug)]
pub struct Stats {
    pub seq: u64,
    pub capacity: u64,
    pub files: u64,
    pub used: u64,
    pub entries: u64,
    pub physical: u64,
}
pub fn nanos(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH)
        .map(|v| v.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}
fn now() -> i64 {
    nanos(SystemTime::now())
}
fn name_ok(name: &[u8]) -> Result<()> {
    if name.is_empty() || name == b"." || name == b".." || name.contains(&b'/') || name.contains(&0)
    {
        return Err(Fault(libc::EINVAL));
    }
    if name.len() > 255 {
        return Err(Fault(libc::ENAMETOOLONG));
    }
    Ok(())
}

pub struct Store {
    db: Connection,
    dir: PathBuf,
    _lock: File,
    opened: HashMap<u64, usize>,
    batch: Option<Instant>,
    pending: usize,
    pub failed: bool,
}
pub(crate) fn lock_directory(dir: &Path) -> AnyResult<File> {
    ensure!(dir.is_absolute() && dir.canonicalize()? == dir && dir.parent().is_some());
    let md = fs::symlink_metadata(dir)?;
    let uid = unsafe { libc::geteuid() };
    ensure!(md.is_dir() && md.uid() == uid && md.mode() & 0o7777 == 0o700);
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("writer.lock"))?;
    let m = lock.metadata()?;
    ensure!(m.is_file() && m.nlink() == 1 && m.uid() == uid && m.mode() & 0o077 == 0);
    lock.try_lock()?;
    Ok(lock)
}

impl Store {
    pub fn open(
        dir: &Path,
        tag: &str,
        mib: u64,
        files: u64,
        min_seq: u64,
        key: &[u8; 32],
        create: bool,
    ) -> AnyResult<Self> {
        ensure!(tag.len() == 64 && tag.bytes().all(|b| b.is_ascii_hexdigit()));
        ensure!((16..=65536).contains(&mib) && (64..=2000000).contains(&files));
        let lock = lock_directory(dir)?;
        let uid = unsafe { libc::geteuid() };
        let path = dir.join("disk.db");
        if create {
            ensure!(min_seq == 0);
            for suffix in ["-wal", "-shm", "-journal"] {
                ensure!(fs::symlink_metadata(dir.join(format!("disk.db{suffix}"))).is_err());
            }
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?
                .sync_all()?;
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            match fs::symlink_metadata(dir.join(format!("disk.db{suffix}"))) {
                Ok(m) => ensure!(
                    m.is_file()
                        && m.uid() == uid
                        && m.mode() & 0o077 == 0
                        && m.nlink() == 1
                        && (create || !suffix.is_empty() || m.len() >= 4096)
                ),
                Err(e) if !suffix.is_empty() && e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        let db = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        // SQLCipher raw binary key encoding. Do not interpolate it in a query
        // or allow a fallback to an ordinary SQLite build.
        let mut raw = Zeroizing::new([0u8; 67]);
        raw[..2].copy_from_slice(b"x'");
        raw[66] = b'\'';
        let hex = b"0123456789abcdef";
        for (i, b) in key.iter().copied().enumerate() {
            raw[2 * i + 2] = hex[(b >> 4) as usize];
            raw[2 * i + 3] = hex[(b & 15) as usize];
        }
        // SAFETY: the raw key buffer is valid for this synchronous call. No
        // other SQLite handle or statement is using this new connection.
        ensure!(
            unsafe { ffi::sqlite3_key(db.handle(), raw.as_ptr().cast(), raw.len() as i32) }
                == ffi::SQLITE_OK
        );
        drop(raw);
        let cipher: String = db.query_row("PRAGMA cipher_version", [], |r| r.get(0))?;
        ensure!(!cipher.is_empty());
        db.set_prepared_statement_cache_capacity(80);
        db.execute_batch(
            "PRAGMA temp_store=MEMORY;PRAGMA mmap_size=0;PRAGMA foreign_keys=ON;
              PRAGMA trusted_schema=OFF;PRAGMA cache_size=-8192;PRAGMA secure_delete=ON;",
        )?;
        let cap = mib << 20;
        if create {
            db.execute_batch("BEGIN IMMEDIATE")?;
            db.execute_batch(include_str!("schema.sql"))?;
            db.execute(
                "INSERT INTO state(id,tag,capacity,files) VALUES(1,?,?,?)",
                params![tag, cap, files],
            )?;
            db.execute(
                "INSERT INTO node(id,kind,mode,atime,mtime,ctime,links) VALUES(1,2,448,?1,?1,?1,1)",
                [now()],
            )?;
            db.execute_batch("COMMIT")?;
            File::open(dir)?.sync_all()?;
        }
        let ok: bool = db.query_row(
            "SELECT tag=?1 AND capacity=?2 AND files=?3 AND seq>=?4 FROM state WHERE id=1",
            params![tag, cap, files, min_seq],
            |r| r.get(0),
        )?;
        ensure!(ok);
        let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        ensure!(mode == "wal");
        // A physical safety ceiling in addition to logical space and inode
        // limits. Reserve database overhead separately in the node ledger.
        let pages = (cap + cap / 2 + (64 << 20)) / 4096;
        let actual: u64 =
            db.query_row(&format!("PRAGMA max_page_count={pages}"), [], |r| r.get(0))?;
        ensure!(actual == pages);
        db.execute_batch("PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=512; PRAGMA journal_size_limit=4194304;")?;
        match db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? {
            0 => db.execute_batch(include_str!("discard.sql"))?,
            1 => {}
            _ => anyhow::bail!("unsupported disk format"),
        }
        // Unlinked descriptors cannot survive loss of the previous lease.
        // Never cascade-delete a large inode during a synchronous open.
        db.execute_batch(
            "BEGIN IMMEDIATE;
            DELETE FROM discarded WHERE inode IN (SELECT id FROM node WHERE links=0);
            INSERT INTO discarded SELECT id,0,1048576 FROM node WHERE links=0;
            UPDATE node SET length=0 WHERE links=0 AND length<>0;
            COMMIT;",
        )?;
        Ok(Self {
            db,
            dir: dir.to_owned(),
            _lock: lock,
            opened: HashMap::new(),
            batch: None,
            pending: 0,
            failed: false,
        })
    }

    fn exec(&self, sql: &str, p: impl Params) -> Result<usize> {
        Ok(self.db.prepare_cached(sql)?.execute(p)?)
    }
    fn one<T>(
        &self,
        sql: &str,
        p: impl Params,
        read: impl FnOnce(&Row<'_>) -> rusqlite::Result<T>,
    ) -> Result<T> {
        Ok(self.db.prepare_cached(sql)?.query_row(p, read)?)
    }
    fn mutate<T>(&mut self, cost: usize, f: impl FnOnce(&Self) -> Result<T>) -> Result<T> {
        if self.failed {
            return Err(Fault(libc::EIO));
        }
        if self.batch.is_none() {
            self.db.execute_batch("BEGIN IMMEDIATE")?;
            self.batch = Some(Instant::now());
        }
        self.db.execute_batch("SAVEPOINT op")?;
        let outcome = f(self);
        let close = if outcome.is_ok() {
            "RELEASE op"
        } else {
            "ROLLBACK TO op; RELEASE op"
        };
        if self.db.execute_batch(close).is_err() || matches!(outcome, Err(Fault(libc::EIO))) {
            self.failed = true;
            return Err(Fault(libc::EIO));
        }
        self.pending += cost.max(8192);
        if self.pending >= 4 * 1024 * 1024 || self.due() {
            self.flush()?;
        }
        outcome
    }
    pub fn due(&self) -> bool {
        self.batch
            .is_some_and(|at| at.elapsed() >= Duration::from_millis(125))
    }
    pub fn flush(&mut self) -> Result<()> {
        if self.failed {
            return Err(Fault(libc::EIO));
        }
        if self.batch.is_some() {
            if let Err(err) = self.db.execute_batch("UPDATE state SET seq=seq+1; COMMIT;") {
                self.failed = true;
                return Err(err.into());
            }
            self.batch = None;
            self.pending = 0;
        }
        Ok(())
    }
    pub fn stats(&self) -> Result<Stats> {
        let mut s = self.one(
            "SELECT seq,capacity,files,used,entries FROM state WHERE id=1",
            [],
            |r| {
                Ok(Stats {
                    seq: r.get(0)?,
                    capacity: r.get(1)?,
                    files: r.get(2)?,
                    used: r.get(3)?,
                    entries: r.get(4)?,
                    physical: 0,
                })
            },
        )?;
        for file in ["disk.db", "disk.db-wal", "disk.db-shm"] {
            if let Ok(m) = fs::symlink_metadata(self.dir.join(file)) {
                s.physical += m.blocks() * 512
            }
        }
        Ok(s)
    }
    /// An offline copy must be self-contained even after an unclean exit.
    pub fn prepare_copy(&self) -> AnyResult<()> {
        ensure!(self.batch.is_none() && !self.failed);
        let code: i64 = self
            .db
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        ensure!(code == 0);
        self.verify()
    }
    pub fn verify(&self) -> AnyResult<()> {
        ensure!(self
            .db
            .prepare("PRAGMA cipher_integrity_check")?
            .query([])?
            .next()?
            .is_none());
        ensure!(self.one("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? == "ok");
        ensure!(self
            .db
            .prepare("PRAGMA foreign_key_check")?
            .query([])?
            .next()?
            .is_none());
        ensure!(self.one("SELECT used=(SELECT SUM(length) FROM node) AND entries=(SELECT SUM(max(1,links)) FROM node) FROM state",[],|r|r.get::<_,bool>(0))?);
        ensure!(!self.one(
            "SELECT EXISTS(SELECT 1 FROM (SELECT first,
                     lag(stop) over (PARTITION BY inode ORDER BY first) AS previous FROM discarded)
                     WHERE previous>first)",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }
    pub fn attr(&self, id: u64) -> Result<Attr> {
        self.one("SELECT id,kind,mode,length,atime,mtime,ctime,CASE WHEN kind=2 THEN 2+subdirs ELSE links END FROM node n WHERE id=?",[id], |r|Ok(Attr{
            id:r.get(0)?,kind:r.get(1)?,mode:r.get(2)?,size:r.get(3)?,at:r.get(4)?,mt:r.get(5)?,ct:r.get(6)?,nlink:r.get(7)?
        }))
    }
    pub fn lookup(&self, parent: u64, name: &[u8]) -> Result<u64> {
        self.one(
            "SELECT child FROM entry WHERE parent=? AND name=?",
            params![parent, name],
            |r| r.get(0),
        )
    }
    fn ensure_dir(&self, id: u64) -> Result<()> {
        if self.one("SELECT kind FROM node WHERE id=? AND links>0", [id], |r| {
            r.get::<_, i64>(0)
        })? != DIR
        {
            return Err(Fault(libc::ENOTDIR));
        }
        Ok(())
    }
    fn attach(&self, parent: u64, name: &[u8], id: u64) -> Result<()> {
        name_ok(name)?;
        self.ensure_dir(parent)?;
        self.exec(
            "INSERT INTO entry(parent,name,child) VALUES (?,?,?)",
            params![parent, name, id],
        )?;
        self.bump(parent)
    }
    fn bump(&self, parent: u64) -> Result<()> {
        self.exec(
            "UPDATE node SET mtime=?1,ctime=?1 WHERE id=?2",
            params![now(), parent],
        )?;
        Ok(())
    }
    pub fn create(
        &mut self,
        parent: u64,
        name: &[u8],
        kind: i64,
        mode: u16,
        target: Option<&[u8]>,
    ) -> Result<Attr> {
        self.mutate(0,|s|{
            if !matches!(kind, FILE | DIR | LINK) || (kind==LINK)!=target.is_some(){return Err(Fault(libc::EINVAL))}
            let len=target.map_or(0,|v|v.len());
            if len>4095{return Err(Fault(libc::ENAMETOOLONG))}
            s.exec("INSERT INTO node(kind,mode,atime,mtime,ctime,length,target) VALUES(?1,?2,?3,?3,?3,?4,?5)",params![kind,mode&0o777,now(),len as u64,target])?;
            let id=s.db.last_insert_rowid() as u64;
            s.attach(parent,name,id)?;
            s.attr(id)
        })
    }
    pub fn hardlink(&mut self, id: u64, parent: u64, name: &[u8]) -> Result<Attr> {
        self.mutate(0, |s| {
            let a = s.attr(id)?;
            if a.kind == DIR || a.nlink == 0 {
                return Err(Fault(libc::EPERM));
            }
            s.attach(parent, name, id)?;
            s.exec("UPDATE node SET ctime=? WHERE id=?", params![now(), id])?;
            s.attr(id)
        })
    }
    pub fn target(&self, id: u64) -> Result<Vec<u8>> {
        self.one("SELECT target FROM node WHERE id=? AND kind=3", [id], |r| {
            r.get(0)
        })
    }
    // Intervals are disjoint half-open page ranges. A later truncation masks
    // the complete tail, including old intervals left by partial rewrites.
    fn discard_from(&self, id: u64, first: u64, old_len: u64) -> Result<()> {
        let (from, stop) = self.one(
            "SELECT coalesce(min(first),?2),coalesce(max(stop),0)
            FROM discarded WHERE inode=?1 AND stop>=?2",
            params![id, first],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)),
        )?;
        let until = stop.max(old_len.div_ceil(CHUNK as u64));
        if first >= until {
            return Ok(());
        }
        self.exec(
            "DELETE FROM discarded WHERE inode=? AND stop>=?",
            params![id, first],
        )?;
        self.exec(
            "INSERT INTO discarded VALUES(?,?,?)",
            params![id, from.min(first), until],
        )?;
        Ok(())
    }
    fn reveal(&self, id: u64, page: u64) -> Result<()> {
        let range:Option<(u64,u64)>=self.db.prepare_cached(
            "SELECT first,stop FROM discarded WHERE inode=? AND first<=? ORDER BY first DESC LIMIT 1")?
            .query_row(params![id,page],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((lo, hi)) = range {
            if page < hi {
                self.exec(
                    "DELETE FROM discarded WHERE inode=? AND first=?",
                    params![id, lo],
                )?;
                if lo < page {
                    self.exec("INSERT INTO discarded VALUES(?,?,?)", params![id, lo, page])?;
                }
                if page + 1 < hi {
                    self.exec(
                        "INSERT INTO discarded VALUES(?,?,?)",
                        params![id, page + 1, hi],
                    )?;
                }
            }
        }
        Ok(())
    }
    /// One bounded batch per maintenance tick. New writes remove their page
    /// from the discard set in the very same savepoint as the new content.
    pub fn reclaim(&mut self) -> Result<bool> {
        let item: Option<(u64, u64, u64)> = self
            .db
            .prepare_cached("SELECT inode,first,stop FROM discarded ORDER BY inode,first LIMIT 1")?
            .query_row([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((id, lo, hi)) = item else {
            return Ok(false);
        };
        self.mutate(16*CHUNK,|s|{
            // Seek over sparse holes, then erase at most 1 MiB of content.
            let end=s.db.prepare_cached("SELECT page FROM sector WHERE inode=? AND page>=? AND page<? ORDER BY page LIMIT 1 OFFSET 16")?
                .query_row(params![id,lo,hi],|r|r.get::<_,u64>(0)).optional()?.unwrap_or(hi);
            s.exec("DELETE FROM sector WHERE inode=? AND page>=? AND page<?",params![id,lo,end])?;
            if end<hi{
                s.exec("UPDATE discarded SET first=? WHERE inode=? AND first=?",params![end,id,lo])?;
            }else{
                s.exec("DELETE FROM discarded WHERE inode=? AND first=?",params![id,lo])?;
                if !s.opened.contains_key(&id){
                    s.exec("DELETE FROM node WHERE id=?1 AND links=0 AND NOT EXISTS(SELECT 1 FROM discarded WHERE inode=?1)",[id])?;
                }
            }
            Ok(())
        })?;
        self.flush()?;
        Ok(true)
    }

    fn collect(&self, id: u64) -> Result<()> {
        if self.opened.contains_key(&id) {
            return Ok(());
        }
        let len: Option<u64> = self
            .db
            .prepare_cached("SELECT length FROM node WHERE id=? AND links=0")?
            .query_row([id], |r| r.get(0))
            .optional()?;
        if let Some(len) = len {
            if len > 4 * CHUNK as u64
                || self.one(
                    "SELECT EXISTS(SELECT 1 FROM discarded WHERE inode=?)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                self.discard_from(id, 0, len)?;
                self.exec("UPDATE node SET length=0 WHERE id=?", [id])?;
            } else {
                self.exec("DELETE FROM node WHERE id=?", [id])?;
            }
        }
        Ok(())
    }
    fn detach(&self, parent: u64, name: &[u8], directory: bool) -> Result<()> {
        let id = self.lookup(parent, name)?;
        let kind: i64 = self.one("SELECT kind FROM node WHERE id=?", [id], |r| r.get(0))?;
        if directory != (kind == DIR) {
            return Err(Fault(if directory {
                libc::ENOTDIR
            } else {
                libc::EISDIR
            }));
        }
        if directory
            && self.one(
                "SELECT EXISTS(SELECT 1 FROM entry WHERE parent=?)",
                [id],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(Fault(libc::ENOTEMPTY));
        }
        self.exec(
            "DELETE FROM entry WHERE parent=? AND name=?",
            params![parent, name],
        )?;
        self.exec("UPDATE node SET ctime=? WHERE id=?", params![now(), id])?;
        self.collect(id)?;
        self.bump(parent)
    }
    pub fn remove(&mut self, parent: u64, name: &[u8], directory: bool) -> Result<()> {
        self.mutate(0, |s| s.detach(parent, name, directory))
    }
    pub fn parent(&self, id: u64) -> Result<u64> {
        if id == ROOT {
            return Ok(ROOT);
        }
        self.one("SELECT parent FROM entry WHERE child=?", [id], |r| r.get(0))
    }
    pub fn rename(
        &mut self,
        p: u64,
        n: &[u8],
        dest: u64,
        name: &[u8],
        no_replace: bool,
    ) -> Result<()> {
        self.mutate(0, |s| {
            name_ok(name)?;
            let id = s.lookup(p, n)?;
            let is_dir = s.one("SELECT kind=2 FROM node WHERE id=?", [id], |r| {
                r.get::<_, bool>(0)
            })?;
            s.ensure_dir(dest)?;
            if is_dir {
                let mut up = dest;
                while up != ROOT {
                    if up == id {
                        return Err(Fault(libc::EINVAL));
                    }
                    up = s.parent(up)?;
                }
            }
            match s.lookup(dest, name) {
                Ok(_) if no_replace => return Err(Fault(libc::EEXIST)),
                Ok(to) if to == id => return Ok(()),
                Ok(_) => s.detach(dest, name, is_dir)?,
                Err(Fault(libc::ENOENT)) => {}
                Err(e) => return Err(e),
            }
            s.exec(
                "UPDATE entry SET parent=?,name=? WHERE parent=? AND name=?",
                params![dest, name, p, n],
            )?;
            s.exec("UPDATE node SET ctime=? WHERE id=?", params![now(), id])?;
            s.bump(p)?;
            s.bump(dest)
        })
    }
    pub fn directory(&self, id: u64, after: u64) -> Result<Vec<Entry>> {
        let mut stmt=self.db.prepare_cached("SELECT e.cookie,e.name,e.child,n.kind FROM entry e JOIN node n ON n.id=e.child WHERE e.parent=? AND e.cookie>? ORDER BY e.cookie LIMIT 512")?;
        let rows = stmt.query_map(params![id, after], |r| {
            Ok(Entry {
                cookie: r.get(0)?,
                name: r.get(1)?,
                ino: r.get(2)?,
                kind: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    pub fn acquire(&mut self, id: u64) -> Result<()> {
        if self.one("SELECT kind FROM node WHERE id=?", [id], |r| {
            r.get::<_, i64>(0)
        })? != FILE
        {
            return Err(Fault(libc::EISDIR));
        }
        *self.opened.entry(id).or_default() += 1;
        Ok(())
    }
    pub fn release(&mut self, id: u64) -> Result<()> {
        let Some(count) = self.opened.get_mut(&id) else {
            return Err(Fault(libc::EBADF));
        };
        *count -= 1;
        if *count == 0 {
            self.opened.remove(&id);
            if self.one("SELECT links=0 FROM node WHERE id=?", [id], |r| {
                r.get::<_, bool>(0)
            })? {
                self.mutate(0, |s| s.collect(id))?;
            }
        }
        Ok(())
    }
    fn size(&self, id: u64) -> Result<u64> {
        self.one("SELECT length FROM node WHERE id=? AND kind=1", [id], |r| {
            r.get(0)
        })
    }
    pub fn change(&mut self, id: u64, c: Change) -> Result<Attr> {
        self.mutate(0,|s|{
            if let Some(len)=c.size{
                if len>65536<<20{return Err(Fault(libc::EFBIG))}
                let old=s.size(id)?;
                let n=len/(CHUNK as u64);
                let left=len%CHUNK as u64;
                if len<old{
                    let first=n+u64::from(left>0);
                    let stop=old.div_ceil(CHUNK as u64);
                    if stop-first<=4{
                        s.exec("DELETE FROM sector WHERE inode=? AND page>=? AND page<?",params![id,first,stop])?;
                    }else{
                        s.discard_from(id,first,old)?;
                    }
                    if left!=0{s.exec("UPDATE sector SET data=substr(data,1,?) WHERE inode=? AND page=?",params![left,id,n])?;}
                }
                s.exec("UPDATE node SET length=?,mtime=? WHERE id=?",params![len,now(),id])?;
            }
            s.exec("UPDATE node SET mode=coalesce(?,mode),atime=coalesce(?,atime),mtime=coalesce(?,mtime),ctime=? WHERE id=?",
                params![c.mode.map(|m|m&0o777),c.at,c.mt,now(),id])?;
            s.attr(id)
        })
    }
    pub fn read(&self, id: u64, offset: u64, size: u32) -> Result<Vec<u8>> {
        if size > 4 * 1024 * 1024 {
            return Err(Fault(libc::EINVAL));
        }
        let len = self.size(id)?.saturating_sub(offset).min(size as u64) as usize;
        if len == 0 {
            return Ok(vec![]);
        }
        let mut data = vec![0u8; len];
        let first = offset / CHUNK as u64;
        let end = (offset + len as u64 - 1) / CHUNK as u64;
        let mut stmt = self
            .db
            .prepare_cached("SELECT page,data FROM block WHERE inode=? AND page BETWEEN ? AND ?")?;
        let mut rows = stmt.query(params![id, first, end])?;
        while let Some(r) = rows.next()? {
            let page: u64 = r.get(0)?;
            let b = r.get_ref(1)?.as_blob().map_err(|_| Fault(libc::EIO))?;
            let start = page * CHUNK as u64;
            let skip = offset.saturating_sub(start) as usize;
            let at = start.saturating_sub(offset) as usize;
            let count = b.len().saturating_sub(skip).min(len - at);
            if count != 0 {
                data[at..at + count].copy_from_slice(&b[skip..skip + count]);
            }
        }
        Ok(data)
    }
    pub fn write(&mut self, id: u64, offset: u64, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        if bytes.len() > 4 * 1024 * 1024 {
            return Err(Fault(libc::EINVAL));
        }
        let end = offset
            .checked_add(bytes.len() as u64)
            .ok_or(Fault(libc::EFBIG))?;
        if end > 65536 << 20 {
            return Err(Fault(libc::EFBIG));
        }
        self.mutate(bytes.len(),|s|{
            if s.exec("UPDATE node SET length=max(length,?1),mtime=?2,ctime=?2 WHERE id=?3 AND kind=1",params![end,now(),id])?!=1{return Err(Fault(libc::EBADF))}
            let mut remaining=bytes;
            let mut pos=offset;
            while !remaining.is_empty(){
                let page=pos/CHUNK as u64;
                let start=pos as usize%CHUNK;
                let n=remaining.len().min(CHUNK-start);
                let full;
                let piece=if n==CHUNK{&remaining[..n]}else{
                    let mut b:Vec<u8>=s.db.prepare_cached("SELECT data FROM block WHERE inode=? AND page=?")?
                        .query_row(params![id,page],|r|r.get(0)).optional()?.unwrap_or_default();
                    if b.len()<start+n{b.resize(start+n,0)}
                    b[start..start+n].copy_from_slice(&remaining[..n]);
                    full=b;
                    full.as_slice()
                };
                s.exec("INSERT INTO sector(inode,page,data) VALUES(?,?,?) ON CONFLICT(inode,page) DO UPDATE SET data=excluded.data",params![id,page,piece])?;
                s.reveal(id,page)?;
                remaining=&remaining[n..];pos+=n as u64;
            }
            Ok(())
        })
    }
}

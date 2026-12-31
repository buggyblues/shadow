//! One private, node-local mount per active lease. Only the guest's UID can
//! access the FUSE superblock. The guest never receives /dev/fuse or a key.
use crate::store::{self, Attr, Change, Fault, Store};
use fuser::*;
use std::{
    ffi::OsStr,
    os::unix::ffi::OsStrExt,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const TTL: Duration = Duration::from_secs(1);
const GEN: Generation = Generation(1);
fn kind(code: i64) -> FileType {
    match code {
        store::DIR => FileType::Directory,
        store::LINK => FileType::Symlink,
        _ => FileType::RegularFile,
    }
}
fn ns(time: TimeOrNow) -> i64 {
    store::nanos(match time {
        TimeOrNow::SpecificTime(t) => t,
        TimeOrNow::Now => SystemTime::now(),
    })
}
fn stamp(n: i64) -> SystemTime {
    UNIX_EPOCH + Duration::from_nanos(n.max(0) as u64)
}
pub struct Drive {
    uid: u32,
    gid: u32,
    pub db: Arc<Mutex<Store>>,
}
impl Drive {
    pub fn new(db: Arc<Mutex<Store>>) -> Self {
        Self {
            db,
            uid: unsafe { libc::geteuid() },
            gid: unsafe { libc::getegid() },
        }
    }
    fn run<T>(&self, f: impl FnOnce(&mut Store) -> store::Result<T>) -> store::Result<T> {
        let mut db = self.db.lock().map_err(|_| Fault(libc::EIO))?;
        if db.failed {
            return Err(Fault(libc::EIO));
        }
        f(&mut db)
    }
    fn file(&self, a: Attr) -> FileAttr {
        FileAttr {
            ino: INodeNo(a.id),
            size: a.size,
            blocks: a.size.div_ceil(512),
            atime: stamp(a.at),
            mtime: stamp(a.mt),
            ctime: stamp(a.ct),
            crtime: stamp(a.ct),
            kind: kind(a.kind),
            perm: a.mode,
            nlink: a.nlink,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }
    fn list(
        &self,
        id: u64,
        offset: u64,
        mut add: impl FnMut(u64, u64, i64, &OsStr) -> store::Result<bool>,
    ) -> store::Result<()> {
        if offset == 0 && add(id, 1, store::DIR, OsStr::new("."))? {
            return Ok(());
        }
        if offset < 2 && add(self.run(|s| s.parent(id))?, 2, store::DIR, OsStr::new(".."))? {
            return Ok(());
        }
        for e in self.run(|s| s.directory(id, offset.saturating_sub(2)))? {
            if add(e.ino, e.cookie + 2, e.kind, OsStr::from_bytes(&e.name))? {
                break;
            }
        }
        Ok(())
    }
}
macro_rules! answer{
    ($result:expr,$reply:ident,$value:pat => $body:expr) => {
        match $result{Ok($value)=>$body,Err(Fault(errno))=>$reply.error(Errno::from_i32(errno))}
    };
    ($result:expr,$reply:ident) => { answer!($result,$reply,()=> $reply.ok()) };
}
impl Filesystem for Drive {
    fn lookup(&self, _: &Request, p: INodeNo, n: &OsStr, r: ReplyEntry) {
        answer!(self.run(|s|s.attr(s.lookup(p.0,n.as_bytes())?)),r,a=>r.entry(&TTL,&self.file(a),GEN))
    }
    fn getattr(&self, _: &Request, id: INodeNo, _: Option<FileHandle>, r: ReplyAttr) {
        answer!(self.run(|s|s.attr(id.0)),r,a=>r.attr(&TTL,&self.file(a)))
    }
    fn setattr(
        &self,
        _: &Request,
        id: INodeNo,
        c: SetAttr,
        _: Option<FileHandle>,
        _: bool,
        r: ReplyAttr,
    ) {
        if c.uid.is_some_and(|x| x != self.uid) || c.gid.is_some_and(|x| x != self.gid) {
            return r.error(Errno::EPERM);
        }
        let change = Change {
            size: c.size,
            mode: c.mode.map(|m| m.bits()),
            at: c.atime.map(ns),
            mt: c.mtime.map(ns),
        };
        answer!(self.run(|s|s.change(id.0,change)),r,a=>r.attr(&TTL,&self.file(a)))
    }
    fn mkdir(
        &self,
        _: &Request,
        p: INodeNo,
        n: &OsStr,
        m: Mode,
        _: Mode,
        _: Owner,
        _: &[SecurityContext<'_>],
        r: ReplyEntry,
    ) {
        answer!(self.run(|s|s.create(p.0,n.as_bytes(),store::DIR,m.bits(),None)),r,a=>r.entry(&TTL,&self.file(a),GEN))
    }
    fn mknod(
        &self,
        _: &Request,
        p: INodeNo,
        n: &OsStr,
        ty: FileType,
        m: Mode,
        _: Mode,
        _: u32,
        _: Owner,
        _: &[SecurityContext<'_>],
        r: ReplyEntry,
    ) {
        if ty != FileType::RegularFile {
            return r.error(Errno::EPERM);
        }
        answer!(self.run(|s|s.create(p.0,n.as_bytes(),store::FILE,m.bits(),None)),r,a=>r.entry(&TTL,&self.file(a),GEN))
    }
    fn create(
        &self,
        _: &Request,
        p: INodeNo,
        n: &OsStr,
        m: Mode,
        _: Mode,
        _: OpenFlags,
        _: bool,
        _: Owner,
        _: &[SecurityContext<'_>],
        r: ReplyCreate,
    ) {
        answer!(self.run(|s|{
            let a=s.create(p.0,n.as_bytes(),store::FILE,m.bits(),None)?;
            s.acquire(a.id)?;Ok(a)
        }),r,a=>r.created(&TTL,&self.file(a.clone()),GEN,FileHandle(a.id),FopenFlags::empty()))
    }
    fn unlink(&self, _: &Request, p: INodeNo, n: &OsStr, r: ReplyEmpty) {
        answer!(self.run(|s| s.remove(p.0, n.as_bytes(), false)), r)
    }
    fn rmdir(&self, _: &Request, p: INodeNo, n: &OsStr, r: ReplyEmpty) {
        answer!(self.run(|s| s.remove(p.0, n.as_bytes(), true)), r)
    }
    fn symlink(
        &self,
        _: &Request,
        p: INodeNo,
        n: &OsStr,
        target: &Path,
        _: Owner,
        _: &[SecurityContext<'_>],
        r: ReplyEntry,
    ) {
        answer!(self.run(|s|s.create(p.0,n.as_bytes(),store::LINK,0o777,Some(target.as_os_str().as_bytes()))),r,a=>r.entry(&TTL,&self.file(a),GEN))
    }
    fn readlink(&self, _: &Request, id: INodeNo, r: ReplyData) {
        answer!(self.run(|s|s.target(id.0)),r,b=>r.data(&b))
    }
    fn link(&self, _: &Request, id: INodeNo, p: INodeNo, n: &OsStr, r: ReplyEntry) {
        answer!(self.run(|s|s.hardlink(id.0,p.0,n.as_bytes())),r,a=>r.entry(&TTL,&self.file(a),GEN))
    }
    fn rename(
        &self,
        _: &Request,
        p: INodeNo,
        n: &OsStr,
        d: INodeNo,
        name: &OsStr,
        flags: RenameFlags,
        _: Option<Owner>,
        r: ReplyEmpty,
    ) {
        if !(flags - RenameFlags::RENAME_NOREPLACE).is_empty() {
            return r.error(Errno::EINVAL);
        }
        answer!(
            self.run(|s| s.rename(p.0, n.as_bytes(), d.0, name.as_bytes(), !flags.is_empty())),
            r
        )
    }
    fn open(&self, _: &Request, id: INodeNo, flags: OpenFlags, _: bool, r: ReplyOpen) {
        answer!(self.run(|s|{
            if flags.0 & libc::O_TRUNC!=0{s.change(id.0,Change{size:Some(0),..Default::default()})?;}
            s.acquire(id.0)
        }),r,()=>r.opened(FileHandle(id.0),FopenFlags::empty()))
    }
    fn read(
        &self,
        _: &Request,
        id: INodeNo,
        _: FileHandle,
        offset: u64,
        len: u32,
        _: OpenFlags,
        _: Option<LockOwner>,
        r: ReplyData,
    ) {
        answer!(self.run(|s|s.read(id.0,offset,len)),r,b=>r.data(&b))
    }
    fn write(
        &self,
        _: &Request,
        id: INodeNo,
        _: FileHandle,
        offset: u64,
        data: &[u8],
        _: WriteFlags,
        flags: OpenFlags,
        _: Option<LockOwner>,
        r: ReplyWrite,
    ) {
        answer!(self.run(|s|{s.write(id.0,offset,data)?;
            if flags.0 & (libc::O_SYNC|libc::O_DSYNC)!=0{s.flush()?}Ok(())
        }),r,()=>r.written(data.len() as u32))
    }
    fn release(
        &self,
        _: &Request,
        id: INodeNo,
        _: FileHandle,
        _: OpenFlags,
        _: Option<LockOwner>,
        _: bool,
        r: ReplyEmpty,
    ) {
        answer!(self.run(|s| s.release(id.0)), r)
    }
    fn fsync(&self, _: &Request, _: INodeNo, _: FileHandle, _: bool, r: ReplyEmpty) {
        answer!(self.run(Store::flush), r)
    }
    fn fsyncdir(&self, _: &Request, _: INodeNo, _: FileHandle, _: bool, r: ReplyEmpty) {
        answer!(self.run(Store::flush), r)
    }
    fn statfs(&self, _: &Request, _: INodeNo, r: ReplyStatfs) {
        answer!(self.run(|s|s.stats()),r,a=>{
            let free=(a.capacity-a.used)/4096;
            r.statfs(a.capacity/4096,free,free,a.files,a.files-a.entries,4096,255,4096)
        })
    }
    fn readdir(&self, _: &Request, id: INodeNo, _: FileHandle, offset: u64, mut r: ReplyDirectory) {
        answer!(
            self.list(id.0, offset, |i, c, k, n| Ok(r.add(
                INodeNo(i),
                c,
                kind(k),
                n
            ))),
            r
        )
    }
    fn readdirplus(
        &self,
        _: &Request,
        id: INodeNo,
        _: FileHandle,
        offset: u64,
        mut r: ReplyDirectoryPlus,
    ) {
        answer!(
            self.list(id.0, offset, |i, c, _, n| {
                let a = self.run(|s| s.attr(i))?;
                Ok(r.add(c, n, &TTL, &self.file(a), GEN))
            }),
            r
        )
    }
}

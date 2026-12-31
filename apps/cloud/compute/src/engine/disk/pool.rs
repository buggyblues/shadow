//! Local operator provisioned project quotas. Only initialization needs privilege.
//! The controller can name a numbered slot but never a path, image or project ID.
use super::*;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
#[cfg(target_os = "linux")]
mod linux;

const MANIFEST: &str = "ninoid-pool.json";
const GUEST: u32 = 1000;
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Pool {
    root: PathBuf,
    id: String,
    filesystem: String,
    slots: u16,
    mib: u64,
    inodes: u64,
    owner: u32,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Contract {
    id: String,
    slots: u16,
    mib: u64,
    inodes: u64,
}
impl Contract {
    pub(super) fn destination(&self) -> Result<Pool> {
        let root = std::env::var_os("NINOID_DISK_POOL").context("restore_requires_disk_pool")?;
        let target = Pool::load(Path::new(&root))?;
        ensure!(
            target.id != self.id
                && target.mib == self.mib
                && target.inodes == self.inodes
                && target.slots >= self.slots,
            "restore_pool_mismatch"
        );
        target.check()?;
        for i in 0..=target.slots {
            ensure!(
                matches!(target.owner_at(i)?, Owner::Free { .. }),
                "restore_requires_empty_pool"
            );
        }
        Ok(target)
    }
}
#[derive(clap::Subcommand)]
pub enum Command {
    /// Initialize an empty dedicated mount. Never formats or mounts a device
    Init {
        root: PathBuf,
        #[arg(long)]
        node_uid: u32,
        #[arg(long)]
        slots: u16,
        /// Hard limit in MiB per home. One additional slot is reserved for probes
        #[arg(long)]
        mib: u64,
        /// Hard inode limit per home, including metadata directories
        #[arg(long)]
        inodes: u64,
    },
    /// Verify the mount, inheritance, byte and inode limits without changing state
    Check { root: PathBuf },
}
impl Command {
    pub fn run(self) -> Result<Value> {
        let pool = match self {
            Self::Init {
                root,
                node_uid,
                slots,
                mib,
                inodes,
            } => {
                let pool = Pool {
                    filesystem: mount(&root)?,
                    root,
                    id: format!("{:032x}", rand::random::<u128>()),
                    owner: node_uid,
                    slots,
                    mib,
                    inodes,
                };
                pool.shape()?;
                #[cfg(target_os = "linux")]
                linux::initialize(&pool)?;
                pool
            }
            Self::Check { root } => Pool::load(&root)?,
        };
        pool.check()?;
        let mut result = pool.public();
        result["filesystem"] = json!(pool.filesystem);
        result["verified"] = json!(true);
        Ok(result)
    }
}
fn directory(path: &Path, owner: u32, mode: u32) -> Result<u64> {
    let m = fs::symlink_metadata(path).context("disk_missing")?;
    ensure!(
        m.is_dir() && m.uid() == owner && m.mode() & 0o7777 == mode,
        "disk_ownership_mismatch"
    );
    Ok(m.ino())
}
fn mount(root: &Path) -> Result<String> {
    let path = root.to_str().context("invalid_pool_root")?;
    ensure!(
        root.is_absolute()
            && path.len() > 1
            && path.len() <= 220
            && path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
            && fs::canonicalize(root)?.as_os_str() == root.as_os_str(),
        "invalid_pool_root"
    );
    directory(root, 0, 0o755)?;
    let mounts =
        fs::read_to_string("/proc/self/mountinfo").context("linux_project_quotas_required")?;
    inspect_mount(path, &mounts)
}
fn inspect_mount(root: &str, info: &str) -> Result<String> {
    let mut matched = None;
    let nested = format!("{root}/");
    for line in info.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        let (a, b): (Vec<_>, Vec<_>) = (
            left.split_whitespace().collect(),
            right.split_whitespace().collect(),
        );
        if a.len() < 6 || b.len() < 3 {
            continue;
        }
        ensure!(!a[4].starts_with(&nested), "nested_pool_mount");
        if a[4] != root {
            continue;
        }
        let flags: Vec<_> = a[5].split(',').collect();
        ensure!(
            matched.is_none()
                && a[3] == "/"
                && matches!(b[0], "xfs" | "ext4")
                && ["rw", "nosuid", "nodev"].iter().all(|v| flags.contains(v))
                && !flags.contains(&"noexec")
                && b[2].split(',').any(|x| matches!(x, "prjquota" | "pquota"))
                && !b[2]
                    .split(',')
                    .any(|x| matches!(x, "pqnoenforce" | "qnoenforce" | "prjquota_noenforce")),
            "unsafe_quota_mount"
        );
        matched = Some(b[0].to_owned());
    }
    matched.context("quota_mount_missing")
}

impl Pool {
    fn shape(&self) -> Result<()> {
        ensure!(
            (1..=128).contains(&self.slots)
                && (32..=16_777_216).contains(&self.mib)
                && (256..=100_000_000).contains(&self.inodes)
                && self.owner != 0
                && self.owner != u32::MAX
                && self.id.len() == 32
                && self.id.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid_disk_pool"
        );
        Ok(())
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub(super) fn contract(&self) -> Contract {
        Contract {
            id: self.id.clone(),
            slots: self.slots,
            mib: self.mib,
            inodes: self.inodes,
        }
    }
    pub fn public(&self) -> Value {
        json!(self.contract())
    }
    fn owner_at(&self, i: u16) -> Result<Owner> {
        let path = self.root.join("leases").join(i.to_string());
        let m = path.symlink_metadata().context("disk_missing")?;
        ensure!(
            m.is_file() && m.uid() == self.owner && m.mode() & 0o7777 == 0o600 && m.len() <= 512,
            "disk_ownership_mismatch"
        );
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }
    fn read(root: &Path) -> Result<Self> {
        let filesystem = mount(root)?;
        let file = root.join(MANIFEST);
        let m = fs::symlink_metadata(&file)?;
        ensure!(
            m.is_file() && m.uid() == 0 && m.mode() & 0o7777 == 0o444 && m.len() < 2048,
            "invalid_pool_manifest"
        );
        let pool: Self = serde_json::from_slice(&fs::read(file)?)?;
        pool.shape()?;
        ensure!(
            pool.filesystem == filesystem && pool.root == root,
            "disk_pool_mismatch"
        );
        directory(&root.join("leases"), pool.owner, 0o700)?;
        Ok(pool)
    }
    pub fn load(root: &Path) -> Result<Self> {
        let pool = Self::read(root)?;
        ensure!(
            pool.owner == unsafe { libc::geteuid() },
            "wrong_disk_operator"
        );
        Ok(pool)
    }
    pub fn check(&self) -> Result<()> {
        ensure!(*self == Self::read(&self.root)?, "disk_pool_mismatch");
        for i in 0..=self.slots {
            self.meter(i)?;
            match self.owner_at(i)? {
                Owner::Active { inode, .. } | Owner::Free { inode, .. } => {
                    let m = self
                        .stage(i)
                        .join("home")
                        .symlink_metadata()
                        .context("disk_missing")?;
                    ensure!(
                        m.is_dir() && m.ino() == inode && m.uid() == GUEST,
                        "disk_ownership_mismatch"
                    );
                }
                // The previous node may have died between detach and reset.
                Owner::Clearing { .. } => {}
            }
        }
        Ok(())
    }
    fn slot(&self, i: u16) -> PathBuf {
        self.root.join(format!("slot-{i}"))
    }
    fn stage(&self, i: u16) -> PathBuf {
        self.slot(i).join("store")
    }
    fn meter(&self, i: u16) -> Result<Meter> {
        ensure!(i <= self.slots, "disk_slot_mismatch");
        directory(&self.slot(i), 0, 0o755)?;
        directory(&self.stage(i), GUEST, 0o711)?;
        #[cfg(target_os = "linux")]
        {
            linux::meter(self, i)
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err(anyhow!("linux_project_quotas_required"))
        }
    }
}
pub(super) struct Meter {
    pub bytes: u64,
    pub inodes: u64,
}

pub(super) struct Slot {
    pub pool: Pool,
    pub index: u16,
    image: String,
}
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
enum Owner {
    Active { name: String, inode: u64 },
    Clearing { name: String },
    Free { inode: u64, last: Option<String> },
}

pub(super) struct Guard<'a> {
    slot: &'a Slot,
    _lock: File,
    pub released: bool,
}
impl Guard<'_> {
    fn save(&self, record: &Owner) -> Result<()> {
        let base = self.slot.pool.root.join("leases");
        let temp = base.join(format!("{}.pending", self.slot.index));
        let mut out = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600)
            .open(&temp)?;
        out.write_all(&serde_json::to_vec(record)?)?;
        out.sync_all()?;
        fs::rename(temp, self.slot.record())?;
        File::open(base)?.sync_all()?;
        Ok(())
    }
    pub fn clearing(&self, name: &str) -> Result<()> {
        self.save(&Owner::Clearing { name: name.into() })
    }
    pub async fn release(&self, name: &str) -> Result<()> {
        let slot = self.slot;
        // The same deterministic name prevents a retry from racing a cleanup
        // still running after a Node Manager crash. Never expose the staging
        // directory to a work container, even during backup or restore.
        let stage = slot.pool.stage(slot.index);
        let status = super::backup::offline_guest()
            .arg(format!(
                "type=bind,source={},target=/workspace,bind-recursive=disabled",
                stage.display()
            ))
            .arg(format!("--name={name}-clear"))
            .args([&slot.image, "pool-reset"])
            .stdin(std::process::Stdio::null())
            .status()
            .await?;
        ensure!(status.success(), "disk_cleanup_pending");
        slot.check()?;
        let inode = directory(&slot.home(), GUEST, 0o700)?;
        self.save(&Owner::Free {
            inode,
            last: Some(name.into()),
        })
    }
}

impl Slot {
    pub fn bind(
        pool: Option<&Pool>,
        index: Option<u16>,
        pool_id: Option<&str>,
        image: &str,
        probe: bool,
    ) -> Result<Option<Self>> {
        match (pool, index, pool_id) {
            (None, None, None) => Ok(None),
            (Some(p), Some(i), Some(id))
                if p.id == id
                    && (i == 0) == probe
                    && i <= p.slots
                    && image
                        .strip_prefix("sha256:")
                        .is_some_and(super::super::is_digest) =>
            {
                Ok(Some(Self {
                    pool: p.clone(),
                    index: i,
                    image: image.to_owned(),
                }))
            }
            _ => Err(anyhow!("disk_slot_mismatch")),
        }
    }
    pub fn home(&self) -> PathBuf {
        self.pool.stage(self.index).join("home")
    }
    fn record(&self) -> PathBuf {
        self.pool.root.join("leases").join(self.index.to_string())
    }
    pub fn check(&self) -> Result<Meter> {
        ensure!(
            Pool::load(&self.pool.root)? == self.pool,
            "disk_pool_mismatch"
        );
        self.pool.meter(self.index)
    }
    pub fn verify(&self, name: &str) -> Result<Meter> {
        let meter = self.check()?;
        let inode = directory(&self.home(), GUEST, 0o700)?;
        ensure!(
            self.pool.owner_at(self.index)?
                == Owner::Active {
                    name: name.into(),
                    inode
                },
            "disk_ownership_mismatch"
        );
        Ok(meter)
    }
    pub fn lock(
        &self,
        name: &str,
        initialized: bool,
        remove: bool,
        exists: bool,
    ) -> Result<Guard<'_>> {
        self.check()?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.record().with_extension("lock"))?;
        lock.try_lock().context("disk_in_use")?;
        let mut guard = Guard {
            slot: self,
            _lock: lock,
            released: false,
        };
        match self.pool.owner_at(self.index)? {
            Owner::Active { name: held, inode } => {
                let meta = self.home().symlink_metadata().context("disk_missing")?;
                ensure!(
                    held == name
                        && meta.is_dir()
                        && meta.uid() == GUEST
                        && meta.ino() == inode
                        && (remove || meta.mode() & 0o7777 == 0o700),
                    "disk_ownership_mismatch"
                );
            }
            Owner::Clearing { name: held } => {
                ensure!(remove && held == name, "disk_cleanup_pending");
            }
            Owner::Free { inode, last } => {
                // Missing metadata can never authorize a replacement for
                // a committed home or a volume already known to Docker.
                ensure!(
                    !exists && directory(&self.home(), GUEST, 0o700)? == inode,
                    "disk_ownership_mismatch"
                );
                if remove {
                    ensure!(
                        !initialized || last.as_deref() == Some(name),
                        "disk_missing"
                    );
                    guard.released = true;
                } else {
                    ensure!(
                        !initialized && last.as_deref() != Some(name),
                        "disk_missing"
                    );
                    guard.save(&Owner::Active {
                        name: name.into(),
                        inode,
                    })?;
                }
            }
        }
        Ok(guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_subtrees_nested_mounts_and_quota_accounting_without_enforcement() {
        let valid = "25 21 7:3 / /data rw,nosuid,nodev shared:12 - xfs /dev/loop1 rw,prjquota";
        assert_eq!(inspect_mount("/data", valid).unwrap(), "xfs");
        assert_eq!(
            inspect_mount("/data", &valid.replace("xfs", "ext4")).unwrap(),
            "ext4"
        );
        for bad in [
            valid.replace(" / /data", " /sub /data"),
            valid.replace("nodev", "noexec"),
            valid.replace("rw,nosuid", "ro,nosuid"),
            valid.replace("xfs", "overlay"),
            valid.replace("prjquota", "pqnoenforce"),
            valid.replace("prjquota", "prjquota,pqnoenforce"),
            valid.replace("prjquota", "usrquota"),
            valid.replace("/data", "/data-old"),
            format!("{valid}\n{valid}"),
            format!("{valid}\n{}", valid.replace("/data", "/data/slot-1/store")),
        ] {
            assert!(inspect_mount("/data", &bad).is_err());
        }
    }
    #[test]
    fn operator_fields_never_travel_to_the_controller_or_come_from_it() {
        let p = Pool {
            root: PathBuf::from("/test-only"),
            id: "f".repeat(32),
            filesystem: "ext4".into(),
            owner: 501,
            mib: 80,
            inodes: 4096,
            slots: 2,
        };
        let image = format!("sha256:{}", "b".repeat(64));
        assert!(p.shape().is_ok());
        assert_eq!(
            p.public(),
            json!({"id":p.id,"slots":2,"mib":80,"inodes":4096})
        );
        let bind = |i, probe| Slot::bind(Some(&p), Some(i), Some(&p.id), &image, probe);
        assert!(bind(0, true).is_ok());
        assert!(bind(0, false).is_err());
        assert!(bind(1, true).is_err());
        assert!(bind(3, false).is_err());
        assert!(Slot::bind(Some(&p), None, None, &image, false).is_err());
        assert!(Slot::bind(None, Some(1), Some(&p.id), &image, false).is_err());
        assert!(Slot::bind(Some(&p), Some(1), Some("../../test"), &image, false).is_err());
        assert!(Slot::bind(Some(&p), Some(1), Some(&p.id), "foreign", false).is_err());
        let v = Volume::bound("lab", "n1", 42, &"a".repeat(32), false, false)
            .unwrap()
            .pooled(Some(&p), Some(1), Some(&p.id), &image, false)
            .unwrap();
        assert_eq!(v.mount()["VolumeOptions"]["NoCopy"], true);
        let mut actual = json!({"Labels":v.labels,"Name":v.name,"Driver":"local","Scope":"local","Options":v.opts()});
        assert!(v.owns(&actual));
        actual["Options"]["device"] = json!("/test-only/slot-2/store/home");
        assert!(!v.owns(&actual));
        actual["Options"] = Value::Null;
        assert!(!v.owns(&actual));
    }
}

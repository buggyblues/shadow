//! Persist one self-hosted registration per private directory. Only the
//! account's immutable identifiers survive an explicit sign-out.
use anyhow::{anyhow, ensure, Result};
use ring::{
    aead::{self, Aad, LessSafeKey, Nonce},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use zeroize::{Zeroize, Zeroizing};

#[derive(Serialize, Deserialize, PartialEq, Eq, Clone)]
pub(crate) struct Site {
    pub owner: String,
    pub project: String,
    pub model: String,
    pub credential: String,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Session {
    pub access: String,
    pub refresh: String,
    pub expires: u64,
    pub earliest: u64,
    // If a refresh was interrupted, do not race or replay a rotating token.
    pub rotating: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub disconnecting: bool,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.access.zeroize();
        self.refresh.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Profile {
    pub host: String,
    pub registration: Option<String>,
    pub subject: Option<String>,
    pub site: Site,
    pub session: Option<Session>,
}
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow!("randomness unavailable"))?;
    Ok(bytes)
}
fn host_id() -> Result<String> {
    let mut id = random::<16>()?;
    id[6] = (id[6] & 0x0f) | 64;
    id[8] = (id[8] & 0x3f) | 128;
    let s = format!("{:032x}", u128::from_be_bytes(id));
    Ok(format!(
        "urn:uuid:{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}

impl Profile {
    pub fn binding(&self) -> Option<String> {
        let parts = [
            self.host.as_str(),
            self.registration.as_deref()?,
            self.subject.as_deref()?,
            self.site.credential.as_str(),
        ];
        let hash = Sha256::digest(serde_json::to_vec(&parts).ok()?);
        let mut binding = String::with_capacity(64);
        use std::fmt::Write;
        for b in hash {
            write!(binding, "{b:02x}").ok()?;
        }
        Some(binding)
    }
}
pub(crate) struct Storage {
    home: PathBuf,
    cipher: LessSafeKey,
    _lock: File,
}

const AAD: &[u8] = b"ninoid/self-hosted/chatgpt/v1";

impl Storage {
    pub fn new(home: &Path, key: &Path) -> Result<Self> {
        let owner = unsafe { libc::geteuid() };
        let m = home.symlink_metadata()?;
        ensure!(
            home.is_absolute()
                && home.canonicalize()? == home
                && m.is_dir()
                && m.uid() == owner
                && m.mode() & 0o077 == 0,
            "expected private state directory"
        );
        ensure!(
            !key.canonicalize()?.starts_with(home),
            "keep the key outside the state directory"
        );
        let lock = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(home.join("session.lock"))?;
        let lm = lock.metadata()?;
        ensure!(
            lm.uid() == owner && lm.mode() & 0o077 == 0 && lm.is_file() && lm.nlink() == 1,
            "invalid lock file"
        );
        lock.try_lock()
            .map_err(|_| anyhow!("session in use; stop the self-hosted broker first"))?;
        let secret = crate::binary_key::read_key(key)?;
        let cipher = LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &*secret)
                .map_err(|_| anyhow!("invalid session key"))?,
        );
        Ok(Self {
            home: home.to_owned(),
            cipher,
            _lock: lock,
        })
    }
    pub fn save(&self, data: &Profile) -> Result<()> {
        let mut buf = Zeroizing::new(serde_json::to_vec(data)?);
        let nonce = random::<12>()?;
        self.cipher
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(AAD),
                &mut *buf,
            )
            .map_err(|_| anyhow!("cannot protect session"))?;
        let tmp = self
            .home
            .join(format!(".{:032x}", u128::from_be_bytes(random::<16>()?)));
        let mut f = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&nonce)?;
        f.write_all(&buf)?;
        f.sync_all()?;
        fs::rename(tmp, self.home.join("session.enc"))?;
        File::open(&self.home)?.sync_all()?;
        Ok(())
    }
    pub fn read(&self) -> Result<Option<Profile>> {
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.home.join("session.enc"))
        {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let m = file.metadata()?;
        ensure!(
            m.uid() == unsafe { libc::geteuid() }
                && m.is_file()
                && m.nlink() == 1
                && m.mode() & 0o077 == 0
                && (29..=131072).contains(&m.len()),
            "invalid profile"
        );
        let mut buf = Zeroizing::new(Vec::new());
        file.take(131073).read_to_end(&mut buf)?;
        ensure!(buf.len() as u64 == m.len(), "profile changed");
        let nonce =
            Nonce::try_assume_unique_for_key(&buf[..12]).map_err(|_| anyhow!("invalid nonce"))?;
        let clear = self
            .cipher
            .open_in_place(nonce, Aad::from(AAD), &mut buf[12..])
            .map_err(|_| anyhow!("invalid protected profile"))?;
        Ok(Some(
            serde_json::from_slice(clear).map_err(|_| anyhow!("invalid profile format"))?,
        ))
    }
    pub fn open_or_register(&self, site: Site) -> Result<Profile> {
        if let Some(profile) = self.read()? {
            ensure!(profile.site == site, "different self-hosted profile");
            return Ok(profile);
        }
        let profile = Profile {
            site,
            host: host_id()?,
            registration: None,
            subject: None,
            session: None,
        };
        self.save(&profile)?;
        Ok(profile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};

    struct Lab {
        root: PathBuf,
        dir: PathBuf,
        key: PathBuf,
    }
    impl Lab {
        fn new() -> Self {
            let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
                "ninoid-{:032x}",
                u128::from_le_bytes(random().unwrap())
            ));
            let dir = root.join("profile");
            let key = root.join("key");
            for path in [&root, &dir] {
                fs::DirBuilder::new().mode(0o700).create(path).unwrap();
            }
            let mut file = File::options()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&key)
                .unwrap();
            file.write_all(&random::<32>().unwrap()).unwrap();
            Self { root, dir, key }
        }
        fn storage(&self) -> Result<Storage> {
            Storage::new(&self.dir, &self.key)
        }
    }
    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    pub(super) fn site() -> Site {
        Site {
            owner: "user".into(),
            project: "personal".into(),
            model: "model".into(),
            credential: "cred".into(),
        }
    }

    #[test]
    fn same_user_only_atomic_restore_and_signed_out_state() {
        let lab = Lab::new();
        let storage = lab.storage().unwrap();
        assert!(lab.storage().is_err());
        let mut p = storage.open_or_register(site()).unwrap();
        let id = p.host.clone();
        p.subject = Some("account".into());
        p.registration = Some("app".into());
        let binding = p.binding().unwrap();
        p.session = Some(Session {
            access: "private-access".into(),
            refresh: "private-refresh".into(),
            expires: 100,
            earliest: 10,
            rotating: true,
            paused: false,
            disconnecting: false,
        });
        storage.save(&p).unwrap();
        let path = lab.dir.join("session.enc");
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(8).any(|w| w == b"private-"));
        storage.save(&p).unwrap();
        assert_ne!(bytes, fs::read(&path).unwrap());
        drop(storage);
        let storage = lab.storage().unwrap();
        assert!(storage
            .open_or_register(Site {
                project: "foreign".into(),
                ..site()
            })
            .is_err());
        let mut restored = storage.open_or_register(site()).unwrap();
        assert!(restored.session.as_ref().unwrap().rotating);
        restored.session = None;
        storage.save(&restored).unwrap();
        drop(storage);
        let restored = lab.storage().unwrap().read().unwrap().unwrap();
        assert!(restored.session.is_none());
        assert_eq!(restored.host, id);
        assert_eq!(restored.binding().unwrap(), binding);
    }

    #[test]
    fn lost_key_tampering_and_unsafe_files_do_not_reset_identity() {
        let lab = Lab::new();
        let file = lab.dir.join("session.enc");
        lab.storage().unwrap().open_or_register(site()).unwrap();
        let bytes = fs::read(&file).unwrap();
        let other = Lab::new();
        let wrong = Storage::new(&lab.dir, &other.key).unwrap();
        assert!(wrong.open_or_register(site()).is_err());
        assert_eq!(bytes, fs::read(&file).unwrap());
        drop(wrong);
        let storage = lab.storage().unwrap();
        let mut bad = bytes.clone();
        bad[20] ^= 1;
        fs::write(&file, &bad).unwrap();
        assert!(storage.open_or_register(site()).is_err());
        fs::write(&file, &bytes[..29]).unwrap();
        assert!(storage.read().is_err());
        fs::write(&file, &bytes).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(storage.read().is_err());
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        let alias = lab.dir.join("alias");
        fs::hard_link(&file, &alias).unwrap();
        assert!(storage.read().is_err());
        fs::remove_file(&file).unwrap();
        symlink(&alias, &file).unwrap();
        assert!(storage.read().is_err());
        drop(storage);
        fs::set_permissions(&lab.key, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(lab.storage().is_err());
        assert!(Storage::new(&lab.dir, &alias).is_err());
    }
}

//! A bounded Linux home. The only filesystem touched here is a private
//! tmpfs inside a new guest. A controller commit publishes a whole revision.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ninoid_cloud::{digest, file_name, verified_chunk, CHUNK};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
};

const MAX_ENTRIES: usize = 4096;
const ROOT: &str = "/data";

fn valid(name: &str) -> bool {
    file_name(name) && name.split('/').count() <= 32
}

// Follow only our own open directory descriptor. O_NOFOLLOW applies to
// each lookup separately, including when a shell changes a parent name.
fn encode(
    dir: &Path,
    prefix: &str,
    out: &mut Vec<u8>,
    entries: &mut usize,
    limit: usize,
) -> Result<()> {
    let folder = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)?;
    let before = folder.metadata()?.modified()?;
    #[cfg(target_os = "linux")]
    let anchor = {
        use std::os::fd::AsRawFd;
        std::path::PathBuf::from(format!("/proc/self/fd/{}", folder.as_raw_fd()))
    };
    // The desktop development host runs unit tests in an isolated tree.
    // The packaged guest and every supported execution node are Linux.
    #[cfg(not(target_os = "linux"))]
    let anchor = dir.to_owned();
    let mut paths = fs::read_dir(&anchor)?
        .take(MAX_ENTRIES + 1)
        .map(|f| f.map(|e| e.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    *entries += paths.len();
    ensure!(*entries <= MAX_ENTRIES, "drive_limit");
    paths.sort_unstable();
    for child in paths {
        let leaf = child
            .file_name()
            .and_then(|v| v.to_str())
            .context("unsupported_entry")?;
        let path = format!("{prefix}{leaf}");
        ensure!(valid(&path), "unsupported_entry");
        let file = File::options()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(&child)
            .context("unsupported_entry")?;
        let metadata = file.metadata()?;
        let count = if metadata.is_dir() {
            0
        } else {
            ensure!(
                metadata.is_file() && metadata.nlink() == 1,
                "unsupported_entry"
            );
            usize::try_from(metadata.len())?
        };
        ensure!(
            count <= limit && out.len() + path.len() + 7 + count <= limit,
            "drive_limit"
        );
        out.push(if metadata.is_dir() { 1 } else { 0 });
        out.extend_from_slice(&(path.len() as u16).to_be_bytes());
        out.extend_from_slice(&(count as u32).to_be_bytes());
        out.extend_from_slice(path.as_bytes());
        if metadata.is_dir() {
            encode(&child, &format!("{path}/"), out, entries, limit)?;
        } else {
            let length = file.take(count as u64 + 1).read_to_end(out)?;
            ensure!(length == count, "workspace_changed");
        }
        let after = child.symlink_metadata()?;
        ensure!(
            metadata.ino() == after.ino()
                && metadata.dev() == after.dev()
                && metadata.mtime() == after.mtime()
                && metadata.mtime_nsec() == after.mtime_nsec()
                && metadata.ctime() == after.ctime()
                && metadata.ctime_nsec() == after.ctime_nsec(),
            "workspace_changed"
        );
    }
    ensure!(
        folder.metadata()?.modified()? == before,
        "workspace_changed"
    );
    Ok(())
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    let (value, remaining) = data.split_at_checked(n).context("truncated_drive")?;
    *data = remaining;
    Ok(value)
}

// Restore runs before the first ticket is granted. No concurrent shell has
// access and the filesystem must be empty. No stream entry can be a link.
fn decode(root: &Path, mut data: &[u8]) -> Result<()> {
    ensure!(fs::read_dir(root)?.next().is_none(), "drive_not_empty");
    let mut entries = 0;
    while !data.is_empty() {
        entries += 1;
        ensure!(entries <= MAX_ENTRIES, "drive_limit");
        let kind = take(&mut data, 1)?[0];
        let len = u16::from_be_bytes(take(&mut data, 2)?.try_into()?) as usize;
        let n = u32::from_be_bytes(take(&mut data, 4)?.try_into()?) as usize;
        let name = std::str::from_utf8(take(&mut data, len)?)?;
        ensure!(valid(name), "unsupported_entry");
        let dest = root.join(name);
        match kind {
            1 if n == 0 => fs::DirBuilder::new().mode(0o700).create(dest)?,
            0 => {
                let content = take(&mut data, n)?;
                File::options()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(dest)?
                    .write_all(content)?;
            }
            _ => anyhow::bail!("unsupported_entry"),
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct Drive {
    cache: Vec<u8>,
    saved: Option<i64>,
    restored: Option<i64>,
}
impl Drive {
    pub fn chunk(&mut self, q: &Value, live: bool) -> Result<Value> {
        let seq = q["seq"].as_i64().context("seq")?;
        let offset = q["offset"].as_u64().context("offset")? as usize;
        ensure!(offset.is_multiple_of(CHUNK), "invalid_offset");
        if q["action"] == "download" && live {
            ensure!(
                self.saved == Some(seq) && offset < self.cache.len(),
                "stale_save"
            );
            let bytes = &self.cache[offset..self.cache.len().min(offset + CHUNK)];
            return Ok(
                json!({"op":"drive","seq":seq,"offset":offset,"sha256":digest(bytes),"data":B64.encode(bytes)}),
            );
        }
        ensure!(
            q["action"] == "upload" && (!live || self.restored == Some(seq)),
            "unexpected_restore"
        );
        let raw = verified_chunk(q, offset)?;
        if !live {
            if offset == 0 {
                self.cache.clear();
            }
            ensure!(
                self.cache.len() == offset && offset + raw.len() <= limit(q)?,
                "drive_limit"
            );
            self.cache.extend_from_slice(&raw)
        }
        Ok(json!({"op":"drive","seq":seq,"received":offset+raw.len()}))
    }
    pub fn restore(&mut self, q: &Value, seq: i64) -> Result<()> {
        let size = q["driveBytes"].as_u64().unwrap_or_default() as usize;
        ensure!(
            self.cache.len() == size && size <= limit(q)?,
            "bad_drive_size"
        );
        ensure!(
            size == 0 || q["driveHash"] == digest(&self.cache),
            "bad_drive_hash"
        );
        if limit(q)? > 0 {
            decode(Path::new(ROOT), &self.cache)?
        }
        self.cache = Vec::new();
        self.restored = Some(seq);
        Ok(())
    }
    pub fn checkpoint(&mut self, q: &Value, seq: i64) -> Result<Value> {
        self.saved = None;
        self.cache = Vec::new();
        let bound = limit(q)?;
        if bound > 0 {
            encode(Path::new(ROOT), "", &mut self.cache, &mut 0, bound)?;
        }
        self.saved = Some(seq);
        Ok(json!({"bytes":self.cache.len(),"sha256":digest(&self.cache)}))
    }
}
fn limit(q: &Value) -> Result<usize> {
    let mib = q["storageMiB"].as_u64().unwrap_or(0);
    ensure!(matches!(mib, 0 | 8 | 16 | 32 | 64), "drive_limit");
    Ok(mib as usize * 1024 * 1024)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[test]
    fn roundtrip_without_links_or_traversal() {
        let base =
            std::env::temp_dir().join(format!("ninoid-home-{}", ninoid_cloud::random_token()));
        fs::DirBuilder::new().mode(0o700).create(&base).unwrap();
        let home = base.join("live");
        let empty = base.join("empty");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&empty).unwrap();
        fs::create_dir(home.join(".config")).unwrap();
        let bytes = vec![7; CHUNK * 3 + 1];
        fs::write(home.join(".config/state"), &bytes).unwrap();
        let mut body = vec![];
        assert!(encode(&home, "", &mut body, &mut 0, CHUNK).is_err());
        body.clear();
        encode(&home, "", &mut body, &mut 0, bytes.len() + 128).unwrap();
        assert!(decode(&empty, &[0, 0, 3, 0, 0, 0, 0, b'/', b'a', b'b']).is_err());
        assert!(decode(&empty, &[0, 0, 4, 0, 0, 0, 0, b'.', b'.', b'/', b'x']).is_err());
        assert!(decode(&empty, &[0, 0, 1, 0, 0, 0, 8, b'x']).is_err());
        decode(&empty, &body).unwrap();
        assert_eq!(fs::read(empty.join(".config/state")).unwrap(), bytes);
        assert!(decode(&empty, &body).is_err());
        symlink(".config/state", home.join("alias")).unwrap();
        assert!(encode(&home, "", &mut vec![], &mut 0, 1024 * 1024).is_err());
        fs::remove_dir_all(base).unwrap();
    }
}

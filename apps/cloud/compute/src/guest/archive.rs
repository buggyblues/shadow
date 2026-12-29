//! Streaming, portable backups for *offline* Linux homes. A dedicated guest
//! sees one volume and stdin/stdout. It has no host paths or control secrets.
//! Extract only into an empty, unshared volume. Never call an unfiltered
//! archive unpacker or follow links while populating the tree.
use anyhow::{bail, ensure, Context, Result};
use std::{
    fs::{self, File, FileTimes, Permissions},
    io::{self, Read, Write},
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};
use tar::{Archive, Builder, EntryType, Header};

const MAX_ENTRIES: usize = 200_000;
const MAX_NAMES: usize = 24 * 1024 * 1024;
const MAX_BYTES: u64 = 256 << 30;
const MAX_DEPTH: usize = 96;

#[derive(Default)]
struct Budget {
    entries: usize,
    names: usize,
    bytes: u64,
}

fn relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path.as_os_str().len() <= 4096
        && path.components().count() <= MAX_DEPTH
        && path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
}

fn allowed_link(target: &Path) -> bool {
    // Standard virtual environments contain absolute interpreter links.
    // Only final executable paths used by our own images are portable.
    relative(target)
        || matches!(
            target.to_str(),
            Some(
                "/usr/bin/python3"
                    | "/usr/bin/python3.11"
                    | "/usr/local/bin/python3"
                    | "/usr/local/bin/node"
            )
        )
}

impl Budget {
    fn add(&mut self, path: &Path, len: u64) -> Result<()> {
        ensure!(relative(path), "unsupported_home_path");
        self.entries += 1;
        self.names += path.as_os_str().len();
        ensure!(
            self.entries <= MAX_ENTRIES && self.names <= MAX_NAMES && len <= MAX_BYTES - self.bytes,
            "archive_limits"
        );
        self.bytes += len;
        Ok(())
    }
}
fn walk<W: Write>(
    base: &Path,
    path: &Path,
    output: &mut Builder<W>,
    budget: &mut Budget,
) -> Result<()> {
    for item in fs::read_dir(base.join(path))? {
        let name = path.join(item?.file_name());
        let full = base.join(&name);
        let m = fs::symlink_metadata(&full)?;
        let length = if m.is_file() { m.len() } else { 0 };
        budget.add(&name, length)?;
        let mut h = Header::new_gnu();
        h.set_size(length);
        h.set_mode(m.mode() & 0o777);
        h.set_uid(1000);
        h.set_gid(1000);
        h.set_mtime(m.mtime().max(0) as u64);
        if m.is_dir() {
            h.set_entry_type(EntryType::Directory);
            output.append_data(&mut h, &name, io::empty())?;
            walk(base, &name, output, budget)?;
        } else if m.is_file() {
            h.set_entry_type(EntryType::Regular);
            let file = File::options()
                .read(true)
                .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
                .open(&full)?;
            let current = file.metadata()?;
            ensure!(
                current.is_file()
                    && current.dev() == m.dev()
                    && current.ino() == m.ino()
                    && current.len() == length,
                "home_changed"
            );
            let mut reader = file.take(length);
            output.append_data(&mut h, &name, &mut reader)?;
            ensure!(reader.limit() == 0, "short_file");
        } else if m.file_type().is_symlink() {
            let target = fs::read_link(&full)?;
            ensure!(allowed_link(&target), "unsupported_home_link");
            budget.names += target.as_os_str().len();
            ensure!(budget.names <= MAX_NAMES, "archive_limits");
            h.set_entry_type(EntryType::Symlink);
            output.append_link(&mut h, &name, target)?;
        } else {
            bail!("unsupported_home_entry");
        }
        let end = fs::symlink_metadata(full)?;
        ensure!(
            m.ino() == end.ino() && m.ctime() == end.ctime() && m.ctime_nsec() == end.ctime_nsec(),
            "home_changed"
        );
    }
    Ok(())
}
fn pack(root: &Path, writer: impl Write) -> Result<()> {
    let mut builder = Builder::new(writer);
    builder.follow_symlinks(false);
    walk(root, Path::new(""), &mut builder, &mut Budget::default())?;
    builder.finish()?;
    builder.into_inner()?.flush()?;
    Ok(())
}

fn seal(file: &File, mode: u32, seconds: u64) -> Result<()> {
    let mtime = UNIX_EPOCH
        .checked_add(Duration::from_secs(seconds))
        .context("invalid_mtime")?;
    file.set_permissions(Permissions::from_mode(mode & 0o777))?;
    file.set_times(FileTimes::new().set_modified(mtime))?;
    file.sync_all()?;
    Ok(())
}
fn unpack(root: &Path, reader: impl Read) -> Result<()> {
    ensure!(fs::read_dir(root)?.next().is_none(), "home_not_empty");
    let mut tar = Archive::new(reader);
    let mut dirs = Vec::new();
    let mut links = Vec::new();
    let mut budget = Budget::default();
    for entry in tar.entries()? {
        let mut entry = entry?;
        let rel = entry.path()?.into_owned();
        let n = entry.size();
        budget.add(&rel, n)?;
        let dest = root.join(&rel);
        let h = entry.header();
        let mode = h.mode()?;
        let time = h.mtime()?;
        match h.entry_type() {
            EntryType::Directory if n == 0 => {
                fs::DirBuilder::new().mode(0o700).create(&dest)?;
                dirs.push((dest, mode, time));
            }
            EntryType::Regular => {
                let mut file = File::options()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&dest)?;
                ensure!(io::copy(&mut entry, &mut file)? == n, "truncated_home");
                seal(&file, mode, time)?;
            }
            EntryType::Symlink if n == 0 => {
                let target = entry
                    .link_name()?
                    .context("missing_link_target")?
                    .into_owned();
                ensure!(allowed_link(&target), "unsupported_home_link");
                budget.names += target.as_os_str().len();
                ensure!(budget.names <= MAX_NAMES, "archive_limits");
                // Check the parent before adding any links. At this stage the
                // only possible parents are directories created above.
                ensure!(
                    dest.parent().is_some_and(|p| p.is_dir()),
                    "invalid_link_parent"
                );
                links.push((dest, target));
            }
            _ => bail!("unsupported_home_entry"),
        }
    }
    // Consume and validate the zero padding so a successful restore never
    // closes its pipe early with unread input.
    let mut remainder = Vec::new();
    tar.into_inner().take(1025).read_to_end(&mut remainder)?;
    ensure!(
        remainder.len() == 512 && remainder.iter().all(|b| *b == 0),
        "bad_archive_end"
    );
    for (dest, target) in links {
        symlink(target, dest)?;
    }
    for (dest, mode, time) in dirs.into_iter().rev() {
        seal(&File::open(dest)?, mode, time)?;
    }
    File::open(root)?.sync_all()?;
    Ok(())
}

pub fn run(mode: &str) -> Result<()> {
    ensure!(std::process::id() == 1, "archive_requires_isolated_guest");
    let root = PathBuf::from("/workspace");
    let m = root.symlink_metadata()?;
    ensure!(
        m.is_dir() && m.uid() == 1000 && m.mode() & 0o777 == 0o700,
        "unsafe_volume"
    );
    let read_only = match mode {
        "pack" => true,
        "unpack" => false,
        _ => bail!("unknown_archive_direction"),
    };
    ensure!(
        fs::read_to_string("/proc/self/mountinfo")?
            .lines()
            .any(|line| {
                let mut f = line.split_whitespace();
                f.nth(4) == Some("/workspace")
                    && f.next().is_some_and(|flags| {
                        flags
                            .split(',')
                            .any(|s| s == if read_only { "ro" } else { "rw" })
                    })
            }),
        "archive_mount_required"
    );
    if read_only {
        pack(
            &root,
            io::BufWriter::with_capacity(256 * 1024, io::stdout().lock()),
        )
    } else {
        unpack(
            &root,
            io::BufReader::with_capacity(256 * 1024, io::stdin().lock()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_and_links_are_narrow() {
        for path in [
            "",
            "/",
            "..",
            "../relative",
            "/tmp/a",
            "dir/../other",
            "./name",
        ] {
            assert!(!relative(Path::new(path)));
            assert!(!allowed_link(Path::new(path)));
        }
        assert!(!allowed_link(Path::new("/etc/passwd")));
        assert!(allowed_link(Path::new("/usr/bin/python3")));
        assert!(allowed_link(Path::new("python3")));
    }
    #[test]
    fn restore_regular_directories_executables_and_relative_links() {
        let base =
            std::env::temp_dir().join(format!("ninoid-archive-{}", ninoid_cloud::random_token()));
        let src = base.join("source");
        let dst = base.join("restored");
        fs::create_dir_all(src.join("venv")).unwrap();
        fs::create_dir(&dst).unwrap();
        let payload = vec![0x8a; 2 * 1024 * 1024 + 1];
        let path = src.join("venv/工具");
        fs::write(&path, &payload).unwrap();
        fs::set_permissions(&path, Permissions::from_mode(0o750)).unwrap();
        symlink("工具", src.join("venv/alias")).unwrap();
        let mut archive = vec![];
        pack(&src, &mut archive).unwrap();
        unpack(&dst, archive.as_slice()).unwrap();
        assert_eq!(fs::read(dst.join("venv/alias")).unwrap(), payload);
        assert_eq!(
            fs::metadata(dst.join("venv/工具")).unwrap().mode() & 0o777,
            0o750
        );
        assert!(unpack(&dst, archive.as_slice()).is_err());
        let empty = base.join("empty");
        fs::create_dir(&empty).unwrap();
        assert!(unpack(&empty, &archive[..archive.len() - 513]).is_err());
        fs::remove_dir_all(base).unwrap();
    }
}

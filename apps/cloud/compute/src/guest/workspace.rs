//! Private working tree in the container. Only a complete validated tree
//! can replace a committed revision. Unsupported files fail the whole save.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ninoid_cloud::{file_name, MAX_FILE, MAX_FILES, MAX_WORKSPACE};
use serde_json::{json, Map, Value};
use std::{
    fs::{self, File},
    io::{Read, Write},
    net::{Shutdown, TcpStream},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
#[derive(Default)]
pub struct Workspace {
    opened: Option<i64>,
    drive: crate::drive::Drive,
    checkpoint: Option<(i64, Value)>,
}
impl Workspace {
    pub fn handle(&mut self, request: &Value) -> Result<Value> {
        let epoch = request["seq"].as_i64().context("seq")?;
        if request["op"] == "drive" {
            return self.drive.chunk(request, self.opened.is_some());
        }
        let root = Path::new("/tmp/work");
        match request["action"].as_str() {
            Some("open") => {
                if self.opened != Some(epoch) {
                    ensure!(self.opened.is_none(), "unexpected_reopen");
                    fs::create_dir_all("/tmp/home")?;
                    // PulseAudio creates a machine-specific symlink below HOME
                    // without a runtime directory. Keep sockets off both saved trees.
                    fs::DirBuilder::new()
                        .mode(0o700)
                        .create("/tmp/home/runtime")?;
                    self.drive.restore(request, epoch)?;
                    populate(root, &request["files"])?;
                    self.opened = Some(epoch)
                }
                Ok(json!({"seq":epoch,"op":"workspace","ok":true}))
            }
            Some("save") => {
                ensure!(self.opened.is_some(), "not_open");
                if let Some((seq, cached)) = &self.checkpoint {
                    if *seq == epoch {
                        return Ok(cached.clone());
                    }
                }
                let mut map = Map::new();
                let mut size = 0;
                let mut visited = 0;
                let res = scan(root, root, &mut map, &mut size, &mut visited)
                    .and_then(|_| self.drive.checkpoint(request, epoch));
                let v = match res {
                    Ok(drive) => {
                        json!({"seq":epoch,"op":"workspace","ok":true,"files":map,"drive":drive})
                    }
                    Err(e) => {
                        json!({"seq":epoch,"op":"workspace","ok":false,"error":match e.to_string().as_str(){
                            "drive_limit"=>"drive_limit","workspace_limit"=>"workspace_limit","unsupported_entry"=>"unsupported_entry",_=>"workspace_changed"
                        }})
                    }
                };
                self.checkpoint = Some((epoch, v.clone()));
                Ok(v)
            }
            _ => anyhow::bail!("invalid_workspace_action"),
        }
    }
}
fn populate(root: &Path, files: &Value) -> Result<()> {
    let entries = files.as_object().context("files")?;
    ensure!(
        entries.len() <= MAX_FILES && ninoid_cloud::file_size(files) <= MAX_WORKSPACE,
        "workspace_limit"
    );
    for k in entries.keys() {
        ensure!(file_name(k), "invalid_path");
        for (i, _) in k.match_indices('/') {
            ensure!(!entries.contains_key(&k[..i]), "path_conflict");
        }
    }
    fs::create_dir(root)?;
    for (path, value) in entries {
        let raw = B64.decode(value.as_str().context("bytes")?)?;
        ensure!(raw.len() <= MAX_FILE, "workspace_limit");
        let target = root.join(path);
        fs::create_dir_all(target.parent().context("path")?)?;
        File::create_new(target)?.write_all(&raw)?;
    }
    Ok(())
}
fn scan(
    root: &Path,
    dir: &Path,
    map: &mut Map<String, Value>,
    size: &mut usize,
    visited: &mut usize,
) -> Result<()> {
    ensure!(dir.symlink_metadata()?.is_dir(), "unsupported_entry");
    for entry in fs::read_dir(dir)? {
        *visited += 1;
        ensure!(*visited <= 512, "workspace_limit");
        let entry = entry?;
        let path = entry.path();
        let key = path
            .strip_prefix(root)?
            .to_str()
            .context("unsupported_entry")?;
        ensure!(file_name(key), "unsupported_entry");
        let ty = entry.file_type()?;
        if ty.is_dir() {
            scan(root, &path, map, size, visited)?;
            continue;
        }
        ensure!(ty.is_file(), "unsupported_entry");
        let file = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        let meta = file.metadata()?;
        ensure!(meta.is_file() && meta.nlink() == 1, "unsupported_entry");
        ensure!(
            meta.len() <= MAX_FILE as u64 && map.len() < MAX_FILES,
            "workspace_limit"
        );
        let mut raw = Vec::new();
        (&file).take(MAX_FILE as u64 + 1).read_to_end(&mut raw)?;
        let post = path.symlink_metadata()?;
        ensure!(
            raw.len() as u64 == meta.len()
                && post.len() == meta.len()
                && meta.ino() == post.ino()
                && post.dev() == meta.dev()
                && post.nlink() == 1
                && post.modified()? == meta.modified()?,
            "workspace_changed"
        );
        let data = B64.encode(raw);
        *size += data.len();
        ensure!(*size <= MAX_WORKSPACE, "workspace_limit");
        map.insert(key.to_owned(), json!(data));
    }
    Ok(())
}

/// Require an actual mount. The unmounted image has a /workspace directory
/// too, but it must not activate the development path.
// Invoked in a separate, offline container after the real volume is detached.
// The staging directory (0711) is never visible in the work container. Replacing
// its child also drops ACLs, extended attributes and high-water directory blocks.
pub fn clear_slot() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let base = Path::new("/workspace");
    let stat = base.symlink_metadata()?;
    ensure!(
        std::process::id() == 1
            && unsafe { libc::geteuid() } == 1000
            && stat.is_dir()
            && stat.uid() == 1000
            && stat.mode() & 0o7777 == 0o711,
        "not_staging_mount"
    );
    let mut mounted = false;
    for line in fs::read_to_string("/proc/self/mountinfo")?.lines() {
        let at = line.split_whitespace().nth(4).unwrap_or_default();
        ensure!(!at.starts_with("/workspace/"), "nested_mount");
        mounted |= at == "/workspace";
    }
    ensure!(mounted, "missing_staging_mount");
    let home = base.join("home");
    for entry in fs::read_dir(base)? {
        let entry = entry?;
        ensure!(
            entry.path() == home && entry.file_type()?.is_dir(),
            "unexpected_slot_data"
        );
        // Only traverse directories, never a guest symlink (including chmod).
        let mut dirs = vec![home.clone()];
        while let Some(dir) = dirs.pop() {
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
            for item in fs::read_dir(&dir)? {
                let item = item?;
                if item.file_type()?.is_dir() {
                    dirs.push(item.path());
                }
            }
        }
        fs::remove_dir_all(&home)?;
    }
    fs::DirBuilder::new().mode(0o700).create(&home)?;
    File::open(home)?.sync_all()?;
    File::open(base)?.sync_all()?;
    Ok(())
}

pub fn local_home() -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::read_to_string("/proc/self/mountinfo").is_ok_and(|info| {
        info.lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.nth(4) == Some("/workspace")
                && fields.next().is_some_and(|opts| {
                    opts.split(',').any(|v| v == "rw") && !opts.split(',').any(|v| v == "noexec")
                })
        })
    }) && std::fs::symlink_metadata("/workspace")
        .is_ok_and(|m| m.is_dir() && m.uid() == 1000 && m.mode() & 0o777 == 0o700)
}

fn spawn(bin: &str, args: &[&str]) -> Result<()> {
    let mut child = Command::new(bin)
        .args(args)
        .env_clear()
        .env(
            "PATH",
            if local_home() {
                "/workspace/.local/bin:/usr/local/bin:/usr/bin:/bin"
            } else {
                "/usr/bin:/bin"
            },
        )
        .env("LANG", "C.UTF-8")
        .env(
            "HOME",
            if local_home() {
                "/workspace"
            } else if Path::new("/data").is_dir() {
                "/data"
            } else {
                "/tmp/home"
            },
        )
        .env("XDG_CACHE_HOME", "/tmp/home/cache")
        .env("XDG_RUNTIME_DIR", "/tmp/home/runtime")
        .env("PULSE_RUNTIME_PATH", "/tmp/home/runtime")
        .env("XAUTHORITY", "/tmp/home/.Xauthority")
        .env("HISTFILE", "/dev/null")
        .env("DISPLAY", ":1")
        .current_dir("/tmp/work")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
/// No public VNC socket. The server and all desktop tools run inside the
/// isolated network namespace and die with the owning computer generation.
pub fn desktop() -> Result<()> {
    let endpoint = "127.0.0.1:5900";
    let lock = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open("/tmp/desktop.lock")?;
    lock.try_lock()?;
    let start = Instant::now();
    let mut tcp = if let Ok(s) = TcpStream::connect(endpoint) {
        s
    } else {
        if !Path::new("/tmp/.X11-unix/X1").exists() {
            spawn(
                "/usr/bin/Xvfb",
                &[
                    ":1",
                    "-screen",
                    "0",
                    "1280x800x24",
                    "-nolisten",
                    "tcp",
                    "-noreset",
                ],
            )?;
            while !Path::new("/tmp/.X11-unix/X1").exists() {
                ensure!(start.elapsed() < Duration::from_secs(3), "x11_start_failed");
                thread::sleep(Duration::from_millis(35));
            }
            spawn("/usr/bin/openbox", &["--sm-disable"])?;
            spawn(
                "/usr/bin/xterm",
                &[
                    "-geometry",
                    "96x28+86+80",
                    "-title",
                    "Ninoid",
                    "-bg",
                    "#111826",
                    "-fg",
                    "#e4edff",
                    "-fa",
                    "DejaVu Sans Mono",
                    "-fs",
                    "12",
                ],
            )?;
        }
        spawn(
            "/usr/bin/x11vnc",
            &[
                "-display",
                ":1",
                "-localhost",
                "-rfbport",
                "5900",
                "-forever",
                "-nopw",
                "-nosel",
                "-noxdamage",
                "-quiet",
            ],
        )?;
        loop {
            if let Ok(s) = TcpStream::connect(endpoint) {
                break s;
            }
            ensure!(
                start.elapsed() < Duration::from_secs(5),
                "desktop_start_failed"
            );
            thread::sleep(Duration::from_millis(50));
        }
    };
    tcp.set_nodelay(true)?;
    let mut writer = tcp.try_clone()?;
    thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut writer);
        let _ = writer.shutdown(Shutdown::Both);
    });
    let mut buffer = [0u8; 16384];
    let mut output = std::io::stdout().lock();
    loop {
        let n = tcp.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        output.write_all(&buffer[..n])?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capture_requires_complete_regular_files() {
        let root = std::env::temp_dir().join(format!("nino-tree-{}", ninoid_cloud::random_token()));
        let initial = json!({"project/one.txt":"YWJj","two.txt":"ZXhhbXBsZQ=="});
        populate(&root, &initial).unwrap();
        let read = || {
            let mut map = Map::new();
            scan(&root, &root, &mut map, &mut 0, &mut 0)?;
            Ok::<_, anyhow::Error>(Value::Object(map))
        };
        assert_eq!(read().unwrap(), initial);
        fs::hard_link(root.join("two.txt"), root.join("alias")).unwrap();
        assert!(read().is_err());
        fs::remove_file(root.join("alias")).unwrap();
        std::os::unix::fs::symlink("two.txt", root.join("alias")).unwrap();
        assert!(read().is_err());
        fs::remove_file(root.join("alias")).unwrap();
        fs::write(root.join("oversize"), vec![0; MAX_FILE + 1]).unwrap();
        assert!(read().is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

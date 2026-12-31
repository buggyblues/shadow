//! Runs inside one network-isolated workload. No project, node or routing
//! token crosses this boundary. The child only inherits its private files,
//! stdio and fixed runtime settings. Logs are bounded, separate from replies.
use anyhow::{anyhow, bail, ensure, Context, Result};
use ninoid_cloud::workload::{Driver, Kind, Release};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LOG_CAP: usize = 4096;
const WEB: &str = "127.0.0.1:8080";
type Log = Arc<Mutex<VecDeque<u8>>>;
fn capture(mut stream: impl Read + Send + 'static, log: &Log) {
    let log = log.clone();
    std::thread::spawn(move || {
        let mut bytes = [0u8; 1024];
        while let Ok(n) = stream.read(&mut bytes) {
            if n == 0 {
                break;
            }
            let Ok(mut buf) = log.lock() else {
                break;
            };
            let trim = (buf.len() + n).saturating_sub(LOG_CAP);
            buf.drain(..trim);
            buf.extend(&bytes[..n]);
        }
    });
}
pub struct Service {
    release: Release,
    child: Child,
    bot: Option<BufReader<ChildStdout>>,
    log: Log,
    private: bool,
    last_ready: Instant,
}
impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn store(root: &Path, release: &Release) -> Result<()> {
    fs::create_dir(root)?;
    for (name, data) in &release.manifest.files {
        let dst = root.join(name);
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p)?;
        }
        fs::File::create_new(dst)?.write_all(data.as_bytes())?;
    }
    Ok(())
}
impl Service {
    pub fn launch(mut release: Release) -> Result<Self> {
        let driver = release.verify()?;
        let bot = release.manifest.kind == Kind::Bot;
        let root = PathBuf::from("/tmp/project");
        store(&root, &release)?;
        let entry = root.join(&release.manifest.entry);
        let mut cmd = match driver {
            Driver::Static => {
                let mut c = Command::new(std::env::current_exe()?);
                c.arg("static");
                c
            }
            Driver::Python => {
                let mut c = Command::new("/usr/bin/python3");
                c.args(["-B", "-u"]);
                c
            }
            Driver::JavaScript => Command::new(if Path::new("/usr/local/bin/node").is_file() {
                "/usr/local/bin/node"
            } else {
                "/usr/bin/node"
            }),
        };
        let mut child = cmd
            .arg(&entry)
            .current_dir(&root)
            .env_clear()
            .envs(&release.environment.0)
            .env("PATH", "/usr/local/bin:/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .env("HOME", "/tmp")
            .env("PORT", "8080")
            .env("HOST", "127.0.0.1")
            .env("NINOID_VERSION", release.version.to_string())
            .stdin(if bot { Stdio::piped() } else { Stdio::null() })
            .stderr(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        // Split writes defeat substring filters. Never forward program output
        // from a release given private variables.
        let private = !release.environment.is_empty();
        release.environment = Default::default();
        drop(cmd);
        let log = Log::default();
        capture(child.stderr.take().context("stderr")?, &log);
        let out = child.stdout.take().context("stdout")?;
        let mut this = Self {
            release,
            child,
            bot: if bot {
                Some(BufReader::new(out))
            } else {
                capture(out, &log);
                None
            },
            log,
            private,
            last_ready: Instant::now(),
        };
        let start = Instant::now();
        let healthy = if bot {
            this.write(&json!({"type":"hello","protocol":1}))?;
            let r = this.read()?;
            r["type"] == "ready" && r["protocol"] == 1
        } else {
            loop {
                if this.child.try_wait()?.is_some() || start.elapsed() > Duration::from_secs(8) {
                    break false;
                }
                if web_ready().is_ok() {
                    break true;
                }
                std::thread::sleep(Duration::from_millis(80));
            }
        };
        ensure!(healthy, "probe_failed");
        this.last_ready = Instant::now();
        Ok(this)
    }
    pub fn status(&mut self) -> Result<Value> {
        let running = self.child.try_wait()?.is_none();
        let ready = running && (self.bot.is_some() || web_ready().is_ok());
        let alive = liveness(&mut self.last_ready, running, ready, Instant::now());
        let mut ring = self.log.lock().map_err(|_| anyhow!("log_error"))?;
        let logs = if self.private {
            std::borrow::Cow::Borrowed("[private environment]")
        } else {
            String::from_utf8_lossy(ring.make_contiguous())
        };
        Ok(
            json!({"version":self.release.version,"sha256":self.release.sha256,"healthy":ready,"alive":alive,"logs":logs}),
        )
    }
    fn write(&mut self, v: &Value) -> Result<()> {
        let stream = self.child.stdin.as_mut().context("bot_stdin")?;
        writeln!(stream, "{v}")?;
        stream.flush()?;
        Ok(())
    }
    fn read(&mut self) -> Result<Value> {
        let mut line = Vec::new();
        self.bot
            .as_mut()
            .context("not_bot")?
            .by_ref()
            .take(32769)
            .read_until(b'\n', &mut line)?;
        ensure!(
            line.ends_with(b"\n") && line.len() <= 32768,
            "invalid_bot_output"
        );
        Ok(serde_json::from_slice(&line)?)
    }
    pub fn deliver(&mut self, id: i64, input: &Value) -> Result<Value> {
        ensure!(self.bot.is_some(), "not_bot");
        self.write(
            &json!({"type":"message","id":id,"key":input["key"],"session":input["session"],
            "text":input["text"],"state":input["state"]}),
        )?;
        let v = self.read()?;
        ensure!(
            v["id"] == id
                && v["reply"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 8192)
                && v["state"].is_object()
                && v["state"].to_string().len() <= 8192,
            "invalid_bot_output"
        );
        Ok(
            json!({"reply":v["reply"],"state":v["state"],"session":input["session"],"key":input["key"],"version":self.release.version}),
        )
    }
}
// Probe cadence changes under load. Use elapsed monotonic time, not a count of
// missed samples. The router stops new traffic after 8s without a healthy probe.
// Give a live process another 4s to finish outstanding work before replacing it.
fn liveness(last_ready: &mut Instant, running: bool, ready: bool, now: Instant) -> bool {
    if !running {
        return false;
    }
    if ready {
        *last_ready = now;
    }
    now.saturating_duration_since(*last_ready) < Duration::from_secs(12)
}

fn web_ready() -> Result<()> {
    let max = Duration::from_millis(800);
    let mut tcp = TcpStream::connect_timeout(&WEB.parse()?, max)?;
    tcp.set_read_timeout(Some(max))?;
    tcp.set_write_timeout(Some(max))?;
    tcp.write_all(
        b"GET / HTTP/1.1\r\nHost: localhost\r\nX-Ninoid-Probe: ready\r\nConnection: close\r\n\r\n",
    )?;
    let mut line = String::new();
    BufReader::new(tcp).take(1024).read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    ensure!(
        matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1"))
            && parts
                .next()
                .and_then(|s| s.parse::<u16>().ok())
                .is_some_and(|v| (200..400).contains(&v)),
        "not_ready"
    );
    Ok(())
}

// A minimal static runtime. Serve only the uploaded tree, never directory
// listings, parent paths, guest configuration or a path outside the release.
pub fn static_site() -> Result<()> {
    let entry = std::env::args().nth(2).context("entry")?;
    let root = std::env::current_dir()?.canonicalize()?;
    let entry = Path::new(&entry)
        .strip_prefix(&root)?
        .to_str()
        .context("bad_path")?;
    let mut files = std::collections::BTreeMap::new();
    fn add(
        map: &mut std::collections::BTreeMap<String, Vec<u8>>,
        root: &Path,
        dir: &Path,
    ) -> Result<()> {
        for file in fs::read_dir(dir)? {
            let file = file?;
            let path = file.path();
            let t = file.file_type()?;
            if t.is_dir() {
                add(map, root, &path)?;
            } else if t.is_file() {
                let name = path.strip_prefix(root)?.to_str().context("bad_path")?;
                ensure!(ninoid_cloud::file_name(name), "bad_path");
                map.insert(name.to_string(), fs::read(path)?);
            } else {
                bail!("bad_path");
            }
        }
        Ok(())
    }
    add(&mut files, &root, &root)?;
    for sock in TcpListener::bind(WEB)?.incoming().flatten() {
        let _ = serve_static(sock, entry, &files);
    }
    Ok(())
}
// HTTP always opens the selected entry at /. Relative assets in a subfolder
// resolve beside that entry first, then against the explicitly included paths.
fn static_path(
    input: &str,
    entry: &str,
    files: &std::collections::BTreeMap<String, Vec<u8>>,
) -> Option<String> {
    if input.is_empty() {
        return Some(entry.to_owned());
    }
    let path = percent_encoding::percent_decode_str(input)
        .decode_utf8()
        .ok()?;
    if !ninoid_cloud::file_name(&path) {
        return None;
    }
    if let Some((dir, _)) = entry.rsplit_once('/') {
        let local = format!("{dir}/{path}");
        if files.contains_key(&local) {
            return Some(local);
        }
    }
    Some(path.into_owned())
}

#[cfg(test)]
#[test]
fn nested_site_serves_relative_utf8_files_only_from_the_manifest() {
    let files = std::collections::BTreeMap::from([
        ("site/标题.css".to_string(), vec![]),
        ("main.js".to_string(), vec![]),
    ]);
    let path = |p| static_path(p, "site/index.html", &files);
    assert_eq!(path("").as_deref(), Some("site/index.html"));
    assert_eq!(
        path("%E6%A0%87%E9%A2%98.css").as_deref(),
        Some("site/标题.css")
    );
    assert_eq!(path("main.js").as_deref(), Some("main.js"));
    for p in ["../main.js", "%2e%2e/main.js", "%00", "/etc", "x%5Cy"] {
        assert!(path(p).is_none());
    }
}

#[cfg(test)]
#[test]
fn slow_probes_have_a_bounded_grace_but_process_exit_is_immediate() {
    let start = Instant::now();
    let mut last = start;
    for ms in [100, 200, 300, 6000, 8000, 11999] {
        assert!(liveness(
            &mut last,
            true,
            false,
            start + Duration::from_millis(ms)
        ));
        assert_eq!(last, start);
    }
    assert!(!liveness(
        &mut last,
        true,
        false,
        start + Duration::from_secs(12)
    ));
    let recovered = start + Duration::from_secs(13);
    assert!(liveness(&mut last, true, true, recovered));
    assert_eq!(last, recovered);
    assert!(liveness(
        &mut last,
        true,
        false,
        recovered + Duration::from_secs(6)
    ));
    assert!(!liveness(&mut last, false, false, recovered));
}
fn serve_static(
    mut tcp: TcpStream,
    entry: &str,
    files: &std::collections::BTreeMap<String, Vec<u8>>,
) -> Result<()> {
    let d = Some(Duration::from_secs(2));
    tcp.set_read_timeout(d)?;
    tcp.set_write_timeout(d)?;
    let mut r = BufReader::new(&tcp).take(16384);
    let mut line = String::new();
    r.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let method = parts.next().context("method")?;
    let path = parts
        .next()
        .and_then(|s| s.strip_prefix('/'))
        .context("path")?
        .split('?')
        .next()
        .unwrap_or_default();
    let path = static_path(path, entry, files).unwrap_or_default();
    let mut discard = String::new();
    loop {
        discard.clear();
        let n = r.read_line(&mut discard)?;
        ensure!(n > 0, "header");
        if discard == "\r\n" {
            break;
        }
    }
    let good = matches!(method, "GET" | "HEAD");
    let (code, body) = match files.get(&path) {
        Some(bytes) if good => ("200 OK", bytes.as_slice()),
        _ => ("404 Not Found", &b"not found"[..]),
    };
    let mime = match path.rsplit_once('.').map(|(_, ext)| ext) {
        Some("html") => "text/html;charset=utf-8",
        Some("css") => "text/css",
        Some("js" | "mjs") => "text/javascript",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        _ => "text/plain;charset=utf-8",
    };
    write!(tcp,"HTTP/1.1 {code}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len())?;
    if method != "HEAD" {
        tcp.write_all(body)?;
    }
    Ok(())
}

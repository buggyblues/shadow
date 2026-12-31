//! PID 1 in an isolated environment. Control traffic uses stdio. Services can
//! only listen inside their own network namespace. No control credentials.
#[path = "../guest/archive.rs"]
mod archive;
#[path = "../guest/drive.rs"]
mod drive;
#[path = "../guest/host.rs"]
mod host;
#[path = "../guest/relay.rs"]
mod relay;
#[path = "../guest/schedule.rs"]
mod schedule;
#[path = "../guest/source.rs"]
mod source;
#[path = "../guest/ssh.rs"]
mod ssh;
#[path = "../guest/startup.rs"]
mod startup;
#[path = "../guest/usage.rs"]
mod usage;
#[path = "../guest/workspace.rs"]
mod workspace;
use anyhow::{anyhow, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ninoid_cloud::*;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    time::Instant,
};

fn kernel() -> String {
    std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .unwrap_or_default()
        .trim()
        .to_string()
}
fn tools() -> Vec<&'static str> {
    let mut names = vec![
        "system.info",
        "file.list",
        "file.get",
        "input.read",
        "report.create",
        "file.put",
        "file.remove",
        "text.stats",
        "text.search",
        "project.digest",
        "asset.digest",
    ];
    if std::path::Path::new("/usr/bin/ffmpeg").is_file() {
        names.push("media.thumbnail");
        names.push("media.preview")
    }
    if std::path::Path::new("/agent.sh").is_file() {
        names.push("agent.verify")
    }
    names
}
// Probe the binaries used by the fixed guest bridges. The scheduler can
// place a project on a suitable image without revealing any paths to it.
fn features() -> Vec<&'static str> {
    use std::os::unix::fs::PermissionsExt;
    let installed = |path: &str| {
        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    let mut names = vec!["files", "static", "drive", "app-env"];
    if workspace::local_home() {
        names.push("local-disk");
    }
    if installed("/usr/bin/tmux") && installed("/bin/bash") {
        names.extend(["terminal", "ssh"])
    }
    if ["Xvfb", "openbox", "xterm", "x11vnc"]
        .iter()
        .all(|p| installed(&format!("/usr/bin/{p}")))
    {
        names.push("desktop");
    }
    if installed("/usr/bin/blender") {
        names.push("blender");
    }
    if installed("/usr/bin/ffmpeg") {
        names.push("ffmpeg");
    }
    if installed("/usr/bin/python3") {
        names.push("python");
    }
    if installed("/usr/local/bin/node") || installed("/usr/bin/node") {
        names.push("javascript");
    }
    names
}
fn info() -> Value {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let field = |key: &str| {
        status
            .lines()
            .find_map(|s| s.strip_prefix(key))
            .unwrap_or("")
            .trim()
    };
    json!({"features":features(),"tools":tools(),"kernel":kernel(),"uid":field("Uid:").split_whitespace().next(),"cap":field("CapEff:"),"noNewPrivs":field("NoNewPrivs:"),
     "hasDocker":std::path::Path::new("/var/run/docker.sock").exists()})
}
struct Fixture {
    child: Child,
    out: BufReader<std::process::ChildStdout>,
    owner: String,
}
impl Fixture {
    // Fixed P7 test program only. No client-controlled shell text, arguments or paths.
    fn start(binding: &str) -> Result<Self> {
        ensure!(
            std::path::Path::new("/agent.sh").is_file(),
            "template_missing"
        );
        let owner = format!("a{}", u64::from_str_radix(&digest(binding)[..12], 16)?);
        let mut child = Command::new("/bin/bash")
            .arg("/agent.sh")
            .current_dir("/tmp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut out = BufReader::new(child.stdout.take().context("no_pipe")?);
        let mut line = String::new();
        out.read_line(&mut line)?;
        ensure!(line.starts_with("ready "), "fixture_unready");
        writeln!(child.stdin.as_mut().context("no_stdin")?, "{owner}")?;
        line.clear();
        out.read_line(&mut line)?;
        ensure!(line.trim() == format!("bound {owner}"), "wrong_binding");
        Ok(Self { child, out, owner })
    }
    fn run(&mut self, id: i64) -> Result<Value> {
        let start = Instant::now();
        writeln!(self.child.stdin.as_mut().context("no_stdin")?, "{id}")?;
        let mut line = String::new();
        self.out.read_line(&mut line)?;
        ensure!(
            line.trim() == format!("code {} {id}", self.owner),
            "code_check_failed"
        );
        let code = start.elapsed().as_millis();
        line.clear();
        self.out.read_line(&mut line)?;
        ensure!(
            line.trim() == format!("done {} {id} 0a4408c567579e3b", self.owner),
            "artifact_check_failed"
        );
        let patch = std::fs::read(format!("/tmp/{id}/changes.patch"))?;
        let video = std::fs::read(format!("/tmp/{id}/preview.mp4"))?;
        let output = json!({"codeMs":code,"elapsedMs":start.elapsed().as_millis(),"frames":48,"patch":digest(&patch),"preview":digest(&video),"videoBytes":video.len(),"binding":digest(&self.owner)});
        // The verified fixture creates one scratch directory per numeric job.
        std::fs::remove_dir_all(format!("/tmp/{id}"))?;
        Ok(output)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn thumbnail(raw: Vec<u8>) -> Result<Vec<u8>> {
    ensure!(
        raw.starts_with(b"\x89PNG\r\n\x1a\n") || raw.starts_with(&[255, 216, 255]),
        "invalid_image"
    );
    let mut child = Command::new("/usr/bin/ffmpeg")
        .args([
            "-nostdin",
            "-v",
            "error",
            "-max_alloc",
            "16777216",
            "-threads",
            "1",
            "-protocol_whitelist",
            "pipe",
            "-i",
            "pipe:0",
            "-frames:v",
            "1",
            "-filter_threads",
            "1",
            "-vf",
            "scale=256:256:force_original_aspect_ratio=decrease",
            "-threads",
            "1",
            "-c:v",
            "mjpeg",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().context("no_pipe")?;
    let send = std::thread::spawn(move || input.write_all(&raw));
    let result = child.wait_with_output()?;
    let _ = send.join();
    ensure!(
        result.status.success() && !result.stdout.is_empty() && result.stdout.len() <= MAX_FILE,
        "thumbnail_failed"
    );
    Ok(result.stdout)
}

fn execute(
    request: &Value,
    fixture: &mut Option<Fixture>,
    binding: &str,
    id: i64,
    asset: Option<Vec<u8>>,
) -> Result<Value> {
    let files = &request["files"];
    let map = files.as_object().context("missing_files")?;
    let input = &request["input"];
    let tool = request["tool"].as_str().context("missing_tool")?;
    let name = input["name"].as_str().unwrap_or("");
    let get = || -> Result<Vec<u8>> {
        ensure!(file_name(name), "invalid_name");
        Ok(B64.decode(map.get(name).and_then(Value::as_str).context("not_found")?)?)
    };
    let mut change = Value::Null;
    let output = match tool {
        "system.info" => info(),
        "agent.verify" => {
            ensure!(
                input.as_object().is_some_and(|o| o.is_empty()),
                "invalid_input"
            );
            if fixture.is_none() {
                *fixture = Some(Fixture::start(binding)?);
            }
            fixture.as_mut().context("template_missing")?.run(id)?
        }
        "input.read" => {
            ensure!(document_input(tool, input), "invalid_input");
            let bytes = get()?;
            ensure!(
                bytes.len() <= MAX_REPORT && !bytes.contains(&0),
                "invalid_input"
            );
            let text = std::str::from_utf8(&bytes).context("invalid_utf8")?;
            json!({"name":name,"text":text,"sha256":digest(&bytes)})
        }
        "file.put" | "report.create" => {
            if tool == "report.create" {
                ensure!(document_input(tool, input), "invalid_input");
                ensure!(!map.contains_key(name), "already_exists");
            }
            ensure!(file_name(name), "invalid_name");
            let bytes = match (input["data"].as_str(), input["text"].as_str()) {
                (Some(d), None) => B64.decode(d)?,
                (None, Some(t)) => t.as_bytes().to_vec(),
                _ => return Err(anyhow!("invalid_data")),
            };
            let data = B64.encode(&bytes);
            let previous = map
                .get(name)
                .and_then(Value::as_str)
                .map(str::len)
                .unwrap_or(0);
            ensure!(
                bytes.len() <= MAX_FILE
                    && file_size(files) - previous + data.len() <= MAX_WORKSPACE
                    && (map.contains_key(name) || map.len() < MAX_FILES),
                "workspace_limit"
            );
            change = json!({"name":name,"data":data});
            json!({"name":name,"size":bytes.len(),"sha256":digest(bytes)})
        }
        "file.get" => {
            let bytes = get()?;
            json!({"name":name,"data":B64.encode(&bytes),"sha256":digest(bytes)})
        }
        "file.remove" => {
            get()?;
            change = json!({"name":name});
            json!({"removed":name})
        }
        "file.list" => json!(map.keys().collect::<Vec<_>>()),
        "text.stats" => {
            let text = String::from_utf8(get()?)?;
            json!({"lines":text.lines().count(),"words":text.split_whitespace().count(),"characters":text.chars().count(),"bytes":text.len()})
        }
        "text.search" => {
            let query = input["query"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .context("invalid_query")?;
            let mut found = vec![];
            for (name, data) in map {
                if let Ok(text) = String::from_utf8(B64.decode(data.as_str().unwrap_or(""))?) {
                    if text.contains(query) {
                        found.push(name)
                    }
                }
            }
            json!(found)
        }
        "project.digest" => json!({"files":map.len(),"sha256":digest(serde_json::to_vec(files)?)}),
        "asset.digest" => {
            let raw = asset.context("missing_asset")?;
            json!({"bytes":raw.len(),"sha256":digest(raw)})
        }
        "media.preview" => {
            let source = asset.context("missing_asset")?;
            let version = Command::new("/usr/bin/ffmpeg")
                .arg("-version")
                .stdin(Stdio::null())
                .output()?;
            ensure!(version.status.success(), "version_failed");
            let version = std::str::from_utf8(&version.stdout)?
                .split_whitespace()
                .nth(2)
                .context("version_failed")?;
            let image = thumbnail(source)?;
            json!({"contentType":"image/jpeg","data":B64.encode(&image),"sha256":digest(&image),
               "toolVersion":format!("ffmpeg {version}")})
        }
        "media.thumbnail" => {
            let raw = match asset {
                Some(bytes) => bytes,
                None => get()?,
            };
            json!({"contentType":"image/jpeg","data":B64.encode(thumbnail(raw)?)})
        }
        _ => return Err(anyhow!("tool_denied")),
    };
    Ok(json!({"id":id,"ok":true,"output":output,"change":change}))
}
#[derive(Default)]
struct Session {
    binding: String,
    last: i64,
    cached: Value,
    partial: Option<(i64, Vec<u8>)>,
    fixture: Option<Fixture>,
    service: Option<host::Service>,
    workspace: workspace::Workspace,
}
impl Session {
    fn apply(&mut self, r: &Value) -> Result<Value> {
        let binding = r["binding"]
            .as_str()
            .filter(|b| valid_binding(b))
            .context("binding")?;
        if r["op"] == "hello" && self.binding.is_empty() {
            self.binding = binding.into();
            startup::supervise();
            schedule::supervise();
        }
        ensure!(self.binding == binding, "wrong_binding");
        if r["op"] == "hello" || r["op"] == "launch" {
            if r["op"] == "launch" {
                let release: workload::Release = serde_json::from_value(r["release"].clone())?;
                if self.service.is_none() {
                    ensure!(self.last == 0, "unexpected_release");
                    self.service = Some(host::Service::launch(release)?);
                }
            }
            let status = self
                .service
                .as_mut()
                .map(host::Service::status)
                .transpose()?;
            return Ok(
                json!({"op":"hello","version":VERSION,"binding":binding,"last":self.last,"info":info(),"service":status,"homeService":startup::status(),"homeSchedule":schedule::status(),"homeUsage":usage::status()}),
            );
        }
        if r["op"] == "workspace" || r["op"] == "drive" {
            ensure!(self.service.is_none(), "wrong_class");
            return self.workspace.handle(r);
        }
        let id = r["id"].as_i64().filter(|x| *x > 0).context("job_id")?;
        if r["op"] == "chunk" {
            ensure!(id > self.last, "stale_job");
            if r["chunk"]["offset"] == 0 {
                self.partial = Some((id, Vec::new()));
            }
            let (job_id, buf) = self.partial.as_mut().context("missing_chunk")?;
            ensure!(*job_id == id, "wrong_job");
            let bytes = verified_chunk(&r["chunk"], buf.len())?;
            ensure!(buf.len() + bytes.len() <= MAX_ASSET, "asset_limit");
            buf.extend(bytes);
            return Ok(json!({"id":id,"received":buf.len()}));
        }
        ensure!(r["op"] == "run" && id >= self.last, "stale_job");
        if id == self.last {
            return Ok(self.cached.clone());
        }
        let asset = if r["asset"].is_object() {
            let (pending, data) = self.partial.take().context("missing_asset")?;
            ensure!(
                pending == id
                    && r["asset"]["bytes"] == data.len()
                    && r["asset"]["sha256"] == digest(&data)
                    && r["input"]["sha256"] == r["asset"]["sha256"],
                "asset_mismatch"
            );
            Some(data)
        } else {
            self.partial = None;
            None
        };
        if let Some(service) = self.service.as_mut() {
            ensure!(
                r["tool"] == "bot.turn" && asset.is_none(),
                "unexpected_tool"
            );
            self.cached = json!({"id":id,"ok":true,"output":service.deliver(id,&r["input"])?});
            self.last = id;
            return Ok(self.cached.clone());
        }
        self.cached = match execute(r, &mut self.fixture, binding, id, asset) {
            Ok(reply) => reply,
            Err(error) => {
                let message = error.to_string();
                let code = if identifier(&message) {
                    message
                } else {
                    "tool_failed".into()
                };
                json!({"id":id,"ok":false,"error":code})
            }
        };
        self.last = id;
        Ok(self.cached.clone())
    }
}
// A stopped Node Manager cannot renew the guest. Exit even when the
// controller has no way to deliver a stop command. All children share PID 1's
// container lifetime. The normal heartbeat probes idle guests every 10s.
fn watchdog() -> std::sync::mpsc::Sender<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || loop {
        match rx.recv_timeout(std::time::Duration::from_secs(75)) {
            Ok(()) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => std::process::exit(75),
        }
    });
    tx
}
fn main() -> Result<()> {
    if std::env::args_os().next().is_some_and(|value| {
        std::path::Path::new(&value)
            .file_name()
            .is_some_and(|n| n == "ninoid-fetch")
    }) {
        return source::cli(&std::env::args().skip(1).collect::<Vec<_>>());
    }
    if std::env::args_os().next().is_some_and(|value| {
        std::path::Path::new(&value)
            .file_name()
            .is_some_and(|n| n == "ninoid-schedule")
    }) {
        return schedule::cli(&std::env::args().skip(1).collect::<Vec<_>>());
    }
    if std::env::args().nth(1).as_deref() == Some("source-relay") {
        return source::relay();
    }
    if std::env::args().nth(1).as_deref() == Some("pool-reset") {
        return workspace::clear_slot();
    }
    if std::env::args().nth(1).as_deref() == Some("home-archive") {
        return archive::run(&std::env::args().nth(2).context("direction")?);
    }
    if std::env::args_os().next().is_some_and(|value| {
        std::path::Path::new(&value)
            .file_name()
            .is_some_and(|n| n == "ninoid-service")
    }) {
        return startup::cli(&std::env::args().skip(1).collect::<Vec<_>>());
    }
    if std::env::args().nth(1).as_deref() == Some("ssh-relay") {
        return ssh::run();
    }
    if std::env::args().nth(1).as_deref() == Some("desktop-relay") {
        return workspace::desktop();
    }
    if std::env::args().nth(1).as_deref() == Some("web-relay") {
        return relay::web();
    }
    if std::env::args().nth(1).as_deref() == Some("static") {
        return host::static_site();
    }
    usage::start();
    let watchdog = watchdog();
    let mut session = Session::default();
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    loop {
        let mut line = Vec::new();
        if stdin
            .by_ref()
            .take((MAX_FRAME + 1) as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        ensure!(line.len() <= MAX_FRAME, "frame");
        watchdog.send(()).context("watchdog unavailable")?;
        let result = session.apply(&serde_json::from_slice(&line)?)?;
        writeln!(stdout, "{result}")?;
        stdout.flush()?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn asset_boundary_and_replay() {
        let mut s = Session::default();
        s.apply(&json!({"op":"hello","binding":"p"})).unwrap();
        let mut block = json!({"op":"chunk","id":1,"binding":"p","chunk":{"offset":0,"data":"YWJj","sha256":digest("abc")}});
        assert_eq!(s.apply(&block).unwrap()["received"], 3);
        block["chunk"]["offset"] = json!(1);
        assert!(s.apply(&block).is_err());
        block["chunk"]["offset"] = json!(3);
        block["id"] = json!(2);
        assert!(s.apply(&block).is_err());
        let req = json!({"op":"run","binding":"p","id":1,"tool":"asset.digest","input":{"sha256":digest("abc")},"asset":{"sha256":digest("abc"),"bytes":3},"files":{}});
        let first = s.apply(&req).unwrap();
        assert_eq!(first["output"]["sha256"], digest("abc"));
        assert_eq!(first, s.apply(&req).unwrap());
        assert!(s.partial.is_none());
    }
    #[test]
    fn scope_and_replay() {
        let mut s = Session::default();
        let req = json!({"op":"run","binding":"p","id":1,"tool":"file.put","input":{"name":"a","text":"hello"},"files":{}});
        assert!(s.apply(&req).is_err());
        s.apply(&json!({"op":"hello","binding":"p"})).unwrap();
        let out = s.apply(&req).unwrap();
        assert_eq!(out["change"]["data"], "aGVsbG8=");
        assert_eq!(s.apply(&req).unwrap(), out);
        assert!(s.apply(&json!({"op":"hello","binding":"q"})).is_err());
        let mut bad = req.clone();
        bad["id"] = json!(2);
        bad["input"]["name"] = json!("../private");
        assert_eq!(s.apply(&bad).unwrap()["ok"], false);
        assert!(s.apply(&req).is_err());
    }
}

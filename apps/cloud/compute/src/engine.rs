//! Docker Engine transport. Only the node and local operator probes use this socket.
//! Control messages contain resource amounts and runtime identifiers, never
//! Docker options, image names, host paths, shell strings or executable names.
pub mod bridge;
pub mod disk;
mod drive;
pub mod samples;
pub mod sources;
use crate::*;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Bytes, client::conn::http1, upgrade::Upgraded, Request};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    #[serde(default)]
    pub disk_tenant: Option<String>,
    #[serde(default)]
    pub disk_pool: Option<disk::pool::Pool>,
    pub name: String,
    pub image: String,
    pub runtimes: Vec<String>,
    #[serde(default)]
    pub features: Vec<String>,
    pub cpu: u64,
    pub mem: u64,
    pub slots: u64,
    pub driver: String,
    pub instance: String,
    #[cfg(feature = "p7-lab")]
    #[serde(default)]
    pub fixture_label: Option<String>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct Work {
    #[serde(default, rename = "sourceProject")]
    pub source_project: Option<String>,
    #[serde(default, rename = "resumeIdle")]
    pub resume_idle: bool,
    // A remote frame alone can never authorize a restart of an existing ID.
    #[serde(skip)]
    pub stopped_locally: bool,
    #[serde(default)]
    pub disk: Option<disk::Disk>,
    pub id: i64,
    pub gen: i64,
    pub runtime: String,
    pub state: String,
    pub cpu: u64,
    pub mem: u64,
    pub cid: Option<String>,
    pub job: Option<Value>,
    #[serde(default)]
    pub service: Option<Workload>,
    #[serde(default)]
    pub interactive: bool,
    pub workspace: Option<Value>,
    #[serde(default)]
    pub storage_mib: u64,
}
#[derive(Debug, Clone, Deserialize)]
pub struct Workload {
    #[serde(default)]
    pub environment: workload::Environment,
    pub version: i64,
    pub sha256: String,
    pub kind: workload::Kind,
    pub manifest: Option<workload::Manifest>,
}
impl Work {
    pub fn idle(&self) -> bool {
        self.cid.is_some()
            && self.job.is_none()
            && self.service.is_none()
            && !self.interactive
            && self.workspace.is_none()
    }
    fn can_resume(&self) -> bool {
        self.idle() && self.resume_idle && self.stopped_locally && self.state == "starting"
    }
    pub fn tag(&self) -> String {
        format!("c{}-g{}", self.id, self.gen)
    }
    pub fn job_id(&self) -> Option<i64> {
        self.job.as_ref().and_then(|v| v["id"].as_i64())
    }
    pub fn report(&self, kind: &str) -> Value {
        json!({"computer":self.id,"gen":self.gen,"kind":kind})
    }
}
fn socket_path() -> String {
    env::var("NINOID_DOCKER_SOCKET").unwrap_or_else(|_| "/var/run/docker.sock".into())
}
async fn transport() -> Result<http1::SendRequest<Full<Bytes>>> {
    let io = UnixStream::connect(socket_path()).await?;
    let (tx, conn) = http1::handshake(TokioIo::new(io)).await?;
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    Ok(tx)
}
fn negotiate(meta: &Value) -> Result<u16> {
    let parse = |key: &str| -> Result<u16> {
        let n = meta[key]
            .as_str()
            .and_then(|s| s.strip_prefix("1."))
            .context("unsupported_engine_api")?;
        n.parse::<u16>().context("malformed_engine_api")
    };
    let max = parse("ApiVersion")?.min(47);
    ensure!(
        max >= parse("MinAPIVersion")?.max(41),
        "incompatible_engine_api"
    );
    Ok(max)
}
async fn version() -> Result<u16> {
    static CHOICE: tokio::sync::OnceCell<u16> = tokio::sync::OnceCell::const_new();
    Ok(*CHOICE
        .get_or_try_init(|| async {
            let (code, meta) = raw_api("GET", "/version", Value::Null).await?;
            ensure!(code == 200, "engine_not_available");
            negotiate(&meta)
        })
        .await?)
}
async fn api(method: &str, path: &str, body: Value) -> Result<(u16, Value)> {
    let minor = version().await?;
    raw_api(method, &format!("/v1.{minor}/{path}"), body).await
}
async fn raw_api(method: &str, path: &str, body: Value) -> Result<(u16, Value)> {
    let mut tx = transport().await?;
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("Host", "localhost")
        .header("Content-Type", "application/json")
        .body(Full::new(Bytes::from(if body.is_null() {
            String::new()
        } else {
            body.to_string()
        })))?;
    let res = tx.send_request(req).await?;
    let status = res.status().as_u16();
    let bytes = Limited::new(res.into_body(), 4 * 1024 * 1024)
        .collect()
        .await
        .map_err(|_| anyhow!("docker_frame"))?
        .to_bytes();
    ensure!(status < 400 || status == 404, "docker_{status}");
    Ok((
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)?
        },
    ))
}

struct Channel {
    stream: TokioIo<Upgraded>,
    buffer: Vec<u8>,
}
impl Channel {
    async fn attach(cid: &str) -> Result<Self> {
        let minor = version().await?;
        let mut tx = transport().await?;
        let request = Request::post(format!(
            "/v1.{minor}/containers/{cid}/attach?stream=1&stdin=1&stdout=1&stderr=1&logs=0"
        ))
        .header("Host", "localhost")
        .header("Connection", "Upgrade")
        .header("Upgrade", "tcp")
        .body(Full::new(Bytes::new()))?;
        let response = tx.send_request(request).await?;
        ensure!(
            response.status().as_u16() == 101,
            "docker_attach_{}",
            response.status()
        );
        Ok(Self {
            stream: TokioIo::new(hyper::upgrade::on(response).await?),
            buffer: Vec::new(),
        })
    }
    async fn write(&mut self, v: &Value) -> Result<()> {
        let mut buf = serde_json::to_vec(v)?;
        ensure!(buf.len() < MAX_FRAME, "large_frame");
        buf.push(b'\n');
        self.stream.write_all(&buf).await?;
        self.stream.flush().await?;
        Ok(())
    }
    async fn next(&mut self) -> Result<Value> {
        // Docker non-TTY streams multiplex stdout/stderr with an 8-byte header.
        loop {
            if let Some(index) = self.buffer.iter().position(|b| *b == b'\n') {
                let line: Vec<_> = self.buffer.drain(..=index).collect();
                return Ok(serde_json::from_slice(&line)?);
            }
            let mut head = [0u8; 8];
            self.stream.read_exact(&mut head).await?;
            let len = u32::from_be_bytes(head[4..].try_into()?) as usize;
            ensure!(
                len <= MAX_FRAME && len + self.buffer.len() <= MAX_FRAME,
                "large_frame"
            );
            ensure!(head[0] == 1, "guest_stderr");
            let prev = self.buffer.len();
            self.buffer.resize(prev + len, 0);
            self.stream.read_exact(&mut self.buffer[prev..]).await?;
        }
    }
    async fn hello(&mut self, binding: &str) -> Result<Value> {
        self.write(&json!({"op":"hello","binding":binding})).await?;
        for _ in 0..4 {
            let v = self.next().await?;
            if v["op"] == "hello" {
                ensure!(
                    v["version"] == VERSION && v["binding"] == binding,
                    "guest_identity"
                );
                return Ok(v);
            }
            // A prior attachment may have been closed after dispatch. A
            // duplicate job id asks the guest for exactly the cached reply.
        }
        Err(anyhow!("hello_missing"))
    }
}

#[derive(Debug, Clone)]
struct Instance {
    cid: String,
    running: bool,
    oom_killed: bool,
}

fn stopped_by_oom(state: &Value) -> bool {
    // A forced stop can also exit with 137. Only trust a positive daemon
    // observation for an exited container after checking its identity.
    state["Running"] == false && state["Status"] == "exited" && state["OOMKilled"] == true
}
fn is_digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn explicit_systrap(config: &Value) -> bool {
    let Some(args) = ["runtimeArgs", "args", "Args"]
        .iter()
        .find_map(|k| config[k].as_array())
    else {
        return false;
    };
    let flags: Vec<_> = args
        .iter()
        .filter_map(|v| v.as_str())
        .filter(|a| a.trim_start_matches('-').starts_with("platform"))
        .collect();
    matches!(
        flags.as_slice(),
        ["--platform=systrap"] | ["-platform=systrap"]
    )
}
fn host_issue(info: &Value) -> Option<&'static str> {
    if info["OSType"] != "linux" {
        return Some("linux_required");
    }
    if info["CgroupVersion"] != "2" {
        return Some("cgroup_v2_required");
    }
    if [
        "MemoryLimit",
        "SwapLimit",
        "CpuCfsPeriod",
        "CpuCfsQuota",
        "PidsLimit",
    ]
    .iter()
    .any(|&field| info[field] != true)
    {
        return Some("resource_controls_missing");
    }
    if info["NCPU"].as_u64().unwrap_or_default() == 0
        || info["MemTotal"].as_u64().unwrap_or_default() == 0
    {
        return Some("host_capacity_unavailable");
    }
    None
}
fn runtime_issue(info: &Value, rt: &str) -> Option<&'static str> {
    let key = match rt {
        "runc" => "runc",
        "systrap" => "runsc",
        _ => return Some("unsupported_runtime"),
    };
    let config = &info["Runtimes"][key];
    if !config.is_object() {
        return Some("runtime_not_registered");
    }
    if rt == "systrap" && !explicit_systrap(config) {
        return Some("explicit_systrap_required");
    }
    None
}
pub async fn preflight(rt: &str) -> Result<Value> {
    let (_, info) = timeout(Duration::from_secs(5), api("GET", "info", Value::Null)).await??;
    let mut result = json!({"selected":rt,"engineApi":format!("1.{}",version().await?),
       "docker":info["ServerVersion"],"os":info["OSType"],"arch":info["Architecture"],
       "cpu":info["NCPU"],"totalMiB":info["MemTotal"].as_u64().unwrap_or_default()/1048576,
       "cgroupVersion":info["CgroupVersion"],"resourceChecks":host_issue(&info).is_none(),
       "runtimes":{"runc":runtime_issue(&info,"runc").unwrap_or("registered"),
                   "systrap":runtime_issue(&info,"systrap").unwrap_or("registered")},
       "mode":"read-only"});
    if let Some(issue) = host_issue(&info).or_else(|| runtime_issue(&info, rt)) {
        result["error"] = json!(issue);
    }
    Ok(result)
}
impl Node {
    pub async fn load() -> Result<Self> {
        Self::validate(serde_json::from_str(&read("node.json")?)?).await
    }
    pub async fn validate(n: Self) -> Result<Self> {
        ensure!(
            identifier(&n.instance)
                && n.instance == read("instance")?
                && n.instance.len() <= 24
                && identifier(&n.name)
                && n.name.len() <= 24
                && !n.runtimes.is_empty()
                && n.image.strip_prefix("sha256:").is_some_and(is_digest),
            "invalid_node"
        );
        ensure!(
            (100..=1000000).contains(&n.cpu)
                && (64..=1000000).contains(&n.mem)
                && (1..=128).contains(&n.slots),
            "invalid_node_capacity"
        );
        ensure!(
            n.disk_tenant.as_ref().is_none_or(|owner| identifier(owner)
                && n.driver == "native"
                && n.runtimes == ["runc"]),
            "dedicated_disk_node_required"
        );
        if let Some(pool) = &n.disk_pool {
            ensure!(n.disk_tenant.is_some(), "dedicated_disk_node_required");
            pool.check()?;
        }
        let (code, image) = api("GET", &format!("images/{}/json", n.image), Value::Null).await?;
        ensure!(code == 200 && image["Id"] == n.image, "image_unavailable");
        ensure!(
            image["Config"]["Volumes"]
                .as_object()
                .is_none_or(|m| m.is_empty()),
            "image_volumes_not_allowed"
        );
        let (_, info) = api("GET", "info", Value::Null).await?;
        if let Some(error) = host_issue(&info) {
            return Err(anyhow!(error));
        }
        ensure!(
            n.cpu
                <= info["NCPU"]
                    .as_u64()
                    .unwrap_or_default()
                    .saturating_mul(1000)
                && n.mem <= info["MemTotal"].as_u64().unwrap_or_default() / 1048576,
            "capacity_exceeds_host"
        );
        for rt in &n.runtimes {
            ensure!(
                matches!(rt.as_str(), "runc" | "systrap"),
                "unsupported_runtime"
            );
            match n.driver.as_str() {
                "native" => {
                    if let Some(error) = runtime_issue(&info, rt) {
                        return Err(anyhow!(error));
                    }
                }
                #[cfg(feature = "p7-lab")]
                "p7-lab" => {
                    let label = n.fixture_label.as_deref().context("fixture_label")?;
                    ensure!(
                        label.starts_with("sp7-")
                            && image["Config"]["Labels"]["shadow.p7"] == label,
                        "fixture_not_pinned"
                    );
                }
                _ => return Err(anyhow!("unsupported_driver")),
            }
        }
        Ok(n)
    }
    fn name(&self, w: &Work) -> String {
        format!("{}-{}-{}", self.instance, self.name, w.tag())
    }
    fn template(&self, w: &Work) -> Result<Value> {
        ensure!(self.runtimes.contains(&w.runtime), "runtime_denied");
        ensure!(
            (100..=4000).contains(&w.cpu)
                && w.cpu <= self.cpu
                && (64..=4096).contains(&w.mem)
                && w.mem <= self.mem,
            "capacity"
        );
        let rt = match w.runtime.as_str() {
            "systrap" => "runsc",
            "runc" => "runc",
            _ => return Err(anyhow!("runtime_denied")),
        };
        let mut spec = json!({
          "Image":self.image,"OpenStdin":true,"StdinOnce":false,"Tty":false,
          "Entrypoint":["/ninoid-guest"],"Cmd":[],"User":"1000:1000","WorkingDir":"/tmp",
          "Labels":{"ninoid.compute":self.instance,"ninoid.node":self.name,"ninoid.env":w.tag(),"ninoid.runtime":w.runtime},
          "HostConfig":{"Runtime":rt,"NetworkMode":"none","ReadonlyRootfs":true,
          "Tmpfs":drive::mounts(w)?,"CapDrop":["ALL"],
          "SecurityOpt":["no-new-privileges"],"PidsLimit":140,"NanoCpus":w.cpu*1000000,
          "Memory":w.mem*1048576,"MemorySwap":w.mem*1048576,
          "LogConfig":{"Type":"none","Config":{}}}
        });
        if let Some(volume) = self.volume(w)? {
            spec["HostConfig"]["Mounts"] = json!([volume.mount()]);
        }
        match self.driver.as_str() {
            "native" => Ok(spec),
            #[cfg(feature = "p7-lab")]
            "p7-lab" => Ok(crate::fixture::nested(spec, rt)),
            _ => Err(anyhow!("unsupported_driver")),
        }
    }
    async fn inspect(&self, w: &Work) -> Result<Option<Instance>> {
        let name = self.name(w);
        let (code, o) = api("GET", &format!("containers/{name}/json"), Value::Null).await?;
        if code == 404 {
            return Ok(None);
        }
        let label = &o["Config"]["Labels"];
        let cid = o["Id"]
            .as_str()
            .filter(|id| is_digest(id))
            .context("cid")?
            .to_string();
        ensure!(
            self.mounts_match(w, &o)?
                && label["ninoid.compute"] == self.instance
                && label["ninoid.node"] == self.name
                && label["ninoid.env"] == w.tag()
                && label["ninoid.runtime"] == w.runtime
                && o["Name"] == format!("/{name}")
                && o["Image"] == self.image
                && w.cid.as_ref().is_none_or(|v| *v == cid),
            "ownership_mismatch"
        );
        let h = &o["HostConfig"];
        ensure!(
            h["NetworkMode"] == "none"
                && h["MemorySwap"] == w.mem * 1048576
                && h["Privileged"] == false
                && h["Memory"] == w.mem * 1048576
                && h["NanoCpus"] == w.cpu * 1000000
                && h["PidsLimit"] == 140,
            "isolation_mismatch"
        );
        if self.driver == "native" {
            ensure!(
                h["ReadonlyRootfs"] == true
                    && h["Tmpfs"] == drive::mounts(w)?
                    && h["CapDrop"]
                        .as_array()
                        .is_some_and(|x| x.iter().any(|s| s == "ALL" || s == "CAP_ALL"))
                    && h["SecurityOpt"].as_array().is_some_and(|x| x
                        .iter()
                        .any(|s| s == "no-new-privileges" || s == "no-new-privileges=true"))
                    && o["Config"]["User"] == "1000:1000"
                    && o["Config"]["Entrypoint"] == json!(["/ninoid-guest"])
                    && h["Runtime"]
                        == if w.runtime == "systrap" {
                            "runsc"
                        } else {
                            "runc"
                        },
                "runtime_mismatch"
            );
        }
        Ok(Some(Instance {
            cid,
            running: o["State"]["Running"] == true,
            oom_killed: stopped_by_oom(&o["State"]),
        }))
    }
    pub async fn remove(&self, w: &Work) -> Result<Value> {
        if let Some(v) = self.inspect(w).await? {
            api(
                "DELETE",
                &format!("containers/{}?force=true&v=true", v.cid),
                Value::Null,
            )
            .await?;
        }
        ensure!(self.inspect(w).await?.is_none(), "cleanup_pending");
        let mut ack = w.report("removed");
        if let Some(id) = w.cid.as_deref().filter(|_| self.driver == "native") {
            // Absence by *name* alone does not rule out a renamed container.
            ensure!(is_digest(id), "invalid_container_id");
            let (code, _) = api("GET", &format!("containers/{id}/json"), Value::Null).await?;
            ensure!(code == 404, "cleanup_pending");
            ack["removedCid"] = json!(id);
        }
        if w.disk.as_ref().is_some_and(|d| d.delete) {
            self.volume(w)?.context("disk_required")?.dispose().await?;
            ack["diskRemoved"] = json!(true);
        }
        Ok(ack)
    }
    pub async fn stop(&self, w: &Work) -> Result<Option<String>> {
        if let Some(v) = self.inspect(w).await?.filter(|c| c.running) {
            let (status, _) =
                api("POST", &format!("containers/{}/kill", v.cid), Value::Null).await?;
            // A missing or previously stopped container does not prove that
            // this process fenced it. Never infer this from an exit code.
            if status == 204
                && self.driver == "native"
                && w.state == "ready"
                && w.idle()
                && self
                    .inspect(w)
                    .await?
                    .is_some_and(|c| !c.running && !c.oom_killed && c.cid == v.cid)
            {
                return Ok(Some(v.cid));
            }
        }
        Ok(None)
    }
    pub async fn act(&self, w: &Work, reader: node::Reader) -> Result<Value> {
        let result = self.reconcile(w, reader).await;
        // The guest can disappear during attach or an in-flight request.
        // A second, bounded observation is for diagnosis only. It never
        // authorizes recovery, a new writer, or a retry of a running job.
        if result.is_err()
            && self.driver == "native"
            && w.cid.is_some()
            && w.state == "ready"
            && w.disk.is_none()
            && matches!(
                timeout(Duration::from_secs(1), self.inspect(w)).await,
                Ok(Ok(Some(Instance {
                    oom_killed: true,
                    ..
                })))
            )
        {
            return Err(anyhow!("guest_oom"));
        }
        result
    }
    async fn reconcile(&self, w: &Work, reader: node::Reader) -> Result<Value> {
        if w.state == "removing" {
            return self.remove(w).await;
        }
        let mut found = self.inspect(w).await?;
        if w.disk.is_some()
            && w.cid.is_some()
            && !found.as_ref().is_some_and(|x| x.running || w.can_resume())
        {
            self.volume(w)?.context("disk_required")?.verify().await?;
            return Err(anyhow!("guest_lost"));
        }
        if found.is_none() {
            ensure!(w.cid.is_none() && w.state == "starting", "instance_missing");
            if let Some(v) = self.volume(w)? {
                v.prepare().await?;
            }
            let path = format!("containers/create?name={}", self.name(w));
            let (code, _) = api("POST", &path, self.template(w)?).await?;
            ensure!(code == 201, "create_failed");
            found = self.inspect(w).await?;
        }
        let inst = found.context("instance_missing")?;
        if let Some(v) = self.volume(w)? {
            v.verify().await?;
        }
        let cid = &inst.cid;
        let resuming =
            !inst.running && !inst.oom_killed && self.driver == "native" && w.can_resume();
        if !inst.running {
            ensure!(
                resuming || (w.cid.is_none() && w.job.is_none()),
                "instance_stopped"
            );
            let (status, _) = api("POST", &format!("containers/{cid}/start"), Value::Null).await?;
            ensure!(status == 204, "instance_start_failed");
        }
        let before = stats(cid);
        let mut stream = Channel::attach(cid).await?;
        let binding = &self.name(w);
        let mut hello = stream.hello(binding).await?;
        if let Some(s) = &w.service {
            if hello["service"].is_null() {
                let release = workload::Release {
                    environment: s.environment.clone(),
                    version: s.version,
                    sha256: s.sha256.clone(),
                    manifest: s.manifest.clone().context("lost_service")?,
                };
                release.verify()?;
                ensure!(release.manifest.kind == s.kind, "wrong_service");
                stream
                    .write(&json!({"op":"launch","binding":binding,"release":release}))
                    .await?;
                hello = stream.next().await?;
            }
            ensure!(
                hello["service"]["version"] == s.version
                    && hello["service"]["sha256"] == s.sha256
                    && (hello["service"]["healthy"] == true
                        || (w.state == "ready" && hello["service"]["alive"] == true)),
                "service_unhealthy"
            );
        } else {
            ensure!(hello["service"].is_null(), "wrong_class");
        }
        let info = &hello["info"];
        let offered = info["tools"].as_array().context("missing_capabilities")?;
        ensure!(
            !offered.is_empty()
                && offered.len() <= 32
                && offered.iter().all(|v| v.as_str().is_some_and(valid_tool)),
            "invalid_capabilities"
        );
        ensure!(
            w.disk.is_some()
                == info["features"]
                    .as_array()
                    .is_some_and(|features| features.iter().any(|s| s == "local-disk")),
            "disk_probe_failed"
        );
        let guest_kernel = info["kernel"].as_str().context("kernel")?;
        ensure!(
            !guest_kernel.is_empty() && guest_kernel.contains("gvisor") == (w.runtime == "systrap"),
            "runtime_mismatch"
        );
        ensure!(
            info["uid"] == "1000"
                && info["cap"] == "0000000000000000"
                && info["hasDocker"] == false
                && info["noNewPrivs"] == "1",
            "unsafe_guest"
        );
        if let Some(mut workspace) = w.workspace.clone() {
            ensure!(
                w.service.is_none() && w.job.is_none() && self.driver == "native",
                "workspace_unavailable"
            );
            workspace["op"] = json!("workspace");
            workspace["binding"] = json!(binding);
            let transfer = drive::Transfer {
                work: w,
                reader: &reader,
                cid,
                binding,
                seq: workspace["seq"].as_i64().context("seq")?,
            };
            if w.storage_mib > 0 && workspace["action"] == "open" {
                transfer.restore(&mut stream, &workspace).await?;
            }
            stream.write(&workspace).await?;
            let mut reply = stream.next().await?;
            ensure!(
                reply["seq"] == workspace["seq"] && reply["op"] == "workspace",
                "unexpected workspace response"
            );
            if w.storage_mib > 0 && workspace["action"] == "save" && reply["ok"] == true {
                // Identical automatic snapshots reuse the previous committed
                // drive. The controller independently checks both descriptors.
                if !drive::unchanged(&workspace, &reply["drive"])
                    && transfer
                        .checkpoint(&mut stream, &reply["drive"])
                        .await
                        .is_err()
                {
                    // A failed snapshot must never tear down a live terminal.
                    reply = json!({"seq":workspace["seq"],"op":"workspace","ok":false,"error":"drive_incomplete"});
                }
            }
            let mut ack = w.report("workspace");
            ack["cid"] = json!(cid);
            ack["result"] = reply;
            return Ok(ack);
        }
        if let Some(mut job) = w.job.clone() {
            if let Some(s) = &w.service {
                ensure!(
                    s.kind == workload::Kind::Bot && job["tool"] == "bot.turn",
                    "tool_unavailable"
                );
            } else {
                ensure!(offered.contains(&job["tool"]), "tool_unavailable");
            }
            job["binding"] = json!(binding);
            let id = job["id"].as_i64().context("id")?;
            let replay = hello["last"] == id;
            if !replay && job["asset"].is_object() {
                let size = job["asset"]["bytes"]
                    .as_u64()
                    .filter(|s| *s > 0 && *s <= MAX_ASSET as u64)
                    .context("asset_limit")? as usize;
                for pos in (0..size).step_by(CHUNK) {
                    let (reply, rx) = tokio::sync::oneshot::channel();
                    let req = json!({"computer":w.id,"gen":w.gen,"cid":cid,"job":id,"offset":pos});
                    reader
                        .send((req, reply))
                        .await
                        .map_err(|_| anyhow!("reader_closed"))?;
                    let chunk = rx.await?;
                    let got = verified_chunk(&chunk, pos)?.len();
                    ensure!(got == CHUNK.min(size - pos), "short_chunk");
                    stream
                        .write(&json!({"op":"chunk","id":id,"binding":binding,"chunk":chunk}))
                        .await?;
                    let ack = stream.next().await?;
                    ensure!(ack["id"] == id && ack["received"] == pos + got, "asset_ack");
                }
            }
            stream.write(&job).await?;
            let reply = stream.next().await?;
            ensure!(reply["id"] == id, "wrong_receipt");
            let mut ack = w.report("result");
            ack["cid"] = json!(cid);
            if job["tool"] == "media.preview" {
                ack["image"] = json!(self.image);
            }
            ack["reply"] = reply;
            if let Some((time, mem)) = stats(cid) {
                ack["peakBytes"] = json!(mem);
                if let Some((prev, _)) = before.filter(|_| !replay) {
                    ack["cpuUs"] = json!(time.saturating_sub(prev));
                }
            }
            return Ok(ack);
        }
        let mut ack = w.report("ready");
        if resuming {
            ack["resumedIdle"] = json!(true);
        }
        ack["cid"] = json!(cid);
        ack["runtime"] = json!(w.runtime);
        if w.disk.is_some() {
            if let Some(usage) = disk::usage(&hello["homeUsage"]) {
                ack["homeUsage"] = usage;
            }
            if let Some(meter) = self.volume(w)?.context("disk_required")?.measured()? {
                ack["diskMeter"] = meter;
            }
            let status = &hello["homeService"];
            ensure!(
                matches!(
                    status["state"].as_str(),
                    Some("disabled" | "starting" | "running" | "backoff" | "failed" | "invalid")
                ) && status["starts"]
                    .as_u64()
                    .is_some_and(|n| n <= i32::MAX as u64)
                    && (status["exit"].is_null()
                        || status["exit"].as_u64().is_some_and(|n| n <= 255)),
                "invalid_service_status"
            );
            let schedule = &hello["homeSchedule"];
            let overview = if schedule.is_null() {
                Value::Null
            } else {
                let total = schedule["total"]
                    .as_u64()
                    .filter(|v| *v <= 8)
                    .context("schedule_total")?;
                let enabled = schedule["enabled"]
                    .as_u64()
                    .filter(|v| *v <= total)
                    .context("schedule_enabled")?;
                let failed = schedule["failed"]
                    .as_u64()
                    .filter(|v| *v <= total)
                    .context("schedule_failed")?;
                ensure!(
                    schedule["invalid"].is_boolean()
                        && schedule["running"].is_boolean()
                        && (schedule["next"].is_null()
                            || schedule["next"].as_u64().is_some_and(|n| n <= 253402300799)),
                    "invalid_schedule"
                );
                json!({"total":total,"enabled":enabled,"failed":failed,"running":schedule["running"],
                    "next":schedule["next"],"invalid":schedule["invalid"]})
            };
            ack["homeService"] = json!({"state":status["state"],"starts":status["starts"],"exit":status["exit"],"schedule":overview});
        }
        ack["features"] = info.get("features").cloned().unwrap_or_else(|| json!([]));
        if w.service.is_some() {
            ack["service"] = hello["service"].clone();
            ack["tools"] = if w
                .service
                .as_ref()
                .is_some_and(|s| s.kind == workload::Kind::Bot)
            {
                json!(["bot.turn"])
            } else {
                json!([])
            };
        } else {
            ack["tools"] = json!(offered);
        }
        Ok(ack)
    }
}

// Probe an actual guest with the same fixed policy used for project work.
// ID 0 is outside the database identity space. Every generation is random.
impl Node {
    pub async fn probe(&self) -> Result<Vec<Value>> {
        ensure!(self.driver == "native", "native node required");
        let mut capabilities = Vec::new();
        for rt in &self.runtimes {
            let mut w = Work {
                source_project: None,
                resume_idle: false,
                stopped_locally: false,
                disk: self.disk_tenant.as_ref().map(|tenant| disk::Disk {
                    key: format!("{:032x}", rand::random::<u128>()),
                    slot: self.disk_pool.as_ref().map(|_| 0),
                    pool: self.disk_pool.as_ref().map(|p| p.id().to_owned()),
                    tenant: tenant.clone(),
                    initialized: false,
                    delete: false,
                }),
                id: 0,
                gen: rand::random_range(1..i64::MAX),
                runtime: rt.clone(),
                state: "starting".into(),
                cpu: self.cpu.min(500),
                mem: self.mem.min(144),
                cid: None,
                job: None,
                service: None,
                interactive: false,
                workspace: None,
                storage_mib: if self.disk_tenant.is_some() { 0 } else { 8 },
            };
            ensure!(self.inspect(&w).await?.is_none(), "probe name conflict");
            let (tx, _rx) = tokio::sync::mpsc::channel(1);
            let result = timeout(Duration::from_secs(25), self.act(&w, tx)).await;
            if let Some(d) = &mut w.disk {
                w.state = "removing".into();
                d.delete = true;
            }
            timeout(Duration::from_secs(12), self.remove(&w)).await??;
            let ack = result??;
            ensure!(
                ack["kind"] == "ready" && ack["runtime"] == *rt,
                "probe failed"
            );
            capabilities
                .push(json!({"runtime":rt,"tools":ack["tools"],"features":ack["features"]}));
        }
        Ok(capabilities)
    }
}

// A node uses one immutable image for all advertised runtimes. Only
// publish features confirmed in every runtime, including on image refresh.
pub fn shared_features(probes: &[Value]) -> Result<Vec<String>> {
    let mut out = std::collections::BTreeSet::new();
    for (index, p) in probes.iter().enumerate() {
        let features =
            serde_json::from_value::<std::collections::BTreeSet<String>>(p["features"].clone())?;
        ensure!(
            features.iter().all(|s| matches!(
                s.as_str(),
                "files"
                    | "static"
                    | "ssh"
                    | "terminal"
                    | "desktop"
                    | "ffmpeg"
                    | "blender"
                    | "python"
                    | "javascript"
                    | "app-env"
                    | "drive"
                    | "local-disk"
            )),
            "unknown image feature"
        );
        if index == 0 {
            out = features
        } else {
            out.retain(|name| features.contains(name))
        }
    }
    Ok(out.into_iter().collect())
}
pub async fn replace_image(from: String, image: String) -> Result<Value> {
    let _supervisor = service_lock("supervisor")?;
    let _controller = service_lock("controller")?;
    let _scheduler = service_lock("scheduler")?;
    let _node = service_lock("node")?;
    let _migrate = service_lock("migrate")?;
    let mut n: Node = serde_json::from_str(&read("node.json")?)?;
    ensure!(
        n.driver == "native" && from == n.image,
        "expected the currently pinned native image ID"
    );
    n.image = image;
    let mut n = Node::validate(n).await?;
    let db = store::connect_db("postgres").await?;
    let admin = digest(read("admin.token")?);
    let clear: bool = db
        .query_one(
            "SELECT exists(select from compute.nodes where name=$1 and draining)
          AND exists(select from compute.cluster where admin_hash=$2)
          AND NOT exists(select from compute.computers where node is not null or desired='running')
          AND NOT exists(select from compute.jobs where state in ('queued','running'))",
            &[&n.name, &admin],
        )
        .await?
        .get(0);
    ensure!(
        clear,
        "drain the node, release its computers and shut down before upgrading"
    );
    let filter=format!("containers/json?all=1&filters=%7B%22label%22%3A%5B%22ninoid.compute%3D{}%22%2C%22ninoid.node%3D{}%22%5D%7D",n.instance,n.name);
    let (code, containers) = api("GET", &filter, Value::Null).await?;
    ensure!(
        code == 200 && containers.as_array().is_some_and(Vec::is_empty),
        "node containers remain"
    );
    let capabilities = n.probe().await?;
    let features = shared_features(&capabilities)?;
    if from != n.image || features != n.features {
        n.features = features;
        let file = format!("node-{}.tmp", &random_token()[..12]);
        cli::write_new(std::path::Path::new(&file), &serde_json::to_vec_pretty(&n)?)?;
        fs::rename(&file, "node.json")?;
        fs::File::open(".")?.sync_all()?;
    }
    Ok(json!({"previous":from,"image":n.image,"capabilities":capabilities,"updated":from!=n.image}))
}

fn cgroup_paths(cid: &str) -> [String; 2] {
    [
        format!("/sys/fs/cgroup/system.slice/docker-{cid}.scope"),
        format!("/sys/fs/cgroup/docker/{cid}"),
    ]
}
fn stats(cid: &str) -> Option<(u64, u64)> {
    if !is_digest(cid) {
        return None;
    }
    for dir in cgroup_paths(cid) {
        if let Ok(stat) = fs::read_to_string(format!("{dir}/cpu.stat")) {
            let usec = stat
                .lines()
                .find_map(|s| s.strip_prefix("usage_usec "))?
                .parse()
                .ok()?;
            let peak = fs::read_to_string(format!("{dir}/memory.peak"))
                .ok()?
                .trim()
                .parse()
                .ok()?;
            return Some((usec, peak));
        }
    }
    None
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_diagnosis_needs_explicit_oom_evidence() {
        let mut state = json!({"Status":"exited","Running":false,"ExitCode":137});
        assert!(!stopped_by_oom(&state));
        state["OOMKilled"] = json!(false);
        assert!(!stopped_by_oom(&state));
        state["OOMKilled"] = json!(true);
        assert!(stopped_by_oom(&state));
        state["Running"] = json!(true);
        assert!(!stopped_by_oom(&state));
        state["Running"] = json!(false);
        state["Status"] = json!("restarting");
        assert!(!stopped_by_oom(&state));
    }
    #[test]
    fn idle_resume_requires_both_sides() {
        let raw = json!({"id":1,"gen":2,"runtime":"runc","state":"starting","cpu":500,"mem":144,
            "cid":"test","resumeIdle":true,"stopped_locally":true});
        let mut w: Work = serde_json::from_value(raw).unwrap();
        assert!(!w.can_resume(), "no wire field can assert a local fence");
        w.stopped_locally = true;
        assert!(w.can_resume());
        for mutate in [
            (|w: &mut Work| w.resume_idle = false) as fn(&mut Work),
            |w| w.cid = None,
            |w| w.job = Some(json!({"id":1})),
            |w| w.interactive = true,
            |w| w.workspace = Some(json!({"action":"save"})),
            |w| w.state = "ready".into(),
        ] {
            let mut blocked = w.clone();
            mutate(&mut blocked);
            assert!(!blocked.can_resume());
        }
    }
    #[test]
    fn engine_overlap_is_explicit() {
        let check = |min, max| negotiate(&json!({"ApiVersion":max,"MinAPIVersion":min}));
        assert_eq!(check("1.12", "1.41").unwrap(), 41);
        assert_eq!(check("1.24", "1.47").unwrap(), 47);
        assert_eq!(check("1.44", "1.52").unwrap(), 47);
        assert!(check("1.48", "1.52").is_err());
        assert!(check("1.20", "1.40").is_err());
        assert!(check("2.0", "2.1").is_err());
    }
    #[test]
    fn reject_missing_controls() {
        let mut info = json!({"OSType":"linux","CgroupVersion":"2","MemTotal":100,"NCPU":2,
            "MemoryLimit":true,"SwapLimit":true,"CpuCfsPeriod":true,"CpuCfsQuota":true,"PidsLimit":true,
            "Runtimes":{"runc":{},"runsc":{"path":"runsc"}}});
        assert_eq!(host_issue(&info), None);
        assert_eq!(runtime_issue(&info, "runc"), None);
        assert_eq!(
            runtime_issue(&info, "systrap"),
            Some("explicit_systrap_required")
        );
        info["PidsLimit"] = json!(false);
        assert_eq!(host_issue(&info), Some("resource_controls_missing"));
    }
    #[test]
    fn require_explicit_systrap() {
        assert!(explicit_systrap(
            &json!({"runtimeArgs":["--platform=systrap"]})
        ));
        assert!(!explicit_systrap(&json!({"path":"runsc"})));
        assert!(!explicit_systrap(
            &json!({"Args":["--platform=systrap","--platform=kvm"]})
        ));
    }
    #[test]
    fn every_runtime_must_support_the_advertised_feature() {
        let probes = [
            json!({"features":["terminal","ffmpeg"]}),
            json!({"features":["ffmpeg"]}),
        ];
        assert_eq!(shared_features(&probes).unwrap(), vec!["ffmpeg"]);
        assert!(shared_features(&[json!({"features":["other"]})]).is_err());
    }
    #[test]
    fn policy() {
        let n = Node {
            disk_tenant: None,
            disk_pool: None,
            name: "node".into(),
            image: "sha256:abcd".into(),
            driver: "native".into(),
            runtimes: vec!["systrap".into()],
            features: Vec::new(),
            instance: "example".into(),
            cpu: 500,
            mem: 144,
            slots: 1,
            #[cfg(feature = "p7-lab")]
            fixture_label: None,
        };
        let mut w: Work = serde_json::from_value(
            json!({"id":8,"gen":2,"state":"starting","runtime":"systrap","cpu":500,"mem":144}),
        )
        .unwrap();
        let spec = n.template(&w).unwrap();
        assert_eq!(spec["HostConfig"]["Runtime"], "runsc");
        assert_eq!(spec["HostConfig"]["NetworkMode"], "none");
        assert!(spec["HostConfig"]["Binds"].is_null());
        assert!(spec["HostConfig"]["CapAdd"].is_null());
        w.runtime = "runc".into();
        assert!(n.template(&w).is_err());
        w.runtime = "systrap".into();
        w.mem = 500;
        assert!(n.template(&w).is_err());
    }
}

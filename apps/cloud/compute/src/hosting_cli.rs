//! Local CLI. Upload only explicitly named files, never an entire current
//! directory, service profile or build cache. Resolve input before chdir.
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use clap::{Args, Subcommand};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};
use workload::Kind;

#[derive(Subcommand)]
pub enum Command {
    /// Deploy, serve, roll back and inspect applications
    #[command(subcommand)]
    App(App),
    /// Run your Bot or compatible personal assistant and retrieve message receipts
    #[command(subcommand)]
    Bot(Bot),
}

/// Both sources use the same version precondition, idempotency key and
/// resource limits. --wait belongs to the client, never to the wire request.
#[derive(Args)]
pub struct DeployOptions {
    #[arg(long)]
    version: i64,
    #[arg(long)]
    key: String,
    #[arg(long, default_value="systrap", value_parser=["runc","systrap"])]
    runtime: String,
    #[arg(long, default_value_t = 250)]
    cpu: u32,
    #[arg(long, default_value_t = 128)]
    mem: u32,
    #[arg(long)]
    wait: bool,
}

impl DeployOptions {
    fn request(self, op: String, mut source: Value) -> (Value, bool) {
        source["op"] = op.into();
        source["version"] = self.version.into();
        source["key"] = self.key.into();
        source["runtime"] = self.runtime.into();
        source["cpu"] = self.cpu.into();
        source["mem"] = self.mem.into();
        (source, self.wait)
    }
}

#[derive(Subcommand)]
pub enum Manage {
    /// Publish explicitly selected UTF-8 files. Confirm the current version (0 for new).
    Deploy {
        name: String,
        entry: PathBuf,
        /// Additional file as logical/name=local-path. Repeated; no automatic discovery.
        #[arg(long = "file")]
        files: Vec<String>,
        #[command(flatten)]
        options: DeployOptions,
    },
    /// Publish selected paths from a pinned cloud snapshot, without local file access.
    Publish {
        name: String,
        computer: String,
        snapshot_id: String,
        entry: String,
        /// Additional path inside the snapshot. Repeat for each dependency.
        #[arg(long)]
        include: Vec<String>,
        #[command(flatten)]
        options: DeployOptions,
    },
    /// List the latest deployment of each named service
    List {
        #[arg(long)]
        after: Option<String>,
    },
    /// Compare desired and serving versions
    Get {
        name: String,
    },
    History {
        name: String,
    },
    Logs {
        name: String,
        #[arg(long)]
        version: Option<i64>,
    },
    /// Republish a successful version with its original content and resource specification
    Rollback {
        name: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        target: i64,
        #[arg(long)]
        key: String,
        #[arg(long)]
        wait: bool,
    },
    /// Withdraw all versions. Repeat the name after --confirm
    Stop {
        name: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        confirm: String,
    },
}
#[derive(Subcommand)]
pub enum App {
    #[command(flatten)]
    Manage(Manage),
    /// Forget release contents of an offline application. The name stays retired.
    Delete {
        name: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        confirm: String,
    },
    /// Send a request to the current release. --body - reads standard input.
    Request {
        name: String,
        #[arg(default_value = "/")]
        path: String,
        #[arg(long, default_value = "GET")]
        method: String,
        #[arg(long)]
        body: Option<String>,
        #[arg(long, default_value = "application/octet-stream")]
        content_type: String,
    },
    /// Serve the current private application on a separate local HTTP origin
    Serve {
        name: String,
        #[arg(long, default_value_t = 0)]
        port: u16,
    },
}
#[derive(Subcommand)]
pub enum Bot {
    #[command(flatten)]
    Manage(Manage),
    /// Submit one durable event. Pass '-' to read text from stdin.
    Send {
        name: String,
        text: String,
        #[arg(long)]
        session: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        wait: bool,
    },
    Receipt {
        name: String,
        key: String,
        #[arg(long)]
        wait: bool,
    },
}

fn source(path: &Path) -> Result<String> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = fs::File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1 && meta.len() <= MAX_FILE as u64,
        "expected a regular release file"
    );
    let mut text = String::new();
    file.take((MAX_FILE + 1) as u64).read_to_string(&mut text)?;
    ensure!(text.len() <= MAX_FILE, "source too large");
    Ok(text)
}
impl Manage {
    fn command(self, kind: Kind) -> Result<(Value, bool)> {
        let op = |action: &str| format!("{kind}.{action}");
        Ok(match self {
            Self::Deploy {
                name,
                entry,
                files,
                options,
            } => {
                ensure!(files.len() < MAX_FILES, "too many files");
                let file_name = entry
                    .file_name()
                    .and_then(|s| s.to_str())
                    .context("invalid entry")?
                    .to_owned();
                let mut paths = BTreeMap::from([(file_name.clone(), source(&entry)?)]);
                for file in files {
                    let (path, local) = file
                        .split_once('=')
                        .context("use --file logical/path=local/path")?;
                    ensure!(!paths.contains_key(path), "duplicate file");
                    paths.insert(path.into(), source(Path::new(local))?);
                }
                let module = workload::Manifest {
                    kind,
                    entry: file_name,
                    files: paths,
                };
                module.validate()?;
                options.request(
                    op("deploy"),
                    json!({"name":name,"entry":module.entry,"files":module.files}),
                )
            }
            Self::Publish {
                name,
                computer,
                snapshot_id,
                entry,
                include,
                options,
            } => options.request(
                op("publish"),
                json!({"name":name,"computer":computer,"snapshotId":snapshot_id,
                        "entry":entry,"include":include}),
            ),
            Self::List { after } => (json!({"op":op("list"),"after":after}), false),
            Self::Get { name } => (json!({"op":op("get"),"name":name}), false),
            Self::History { name } => (json!({"op":op("history"),"name":name}), false),
            Self::Logs { name, version } => (
                json!({"op":op("logs"),"name":name,"version":version}),
                false,
            ),
            Self::Rollback {
                name,
                version,
                target,
                key,
                wait,
            } => (
                json!({"op":op("rollback"),"name":name,"version":version,"target":target,"key":key}),
                wait,
            ),
            Self::Stop {
                name,
                version,
                confirm,
            } => (
                json!({"op":op("stop"),"name":name,"version":version,"confirm":confirm}),
                false,
            ),
        })
    }
}
// Poll the very release or message the caller submitted, even if another
// version has since become active. Never infer a Bot from a missing kind.
fn follow_up(request: &Value, initial: &Value) -> Result<Value> {
    let name = &request["name"];
    let op = request["op"].as_str().context("missing operation")?;
    if matches!(op, "bot.send" | "bot.receipt") {
        return Ok(json!({"op":"bot.receipt","key":request["key"],"name":name}));
    }
    let (kind, action) = op.split_once('.').context("invalid operation")?;
    ensure!(
        matches!(kind, "app" | "bot")
            && matches!(action, "deploy" | "publish" | "rollback")
            && initial["kind"] == kind
            && initial["name"] == *name,
        "unexpected release receipt"
    );
    let version = initial["version"]
        .as_i64()
        .filter(|v| *v > 0)
        .context("missing release version")?;
    Ok(json!({"op":format!("{kind}.logs"),"version":version,"name":name}))
}

pub async fn execute(action: Command, home: &Path, profile: &str) -> Result<Value> {
    let (mut request, wait) = match action {
        Command::App(App::Manage(cmd)) => cmd.command(Kind::App)?,
        Command::Bot(Bot::Manage(cmd)) => cmd.command(Kind::Bot)?,
        Command::App(App::Delete {
            name,
            version,
            confirm,
        }) => (
            json!({"op":"app.delete","name":name,"version":version,"confirm":confirm}),
            false,
        ),
        Command::App(App::Request {
            name,
            path,
            method,
            body,
            content_type,
        }) => {
            let data = body
                .map(|s| cli::bytes(&s, web_request::MAX_BODY))
                .transpose()?
                .unwrap_or_default();
            (
                json!({"op":"app.request","name":name,"path":path,"method":method,"data":B64.encode(&data),"contentType":content_type}),
                false,
            )
        }
        Command::App(App::Serve { name, port }) => {
            env::set_current_dir(home)?;
            return serve(cli::local_profile(profile)?, name, port).await;
        }
        Command::Bot(Bot::Send {
            name,
            text,
            session,
            key,
            wait,
        }) => {
            let text = if text == "-" {
                String::from_utf8(cli::bytes("-", 8192)?)?
            } else {
                text
            };
            (
                json!({"op":"bot.send","name":name,"key":key,"session":session,"text":text}),
                wait,
            )
        }
        Command::Bot(Bot::Receipt { name, key, wait }) => {
            (json!({"op":"bot.receipt","name":name,"key":key}), wait)
        }
    };
    request.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    env::set_current_dir(home)?;
    let auth = cli::local_profile(profile)?;
    let initial = control::client_request(&auth, request.clone()).await?;
    if !wait || initial["error"].is_string() {
        return Ok(initial);
    }
    let lookup = follow_up(&request, &initial)?;
    let at = Instant::now();
    loop {
        let mut v = control::client_request(&auth, lookup.clone()).await?;
        if let Some(obj) = v.as_object_mut() {
            obj.remove("logs");
        }
        if !matches!(
            v["state"].as_str(),
            Some("candidate" | "running" | "queued")
        ) {
            return Ok(v);
        }
        if at.elapsed() > Duration::from_secs(180) {
            return Ok(json!({"error":"client_timeout","pending":lookup}));
        }
        sleep(Duration::from_millis(175)).await;
    }
}

use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    Request, Response,
};
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
struct Local {
    token: String,
    host: String,
    name: String,
}
impl Local {
    async fn forward(&self, req: Request<Incoming>) -> Result<Response<Full<Bytes>>> {
        let h = req.headers();
        let origin = format!("http://{}", self.host);
        if h.get("host").is_none_or(|v| v != &self.host)
            || h.get("origin").is_some_and(|v| v != &origin)
            || h.get("sec-fetch-site")
                .is_some_and(|v| v != "same-origin" && v != "none")
            || req.uri().authority().is_some()
        {
            return Ok(Response::builder().status(403).body(Full::default())?);
        }
        let ct = h
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let path = req
            .uri()
            .path_and_query()
            .context("path")?
            .as_str()
            .to_owned();
        let method = req.method().as_str().to_owned();
        let data = Limited::new(req.into_body(), web_request::MAX_BODY)
            .collect()
            .await
            .map_err(|_| anyhow!("request size"))?
            .to_bytes();
        let reply = control::client_request(
            &self.token,
            json!({"op":"app.request","name":self.name,"method":method,"path":path,
            "contentType":ct,"data":B64.encode(data)}),
        )
        .await?;
        if reply["error"].is_string() {
            let mut response = Response::builder()
                .status(control::status(&reply))
                .header("cache-control", "no-store");
            if let Some(ms) = reply["retryAfterMs"].as_u64().filter(|n| *n > 0) {
                response = response.header("retry-after", ms.div_ceil(1000));
            }
            return Ok(response.body(Full::new(Bytes::from_static(b"App not available")))?);
        }
        let status = reply["status"].as_u64().context("response")? as u16;
        let raw = B64.decode(reply["data"].as_str().context("response")?)?;
        Ok(Response::builder().status(status).header("content-type",reply["contentType"].as_str().context("type")?)
          .header("x-ninoid-version",reply["version"].as_u64().context("release")?)
          .header("x-content-type-options","nosniff").header("referrer-policy","no-referrer")
          .header("cache-control","no-store")
          .header("content-security-policy","default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; base-uri 'none'; worker-src 'none'")
          .body(Full::new(Bytes::from(raw)))?)
    }
}
async fn serve(token: String, name: String, port: u16) -> Result<Value> {
    let state = control::client_request(&token, json!({"op":"app.get","name":name})).await?;
    if state["error"].is_string() {
        return Ok(state);
    }
    ensure!(state["ready"] == true, "application not ready");
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let host = listener.local_addr()?.to_string();
    let api = Arc::new(Local {
        token,
        host: host.clone(),
        name,
    });
    let limit = Arc::new(tokio::sync::Semaphore::new(32));
    println!(
        "{}",
        json!({"url":format!("http://{host}/"),"visibility":"loopback","version":state["active"]["version"]})
    );
    loop {
        tokio::select! {
            _=tokio::signal::ctrl_c()=>return Ok(json!({"ok":true})),
            pair=listener.accept()=>{
                let (socket,_)=pair?;
                let Ok(guard)=limit.clone().try_acquire_owned()else{continue;};
                let local=api.clone();
                tokio::spawn(async move{
                    let _guard=guard;
                    let _=timeout(Duration::from_secs(20),http1::Builder::new().serve_connection(TokioIo::new(socket),service_fn(move|r|{
                        let srv=local.clone();
                        async move {
                            let output=srv.forward(r).await.unwrap_or_else(|_|Response::builder().status(502).body(Full::default()).unwrap());
                            Ok::<_,Infallible>(output)
                        }
                    }))).await;
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct TestCli {
        #[command(subcommand)]
        command: Command,
    }

    fn command(args: &[&str]) -> Result<(Value, bool)> {
        let cmd = TestCli::try_parse_from(std::iter::once("cloud").chain(args.iter().copied()))?;
        match cmd.command {
            Command::Bot(Bot::Manage(cmd)) => cmd.command(Kind::Bot),
            Command::App(App::Manage(cmd)) => cmd.command(Kind::App),
            _ => anyhow::bail!("expected a management command"),
        }
    }

    #[test]
    fn deploy_and_publish_share_options_but_keep_sources_separate() {
        for kind in ["bot", "app"] {
            let (upload, wait) = command(&[
                kind,
                "deploy",
                "notes",
                "examples/notes.py",
                "--version",
                "0",
                "--key",
                "first",
                "--wait",
            ])
            .unwrap();
            assert!(wait && contract::release_fields(&upload));
            assert_eq!(
                upload,
                json!({
                    "op":format!("{kind}.deploy"),"name":"notes","entry":"notes.py",
                    "files":{"notes.py":include_str!("../examples/notes.py")},
                    "version":0,"key":"first","runtime":"systrap","cpu":250,"mem":128
                })
            );

            let id = "ab12cd00-9777-47a8-8877-0f5a2d26976e";
            let (pinned, wait) = command(&[
                kind,
                "publish",
                "notes",
                "desk",
                id,
                "draft.py",
                "--include",
                "lib/parse.py",
                "--version",
                "1",
                "--key",
                "second",
                "--runtime",
                "runc",
                "--cpu",
                "450",
                "--mem",
                "256",
            ])
            .unwrap();
            assert!(!wait && contract::release_fields(&pinned));
            assert_eq!(
                pinned,
                json!({
                    "op":format!("{kind}.publish"),"name":"notes","computer":"desk","snapshotId":id,
                    "entry":"draft.py","include":["lib/parse.py"],"version":1,"key":"second",
                    "runtime":"runc","cpu":450,"mem":256
                })
            );
        }
    }

    #[test]
    fn wait_is_scoped_to_the_requested_service_and_acknowledged_version() {
        for kind in ["app", "bot"] {
            for action in ["deploy", "publish", "rollback"] {
                let q = json!({"op":format!("{kind}.{action}"),"name":"mine","version":2});
                let reply = json!({"kind":kind,"name":"mine","version":3,"replayed":true});
                assert_eq!(
                    follow_up(&q, &reply).unwrap(),
                    json!({
                        "op":format!("{kind}.logs"),"name":"mine","version":3
                    })
                );
                for (key, value) in [
                    ("name", json!("other")),
                    ("version", json!(0)),
                    ("kind", Value::Null),
                ] {
                    let mut wrong = reply.clone();
                    wrong[key] = value;
                    assert!(follow_up(&q, &wrong).is_err());
                }
            }
        }
        for op in ["bot.send", "bot.receipt"] {
            let q = json!({"op":op,"name":"inbox","key":"abc","text":"private"});
            assert_eq!(
                follow_up(&q, &json!({})).unwrap(),
                json!({"op":"bot.receipt","name":"inbox","key":"abc"})
            );
        }
    }
}

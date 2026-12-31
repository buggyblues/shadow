//! TLS for HTTP/WSS clients. A separate local WSS listener protects node renewal.
mod receipts;
use crate::*;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    upgrade::Upgraded,
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use tokio::net::{TcpListener, TcpStream};
use tokio_postgres::Client;
use tokio_rustls::{
    rustls::{
        pki_types::{CertificateDer, PrivateKeyDer, ServerName},
        ClientConfig, RootCertStore, ServerConfig,
    },
    TlsAcceptor, TlsConnector,
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{
        handshake::derive_accept_key,
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};

include!(concat!(env!("OUT_DIR"), "/viewer.rs"));

pub type Socket = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;
pub(crate) type Peer = WebSocketStream<TokioIo<Upgraded>>;
type Body = Full<Bytes>;
pub const RPC: &str = "/api/compute/v1/request";
const WSS: &str = "/api/compute/v1/connect";

pub(crate) use ninoid_cloud::tls_provider as provider;

// Only the marked P7 comparison can use the old shared listener and DB queue.
pub(crate) fn shared_fixture() -> bool {
    cfg!(feature = "p7-lab")
        && env::var("NINOID_P7_SHARED_WSS").as_deref() == Ok("1")
        && read("fixture-only").is_ok_and(|id| read("instance").is_ok_and(|x| x == id))
}
pub async fn connect() -> Result<Socket> {
    dial("address").await
}
pub async fn connect_node() -> Result<Socket> {
    dial(if shared_fixture() {
        "address"
    } else {
        "node.address"
    })
    .await
}
async fn tls_connection(
    address_file: &str,
) -> Result<(tokio_rustls::client::TlsStream<TcpStream>, u16)> {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(fs::read("cert.der")?))?;
    let cfg = ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let address = read(address_file)?.parse::<std::net::SocketAddr>()?;
    ensure!(
        address.ip().is_loopback(),
        "use an authenticated local tunnel"
    );
    let tcp = TcpStream::connect(address).await?;
    tcp.set_nodelay(true)?;
    let tls = TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from("localhost")?, tcp)
        .await?;
    Ok((tls, address.port()))
}
pub async fn attach(ticket: &str) -> Result<Socket> {
    use gateway::sessions::{PATH, PROTOCOL};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    ensure!(
        ticket.len() == 64 && ticket.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid ticket"
    );
    let (tls, port) = tls_connection("address").await?;
    let mut req = format!("wss://localhost:{port}{PATH}").into_client_request()?;
    req.headers_mut().insert(
        "sec-websocket-protocol",
        format!("{PROTOCOL}, ticket.{ticket}").parse()?,
    );
    let (ws, _) = client_async(req, tls)
        .await
        .map_err(|_| anyhow!("session denied, expired or already in use"))?;
    Ok(ws)
}
async fn dial(address_file: &str) -> Result<Socket> {
    let (tls, port) = tls_connection(address_file).await?;
    Ok(client_async(format!("wss://localhost:{port}{WSS}"), tls)
        .await?
        .0)
}
pub async fn exchange(s: &mut Socket, request: &Value) -> Result<Value> {
    let bytes = request.to_string();
    ensure!(bytes.len() <= MAX_FRAME, "frame too large");
    timeout(Duration::from_secs(8), async {
        s.send(Message::text(bytes)).await?;
        let m = s.next().await.context("controller closed")??;
        ensure!(m.len() <= MAX_FRAME, "response too large");
        Ok::<Value, anyhow::Error>(serde_json::from_str(m.to_text()?)?)
    })
    .await?
}
pub async fn client_request(token: &str, mut q: Value) -> Result<Value> {
    let mut s = timeout(Duration::from_secs(5), connect()).await??;
    q["token"] = json!(token);
    exchange(&mut s, &q).await
}

struct Backend {
    db: Arc<Client>,
    request: tokio_postgres::Statement,
    node: tokio_postgres::Statement,
    node_db: Arc<Client>,
    receipts: receipts::Receipts,
    pressure: metrics::Pressure,
    admission: admission::Admission,
    registry: hosting::Registry,
    gateway: gateway::Hub,
    web: gateway::WebPool,
    sessions: gateway::sessions::Tickets,
    dedicated: bool,
}
impl Backend {
    async fn call(&self, hash: &str, mut q: Value, node: bool) -> Value {
        if store::leader::controller().is_err() {
            return json!({"error":"unavailable","retryAfterMs":500});
        }
        if !node && q["op"] == "session.open" {
            if !gateway::sessions::Tickets::valid_mode(&q) {
                return json!({"error":"invalid_mode"});
            }
            let check = self.dispatch(hash, q.clone(), false).await;
            if check.get("error").is_some() {
                return check;
            }
            return match self.sessions.issue(&self.db, hash, &q).await {
                Ok(v) => v,
                Err(_) => json!({"error":"unavailable"}),
            };
        }
        let submission = !node
            && matches!(
                q["op"].as_str(),
                Some("task.submit" | "task.dispatch" | "bot.send" | "endpoint.event")
            );
        let changes_placement = !node
            && matches!(
                q["op"].as_str(),
                Some(
                    "computer.create"
                        | "computer.approve"
                        | "computer.start"
                        | "computer.resize"
                        | "computer.restart"
                        | "app.publish"
                        | "app.deploy"
                        | "app.rollback"
                        | "bot.deploy"
                        | "bot.rollback"
                        | "bot.publish"
                        | "node.resume"
                        | "node.slots"
                        | "cluster.configure"
                )
            );
        let status = !node && q["op"] == "cluster.status";
        let app = !node && matches!(q["op"].as_str(), Some("app.request" | "endpoint.fetch"));
        let observer = if !node {
            match self.receipts.watch(&mut q) {
                Ok(w) => w,
                Err(_) => return json!({"error":"invalid_request"}),
            }
        } else {
            None
        };
        let mut reply = self.dispatch(hash, q, node).await;
        if (node
            && reply["committedJobs"]
                .as_array()
                .is_some_and(|jobs| !jobs.is_empty()))
            || (changes_placement && reply.get("error").is_none())
            || (submission && reply["state"] == "queued" && reply["replayed"] != true)
        {
            store::pulse::queued();
        }
        if node {
            self.receipts.publish(&mut reply);
        }
        if app {
            self.pressure.observe_web(&reply);
        }
        if submission {
            self.pressure.observe(&reply);
        }
        if status && reply.get("error").is_none() && reply.is_object() {
            reply["pressure"] = self.pressure.snapshot(self.dedicated);
        }
        if let Some(w) = observer {
            return w.latest(self, hash, reply).await;
        }
        reply
    }
    async fn dispatch(&self, hash: &str, mut q: Value, node: bool) -> Value {
        if node
            && q["op"] == "register"
            && q["driver"] != "native"
            && !(cfg!(feature = "p7-lab")
                && q["driver"] == "p7-lab"
                && read("fixture-only").is_ok_and(|id| read("instance").is_ok_and(|x| x == id)))
        {
            return json!({"error":"driver_denied"});
        }
        if !node
            && q["op"] == "node.put"
            && q["sharedPreview"] == true
            && q["runtimes"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "runc"))
            && !cfg!(feature = "p7-lab")
        {
            return json!({"error":"runtime_denied"});
        }
        if !node && q.to_string().len() > 200_000 {
            return json!({"error":"payload_too_large"});
        }
        if !q.is_object() || !q["op"].is_string() {
            return json!({"error":"invalid_request"});
        }
        if !node
            && matches!(q["op"].as_str(), Some("policy.plan" | "policy.apply"))
            && !policy::valid(&q["policy"])
        {
            return json!({"error":"invalid_policy"});
        }
        if !node
            && (q.get("endpointHost").is_some()
                || q["op"].as_str().is_some_and(|v| v.starts_with("endpoint."))
                    && !endpoint::valid(&q))
        {
            return json!({"error":"invalid_request"});
        }
        let _web = if !node && matches!(q["op"].as_str(), Some("app.request" | "endpoint.fetch")) {
            let Ok(p) = self.pressure.apps.try_acquire() else {
                return gateway::overloaded();
            };
            Some(p)
        } else {
            None
        };
        let _permit = if node {
            None
        } else {
            match self.pressure.limit.try_acquire() {
                Ok(p) => Some(p),
                Err(_) => return json!({"error":"overloaded","retryAfterMs":250}),
            }
        };
        let op = q["op"].as_str().unwrap_or_default();
        if !node && matches!(op, "app.request" | "endpoint.fetch") {
            return match timeout(
                Duration::from_secs(7),
                self.web.request(&self.gateway, hash, &q),
            )
            .await
            {
                Ok(Ok(v)) => v,
                _ => json!({"error":"upstream_unavailable"}),
            };
        }
        if !node
            && matches!(
                op,
                "computer.select"
                    | "computer.picker"
                    | "computer.bind"
                    | "computer.unbind"
                    | "computer.bindings"
                    | "task.dispatch"
            )
        {
            if let Err(v) = admission::validate_selection(&q, op) {
                return v;
            }
        }
        if !node
            && (matches!(op, "task.submit" | "task.dispatch")
                || op.starts_with("app.")
                || op == "endpoint.event"
                || op.starts_with("bot."))
        {
            let result = async {
                match op {
                    "task.submit" | "task.dispatch" => self.admission.submit(hash, &q).await,
                    "bot.send" | "endpoint.event" => self.admission.message(hash, &q).await,
                    _ => self.registry.request(hash, &q).await,
                }
            };
            return match timeout(Duration::from_secs(4), result).await {
                Ok(Ok(v)) => v,
                Ok(Err(err)) => {
                    eprintln!(
                        "admission failed ({:?})",
                        err.downcast_ref::<tokio_postgres::Error>()
                            .and_then(|e| e.code())
                    );
                    json!({"error":"unavailable","retryAfterMs":500})
                }
                Err(_) => json!({"error":"unavailable","retryAfterMs":500}),
            };
        }
        if !node
            && matches!(
                op,
                "computer.resize" | "computer.restart" | "computer.autosave"
            )
            && !catalog::validate_change(&q)
        {
            return json!({"error":"invalid_configuration"});
        }
        if !node && op.starts_with("budget.") && !provision::valid_budget(&q) {
            return json!({"error":"invalid_request"});
        }
        if !node && op == "cluster.offer" && catalog::validate_offer(&q).is_err() {
            return json!({"error":"invalid_offer"});
        }
        if !node
            && matches!(op, "computer.create" | "computer.quote")
            && catalog::prepare(&mut q).is_err()
        {
            return json!({"error":"invalid_configuration"});
        }
        if !node && q["op"] == "computer.approve" && !provision::valid_approval(&q) {
            return json!({"error":"invalid_request"});
        }
        if !node && q["op"] == "computer.plan" {
            let options = json!({"op":"computer.options"});
            let Ok(Ok(row)) = timeout(
                Duration::from_secs(3),
                self.db.query_one(&self.request, &[&hash, &options]),
            )
            .await
            else {
                return json!({"error":"unavailable","retryAfterMs":500});
            };
            let facts: Value = row.get(0);
            if facts.get("error").is_some() {
                return facts;
            }
            let Ok(prepared) = provision::plan(&q, &facts) else {
                return json!({"error":"invalid_request"});
            };
            q = prepared;
        }
        let (db, stmt) = if node {
            (&self.node_db, &self.node)
        } else {
            (&self.db, &self.request)
        };
        match timeout(Duration::from_secs(4), db.query_one(stmt, &[&hash, &q])).await {
            Ok(Ok(row)) => {
                let mut v: Value = row.get(0);
                if node {
                    hosting::environment::supply(&mut v);
                }
                if node || v.get("error").is_some() {
                    return v;
                }
                match q["op"].as_str() {
                    Some("computer.options") => catalog::options(v),
                    Some("computer.quote") => catalog::quote(v, &q),
                    _ => Ok(v),
                }
                .unwrap_or_else(|_| json!({"error":"unavailable"}))
            }
            Ok(Err(e)) => {
                eprintln!("database operation failed ({:?})", e.code());
                json!({"error":"unavailable","retryAfterMs":500})
            }
            Err(_) => json!({"error":"unavailable","retryAfterMs":500}),
        }
    }
}
async fn session(mut socket: Peer, backend: Arc<Backend>, node_only: bool) -> Result<()> {
    let mut node: Option<(String, i64)> = None;
    let mut connection: Option<gateway::Connection> = None;
    loop {
        let m = if let Some(bus) = &mut connection {
            tokio::select! {
                m=socket.next()=>m,
                Some(packet)=bus.outgoing.recv()=>{
                    timeout(Duration::from_secs(2),socket.send(Message::text(packet.to_string()))).await??;
                    continue;
                }
                _=sleep(Duration::from_secs(40))=>None
            }
        } else {
            timeout(Duration::from_secs(40), socket.next()).await?
        };
        let Some(m) = m else { break };
        let m = m?;
        if m.is_close() {
            break;
        }
        if m.is_ping() || m.is_pong() {
            continue;
        }
        let mut q: Value = serde_json::from_str(m.to_text()?)?;
        let op = q["op"].as_str().unwrap_or("").to_string();
        if op == "link" {
            connection
                .as_ref()
                .context("unauthenticated transport")?
                .receive(q)?;
            continue;
        }
        let reply = if let Some((ref secret, e)) = node {
            ensure!(
                op == "beat" && q["epoch"].as_i64() == Some(e),
                "invalid lease"
            );
            backend.call(secret, q, true).await
        } else {
            let token = q
                .as_object_mut()
                .and_then(|m| m.remove("token"))
                .context("missing credential")?;
            let secret = digest(token.as_str().context("invalid credential")?);
            if backend.dedicated && (op == "register") != node_only {
                socket.send(Message::text(r#"{"error":"denied"}"#)).await?;
                return Ok(());
            }
            if op == "register" {
                let name = q["node"].as_str().unwrap_or_default().to_owned();
                let wakes = q["acceptWake"] == true;
                let r = backend.call(&secret, q, true).await;
                if let Some(e) = r["epoch"].as_i64() {
                    connection = Some(backend.gateway.register(name, e, wakes)?);
                    node = Some((secret, e));
                }
                r
            } else {
                backend.call(&secret, q, false).await
            }
        };
        timeout(
            Duration::from_secs(5),
            socket.send(Message::text(reply.to_string())),
        )
        .await??;
    }
    Ok(())
}
pub fn status(v: &Value) -> u16 {
    match v.get("error").and_then(Value::as_str) {
        None => 200,
        Some("denied" | "runtime_denied" | "tool_denied") => 403,
        Some("not_found" | "not_recoverable") => 404,
        Some("payload_too_large") => 413,
        Some(
            "binding_quota"
            | "proposal_quota"
            | "artifact_quota"
            | "project_full"
            | "project_quota"
            | "project_budget"
            | "tenant_spend_limit"
            | "project_spend_limit"
            | "cluster_full"
            | "capacity_reserved"
            | "move_capacity"
            | "tenant_full"
            | "disk_pool_full"
            | "overloaded"
            | "quota"
            | "budget",
        ) => 429,
        Some(
            "upstream_unavailable"
            | "upstream_closed"
            | "unavailable"
            | "offline"
            | "no_eligible_computer"
            | "no_eligible_node"
            | "runtime_unavailable"
            | "tool_unavailable",
        ) => 503,
        Some(
            "hold_required"
            | "save_first"
            | "managed_workload"
            | "disk_pinned"
            | "move_in_progress"
            | "deploying"
            | "binding_conflict"
            | "preset_mismatch"
            | "storage_shrink"
            | "stale_offer"
            | "stale_proposal"
            | "price_limit"
            | "budget_currency"
            | "budget_below_committed"
            | "unpriced"
            | "stale_version"
            | "wrong_cluster"
            | "stale_policy"
            | "rotation_required"
            | "reservation_conflict"
            | "reconcile_first"
            | "stale_target"
            | "incompatible_computers"
            | "conflict"
            | "not_ready"
            | "busy"
            | "deleted"
            | "human_control"
            | "stop_first"
            | "stop_required"
            | "retired"
            | "draining"
            | "drain_first",
        ) => 409,
        _ => 400,
    }
}
fn response(status: u16, mime: &str, body: impl Into<Bytes>) -> Response<Body> {
    Response::builder().status(status).header("content-type",mime)
     .header("x-content-type-options","nosniff").header("cache-control","no-store")
     .header("content-security-policy","default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
     .body(Full::new(body.into())).unwrap()
}
fn json_response(v: Value) -> Response<Body> {
    let mut r = response(status(&v), "application/json", v.to_string());
    if let Some(ms) = v["retryAfterMs"].as_u64().filter(|n| *n > 0) {
        r.headers_mut()
            .insert("retry-after", ms.div_ceil(1000).into());
    }
    r
}
async fn serve(
    mut req: Request<Incoming>,
    backend: Arc<Backend>,
    node_only: bool,
) -> Result<Response<Body>, Infallible> {
    let h = |name: &str| {
        req.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let path = req.uri().path().to_string();
    if store::leader::controller().is_err() {
        return Ok(json_response(
            json!({"error":"unavailable","retryAfterMs":500}),
        ));
    }
    let method = req.method().as_str();
    if req.uri().query().is_some() {
        return Ok(response(400, "text/plain", "query strings not accepted"));
    }
    if node_only && (method != "GET" || path != WSS) {
        return Ok(response(403, "text/plain", "node socket only"));
    }
    let interactive = path == gateway::sessions::PATH;
    if method == "GET" && (path == WSS || interactive) {
        let key = h("sec-websocket-key");
        if (!h("origin").is_empty()
            && (!interactive || h("origin") != format!("https://{}", h("host"))))
            || !h("upgrade").eq_ignore_ascii_case("websocket")
            || !h("connection")
                .split(',')
                .any(|s| s.trim().eq_ignore_ascii_case("upgrade"))
            || key.len() != 24
            || h("sec-websocket-version") != "13"
        {
            return Ok(response(403, "text/plain", "invalid upgrade"));
        }
        let writer = if interactive {
            let Some(writer) = backend.sessions.take(&h("sec-websocket-protocol")) else {
                return Ok(response(403, "text/plain", "invalid or busy session"));
            };
            Some(writer)
        } else {
            None
        };
        let hold = req
            .extensions()
            .get::<Arc<tokio::sync::OwnedSemaphorePermit>>()
            .cloned();
        let upgraded = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let _permit = hold;
            if let Ok(io) = upgraded.await {
                let cfg = WebSocketConfig::default()
                    .max_message_size(Some(MAX_FRAME))
                    .max_frame_size(Some(MAX_FRAME))
                    .write_buffer_size(0);
                let ws = Peer::from_raw_socket(TokioIo::new(io), Role::Server, Some(cfg)).await;
                if let Some(writer) = writer {
                    let _ = writer.pipe(&backend.db, &backend.gateway, ws).await;
                } else {
                    let _ = session(ws, backend, node_only).await;
                }
            }
        });
        let mut builder = Response::builder();
        if interactive {
            builder = builder.header("sec-websocket-protocol", gateway::sessions::PROTOCOL);
        }
        return Ok(builder
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-accept", derive_accept_key(key.as_bytes()))
            .body(Full::new(Bytes::new()))
            .unwrap());
    }
    if method == "GET" {
        if let Some((mime, data)) = viewer_asset(&path) {
            let mut out = response(200, mime, Bytes::from_static(data));
            out.headers_mut()
                .insert("cache-control", "private, max-age=3600".parse().unwrap());
            return Ok(out);
        }
        return Ok(match path.as_str() {
            contract::PATH => response(200, "application/json", contract::encoded()),
            "/healthz" => json_response(json!({"service":"ninoid-cloud","version":VERSION})),
            "/" => response(
                200,
                "text/html;charset=utf-8",
                include_str!("../web/index.html"),
            ),
            "/app.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/app.js"),
            ),
            "/locales.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/locales.js"),
            ),
            "/agent.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/agent.js"),
            ),
            "/computers.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/computers.js"),
            ),
            "/scenes.svg" => response(200, "image/svg+xml", include_str!("../web/scenes.svg")),
            // Reuse the exact, public, reviewed CLI sample. Never serve user
            // releases or resolve a request path against the examples folder.
            "/examples/notes.py" => response(
                200,
                "text/plain;charset=utf-8",
                include_str!("../examples/notes.py"),
            ),
            "/releases.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/releases.js"),
            ),
            "/products.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/products.js"),
            ),
            "/viewer.js" => response(
                200,
                "application/javascript;charset=utf-8",
                include_str!("../web/viewer.js"),
            ),
            "/style.css" => response(200, "text/css", include_str!("../web/style.css")),
            _ => response(404, "text/plain", "not found"),
        });
    }
    if method != "POST" || path != RPC {
        return Ok(response(404, "text/plain", "not found"));
    }
    if !h("content-type").starts_with("application/json") {
        return Ok(response(
            415,
            "application/json",
            r#"{"error":"invalid_type"}"#,
        ));
    }
    if !h("origin").is_empty() && h("origin") != format!("https://{}", h("host")) {
        return Ok(json_response(json!({"error":"denied"})));
    }
    let Some(token) = h("authorization")
        .strip_prefix("Bearer ")
        .filter(|t| t.len() == 64)
        .map(digest)
    else {
        return Ok(json_response(json!({"error":"denied"})));
    };
    let Ok(Ok(body)) = timeout(
        Duration::from_secs(5),
        Limited::new(req.into_body(), 200000).collect(),
    )
    .await
    else {
        return Ok(response(
            413,
            "application/json",
            r#"{"error":"payload_too_large"}"#,
        ));
    };
    let Ok(q) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return Ok(json_response(json!({"error":"invalid_request"})));
    };
    Ok(json_response(backend.call(&token, q, false).await))
}
pub async fn controller() -> Result<()> {
    let _lock = supervisor::role_lock("controller")?;
    store::leader::elect("nc_controller").await?;
    let db = store::connect_db("nc_controller").await?;
    db.batch_execute("set application_name='ninoid-controller-rpc'")
        .await?;
    db.execute("select compute.invalidate_channels()", &[])
        .await?;
    let dedicated = !shared_fixture();
    let node_db = if dedicated {
        store::connect_db("nc_controller").await?
    } else {
        db.clone()
    };
    let backend = Arc::new(Backend {
        request: db.prepare("select compute.request($1,$2)").await?,
        node: node_db.prepare("select compute.exchange($1,$2)").await?,
        db,
        node_db,
        dedicated,
        receipts: receipts::Receipts::default(),
        pressure: metrics::Pressure::default(),
        admission: admission::Admission::connect().await?,
        registry: hosting::Registry::connect().await?,
        gateway: gateway::Hub::default(),
        web: gateway::WebPool::connect().await?,
        sessions: gateway::sessions::Tickets::default(),
    });
    store::pulse::subscribe(backend.db.clone(), backend.gateway.clone()).await?;
    let cfg = ServerConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(fs::read("cert.der")?)],
            PrivateKeyDer::try_from(fs::read("key.der")?).map_err(|_| anyhow!("key encoding"))?,
        )?;
    let tls = TlsAcceptor::from(Arc::new(cfg));
    let paired = supervisor::paired();
    ensure!(
        !paired || dedicated,
        "standby requires a dedicated node listener"
    );
    let port = if paired {
        0
    } else {
        read("port")?.parse::<u16>()?
    };
    let l = TcpListener::bind(("127.0.0.1", port)).await?;
    if !paired {
        fs::write("address.tmp", l.local_addr()?.to_string())?;
        fs::rename("address.tmp", "address")?;
    }
    if !dedicated {
        return listen(l, tls, backend, false).await;
    }
    let nodes = TcpListener::bind(("127.0.0.1", 0)).await?;
    if paired {
        let status = (
            store::leader::controller()?,
            l.local_addr()?.port(),
            nodes.local_addr()?.port(),
        );
        println!("{}", serde_json::to_string(&status)?);
        std::io::Write::flush(&mut std::io::stdout())?;
    } else {
        fs::write("node.address.tmp", nodes.local_addr()?.to_string())?;
        fs::rename("node.address.tmp", "node.address")?;
    }
    tokio::try_join!(
        listen(l, tls.clone(), backend.clone(), false),
        listen(nodes, tls, backend, true)
    )?;
    Ok(())
}
async fn listen(
    l: TcpListener,
    tls: TlsAcceptor,
    backend: Arc<Backend>,
    node_only: bool,
) -> Result<()> {
    let slots = if node_only {
        &backend.pressure.nodes
    } else {
        &backend.pressure.clients
    };
    loop {
        let (tcp, _) = l.accept().await?;
        tcp.set_nodelay(true)?;
        let Ok(guard) = slots.clone().try_acquire_owned() else {
            backend.pressure.drop_connection(node_only);
            continue;
        };
        let tls = tls.clone();
        let api = backend.clone();
        tokio::spawn(async move {
            let Ok(Ok(conn)) = timeout(Duration::from_secs(5), tls.accept(tcp)).await else {
                return;
            };
            let guard = Arc::new(guard);
            let svc = service_fn(move |mut req: Request<Incoming>| {
                req.extensions_mut().insert(guard.clone());
                serve(req, api.clone(), node_only)
            });
            let mut http = http1::Builder::new();
            http.timer(hyper_util::rt::TokioTimer::new())
                .header_read_timeout(Duration::from_secs(8))
                .max_buf_size(65536);
            let _ = http
                .serve_connection(TokioIo::new(conn), svc)
                .with_upgrades()
                .await;
        });
    }
}

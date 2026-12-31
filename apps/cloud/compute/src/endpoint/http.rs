//! Independent, bounded HTTPS data plane. No request can supply an upstream
//! URL or control operation. Never relay cookies, identity or arbitrary headers.
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    HeaderMap, Method, Request, Response,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use ring::hmac;
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{OwnedSemaphorePermit, Semaphore},
};
use tokio_rustls::{
    rustls::{
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
        ServerConfig,
    },
    TlsAcceptor,
};

type Reply = Response<Full<Bytes>>;
type DomainMap = HashMap<String, Arc<Route>>;
const TTL: u64 = 90;
const POLICY:&str="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'none'";

fn response(status: u16, mime: &str, body: impl Into<Bytes>) -> Reply {
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", mime)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("x-frame-options", "DENY")
        .header("cross-origin-opener-policy", "same-origin")
        .header("cross-origin-resource-policy", "same-origin")
        .header("content-security-policy", POLICY);
    if matches!(status, 429 | 503 | 202) {
        builder = builder.header("retry-after", "1");
    }
    builder
        .body(Full::new(body.into()))
        .expect("validated status and MIME")
}
fn reject(status: u16) -> Reply {
    let mut r = response(status, "text/plain", "Request unavailable\n");
    if matches!(status, 400 | 408 | 413 | 421) {
        r.headers_mut()
            .insert("connection", "close".parse().unwrap());
    }
    r
}
fn one<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut all = h.get_all(name).iter();
    let value = all.next()?.to_str().ok()?;
    all.next().is_none().then_some(value)
}
fn media_type(raw: &str) -> Option<&'static str> {
    // No Set-Cookie, redirects, origin relaxation, service workers, or
    // executable plugin content from a tenant-controlled server.
    Some(
        match raw.split(';').next()?.trim().to_ascii_lowercase().as_str() {
            "text/plain" => "text/plain; charset=utf-8",
            "text/html" => "text/html; charset=utf-8",
            "text/css" => "text/css; charset=utf-8",
            "application/javascript" | "text/javascript" => "text/javascript; charset=utf-8",
            "application/json" => "application/json",
            "image/png" => "image/png",
            "image/jpeg" => "image/jpeg",
            "image/webp" => "image/webp",
            "image/gif" => "image/gif",
            "image/x-icon" => "image/x-icon",
            "font/woff2" => "font/woff2",
            "image/svg+xml" => "image/svg+xml",
            "application/wasm" => "application/wasm",
            _ => return None,
        },
    )
}

fn webhook_valid(key: &str, domain: &str, headers: &HeaderMap, body: &[u8], now: u64) -> bool {
    let Some(ts) = one(headers, "x-ninoid-timestamp") else {
        return false;
    };
    let Some(sig) = one(headers, "x-ninoid-signature").and_then(|s| s.strip_prefix("v1=")) else {
        return false;
    };
    if !hex_key(sig)
        || ts.len() > 12
        || !ts.bytes().all(|c| c.is_ascii_digit())
        || !ts
            .parse::<u64>()
            .is_ok_and(|n| n.abs_diff(now) <= TTL && n.to_string() == ts)
    {
        return false;
    }
    let Ok(expected) = (0..64)
        .step_by(2)
        .map(|n| u8::from_str_radix(&sig[n..n + 2], 16))
        .collect::<Result<Vec<_>, _>>()
    else {
        return false;
    };
    let verifier = hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes());
    let mut signed = format!("ninoid.v1\n{domain}\n{ts}\n").into_bytes();
    signed.extend_from_slice(body);
    hmac::verify(&verifier, &signed, &expected).is_ok()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    key: String,
    session: String,
    text: String,
}

struct Idle {
    socket: control::Socket,
    since: Instant,
    _permit: OwnedSemaphorePermit,
}
struct Route {
    grant: Grant,
    pending: Semaphore,
    active: Semaphore,
    wait: Duration,
    clients: Semaphore,
    global: Arc<Semaphore>,
    idle: Mutex<Vec<Idle>>,
}
impl Route {
    async fn exchange(&self, mut request: Value) -> Result<Value> {
        let cached = self
            .idle
            .lock()
            .unwrap()
            .pop()
            .filter(|v| v.since.elapsed() < Duration::from_secs(12));
        let mut socket = match cached {
            Some(v) => v.socket,
            None => control::connect().await?,
        };
        request["token"] = json!(&self.grant.token);
        // One in-flight operation per WSS channel. Never automatically retry an
        // ambiguous result, including a stale pooled connection.
        let reply = control::exchange(&mut socket, &request).await?;
        if let Ok(permit) = self.global.clone().try_acquire_owned() {
            let mut pool = self.idle.lock().unwrap();
            if pool.len() < 8 {
                pool.push(Idle {
                    socket,
                    since: Instant::now(),
                    _permit: permit,
                });
            }
        }
        Ok(reply)
    }

    async fn request(&self, r: Request<Incoming>, port: u16) -> Reply {
        let (parts, incoming) = r.into_parts();
        let h = &parts.headers;
        let Some(authority) = one(h, "host") else {
            return reject(400);
        };
        let g = &self.grant;
        if !(authority.eq_ignore_ascii_case(&g.host)
            || authority.eq_ignore_ascii_case(&format!("{}:{port}", g.host)))
        {
            return reject(421);
        }
        let method = parts.method;
        let path = parts.uri.to_string();
        if parts.uri.scheme().is_some()
            || parts.uri.authority().is_some()
            || !path.starts_with('/')
            || path.starts_with("//")
            || path.len() > 2048
            || path.contains(['\\', '#'])
            || [
                "upgrade",
                "expect",
                "transfer-encoding",
                "trailer",
                "content-encoding",
                "service-worker",
            ]
            .iter()
            .any(|&k| h.contains_key(k))
            || h.get_all("content-length").iter().count() > 1
        {
            return reject(400);
        }
        if h.contains_key("origin")
            && !one(h, "origin")
                .is_some_and(|o| o.eq_ignore_ascii_case(&format!("https://{authority}")))
        {
            return reject(403);
        }
        let read = matches!(method, Method::GET | Method::HEAD);
        let bot = g.kind == "bot";
        if bot {
            if path != "/events" {
                return reject(404);
            }
            if method != Method::POST {
                return reject(405);
            }
        } else if !read
            && !(g.allow_write
                && matches!(
                    method,
                    Method::POST | Method::PUT | Method::PATCH | Method::DELETE
                ))
        {
            return reject(405);
        }
        let limit = if bot {
            16 * 1024
        } else {
            web_request::MAX_BODY
        };
        // Drain a small bounded overrun so clients submitting a value just
        // over the API limit reliably receive a 413 instead of a TLS reset.
        // Never read an arbitrarily large upload to produce this diagnostic.
        let drain_limit = limit + 16 * 1024;
        if one(h, "content-length")
            .is_some_and(|n| !n.parse::<usize>().is_ok_and(|n| n <= drain_limit))
        {
            return reject(413);
        }
        let mime = if read || !h.contains_key("content-type") {
            "application/octet-stream".to_string()
        } else {
            let Some(single) = one(h, "content-type") else {
                return reject(400);
            };
            single
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
        };
        if bot && mime != "application/json"
            || !matches!(
                mime.as_str(),
                "application/json"
                    | "application/octet-stream"
                    | "text/plain"
                    | "application/x-www-form-urlencoded"
            )
        {
            return reject(415);
        }
        let Ok(_pending) = self.pending.try_acquire() else {
            return reject(429);
        };
        let bytes = match timeout(
            Duration::from_secs(4),
            Limited::new(incoming, drain_limit).collect(),
        )
        .await
        {
            Ok(Ok(b)) => b.to_bytes(),
            Ok(Err(_)) => return reject(413),
            Err(_) => return reject(408),
        };
        if bytes.len() > limit {
            return reject(413);
        }
        if read && !bytes.is_empty() {
            return reject(400);
        }
        let request = if let Some(key) = &g.signing_key {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            if !webhook_valid(key, &g.host, h, &bytes, now) {
                return reject(401);
            }
            let Ok(event) = serde_json::from_slice::<Event>(&bytes) else {
                return reject(400);
            };
            if !identifier(&event.key)
                || !identifier(&event.session)
                || event.text.is_empty()
                || event.text.len() > 8192
                || event.text.contains('\0')
            {
                return reject(400);
            }
            json!({"op":"endpoint.event","host":g.host,"name":g.name,"key":event.key,"session":event.session,"text":event.text,"observeMs":1250})
        } else {
            json!({"op":"endpoint.fetch","host":g.host,"name":g.name,"path":path,"method":method.as_str(),"data":B64.encode(bytes),"contentType":mime})
        };
        // One small, bounded admission queue per hostname. Never hold an
        // upstream connection while waiting for a client to finish its body.
        let Ok(Ok(_active)) = timeout(self.wait, self.active.acquire()).await else {
            return reject(429);
        };
        let Ok(Ok(reply)) = timeout(Duration::from_secs(9), self.exchange(request)).await else {
            return reject(502);
        };
        if let Some(error) = reply.get("error").and_then(Value::as_str) {
            return reject(match error {
                "denied" | "not_found" => 404,
                "conflict" => 409,
                "invalid_event" | "invalid_web_request" => 400,
                "project_full" | "tenant_full" | "cluster_full" | "capacity_reserved"
                | "project_budget" | "budget" | "overloaded" => 429,
                _ => 503,
            });
        }
        if bot {
            let code = match reply["state"].as_str() {
                Some("succeeded") => 200,
                Some("queued" | "running") => 202,
                Some("failed" | "cancelled" | "expired" | "unknown") => 409,
                _ => return reject(502),
            };
            let value = json!({"key":reply["key"],"state":reply["state"],"reply":reply["reply"]});
            return response(code, "application/json", value.to_string());
        }
        let Some(status) = reply["status"].as_u64().filter(|s| (200..=599).contains(s)) else {
            return reject(502);
        };
        let Ok(payload) = B64.decode(reply["data"].as_str().unwrap_or_default()) else {
            return reject(502);
        };
        if payload.len() > web_request::MAX_RESPONSE {
            return reject(502);
        }
        let mime = reply["contentType"]
            .as_str()
            .and_then(media_type)
            .unwrap_or("application/octet-stream");
        response(status as u16, mime, payload)
    }
}

pub(super) async fn serve(
    listen: SocketAddr,
    grants: Vec<Grant>,
    cert: &[u8],
    key: &[u8],
    limits: AppLimits,
) -> Result<Value> {
    let chain = CertificateDer::pem_slice_iter(cert).collect::<Result<Vec<_>, _>>()?;
    let mut cfg = ServerConfig::builder_with_provider(Arc::new(control::provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, PrivateKeyDer::from_pem_slice(key)?)?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    let tls = TlsAcceptor::from(Arc::new(cfg));
    let mut routes = DomainMap::new();
    let idle = Arc::new(Semaphore::new(64));
    for grant in grants {
        let name = grant.host.clone();
        let (active, pending, wait) = if grant.kind == "bot" {
            (16, 64, 250)
        } else {
            let active = limits.app_concurrency as usize;
            (
                active,
                active + limits.app_queue as usize,
                limits.app_wait_ms,
            )
        };
        let route = Route {
            active: Semaphore::new(active),
            pending: Semaphore::new(pending),
            wait: Duration::from_millis(wait),
            grant,
            clients: Semaphore::new(96),
            global: idle.clone(),
            idle: Mutex::default(),
        };
        ensure!(
            routes.insert(name, Arc::new(route)).is_none(),
            "duplicate hostname"
        );
    }
    let routes = Arc::new(routes);
    let listener = TcpListener::bind(listen).await?;
    let local = listener.local_addr()?;
    let port = local.port();
    let clients = Arc::new(Semaphore::new(256));
    let handshakes = Arc::new(Semaphore::new(64));
    println!(
        "{}",
        json!({"listen":local.to_string(),"domains":routes.len()})
    );
    let mut sweep = tokio::time::interval(Duration::from_secs(5));
    loop {
        let accepted = tokio::select! {
            a=listener.accept()=>a,
            _=sweep.tick()=>{
                for route in routes.values(){
                    route.idle.lock().unwrap().retain(|v|v.since.elapsed()<Duration::from_secs(12));
                }
                continue
            }
            _=tokio::signal::ctrl_c()=>return Ok(json!({"ok":true})),
        };
        let Ok((tcp, _)) = accepted else {
            sleep(Duration::from_millis(20)).await;
            continue;
        };
        let Ok(client) = clients.clone().try_acquire_owned() else {
            continue;
        };
        let Ok(handshake) = handshakes.clone().try_acquire_owned() else {
            continue;
        };
        let _ = tcp.set_nodelay(true);
        let tls = tls.clone();
        let routes = routes.clone();
        tokio::spawn(async move {
            let _client = client;
            let Ok(Ok(stream)) = timeout(Duration::from_secs(4), tls.accept(tcp)).await else {
                return;
            };
            drop(handshake);
            let Some(sni) = stream.get_ref().1.server_name() else {
                return;
            };
            let Some(route) = routes.get(&sni.to_ascii_lowercase()).cloned() else {
                return;
            };
            let Ok(_connected) = route.clients.try_acquire() else {
                return;
            };
            let active = route.clone();
            let svc = service_fn(move |req| {
                let active = active.clone();
                async move { Ok::<_, Infallible>(active.request(req, port).await) }
            });
            let mut builder = http1::Builder::new();
            builder
                .max_headers(64)
                .max_buf_size(32768)
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(8))
                .keep_alive(true);
            let _ = timeout(
                Duration::from_secs(90),
                builder.serve_connection(TokioIo::new(stream), svc),
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signatures_bind_host_timestamp_and_raw_bytes() {
        let mut headers = HeaderMap::new();
        let key = "ab".repeat(32);
        let now = 1700000000;
        let tag = hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()),
            b"ninoid.v1\nbot.example.test\n1700000000\n{}",
        );
        let signature = tag
            .as_ref()
            .iter()
            .map(|n| format!("{n:02x}"))
            .collect::<String>();
        headers.insert("x-ninoid-timestamp", now.to_string().parse().unwrap());
        headers.insert(
            "x-ninoid-signature",
            format!("v1={signature}").parse().unwrap(),
        );
        let verify = |h, domain, bytes: &[u8], secs| webhook_valid(&key, domain, h, bytes, secs);
        assert!(verify(&headers, "bot.example.test", b"{}", now));
        assert!(verify(&headers, "bot.example.test", b"{}", now + TTL));
        assert!(!verify(&headers, "bot.example.test", b"{}", now + TTL + 1));
        assert!(!verify(&headers, "bot.example.test", b"{}", now - TTL - 1));
        assert!(!verify(&headers, "other.example.test", b"{}", now));
        assert!(!verify(&headers, "bot.example.test", b"{} ", now));
        let mut dup = headers.clone();
        dup.append("x-ninoid-signature", "v1=c".parse().unwrap());
        assert!(!verify(&dup, "bot.example.test", b"{}", now));
    }
    #[test]
    fn only_selected_mime_types() {
        assert_eq!(
            media_type("TEXT/HTML; charset=latin1"),
            Some("text/html; charset=utf-8")
        );
        assert!(media_type("application/x-unknown").is_none());
        assert!(media_type("text/plain\r\nx-test: yes").is_none());
    }
}

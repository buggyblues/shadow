//! Optional, operator-owned HTTPS inputs for a dedicated Linux development
//! tenant. Guests select a name, never a URL or headers. No generic proxy.
use super::*;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use std::{
    collections::{HashSet, VecDeque},
    io::Read,
    net::{Ipv4Addr, SocketAddr},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::net::{lookup_host, TcpStream};
use tokio_rustls::{
    rustls::{pki_types::ServerName, ClientConfig, RootCertStore},
    TlsConnector,
};

const CONFIG: &str = "sources.json";
const MAX_CONFIG: usize = 64 * 1024;
const MAX_SIZE: usize = 1024 * 1024;
const MONTH: u64 = 30 * 86400;

fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u16,
    grants: Vec<Grant>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    tenant: String,
    project: String,
    expires: u64,
    resources: Vec<Resource>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Resource {
    name: String,
    url: String,
    bytes: usize,
    sha256: Option<String>,
}

fn address(url: &str) -> Result<(&str, &str)> {
    let rest = url
        .strip_prefix("https://")
        .context("only https is supported")?;
    let (host, path) = rest.split_once('/').context("include an explicit path")?;
    // Exact canonical HTTPS targets only. No credentials, query, fragment,
    // port override, URL escaping, host aliases, IP literals or redirects.
    let valid = |label: &str| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    ensure!(
        host.len() <= 253
            && host.contains('.')
            && host.split('.').all(valid)
            && host
                .rsplit('.')
                .next()
                .is_some_and(|t| t.len() >= 2 && t.bytes().all(|b| b.is_ascii_lowercase()))
            && ![
                ".localhost",
                ".local",
                ".internal",
                ".arpa",
                ".invalid",
                ".test",
                ".onion"
            ]
            .iter()
            .any(|s| host.ends_with(s)),
        "expected a public DNS hostname"
    );
    ensure!(
        path.len() <= 1024
            && !path.starts_with('/')
            && !path.contains("//")
            && path.split('/').all(|part| !matches!(part, "." | ".."))
            && path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/-_.~+".contains(&b)),
        "expected a fixed public path"
    );
    Ok((host, &rest[host.len()..]))
}
fn parse(data: &[u8], checking: bool) -> Result<Catalog> {
    ensure!(data.len() <= MAX_CONFIG, "source policy too large");
    let c: Catalog = serde_json::from_slice(data).map_err(|_| anyhow!("invalid source policy"))?;
    ensure!(
        c.version == 1 && c.grants.len() <= 64,
        "invalid source policy version or grant count"
    );
    let mut scopes = HashSet::new();
    let current = now()?;
    for g in &c.grants {
        ensure!(
            identifier(&g.tenant)
                && identifier(&g.project)
                && scopes.insert((&g.tenant, &g.project)),
            "invalid or duplicate scope"
        );
        ensure!(
            !g.resources.is_empty() && g.resources.len() <= 16,
            "expected 1..16 sources"
        );
        if checking {
            ensure!(
                g.expires > current && g.expires - current <= MONTH,
                "source grants expire within 30 days"
            );
        }
        let mut names = HashSet::new();
        for entry in &g.resources {
            ensure!(
                identifier(&entry.name) && names.insert(&entry.name) && entry.name != "list",
                "invalid or duplicate source name"
            );
            ensure!((1..=MAX_SIZE).contains(&entry.bytes), "invalid source size");
            address(&entry.url)?;
            if let Some(hash) = &entry.sha256 {
                ensure!(
                    hash.len() == 64
                        && hash
                            .bytes()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
                    "invalid digest"
                );
            }
        }
    }
    Ok(c)
}
fn installed() -> Result<Option<Vec<u8>>> {
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(CONFIG)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.len() <= MAX_CONFIG as u64
            && meta.uid() == fs::metadata(".")?.uid()
            && meta.nlink() == 1
            && meta.mode() & 0o077 == 0,
        "expected a private sources.json"
    );
    let mut data = Vec::new();
    file.take(MAX_CONFIG as u64 + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 == meta.len(), "incomplete policy");
    Ok(Some(data))
}
pub fn policy(file: Option<&str>, expect: Option<&str>) -> Result<Value> {
    let root = fs::metadata(".")?;
    ensure!(
        root.mode() & 0o077 == 0 && Path::new("node.json").is_file(),
        "select a private native node home"
    );
    let profile: Node = serde_json::from_str(&read("node.json")?)?;
    ensure!(
        profile.driver == "native" && profile.disk_tenant.is_some(),
        "requires a dedicated development node"
    );
    let candidate = file.map(|f| cli::bytes(f, MAX_CONFIG)).transpose()?;
    let _lock = service_lock("sources")?;
    let actual = installed()?;
    let current = actual
        .as_ref()
        .map(digest)
        .unwrap_or_else(|| "none".to_owned());
    let data = candidate.as_ref().or(actual.as_ref());
    let policy = match data {
        Some(raw) => parse(raw, candidate.is_some())?,
        None => Catalog {
            version: 1,
            grants: vec![],
        },
    };
    ensure!(
        policy
            .grants
            .iter()
            .all(|g| Some(&g.tenant) == profile.disk_tenant.as_ref()),
        "incorrect dedicated tenant"
    );
    let next = candidate
        .as_ref()
        .map(digest)
        .unwrap_or_else(|| current.clone());
    if let Some(expected) = expect {
        ensure!(expected == current, "source version conflict");
        let input = candidate.context("provide a policy file for apply")?;
        let tmp = format!(".sources-{}", random_token());
        cli::write_new(Path::new(&tmp), &input)?;
        fs::rename(&tmp, CONFIG)?;
        fs::File::open(".")?.sync_all()?;
    }
    Ok(
        json!({"previous":current,"version":next,"applied":expect.is_some(),"grants":policy.grants.iter().map(|g|
        json!({"tenant":g.tenant,"project":g.project,"expires":g.expires,
            "sources":g.resources.iter().map(|r|&r.name).collect::<Vec<_>>()})
        ).collect::<Vec<_>>()}),
    )
}

fn public(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    ip != Ipv4Addr::new(168, 63, 129, 16)
        && !matches!(a, 0 | 10 | 127 | 224..=255)
        && !matches!(
            (a, b),
            (100, 64..=127) | (169, 254) | (172, 16..=31) | (192, 168) | (198, 18..=19)
        )
        && !matches!(
            (a, b, c),
            (192, 0, 0) | (192, 0, 2) | (192, 88, 99) | (198, 51, 100) | (203, 0, 113)
        )
}

async fn https(source: &Resource) -> Result<Vec<u8>> {
    let (host, path) = address(&source.url)?;
    let destinations: Vec<_> = lookup_host((host, 443))
        .await?
        .filter(SocketAddr::is_ipv4)
        .collect();
    ensure!(
        !destinations.is_empty()
            && destinations
                .iter()
                .all(|a| matches!(a,SocketAddr::V4(v) if public(*v.ip()))),
        "non_public_address"
    );
    // Pin the checked address, verify the original DNS name inside TLS.
    let socket = TcpStream::connect(destinations.as_slice()).await?;
    ensure!(
        socket.peer_addr()?.ip() != socket.local_addr()?.ip(),
        "local_destination"
    );
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let cfg = ClientConfig::builder_with_provider(Arc::new(control::provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let tls = TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from(host.to_owned())?, socket)
        .await?;
    let (mut send, channel) = http1::Builder::new()
        .max_buf_size(32768)
        .handshake(TokioIo::new(tls))
        .await?;
    let driver = tokio::spawn(async move {
        let _ = timeout(Duration::from_secs(8), channel).await;
    });
    let request = Request::get(path)
        .header("host", host)
        .header("connection", "close")
        .header("accept-encoding", "identity")
        .header("user-agent", "Ninoid-Resource/1")
        .body(Full::new(Bytes::new()))?;
    let response = send.send_request(request).await?;
    ensure!(
        response.status().as_u16() == 200 && !response.headers().contains_key("content-encoding"),
        "unexpected_response"
    );
    if source.sha256.is_none() {
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        ensure!(
            matches!(
                mime.as_str(),
                "text/plain" | "text/html" | "application/json" | "application/xml" | "text/xml"
            ),
            "unverified_binary"
        );
    }
    let body = Limited::new(response.into_body(), source.bytes)
        .collect()
        .await
        .map_err(|_| anyhow!("size_limit_or_stream_error"))?
        .to_bytes();
    driver.abort();
    if let Some(pin) = &source.sha256 {
        ensure!(digest(&body) == *pin, "digest_mismatch");
    } else {
        std::str::from_utf8(&body).context("invalid_text")?;
    }
    Ok(body.to_vec())
}

use std::collections::HashMap;
use tokio::{
    io::DuplexStream,
    sync::{watch, Semaphore},
    task::JoinHandle,
};

static SLOTS: Semaphore = Semaphore::const_new(8);
static RECENT: OnceLock<Mutex<VecDeque<(String, Instant)>>> = OnceLock::new();

fn admit(account: &str) -> bool {
    let Some(mut records) = RECENT.get_or_init(Default::default).lock().ok() else {
        return false;
    };
    records.retain(|(_, t)| t.elapsed() < Duration::from_secs(60));
    if records.len() >= 120 || records.iter().filter(|(s, _)| s == account).count() >= 24 {
        return false;
    }
    records.push_back((account.to_string(), Instant::now()));
    true
}

struct Link {
    target: String,
    renewed: watch::Sender<Instant>,
    task: JoinHandle<()>,
    started: Instant,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Scoped to a single authenticated WSS registration. Dropping a registration
/// closes every channel. No public API can request a Docker source relay.
#[derive(Default)]
pub struct Links(HashMap<String, Link>);

fn snapshot() -> Result<(String, Catalog)> {
    let raw = installed()?.context("disabled")?;
    let meta = fs::symlink_metadata(CONFIG)?;
    // The node applies a new inode for every policy transaction, including
    // revoking and later reapplying identical bytes.
    let stamp = format!(
        "{}:{}:{}:{}:{}",
        digest(&raw),
        meta.dev(),
        meta.ino(),
        meta.ctime(),
        meta.ctime_nsec()
    );
    Ok((stamp, parse(&raw, false)?))
}
impl Links {
    pub fn refresh(&mut self, node: &Arc<Node>, inventory: &[Work]) {
        if node.disk_tenant.is_none()
            || node.driver != "native"
            || !inventory.iter().any(|w| w.source_project.is_some())
        {
            self.0.clear();
            return;
        }
        let (Ok((stamp, policy)), Ok(current)) = (snapshot(), now()) else {
            self.0.clear();
            return;
        };
        let mut keep = HashSet::new();
        for w in inventory {
            let (Some(disk), Some(project), Some(cid)) = (&w.disk, &w.source_project, &w.cid)
            else {
                continue;
            };
            if w.state != "ready"
                || w.runtime != "runc"
                || !disk.initialized
                || disk.delete
                || node.disk_tenant.as_ref() != Some(&disk.tenant)
                || w.service.is_some()
                || !policy.grants.iter().any(|g| {
                    g.tenant == disk.tenant
                        && g.project == *project
                        && current < g.expires
                        && g.expires - current <= MONTH
                })
            {
                continue;
            }
            let tag = w.tag();
            keep.insert(tag.clone());
            let target = format!("{stamp}/{}/{project}/{cid}/{}", disk.tenant, disk.key);
            if let Some(link) = self.0.get(&tag).filter(|link| link.target == target) {
                if !link.task.is_finished() {
                    let _ = link.renewed.send(Instant::now());
                    continue;
                }
                if link.started.elapsed() < Duration::from_secs(2) {
                    continue;
                }
            }
            self.0.remove(&tag);
            let mut assignment = w.clone();
            assignment.job = None;
            assignment.workspace = None;
            let owner = node.clone();
            let expected = stamp.clone();
            let (renewed, rx) = watch::channel(Instant::now());
            let task = tokio::spawn(async move {
                let _ = operate(owner, assignment, expected, rx).await;
            });
            self.0.insert(
                tag,
                Link {
                    target,
                    renewed,
                    task,
                    started: Instant::now(),
                },
            );
        }
        self.0.retain(|tag, _| keep.contains(tag));
    }
}

fn permission(tenant: &str, project: &str, stamp: &str) -> Result<Grant> {
    let (current, catalog) = snapshot()?;
    ensure!(current == stamp, "policy_changed");
    let t = now()?;
    catalog
        .grants
        .into_iter()
        .find(|g| {
            g.tenant == tenant && g.project == project && t < g.expires && g.expires - t <= MONTH
        })
        .context("revoked")
}
fn denied(reason: &str) -> Value {
    json!({"error":reason})
}
async fn fetch(account: &str, grant: &Grant, name: &str) -> Value {
    if name == "list" {
        return json!({"expires":grant.expires,"sources":grant.resources.iter()
            .map(|e|json!({"name":e.name,"bytes":e.bytes,"sha256":e.sha256})).collect::<Vec<_>>()});
    }
    let Some(source) = grant.resources.iter().find(|s| s.name == name) else {
        return denied("source_denied");
    };
    let Ok(_permit) = SLOTS.try_acquire() else {
        return denied("source_busy");
    };
    if !admit(account) {
        return denied("source_busy");
    }
    let since = Instant::now();
    let result = match timeout(Duration::from_secs(7), https(source)).await {
        Ok(Ok(body)) => json!({"bytes":body.len(),"sha256":digest(&body),"data":B64.encode(&body)}),
        Ok(Err(e)) => denied(match e.to_string().as_str() {
            "digest_mismatch" => "digest_mismatch",
            "size_limit_or_stream_error" => "size_limit_or_stream_error",
            "unexpected_response" => "unexpected_response",
            "non_public_address" | "local_destination" => "destination_denied",
            "unverified_binary" | "invalid_text" => "invalid_content",
            _ => "fetch_failed",
        }),
        Err(_) => denied("fetch_timeout"),
    };
    eprintln!(
        "source.read scope={account} name={} result={} bytes={} ms={}",
        source.name,
        result["error"].as_str().unwrap_or("ok"),
        result["bytes"].as_u64().unwrap_or(0),
        since.elapsed().as_millis()
    );
    result
}
async fn transmit(stream: &mut DuplexStream, body: &[u8]) -> Result<()> {
    ensure!(body.len() <= MAX_FRAME, "source response too large");
    stream.write_u32(body.len() as u32).await?;
    stream.write_all(body).await?;
    Ok(())
}
async fn operate(
    node: Arc<Node>,
    w: Work,
    stamp: String,
    mut lease: watch::Receiver<Instant>,
) -> Result<()> {
    let tenant = &w.disk.as_ref().context("not development")?.tenant;
    let project = w.source_project.as_deref().context("project")?;
    let account = format!("{tenant}/{project}");
    let mut stream = timeout(
        Duration::from_secs(4),
        node.bridge(&w, bridge::Mode::Source, [0, 0]),
    )
    .await??;
    loop {
        let size = match timeout(Duration::from_secs(2), stream.read_u8()).await {
            Ok(n) => n? as usize,
            Err(_) => {
                ensure!(
                    lease.borrow().elapsed() < Duration::from_secs(2),
                    "lease lost"
                );
                timeout(Duration::from_secs(1), transmit(&mut stream, &[])).await??;
                continue;
            }
        };
        ensure!((1..=64).contains(&size), "invalid source");
        let mut bytes = vec![0; size];
        timeout(Duration::from_secs(1), stream.read_exact(&mut bytes)).await??;
        let name = std::str::from_utf8(&bytes)?;
        ensure!(
            identifier(name) && lease.borrow().elapsed() < Duration::from_secs(2),
            "invalid request"
        );
        let grant = permission(tenant, project, &stamp)?;
        let response = fetch(&account, &grant, name).await;
        // Delivery requires a subsequent authorized inventory, even for cache
        // hits. A WSS failure drops the entire scope and this task.
        let observed = Instant::now();
        let body = serde_json::to_vec(&response)?;
        timeout(
            Duration::from_secs(2),
            lease.wait_for(|last| *last > observed),
        )
        .await??;
        permission(tenant, project, &stamp)?;
        timeout(Duration::from_secs(2), transmit(&mut stream, &body)).await??;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_urls_only() {
        for s in [
            "http://example.org/a",
            "https://example.org:443/file",
            "https://localhost/",
            "https://127.0.0.1/",
            "https://internal.local/",
            "https://example.org/x?secret",
            "https://example.org///a",
            "https://example.org/../a",
            "https://u@example.org/",
            "https://example.org/%2e",
            "https://example.org/a#b",
            "https://[::1]/",
        ] {
            assert!(address(s).is_err(), "{s}");
        }
        assert_eq!(
            address("https://packages.example.org/simple/a-1.0.whl").unwrap(),
            ("packages.example.org", "/simple/a-1.0.whl")
        );
    }
    #[test]
    fn special_addresses_are_never_dialed() {
        for ip in [
            "0.0.0.0",
            "10.0.0.1",
            "100.100.100.200",
            "127.1.2.3",
            "192.0.2.1",
            "192.168.0.3",
            "172.16.1.1",
            "168.63.129.16",
            "169.254.169.254",
            "198.18.2.3",
            "224.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        assert!(public("1.1.1.1".parse().unwrap()));
    }
    #[test]
    fn policy_is_scoped_expiring_and_bounded() {
        let mut cfg = json!({"version":1,"grants":[{"tenant":"own","project":"p","expires":now().unwrap()+300,
            "resources":[{"name":"latest","url":"https://packages.example.org/simple/","bytes":256}]}]});
        let ok = |c: &Value| parse(&serde_json::to_vec(c).unwrap(), true).is_ok();
        assert!(ok(&cfg));
        for (k, v) in [
            ("bytes", json!(0)),
            ("bytes", json!(MAX_SIZE + 1)),
            ("name", json!("list")),
            ("sha256", json!("wrong")),
            ("headers", json!("no")),
        ] {
            let mut bad = cfg.clone();
            bad["grants"][0]["resources"][0][k] = v;
            assert!(!ok(&bad));
        }
        cfg["grants"][0]["expires"] = json!(0);
        assert!(!ok(&cfg));
    }
}

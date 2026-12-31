//! Separate TLS listener and least-authority release capabilities.
//! Only endpoint.issue/list/revoke require the project profile. The listener
//! reads the controller's public pin and per-domain grants, never that profile.
use super::*;
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use std::{
    io::Read,
    net::SocketAddr,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

mod http;

#[derive(Subcommand)]
pub enum Command {
    /// Create a new single-host grant in a private JSON file. Bot grants include a webhook signing key.
    Issue {
        #[arg(value_parser=["app","bot"])]
        kind: String,
        name: String,
        #[arg(long)]
        host: String,
        #[arg(long, default_value_t=86400, value_parser=clap::value_parser!(u32).range(60..=2592000))]
        ttl: u32,
        /// Permit POST, PUT, PATCH and DELETE in addition to GET and HEAD on this app.
        #[arg(long)]
        allow_write: bool,
        #[arg(long)]
        out: PathBuf,
    },
    List,
    Revoke {
        id: i64,
    },
    /// Serve explicitly installed domains. Use a different origin from the Studio and control plane.
    Serve {
        #[arg(long, required = true)]
        route: Vec<PathBuf>,
        #[arg(long)]
        cert: PathBuf,
        #[arg(long)]
        key: PathBuf,
        #[arg(long, default_value = "127.0.0.1:9443")]
        listen: SocketAddr,
        /// Required for a non-loopback listener. Only install domains under your control.
        #[arg(long)]
        public: bool,
        #[command(flatten)]
        limits: AppLimits,
    },
}

#[derive(clap::Args, Clone, Copy)]
pub struct AppLimits {
    /// Maximum in-flight requests per application hostname.
    #[arg(long,default_value_t=8,value_parser=clap::value_parser!(u8).range(1..=24))]
    app_concurrency: u8,
    /// Additional pending application requests per host. Zero rejects immediately.
    #[arg(long,default_value_t=56,value_parser=clap::value_parser!(u8).range(0..=63))]
    app_queue: u8,
    /// Time to wait for an application slot. The deadline excludes request upload.
    #[arg(long,default_value_t=250,value_parser=clap::value_parser!(u64).range(1..=1000))]
    app_wait_ms: u64,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grant {
    host: String,
    kind: String,
    name: String,
    token: String,
    allow_write: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signing_key: Option<String>,
}

pub(crate) fn private(path: &Path) -> Result<Vec<u8>> {
    // Open first, then validate the same file descriptor. No FIFOs or symlinks.
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = file.metadata()?;
    ensure!(
        m.is_file()
            && m.mode() & 0o077 == 0
            && m.len() <= 65_536
            && m.uid() == unsafe { libc::geteuid() },
        "expected an owned private file (chmod 600)"
    );
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 65536, "private file too large");
    Ok(bytes)
}

fn domain(s: &str) -> bool {
    let mut labels = s.split('.');
    (3..=253).contains(&s.len())
        && s.contains('.')
        && s.rsplit('.')
            .next()
            .is_some_and(|t| t.len() > 1 && t.bytes().any(|c| c.is_ascii_lowercase()))
        && labels.all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
}
fn hex_key(k: &str) -> bool {
    k.len() == 64
        && k.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid(q: &Value) -> bool {
    let fields = |keys: &str| {
        q.as_object().is_some_and(|obj| {
            obj.keys()
                .all(|k| keys.split_whitespace().any(|item| item == k))
        })
    };
    let named = || {
        workload::service_name(q["name"].as_str().unwrap_or_default())
            && domain(q["host"].as_str().unwrap_or_default())
    };
    match q["op"].as_str() {
        Some("endpoint.issue") => {
            fields("op name kind host allowWrite ttl digest")
                && named()
                && q["ttl"]
                    .as_u64()
                    .is_some_and(|n| (60..=2592000).contains(&n))
                && q["digest"].as_str().is_some_and(hex_key)
                && q.get("allowWrite").is_none_or(Value::is_boolean)
                && (q["kind"] == "app" || (q["kind"] == "bot" && q["allowWrite"] != true))
        }
        Some("endpoint.list") => fields("op"),
        Some("endpoint.revoke") => fields("op id") && q["id"].as_i64().is_some_and(|v| v > 0),
        Some("endpoint.fetch") => fields("op host name method data contentType path") && named(),
        Some("endpoint.event") => fields("op host name session text key") && named(),
        _ => false,
    }
}

impl Grant {
    fn read(p: &Path) -> Result<Self> {
        let entry: Grant =
            serde_json::from_slice(&private(p)?).map_err(|_| anyhow!("invalid endpoint file"))?;
        ensure!(
            domain(&entry.host)
                && workload::service_name(&entry.name)
                && hex_key(&entry.token)
                && match entry.kind.as_str() {
                    "app" => entry.signing_key.is_none(),
                    "bot" =>
                        !entry.allow_write && entry.signing_key.as_deref().is_some_and(hex_key),
                    _ => false,
                },
            "invalid endpoint grant"
        );
        Ok(entry)
    }
}

impl Command {
    pub async fn run(self, home: &Path, profile: &str) -> Result<Value> {
        let mut dest = None;
        let request = match self {
            Self::Serve {
                route,
                cert,
                key,
                listen,
                public,
                limits,
            } => {
                ensure!(
                    limits.app_concurrency + limits.app_queue <= 64,
                    "application concurrency plus queue length must be at most 64"
                );
                ensure!(
                    listen.ip().is_loopback() || public,
                    "non-loopback binding requires --public"
                );
                ensure!((1..=128).contains(&route.len()), "install 1..128 grants");
                let routes = route
                    .iter()
                    .map(|p| Grant::read(p))
                    .collect::<Result<Vec<_>>>()?;
                let cert = fs::read(cert)?;
                let key = private(&key)?;
                env::set_current_dir(home)?;
                return http::serve(listen, routes, &cert, &key, limits).await;
            }
            Self::List => json!({"op":"endpoint.list"}),
            Self::Revoke { id } => json!({"op":"endpoint.revoke","id":id}),
            Self::Issue {
                kind,
                name,
                host,
                allow_write,
                ttl,
                out,
            } => {
                let file = Grant {
                    host,
                    signing_key: (kind == "bot").then(random_token),
                    kind,
                    name,
                    token: random_token(),
                    allow_write,
                };
                let q = json!({"op":"endpoint.issue","kind":file.kind,"host":file.host,"name":file.name,"ttl":ttl,
                "allowWrite":allow_write,"digest":digest(&file.token)});
                dest = Some((env::current_dir()?.join(out), file));
                q
            }
        };
        ensure!(valid(&request), "invalid endpoint parameters");
        env::set_current_dir(home)?;
        let auth = cli::local_profile(profile)?;
        // Persist before sending. Ambiguous transport errors must never lose the
        // only copy of an already authorized credential.
        if let Some((path, entry)) = &dest {
            cli::write_new(path, &serde_json::to_vec_pretty(entry)?)?;
        }
        let reply = control::client_request(&auth, request)
            .await
            .context("endpoint response missing, check endpoint list before retrying")?;
        if dest.is_some() && reply["ok"] != true {
            eprintln!(
                "Grant was not confirmed. Keep the new file private and check endpoint list."
            );
        }
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_domains_only() {
        for s in [
            "single",
            "example.",
            "*.example.test",
            "site:443",
            "alpha..invalid",
            "example.-bad",
            "foo.bar-",
            "UPPER.example",
            "127.0.0.1",
            "localhost",
            "example.test/a",
            "a.123",
            "a.test\n",
            "a。test",
        ] {
            assert!(!domain(s), "{s}");
        }
        assert!(domain("api-v1.example.test"));
        let mut q = json!({"op":"endpoint.issue","host":"app.example.test","name":"site","kind":"app","ttl":60,"digest":"0".repeat(64)});
        assert!(valid(&q));
        q["allowWrite"] = json!(true);
        assert!(valid(&q));
        q["kind"] = json!("bot");
        assert!(!valid(&q));
        q["allowWrite"] = json!(false);
        assert!(valid(&q));
        q["project"] = json!("other");
        assert!(!valid(&q));
        assert!(!valid(&json!({"op":"endpoint.revoke","id":0})));
        assert!(!valid(&json!({"op":"endpoint.list","host":"foo.example"})));
    }
}

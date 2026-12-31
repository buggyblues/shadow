//! The guest can forge every byte of the stream. Re-parse authority on the
//! host and dial only the exact numeric result checked for this connection.
use anyhow::{ensure, Result};
use hyper::Uri;
use ipnet::Ipv4Net;
use serde::Deserialize;
use std::{
    net::{IpAddr, Ipv4Addr, ToSocketAddrs},
    sync::Arc,
};
use tokio::{sync::Semaphore, task::spawn_blocking, time::timeout};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    bytes: u64,
    deny_cidrs: Vec<String>,
    deny_domains: Vec<String>,
}

pub struct Policy {
    pub bytes: u64,
    blocked: Vec<Ipv4Net>,
    domains: Vec<String>,
    resolvers: Arc<Semaphore>,
}

pub fn authority(uri: &Uri) -> Option<String> {
    if uri.scheme().is_some() || uri.path_and_query().is_some() {
        return None;
    }
    let raw = uri.authority()?.as_str().strip_suffix(":443")?;
    let name = raw.to_ascii_lowercase();
    domain(&name).then_some(name)
}

fn domain(name: &str) -> bool {
    name.len() <= 253
        && name.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .bytes()
                    .all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == b'-')
        })
        && name.rsplit_once('.').is_some_and(|(_, tld)| {
            tld.len() >= 2
                && (tld.bytes().all(|c| c.is_ascii_lowercase()) || tld.starts_with("xn--"))
        })
}

fn matches(name: &str, suffix: &str) -> bool {
    name == suffix || name.strip_suffix(suffix).is_some_and(|s| s.ends_with('.'))
}

// IANA special-purpose ranges, multicast, reserved space and the Azure
// platform VIP. Additional routed and NAT addresses come from the operator.
fn public(ip: Ipv4Addr) -> bool {
    !matches!(
        ip.octets(),
        [0 | 10 | 127 | 224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 168, ..]
            | [192, 0, 0 | 2, _]
            | [192, 31, 196, _]
            | [192, 52, 193, _]
            | [192, 88, 99, _]
            | [192, 175, 48, _]
            | [198, 18..=19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
            | [168, 63, 129, 16]
    )
}

impl Policy {
    pub fn parse(raw: &str) -> Result<Self> {
        let cfg: Config = serde_json::from_str(raw)?;
        ensure!((1..=1 << 30).contains(&cfg.bytes));
        ensure!((1..=256).contains(&cfg.deny_cidrs.len()));
        ensure!(cfg.deny_domains.len() <= 128 && cfg.deny_domains.iter().all(|n| domain(n)));
        Ok(Self {
            bytes: cfg.bytes,
            blocked: cfg
                .deny_cidrs
                .iter()
                .map(|s| s.parse())
                .collect::<Result<_, _>>()?,
            domains: cfg.deny_domains,
            resolvers: Arc::new(Semaphore::new(super::STREAMS)),
        })
    }

    pub fn allowed(&self, name: &str) -> bool {
        domain(name)
            && ![
                "localhost",
                "local",
                "localdomain",
                "internal",
                "corp",
                "home",
                "private",
                "lan",
                "onion",
                "arpa",
                "alt",
                "test",
                "invalid",
                "example",
            ]
            .iter()
            .any(|s| matches(name, s))
            && !self.domains.iter().any(|s| matches(name, s))
    }

    pub fn addresses(&self, records: impl IntoIterator<Item = IpAddr>) -> Option<Vec<Ipv4Addr>> {
        let mut result = Vec::new();
        for (i, addr) in records.into_iter().enumerate() {
            if i >= 64 {
                return None;
            }
            match addr {
                IpAddr::V4(v) => {
                    if !public(v) || self.blocked.iter().any(|net| net.contains(&v)) {
                        return None;
                    }
                    if !result.contains(&v) {
                        result.push(v);
                    }
                }
                // Never dial IPv6. Refuse mixed answers containing non-public
                // IPv6 (including mapped IPv4, ULA, NAT64 and link-local).
                IpAddr::V6(v) => {
                    let [prefix, next, ..] = v.segments();
                    if !(0x2000..=0x3fff).contains(&prefix)
                        || matches!(
                            (prefix, next),
                            (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                        )
                    {
                        return None;
                    }
                }
            }
        }
        (!result.is_empty()).then_some(result)
    }

    pub async fn resolve(&self, name: &str) -> Option<Vec<Ipv4Addr>> {
        if !self.allowed(name) {
            return None;
        }
        // An absolute FQDN prevents appending the host's private search suffix.
        // Keep the permit inside the blocking job even if a client cancels.
        let permit = self.resolvers.clone().try_acquire_owned().ok()?;
        let absolute = format!("{name}.");
        let job = spawn_blocking(move || {
            let _permit = permit;
            (absolute.as_str(), 443)
                .to_socket_addrs()
                .map(|answers| answers.take(65).map(|s| s.ip()).collect::<Vec<_>>())
        });
        self.addresses(timeout(super::HANDSHAKE, job).await.ok()?.ok()?.ok()?)
    }
}

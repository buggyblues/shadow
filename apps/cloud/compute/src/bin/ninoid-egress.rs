//! One pair per authorized computer. CONNECT is multiplexed over the existing
//! exec stdio transport. The host never listens on a TCP port. Only the relay
//! resolves names or opens external sockets, and it has no Docker credentials.
#[path = "../egress/guest.rs"]
mod guest;
#[path = "../egress/policy.rs"]
mod policy;
#[path = "../egress/relay.rs"]
mod relay;
#[cfg(test)]
#[path = "../egress/tests.rs"]
mod tests;

use anyhow::{bail, Result};
use http_body_util::Empty;
use hyper::{body::Bytes, Response, StatusCode};
use std::time::Duration;
use tokio::io::{stdin, stdout};

const STREAMS: usize = 16;
const WINDOW: u32 = 128 * 1024;
const HANDSHAKE: Duration = Duration::from_secs(8);
type Body = Empty<Bytes>;

fn reply(status: StatusCode) -> Response<Body> {
    let mut res = Response::new(Empty::new());
    *res.status_mut() = status;
    res
}

async fn run() -> Result<()> {
    let pipe = tokio::io::join(stdin(), stdout());
    match std::env::args().nth(1).as_deref() {
        Some("guest") => guest::run(pipe).await,
        Some("relay") => {
            let policy = policy::Policy::parse(&std::env::var("NINOID_EGRESS_POLICY")?)?;
            relay::run(pipe, policy).await
        }
        _ => bail!("invalid role"),
    }
}

fn main() {
    // A blocking stdin read cannot be cancelled on shutdown. End the process
    // and all tunnels together on EOF, transport failure or lease expiry.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(STREAMS + 4)
        .build()
        .expect("runtime");
    let ok = runtime.block_on(run()).is_ok();
    if !ok {
        eprintln!("egress stopped");
    }
    std::process::exit(if ok { 0 } else { 1 })
}

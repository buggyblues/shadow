//! No cookies, credentials, request URLs, hostnames or TLS payloads in logs.
//! Each instance owns its own limits. Dropping the pipe kills the whole relay.
use super::{
    policy::{authority, Policy},
    reply, Body, HANDSHAKE, STREAMS, WINDOW,
};
use anyhow::{bail, ensure, Result};
use hyper::{
    body::Incoming, server::conn::http2, service::service_fn, Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioExecutor, TokioIo};
use std::{
    convert::Infallible,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    signal::unix::{signal, SignalKind},
    sync::{watch, Semaphore},
    time::{timeout, Instant},
};
use tokio_rustls::rustls::server::Acceptor;

const IDLE: Duration = Duration::from_secs(45);
const HELLO: usize = 32768;
const REQUESTS: usize = 8192;

struct Counters {
    remaining: u64,
    total: usize,
    window: Instant,
    burst: usize,
}

pub struct Budget {
    counters: Mutex<Counters>,
    exhausted: watch::Sender<bool>,
    slots: Arc<Semaphore>,
}

impl Budget {
    pub fn new(bytes: u64) -> Self {
        Self {
            counters: Mutex::new(Counters {
                remaining: bytes,
                total: 0,
                window: Instant::now(),
                burst: 0,
            }),
            exhausted: watch::channel(false).0,
            slots: Arc::new(Semaphore::new(STREAMS)),
        }
    }

    // Bound bursts as well as totals before starting a resolver job.
    pub fn admit(&self) -> bool {
        let Ok(mut state) = self.counters.lock() else {
            return false;
        };
        if state.window.elapsed() >= Duration::from_secs(1) {
            state.window = Instant::now();
            state.burst = 0;
        }
        if state.total >= REQUESTS || state.burst >= 32 || state.remaining == 0 {
            return false;
        }
        state.total += 1;
        state.burst += 1;
        true
    }

    pub fn charge(&self, n: usize) -> Result<()> {
        let mut state = self
            .counters
            .lock()
            .map_err(|_| anyhow::anyhow!("closed"))?;
        let Some(left) = state.remaining.checked_sub(n as u64) else {
            state.remaining = 0;
            self.exhausted.send_replace(true);
            bail!("egress limit")
        };
        state.remaining = left;
        Ok(())
    }
}

// Read fragmented records with rustls. Do not terminate TLS or install a CA.
// No outside connection is opened until SNI agrees with the CONNECT target.
pub async fn client_hello(
    stream: &mut (impl AsyncRead + Unpin),
    host: &str,
    budget: &Budget,
) -> Result<Vec<u8>> {
    let mut parser = Acceptor::default();
    let mut prefix = Vec::new();
    let mut piece = [0; 4096];
    loop {
        let n = stream.read(&mut piece).await?;
        ensure!(n > 0 && prefix.len() + n <= HELLO);
        budget.charge(n)?;
        prefix.extend_from_slice(&piece[..n]);
        let mut left = &piece[..n];
        while !left.is_empty() {
            ensure!(parser.read_tls(&mut left)? > 0);
            if let Some(hello) = parser
                .accept()
                .map_err(|_| anyhow::anyhow!("expected TLS"))?
            {
                ensure!(hello
                    .client_hello()
                    .server_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case(host)));
                return Ok(prefix);
            }
        }
    }
}

pub async fn transfer(
    mut client: impl AsyncRead + AsyncWrite + Unpin,
    mut server: impl AsyncRead + AsyncWrite + Unpin,
    budget: &Budget,
) -> Result<()> {
    let mut up = [0; 16384];
    let mut down = [0; 16384];
    loop {
        let step = async {
            tokio::select! {
                read = client.read(&mut up) => {
                    let n = read?;
                    if n == 0 { return Ok(false); }
                    budget.charge(n)?;
                    server.write_all(&up[..n]).await?;
                },
                read = server.read(&mut down) => {
                    let n = read?;
                    if n == 0 { return Ok(false); }
                    budget.charge(n)?;
                    client.write_all(&down[..n]).await?;
                }
            }
            Ok::<_, anyhow::Error>(true)
        };
        if !timeout(IDLE, step).await?? {
            return Ok(());
        }
    }
}

async fn open(
    host: &str,
    ips: Vec<Ipv4Addr>,
    upgraded: hyper::upgrade::OnUpgrade,
    budget: &Budget,
) -> Result<()> {
    let mut client = TokioIo::new(upgraded.await?);
    let hello = timeout(HANDSHAKE, client_hello(&mut client, host, budget)).await??;
    for ip in ips.into_iter().take(3) {
        let Ok(Ok(mut remote)) =
            timeout(Duration::from_secs(3), TcpStream::connect((ip, 443))).await
        else {
            continue;
        };
        ensure!(remote.peer_addr()?.ip() == ip && remote.local_addr()?.ip() != ip);
        timeout(HANDSHAKE, remote.write_all(&hello)).await??;
        return transfer(client, remote, budget).await;
    }
    bail!("connection failed")
}

pub async fn connect(
    mut req: Request<Incoming>,
    policy: Arc<Policy>,
    budget: Arc<Budget>,
) -> Response<Body> {
    if !budget.admit() {
        return reply(StatusCode::TOO_MANY_REQUESTS);
    }
    let Some(host) = authority(req.uri()).filter(|_| req.method() == Method::CONNECT) else {
        return reply(StatusCode::FORBIDDEN);
    };
    let Ok(slot) = budget.slots.clone().try_acquire_owned() else {
        return reply(StatusCode::TOO_MANY_REQUESTS);
    };
    let Some(ips) = policy.resolve(&host).await else {
        return reply(StatusCode::FORBIDDEN);
    };
    let mut stop = budget.exhausted.subscribe();
    if *stop.borrow() {
        return reply(StatusCode::TOO_MANY_REQUESTS);
    }
    let stream = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let _slot = slot;
        tokio::select! {
            _ = stop.changed() => {},
            _ = open(&host, ips, stream, &budget) => {}
        }
    });
    reply(StatusCode::OK)
}

pub async fn serve(
    wire: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    config: Policy,
) -> Result<()> {
    let budget = Arc::new(Budget::new(config.bytes));
    let policy = Arc::new(config);
    let proxy = service_fn(move |req| {
        let (p, b) = (policy.clone(), budget.clone());
        async move { Ok::<_, Infallible>(connect(req, p, b).await) }
    });
    http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(WINDOW)
        .initial_connection_window_size(STREAMS as u32 * WINDOW)
        .max_header_list_size(4096)
        .max_send_buf_size(WINDOW as usize)
        .max_concurrent_streams(STREAMS as u32)
        .max_pending_accept_reset_streams(16)
        .serve_connection(TokioIo::new(wire), proxy)
        .await?;
    Ok(())
}

pub async fn run(
    wire: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    config: Policy,
) -> Result<()> {
    // The lease signal comes from the host gateway, never from the pipe
    // controlled by the guest. A frozen parent must fail closed too.
    let mut renewal = signal(SignalKind::user_defined1())?;
    eprintln!("ready");
    let lease = async {
        while let Ok(Some(())) = timeout(Duration::from_secs(4), renewal.recv()).await {}
        bail!("lease expired")
    };
    tokio::select! {
        result = serve(wire, config) => result,
        result = lease => result,
    }
}

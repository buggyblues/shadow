use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UnixListener, UnixStream},
    time::{sleep, timeout},
};
use tokio_postgres::{Client, NoTls};
use tokio_rustls::{
    rustls::{
        pki_types::{CertificateDer, PrivateKeyDer, ServerName},
        ClientConfig, RootCertStore, ServerConfig,
    },
    TlsAcceptor, TlsConnector,
};
use tokio_tungstenite::{
    accept_async_with_config, client_async,
    tungstenite::{protocol::WebSocketConfig, Message},
    WebSocketStream,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Server = WebSocketStream<tokio_rustls::server::TlsStream<TcpStream>>;
type Socket = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;
mod bench;
mod docker;
fn read(path: &str) -> String {
    fs::read_to_string(path).unwrap().trim().into()
}
fn hash(s: &str) -> String {
    Sha256::digest(s)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn msg(v: Value) -> Message {
    Message::text(v.to_string())
}
fn num(v: &Value) -> Result<i32> {
    Ok(i32::try_from(v.as_i64().ok_or("integer")?)?)
}
fn cert() -> CertificateDer<'static> {
    fs::read("cert.der").unwrap().into()
}
async fn connect() -> Result<Socket> {
    let mut roots = RootCertStore::empty();
    roots.add(cert())?;
    let cfg = ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let tcp = TcpStream::connect(read("address")).await?;
    tcp.set_nodelay(true)?;
    let tls = TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from("localhost")?, tcp)
        .await?;
    Ok(client_async("wss://localhost/lab", tls).await?.0)
}
async fn call(s: &mut Socket, v: Value) -> Result<Value> {
    s.send(msg(v)).await?;
    let m = timeout(Duration::from_secs(15), s.next())
        .await?
        .ok_or("closed")??;
    Ok(serde_json::from_str(m.to_text()?)?)
}
async fn database() -> Result<Arc<Client>> {
    let (db, conn) = tokio_postgres::Config::new()
        .dbname("postgres")
        .user(match env::args().nth(1).as_deref() {
            Some("controller") => "lab_control",
            Some("scheduler") => "lab_schedule",
            _ => "postgres",
        })
        .host_path(env::current_dir()?.join("pg"))
        .connect(NoTls)
        .await?;
    tokio::spawn(async move {
        let _ = conn.await;
        std::process::exit(2)
    });
    Ok(Arc::new(db))
}
async fn init() -> Result<()> {
    let db = database().await?;
    db.batch_execute(include_str!("../schema.sql")).await?;
    db.execute(
        "insert into machine(id,secret) values(1,$1)",
        &[&hash(&read("node.token"))],
    )
    .await?;
    for t in 1..=2i32 {
        for p in 1..=2i32 {
            db.execute(
                "insert into grants values($1,$2,$3,true)",
                &[&hash(&read(&format!("{t}-{p}.token"))), &t, &p],
            )
            .await?;
        }
    }
    Ok(())
}
async fn schedule(
    mut pipe: UnixStream,
    db: Arc<Client>,
    stmt: Arc<tokio_postgres::Statement>,
) -> Result<()> {
    let mut buf = vec![];
    (&mut pipe).take(4096).read_to_end(&mut buf).await?;
    let r: Value = serde_json::from_slice(&buf)?;
    let ans: String = db
        .query_one(
            &*stmt,
            &[
                &r[0].as_str().ok_or("token")?,
                &num(&r[1])?,
                &num(&r[2])?,
                &num(&r[3])?,
                &r[4].as_str().ok_or("action")?,
                &num(&r[5])?,
                &num(&r[6])?,
            ],
        )
        .await?
        .get(0);
    pipe.write_all(ans.as_bytes()).await?;
    Ok(())
}
async fn scheduler() -> Result<()> {
    let db = database().await?;
    let stmt = Arc::new(db.prepare("select decide($1,$2,$3,$4,$5,$6,$7)").await?);
    let _ = fs::remove_file("scheduler.sock");
    let l = UnixListener::bind("scheduler.sock")?;
    loop {
        let (pipe, _) = l.accept().await?;
        let d = db.clone();
        let q = stmt.clone();
        tokio::spawn(async move {
            if let Err(e) = schedule(pipe, d, q).await {
                eprintln!("decision: {e}")
            }
        });
    }
}
async fn route(r: &Value, digest: &str) -> Result<String> {
    let mut pipe = UnixStream::connect("scheduler.sock").await?;
    pipe.write_all(
        json!([digest, r["t"], r["p"], r["k"], r["op"], r["cpu"], r["mem"]])
            .to_string()
            .as_bytes(),
    )
    .await?;
    pipe.shutdown().await?;
    let mut res = String::new();
    pipe.read_to_string(&mut res).await?;
    if res.is_empty() {
        return Err("no decision".into());
    }
    Ok(res)
}
async fn session(mut s: Server, db: Arc<Client>) -> Result<()> {
    let mut epoch = None;
    while let Some(m) = timeout(Duration::from_secs(30), s.next()).await? {
        let m = m?;
        if m.is_close() {
            break;
        }
        let r: Value = serde_json::from_str(m.to_text()?)?;
        let reply = if let Some(e) = epoch {
            if r["op"] != "beat" {
                break;
            }
            let update = "update machine set beat=clock_timestamp(),
                cpu=least(400,greatest(0,$2)),mem=least(192,greatest(0,$3))
                where epoch=$1 returning id";
            if db
                .query_opt(update, &[&e, &num(&r["cpu"])?, &num(&r["mem"])?])
                .await?
                .is_none()
            {
                break;
            }
            if let Some(a) = r["ack"].as_array().filter(|a| a.len() == 3) {
                db.query_one(
                    "select report($1,$2,$3,$4)",
                    &[
                        &e,
                        &a[0].as_i64().ok_or("id")?,
                        &a[1].as_str().ok_or("state")?,
                        &a[2].as_str().ok_or("cid")?,
                    ],
                )
                .await?;
            }
            let jobs = "select id,state,cpu,mem,cid from work
                where state<>'deleted' order by state='deleting' desc,id";
            let rows = db.query(jobs, &[]).await?;
            let list: Vec<_> = rows
                .iter()
                .map(|w| {
                    json!([
                        w.get::<_, i64>(0),
                        w.get::<_, String>(1),
                        w.get::<_, i32>(2),
                        w.get::<_, i32>(3),
                        w.get::<_, Option<String>>(4)
                    ])
                })
                .collect();
            json!({"epoch":e,"items":list})
        } else {
            let digest = hash(r["token"].as_str().unwrap_or(""));
            if r["op"] == "register" {
                let register =
                    "update machine set epoch=epoch+1,beat=null where secret=$1 returning epoch";
                if let Some(row) = db.query_opt(register, &[&digest]).await? {
                    let e: i64 = row.get(0);
                    epoch = Some(e);
                    json!({"epoch":e})
                } else {
                    json!("denied")
                }
            } else if matches!(r["op"].as_str(), Some("create" | "get" | "drop")) {
                match timeout(Duration::from_secs(5), route(&r, &digest)).await {
                    Ok(Ok(res)) => json!(res),
                    _ => json!("unavailable"),
                }
            } else {
                json!("denied")
            }
        };
        s.send(msg(reply)).await?;
    }
    Ok(())
}
async fn controller() -> Result<()> {
    let db = database().await?;
    let cfg = ServerConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![cert()], PrivateKeyDer::try_from(fs::read("key.der")?)?)?;
    let accept = TlsAcceptor::from(Arc::new(cfg));
    let l = TcpListener::bind("127.0.0.1:0").await?;
    fs::write("address.tmp", l.local_addr()?.to_string())?;
    fs::rename("address.tmp", "address")?;
    let limit = Arc::new(tokio::sync::Semaphore::new(400));
    loop {
        let (tcp, _) = l.accept().await?;
        tcp.set_nodelay(true)?;
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let a = accept.clone();
        let d = db.clone();
        tokio::spawn(async move {
            let _guard = permit;
            let handshake = async {
                let tls = a.accept(tcp).await?;
                let cfg = WebSocketConfig::default()
                    .max_message_size(Some(8192))
                    .max_frame_size(Some(8192))
                    .write_buffer_size(0);
                Ok::<_, Box<dyn std::error::Error + Send + Sync>>(
                    accept_async_with_config(tls, Some(cfg)).await?,
                )
            };
            if let Ok(Ok(s)) = timeout(Duration::from_secs(4), handshake).await {
                let _ = session(s, d).await;
            }
        });
    }
}
async fn online() -> Result<()> {
    let mut s = connect().await?;
    let hello = call(&mut s, json!({"op":"register","token":read("node.token")})).await?;
    let epoch = hello["epoch"].as_i64().ok_or("registration rejected")?;
    let mut checked = std::collections::HashSet::new();
    let mut pending = None;
    let mut last = Instant::now();
    loop {
        if last.elapsed() > Duration::from_secs(5) {
            checked.clear();
            last = Instant::now();
        }
        let r = call(
            &mut s,
            json!({"op":"beat","cpu":400,"mem":192,"ack":pending.take()}),
        )
        .await?;
        if r["epoch"] != epoch {
            return Err("stale session".into());
        }
        for w in r["items"].as_array().ok_or("items")? {
            let id = w[0].as_i64().ok_or("id")?;
            if w[1] == "ready" && checked.contains(&id) {
                continue;
            }
            // Keep the lease fresh even during slow Docker create/start operations.
            let action = timeout(Duration::from_secs(5), docker::reconcile(w));
            tokio::pin!(action);
            loop {
                tokio::select! {
                  result=&mut action=>{pending=Some(result??);break;}
                  _=sleep(Duration::from_millis(200))=>{
                    let ping=call(&mut s,json!({"op":"beat","cpu":400,"mem":192})).await?;
                    if ping["epoch"]!=epoch{return Err("lost node lease".into())}
                  }
                }
            }
            checked.insert(id);
            break;
        }
        sleep(Duration::from_millis(if pending.is_some() {
            10
        } else {
            200
        }))
        .await;
    }
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    match env::args().nth(1).as_deref() {
        Some("init") => init().await,
        Some("controller") => controller().await,
        Some("scheduler") => scheduler().await,
        Some("node") => loop {
            if let Err(e) = online().await {
                eprintln!("node reconnect: {e}")
            }
            sleep(Duration::from_millis(250)).await
        },
        Some("serve") => bench::serve(false).await,
        Some("smoke") => bench::serve(true).await,
        Some("bench") => bench::run().await,
        _ => Err("expected init, controller, scheduler, node, bench, smoke or serve".into()),
    }
}

// Same TLS backend as the connector pilot, compiled without AWS-LC.
#[allow(deprecated)]
fn provider() -> tokio_rustls::rustls::crypto::CryptoProvider {
    tokio_rustls::rustls::crypto::ring::default_provider()
}

//! Trusted, lease-bound Ninoid model gateway. Only deployed behind the private
//! Worker TLS listener, with no API key, vault key or model origin on a node.
#[path = "../native/connection.rs"]
mod connection;
#[path = "../native/ledger.rs"]
mod ledger;
#[path = "../native/relay.rs"]
mod relay;
#[path = "../native/usage.rs"]
mod usage;

use anyhow::{ensure, Context, Result};
use clap::Parser;
use hyper_util::rt::{TokioIo, TokioTimer};
use ring::{aead, hmac};
use std::{
    convert::Infallible,
    fs,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{net::UnixListener, sync::Semaphore, time::timeout};
use zeroize::Zeroizing;

#[derive(Parser)]
struct Args {
    /// Private socket in a directory owned by the gateway. Serve behind mTLS or isolated TLS.
    #[arg(long)]
    socket: PathBuf,
    /// 64-hex control-plane key for the installed Ninoid ProviderVault.
    #[arg(long)]
    vault_key: PathBuf,
    /// 64-hex key matching the lease issuer. Must differ from the vault key.
    #[arg(long)]
    signing_key: PathBuf,
    #[cfg(feature = "native-lab")]
    #[arg(long)]
    fixture_socket: PathBuf,
    /// Only a single owner's private, self-hosted installation may set this.
    #[cfg(feature = "personal-plan")]
    #[arg(long)]
    personal_plan_socket: Option<PathBuf>,
    #[arg(long,default_value_t=4,value_parser=clap::value_parser!(u16).range(1..=64))]
    per_principal: u16,
    #[arg(long,default_value_t=1,value_parser=clap::value_parser!(u16).range(1..=64))]
    parallel: u16,
    /// At most 16 additional accepted requests wait without reserving any funds.
    #[arg(long,default_value_t=250,value_parser=clap::value_parser!(u64).range(0..=2000))]
    admission_ms: u64,
    #[arg(long,default_value_t=256,value_parser=clap::value_parser!(u64).range(1..=16384))]
    max_output: u64,
    /// Time allowed for one model call, below the worker HTTP deadline.
    #[arg(long,default_value_t=240,value_parser=clap::value_parser!(u64).range(1..=240))]
    inference_timeout_secs: u64,
}

struct Gateway {
    #[cfg(feature = "personal-plan")]
    personal_plan_socket: Option<PathBuf>,
    #[cfg(feature = "native-lab")]
    fixture_socket: PathBuf,
    vault: aead::LessSafeKey,
    active: connection::Active,
    per_principal: usize,
    inference_timeout: Duration,
    max_output: u64,
    signing: hmac::Key,
    db: tokio_postgres::Client,
    capacity: Semaphore,
    admission: Duration,
}

fn owned(meta: &fs::Metadata) -> bool {
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
}

fn secret(path: &std::path::Path) -> Result<Zeroizing<[u8; 32]>> {
    use std::io::Read;
    let file = fs::File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && owned(&meta) && meta.len() <= 4096 && meta.nlink() == 1,
        "expected a private key file"
    );
    let mut text = Zeroizing::new(String::new());
    file.take(4097).read_to_string(&mut text)?;
    text.make_ascii_lowercase();
    ledger::hex_key(text.trim())
        .map(Zeroizing::new)
        .context("invalid key")
}

#[path = "../native/local.rs"]
mod local;
#[cfg(feature = "personal-plan")]
#[path = "../native/personal.rs"]
mod personal;
use local::local_ledger;

const LEDGER_ROLE: &str = "
SELECT NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  AND NOT has_schema_privilege(current_schema(), 'CREATE')
  AND NOT EXISTS (
    SELECT FROM unnest(ARRAY['cloud_hostings','cloud_harness_leases','cloud_native_requests',
      'studio_provider_credentials','studio_model_grants','application_native_material_v1']) AS rel(name)
    WHERE to_regclass(rel.name) IS NULL OR has_table_privilege(to_regclass(rel.name),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
  )
  AND NOT EXISTS (
    SELECT FROM unnest(ARRAY['native_claim_v1(text,text,text,text,integer)',
      'native_reserve_v1(text,text,text,text,integer,text)',
      'native_finish_v1(text,text,integer,integer,text,text)',
      'native_connection_v1(text,text,text,text,integer,text)']) AS func(name)
    WHERE to_regprocedure(func.name) IS NULL OR NOT has_function_privilege(to_regprocedure(func.name), 'EXECUTE')
  )
FROM pg_catalog.pg_roles WHERE rolname=current_user";

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = Args::parse();
    let key = secret(&args.vault_key)?;
    let root = secret(&args.signing_key)?;
    ensure!(*key != *root, "independent keys required");
    let vault = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &*key)
            .map_err(|_| anyhow::anyhow!("invalid vault configuration"))?,
    );
    drop(key);
    let signing = hmac::Key::new(hmac::HMAC_SHA256, &*root);
    drop(root);
    #[cfg(feature = "native-lab")]
    ensure!(args.fixture_socket.is_absolute(), "expected a lab socket");
    let parent = args.socket.parent().context("missing socket directory")?;
    ensure!(
        parent.is_absolute() && parent.canonicalize()? == parent && owned(&fs::metadata(parent)?),
        "expected an owned, private socket directory"
    );
    let lock = fs::File::options()
        .create(true)
        .write(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(parent.join("model.lock"))?;
    lock.try_lock().context("running model service")?;
    let config = std::env::var("DATABASE_URL")?
        .parse::<tokio_postgres::Config>()
        .map_err(|_| anyhow::anyhow!("invalid database configuration"))?;
    // Local PostgreSQL only. Remote databases need a separately authenticated tunnel.
    ensure!(
        local_ledger(&config),
        "loopback or Unix database endpoint required"
    );
    let (db, connection) = config
        .connect(tokio_postgres::NoTls)
        .await
        .context("gateway database unavailable")?;
    let mut connection = tokio::spawn(connection);
    db.batch_execute("SET statement_timeout='3s';SET lock_timeout='1s'")
        .await?;
    let trusted: bool = db
        .query_one(LEDGER_ROLE, &[])
        .await
        .context("cannot check model role")?
        .try_get(0)?;
    ensure!(trusted, "expected a dedicated execute-only gateway role");
    #[cfg(feature = "personal-plan")]
    if let Some(p) = &args.personal_plan_socket {
        personal::private_socket(p)?;
    }
    let gateway = Arc::new(Gateway {
        #[cfg(feature = "personal-plan")]
        personal_plan_socket: args.personal_plan_socket,
        #[cfg(feature = "native-lab")]
        fixture_socket: args.fixture_socket,
        vault,
        active: connection::Active::default(),
        per_principal: args.per_principal.into(),
        inference_timeout: Duration::from_secs(args.inference_timeout_secs),
        max_output: args.max_output,
        signing,
        db,
        capacity: Semaphore::new(args.parallel as usize),
        admission: Duration::from_millis(args.admission_ms),
    });
    if let Ok(meta) = fs::symlink_metadata(&args.socket) {
        ensure!(
            meta.file_type().is_socket() && owned(&meta),
            "refusing to overwrite path"
        );
        fs::remove_file(&args.socket)?;
    }
    let server = UnixListener::bind(&args.socket)?;
    fs::set_permissions(&args.socket, fs::Permissions::from_mode(0o600))?;
    let limit = Arc::new(Semaphore::new(args.parallel as usize + 16));
    loop {
        tokio::select! {
            _=&mut connection=>anyhow::bail!("lost model ledger"),
            peer=async {
                // Leave overflow in the bounded listen backlog. Accepting a
                // stream and immediately dropping it turns 429 into a reset.
                let slot=limit.clone().acquire_owned().await.expect("never closed");
                server.accept().await.map(|(stream,_)| (slot,stream))
            }=>{
                let (slot,stream)=peer?;
                let g=gateway.clone();
                tokio::spawn(async move{
                    let _slot=slot;
                    let deadline = g.inference_timeout + Duration::from_secs(20);
                    let service=hyper::service::service_fn(move |req|{
                        let gateway=g.clone();
                        async move{Ok::<_,Infallible>(relay::serve(req,gateway).await)}
                    });
                    let _=timeout(deadline,hyper::server::conn::http1::Builder::new().keep_alive(false).timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(5)).max_buf_size(32768).serve_connection(TokioIo::new(stream),service)).await;
                });
            }
        }
    }
}

#[test]
fn ledger_never_sends_plaintext_to_a_remote_host() {
    for (host, ok) in [
        ("host=/var/run/postgresql", true),
        ("host=127.0.0.1", true),
        ("host=::1", true),
        ("host=10.0.0.1", false),
        ("host=internal.example", false),
        ("host=127.0.0.1 hostaddr=10.0.0.1", false),
        ("host=127.0.0.1,10.0.0.1", false),
    ] {
        assert_eq!(local_ledger(&host.parse().unwrap()), ok);
    }
}

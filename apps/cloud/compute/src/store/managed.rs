//! The operator owns leader selection and fencing. These checks protect a
//! service from an absent, stale, read-only or misdirected handover. They do
//! not constitute leader election or replace fencing a partitioned host.
use super::*;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use tokio_postgres::config::TargetSessionAttrs;

#[derive(Debug, Clone, serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Endpoint {
    socket: String,
    standby: String,
}

#[derive(Debug, Clone, PartialEq)]
struct Binding {
    cluster: String,
    active: Endpoint,
}

fn present(name: &str) -> Result<bool> {
    match fs::symlink_metadata(name) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn private_setting(name: &str) -> Result<String> {
    use std::io::Read;
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(name)?;
    let meta = f.metadata()?;
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.len() <= 1024
            && meta.uid() == fs::metadata(".")?.uid()
            && meta.mode() & 0o077 == 0,
        "expected private database configuration"
    );
    let mut value = String::new();
    f.take(1025).read_to_string(&mut value)?;
    ensure!(value.len() <= 1024, "database setting too large");
    Ok(value)
}

impl Binding {
    fn parse(cluster: &str, text: &str) -> Result<Self> {
        let cluster = cluster.trim();
        ensure!(
            cluster.len() == 36
                && cluster
                    .bytes()
                    .enumerate()
                    .all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) {
                        b == b'-'
                    } else {
                        b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
                    }),
            "invalid database cluster pin"
        );
        let active: Endpoint = serde_json::from_str(text)?;
        let valid = |s: &str| {
            !s.is_empty()
                && s.len() <= 40
                && s.as_bytes()[0].is_ascii_lowercase()
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        };
        ensure!(
            valid(&active.socket)
                && (active.socket == "pg" || active.socket.starts_with("pg_"))
                && valid(&active.standby),
            "expected a local database socket directory and a single named standby"
        );
        Ok(Self {
            cluster: cluster.to_owned(),
            active,
        })
    }

    fn read() -> Result<Option<Self>> {
        if !present("database.cluster")? && !present("database.json")? {
            return Ok(None);
        }
        let binding = Self::parse(
            &private_setting("database.cluster")?,
            &private_setting("database.json")?,
        )?;
        ensure!(
            fs::symlink_metadata(&binding.active.socket)?.is_dir(),
            "expected a local socket directory"
        );
        Ok(Some(binding))
    }

    async fn validate(&self, db: &Client) -> Result<()> {
        let row = db
            .query_one(
                "select compute.database_ready($1,$2)",
                &[&self.cluster, &self.active.standby],
            )
            .await?;
        ensure!(
            row.try_get::<_, bool>(0)?,
            "database identity, write mode or synchronous peer mismatch"
        );
        Ok(())
    }
}

async fn open(
    role: &str,
    binding: Option<&Binding>,
) -> Result<(
    Client,
    tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
)> {
    let pass = read(&format!("{role}.password"))?;
    let socket = binding.map_or("pg", |b| b.active.socket.as_str());
    let (db, mut conn) = tokio_postgres::Config::new()
        .dbname("postgres")
        .user(role)
        .password(pass.as_bytes())
        .host_path(env::current_dir()?.join(Path::new(socket)))
        .target_session_attrs(TargetSessionAttrs::ReadWrite)
        .connect_timeout(Duration::from_secs(4))
        .connect(NoTls)
        .await?;
    let driver = tokio::spawn(async move {
        while let Some(msg) = std::future::poll_fn(|cx| conn.poll_message(cx)).await {
            pulse::message(msg?);
        }
        Ok::<(), tokio_postgres::Error>(())
    });
    if role != "postgres" {
        db.batch_execute(
            "set idle_in_transaction_session_timeout='2500ms';set statement_timeout='5s'",
        )
        .await?;
    }
    if let Some(b) = binding {
        b.validate(&db).await?;
        // Never use the normal standalone statement timeout to cancel a
        // managed synchronous COMMIT. The client bounds its own wait instead.
        db.batch_execute("set statement_timeout=0").await?;
        db.query_one("select set_config('ninoid.expected_cluster',$1,false),set_config('ninoid.expected_peer',$2,false)",
                    &[&b.cluster,&b.active.standby]).await?;
        ensure!(
            Binding::read()?.as_ref() == Some(b),
            "database target changed while connecting"
        );
    }
    Ok((db, driver))
}

pub async fn probe() -> Result<Value> {
    let b = Binding::read()?.context("managed database pin and endpoint required")?;
    let _connection = timeout(Duration::from_secs(5), open("nc_controller", Some(&b))).await??;
    Ok(
        json!({"clusterId":b.cluster,"writable":true,"synchronous":"remote_apply",
        "socket":b.active.socket,"standby":b.active.standby}),
    )
}

pub async fn connect(role: &str) -> Result<Arc<Client>> {
    let mut selected = Binding::read()?;
    let service = role != "postgres";
    ensure!(
        service || selected.is_none(),
        "managed database maintenance must run offline at the database owner"
    );
    let pin = selected.as_ref().map(|b| b.cluster.clone());
    let mut delay = 200;
    let (db, driver) = loop {
        match timeout(Duration::from_secs(5), open(role, selected.as_ref())).await {
            Ok(Ok(pair)) => break pair,
            Ok(Err(error)) if pin.is_none() => return Err(error),
            Err(error) if pin.is_none() => return Err(error.into()),
            _ => {
                if delay == 200 {
                    eprintln!("waiting for verified database writer");
                }
                sleep(Duration::from_millis(delay)).await;
                delay = (delay * 2).min(2000);
                selected = Binding::read()?;
                ensure!(
                    selected.as_ref().map(|b| &b.cluster) == pin.as_ref(),
                    "database cluster pin changed"
                );
            }
        }
    };
    if service {
        tokio::spawn(async move {
            tokio::select! {
                _=driver =>eprintln!("database transport closed"),
                _=async {
                    loop{
                        sleep(Duration::from_secs(1)).await;
                        if !matches!(Binding::read(), Ok(current) if current==selected) {break}
                    }
                }, if selected.is_some()=>eprintln!("database binding changed")
            }
            std::process::exit(2)
        });
    }
    Ok(Arc::new(db))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_escape_or_wildcard_peer() {
        let pin = "eca8b834-5fca-4d19-8954-c68d512ad6cf";
        for (socket, standby) in [("pg", "west"), ("pg_east", "us_2")] {
            assert!(
                Binding::parse(pin, &json!({"socket":socket,"standby":standby}).to_string())
                    .is_ok()
            );
        }
        for (socket, standby) in [
            ("../pg", "b"),
            ("pg/x", "a"),
            ("/pg", "a"),
            ("pg", "*"),
            ("pg", "a,b"),
            ("pg", ""),
            ("pg", "B"),
            ("other", "west"),
            ("pg", "ANY 1 (a,b)"),
        ] {
            assert!(
                Binding::parse(pin, &json!({"socket":socket,"standby":standby}).to_string())
                    .is_err()
            );
        }
        assert!(Binding::parse(pin, r#"{"socket":"pg","standby":"b","url":"tcp"}"#).is_err());
        assert!(Binding::parse("short", r#"{"socket":"pg","standby":"b"}"#).is_err());
    }
}

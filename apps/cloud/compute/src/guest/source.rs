//! A node-initiated, fixed command inside the isolated guest. Only names and
//! operator-approved bytes pass through this channel. No ports or bind mounts.
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ninoid_cloud::{digest, identifier, random_token, MAX_FRAME};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::OpenOptionsExt,
        net::{SocketAddr, UnixListener, UnixStream},
    },
    path::Path,
    sync::mpsc,
    thread,
    time::Duration,
};

const MAX: usize = 1024 * 1024;
const USAGE: &str = "Usage: ninoid-fetch list | get SOURCE NEW_FILE";

#[cfg(target_os = "linux")]
fn address() -> Result<SocketAddr> {
    use std::os::linux::net::SocketAddrExt;
    // This abstract address belongs to the guest's private network namespace.
    Ok(SocketAddr::from_abstract_name(b"ninoid-source-v1")?)
}
#[cfg(not(target_os = "linux"))]
fn address() -> Result<SocketAddr> {
    bail!("Linux guest required")
}

#[cfg(target_os = "linux")]
fn connect() -> Result<UnixStream> {
    let addr = address()?;
    let start = std::time::Instant::now();
    loop {
        match UnixStream::connect_addr(&addr) {
            Ok(s) => return Ok(s),
            Err(_) if start.elapsed() < Duration::from_millis(900) => {
                thread::sleep(Duration::from_millis(45))
            }
            Err(_) => bail!("source_denied"),
        }
    }
}
#[cfg(not(target_os = "linux"))]
fn connect() -> Result<UnixStream> {
    bail!("Linux guest required")
}

#[cfg(target_os = "linux")]
fn listen() -> Result<UnixListener> {
    Ok(UnixListener::bind_addr(&address()?)?)
}
#[cfg(not(target_os = "linux"))]
fn listen() -> Result<UnixListener> {
    address()?;
    bail!("Linux guest required")
}

fn incoming(tx: mpsc::SyncSender<Option<Vec<u8>>>) -> Result<()> {
    let mut wire = io::stdin().lock();
    loop {
        let mut header = [0u8; 4];
        wire.read_exact(&mut header)?;
        let n = u32::from_be_bytes(header) as usize;
        ensure!(n <= MAX_FRAME, "size");
        if n == 0 {
            tx.try_send(None)?;
            continue;
        }
        let mut reply = vec![0; n];
        wire.read_exact(&mut reply)?;
        tx.try_send(Some(reply))?;
    }
}

fn serve(mut stream: UnixStream, rx: &mpsc::Receiver<Vec<u8>>) -> Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut line = String::new();
    BufReader::new((&stream).take(66)).read_line(&mut line)?;
    let source = line
        .strip_suffix('\n')
        .filter(|s| identifier(s))
        .context("source_name")?;
    {
        let mut out = io::stdout().lock();
        out.write_all(&[source.len() as u8])?;
        out.write_all(source.as_bytes())?;
        out.flush()?;
    }
    // Do not ever match a late response to the next request.
    let Ok(reply) = rx.recv_timeout(Duration::from_secs(12)) else {
        std::process::exit(1);
    };
    stream.write_all(&reply)?;
    Ok(())
}
pub fn relay() -> Result<()> {
    ensure!(
        std::process::id() != 1 && crate::workspace::local_home(),
        "development only"
    );
    let listener = listen()?;
    let (input, frames) = mpsc::sync_channel(4);
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let _ = incoming(input);
        std::process::exit(0);
    });
    thread::spawn(move || {
        // Also expire if an abandoned Docker exec stops receiving heartbeats
        // without reporting EOF. The node sends a zero frame every 2 seconds.
        while let Ok(frame) = frames.recv_timeout(Duration::from_secs(15)) {
            if let Some(reply) = frame {
                if send.try_send(reply).is_err() {
                    break;
                }
            }
        }
        std::process::exit(1);
    });
    for conn in listener.incoming() {
        let _ = serve(conn?, &receive);
    }
    Ok(())
}
fn create(dest: &Path, body: &[u8]) -> Result<()> {
    let root = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let stage = root.join(format!(".ninoid-input-{}", random_token()));
    let mut out = fs::File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&stage)?;
    let result = (|| -> Result<()> {
        out.write_all(body)?;
        out.sync_all()?;
        // Publish only complete bytes. No replacing an existing file or link.
        fs::hard_link(&stage, dest)?;
        Ok(())
    })();
    let _ = fs::remove_file(stage);
    result?;
    fs::File::open(root)?.sync_all()?;
    Ok(())
}
fn content(reply: &Value) -> Result<Vec<u8>> {
    let data = B64.decode(reply["data"].as_str().context("missing_data")?)?;
    ensure!(
        data.len() <= MAX && reply["bytes"] == data.len() && reply["sha256"] == digest(&data),
        "input_mismatch"
    );
    Ok(data)
}
pub fn cli(args: &[String]) -> Result<()> {
    ensure!(
        crate::workspace::local_home(),
        "Requires a dedicated Linux development disk"
    );
    let (source, dest) = match args {
        [op] if op == "list" => ("list", None),
        [op, name, file] if op == "get" && name != "list" && identifier(name) => {
            (name.as_str(), Some(Path::new(file)))
        }
        _ => bail!(USAGE),
    };
    let mut stream = connect()?;
    stream.set_read_timeout(Some(Duration::from_secs(24)))?;
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    writeln!(stream, "{source}")?;
    let mut response = Vec::new();
    stream
        .take(MAX_FRAME as u64 + 1)
        .read_to_end(&mut response)?;
    ensure!(response.len() <= MAX_FRAME, "large_response");
    ensure!(!response.is_empty(), "source_denied");
    let reply: Value = serde_json::from_slice(&response)?;
    if let Some(error) = reply["error"].as_str().filter(|v| identifier(v)) {
        bail!("{error}");
    }
    if let Some(path) = dest {
        let bytes = content(&reply)?;
        create(path, &bytes)?;
        println!(
            "{}",
            json!({"name":source,"bytes":bytes.len(),"sha256":digest(bytes)})
        );
    } else {
        ensure!(reply["sources"].is_array(), "invalid_sources");
        println!("{reply}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_intact_data_reaches_a_new_file() {
        let root = std::env::temp_dir().join(format!("nc-fetch-{}", random_token()));
        fs::create_dir(&root).unwrap();
        let body = b"checked";
        let mut reply = json!({"data":B64.encode(body),"bytes":body.len(),"sha256":digest(body)});
        let file = root.join("stored");
        create(&file, &content(&reply).unwrap()).unwrap();
        assert!(create(&file, b"replacement").is_err());
        std::os::unix::fs::symlink("stored", root.join("link")).unwrap();
        assert!(create(&root.join("link"), b"replacement").is_err());
        reply["data"] = json!(B64.encode("changed"));
        assert!(content(&reply).is_err());
        assert_eq!(fs::read(&file).unwrap(), body);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        fs::remove_dir_all(root).unwrap();
    }
}

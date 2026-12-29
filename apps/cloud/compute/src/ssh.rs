//! OpenSSH is a local client. The single-use transport to the guest remains
//! inside the same WSS lease as the web terminal. Nothing listens on the VM.
use super::*;
use futures_util::{SinkExt, StreamExt};
use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey, PublicKey};
use std::{io::IsTerminal, os::unix::fs::DirBuilderExt, path::PathBuf};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::Command,
    signal::unix::{signal, SignalKind},
};
use tokio_tungstenite::tungstenite::Message;

struct SessionFiles(PathBuf);
impl Drop for SessionFiles {
    fn drop(&mut self) {
        for name in ["identity", "known_hosts"] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
impl SessionFiles {
    fn create(user: &PrivateKey, host: &str) -> Result<Self> {
        let key = PublicKey::from_openssh(host)?;
        ensure!(
            key.algorithm() == Algorithm::Ed25519
                && key.comment().as_str().is_ok_and(str::is_empty),
            "unexpected SSH host identity"
        );
        let dir = PathBuf::from("/tmp").join(format!("ninoid-ssh-{}", random_token()));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let session = Self(dir);
        let known = format!("ninoid-session {}\n", key.to_openssh()?);
        cli::write_new(&session.0.join("known_hosts"), known.as_bytes())?;
        cli::write_new(
            &session.0.join("identity"),
            user.to_openssh(LineEnding::LF)?.as_bytes(),
        )?;
        Ok(session)
    }
}
async fn server_identity(ws: &mut control::Socket, key: &PrivateKey) -> Result<(String, Vec<u8>)> {
    ws.send(Message::binary(format!(
        "{}\n",
        key.public_key().to_openssh()?
    )))
    .await?;
    let mut buf = Vec::new();
    while buf.len() < 256 {
        let frame = ws.next().await.context("SSH relay closed")??;
        if frame.is_ping() || frame.is_pong() {
            continue;
        }
        ensure!(
            frame.is_binary() && frame.len() <= 65536,
            "SSH handshake rejected"
        );
        buf.extend_from_slice(&frame.into_data());
        if let Some(end) = buf.iter().position(|&v| v == b'\n') {
            ensure!(
                end < 256
                    && buf[..end]
                        .iter()
                        .all(|&b| b.is_ascii_graphic() || b == b' '),
                "invalid host identity"
            );
            let rest = buf.split_off(end + 1);
            buf.pop();
            return Ok((String::from_utf8(buf)?, rest));
        }
    }
    Err(anyhow!("invalid host identity"))
}
async fn pipe(mut ws: control::Socket, mut socket: TcpStream, prefix: &[u8]) -> Result<()> {
    socket.set_nodelay(true)?;
    socket.write_all(prefix).await?;
    let mut buf = [0u8; 16384];
    loop {
        tokio::select! {
            size=socket.read(&mut buf)=>{
                let n=size?;
                if n==0 {break}
                timeout(Duration::from_secs(8),ws.send(Message::binary(buf[..n].to_vec()))).await??;
            }
            m=ws.next()=>{
                let Some(frame)=m else{break};
                match frame?{
                    Message::Binary(bytes)=>{
                        ensure!(bytes.len()<=65536,"invalid relay frame");
                        timeout(Duration::from_secs(8),socket.write_all(&bytes)).await??;
                    }
                    Message::Close(_)=>break,
                    Message::Ping(_)|Message::Pong(_)=>{},
                    _=>return Err(anyhow!("invalid relay message")),
                }
            }
        }
    }
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
    Ok(())
}
pub async fn run(token: &str, name: &str) -> Result<()> {
    ensure!(identifier(name), "invalid computer name");
    ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "ssh requires an interactive TTY"
    );
    let client = PrivateKey::random(&mut rand10::rng(), Algorithm::Ed25519)?;
    let reply = control::client_request(
        token,
        json!({"op":"session.open","mode":"ssh","computer":name}),
    )
    .await?;
    if let Some(issue) = reply["error"].as_str() {
        return Err(anyhow!("{issue}. Use computer hold <name> first."));
    }
    let mut ws = timeout(
        Duration::from_secs(8),
        control::attach(reply["ticket"].as_str().context("no ticket")?),
    )
    .await??;
    let (host, rest) =
        timeout(Duration::from_secs(15), server_identity(&mut ws, &client)).await??;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let files = SessionFiles::create(&client, &host)?;
    drop(client);
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    eprintln!("SSH to {name}. Detach with Enter then ~. or use Ctrl-b d. Use computer release {name} --wait to save and return control.");
    let mut child = Command::new("ssh")
        .args([
            "-F",
            "/dev/null",
            "-tt",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "IdentityAgent=none",
            "-o",
            "BatchMode=yes",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
            "-o",
            "UpdateHostKeys=no",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "HostKeyAlias=ninoid-session",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "ConnectTimeout=15",
        ])
        .arg("-o")
        .arg(format!(
            "UserKnownHostsFile={}",
            files.0.join("known_hosts").display()
        ))
        .arg("-p")
        .arg(port.to_string())
        .arg("-i")
        .arg(files.0.join("identity"))
        .arg("ninoid@127.0.0.1")
        .kill_on_drop(true)
        .spawn()
        .context("OpenSSH client unavailable")?;
    let result = tokio::select! {
        x=listener.accept()=>x?.0,
        _=child.wait()=>return Err(anyhow!("local SSH client stopped")),
        _=sleep(Duration::from_secs(12))=>return Err(anyhow!("local SSH client timeout")),
        _=terminate.recv()=>return Ok(()),_=hup.recv()=>return Ok(()),_=interrupt.recv()=>return Ok(()),
    };
    drop(listener);
    let status = tokio::select! {
        forwarded=pipe(ws,result,&rest)=>{
            forwarded?;
            timeout(Duration::from_secs(5),child.wait()).await??
        },
        result=child.wait()=>result?,
        _=terminate.recv()=>return Ok(()),_=hup.recv()=>return Ok(()),_=interrupt.recv()=>return Ok(()),
    };
    ensure!(status.success(), "SSH client disconnected");
    Ok(())
}

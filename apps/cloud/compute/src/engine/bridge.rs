//! Fixed, attested guest channels. Users cannot supply a Docker exec payload,
//! host path, network address, target port or a process to launch.
use super::*;
use tokio::io::{duplex, DuplexStream};

#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Mode {
    Web,
    Source,
    Terminal,
    Ssh,
    Desktop,
}
impl Mode {
    pub fn permitted(self, w: &Work) -> bool {
        if w.state != "ready" || w.cid.is_none() {
            return false;
        }
        match self {
            Self::Source => w.service.is_none() && w.source_project.is_some() && w.disk.is_some(),
            Self::Web => w
                .service
                .as_ref()
                .is_some_and(|s| s.kind == workload::Kind::App),
            Self::Ssh | Self::Terminal | Self::Desktop => w.service.is_none() && w.interactive,
        }
    }
}

impl Node {
    pub async fn bridge(&self, w: &Work, mode: Mode, size: [u16; 2]) -> Result<DuplexStream> {
        ensure!(
            self.driver == "native" && mode.permitted(w),
            "access_denied"
        );
        let inst = self
            .inspect(w)
            .await?
            .filter(|i| i.running)
            .context("no running instance")?;
        let tty = mode == Mode::Terminal;
        let cmd = match mode {
            Mode::Source => json!(["/ninoid-guest", "source-relay"]),
            Mode::Web => json!(["/ninoid-guest", "web-relay"]),
            Mode::Terminal => json!([
                "/usr/bin/tmux",
                "-u",
                "-L",
                "studio",
                "new-session",
                "-A",
                "-D",
                "-s",
                "work",
                "-c",
                "/tmp/work"
            ]),
            Mode::Ssh => json!(["/ninoid-guest", "ssh-relay"]),
            Mode::Desktop => json!(["/ninoid-guest", "desktop-relay"]),
        };
        let config = json!({"User":"1000:1000","Cmd":cmd,"Tty":tty,"AttachStdin":true,"AttachStdout":true,
           "AttachStderr":false,"Privileged":false,"Env":["TERM=xterm-256color",(if w.disk.is_some(){"HOME=/workspace"}else if w.storage_mib>0{"HOME=/data"}else{"HOME=/tmp/home"}),(if w.disk.is_some(){"PATH=/workspace/.local/bin:/usr/local/bin:/usr/bin:/bin"}else{"PATH=/usr/local/bin:/usr/bin:/bin"}),"XAUTHORITY=/tmp/home/.Xauthority","XDG_CACHE_HOME=/tmp/home/cache","XDG_RUNTIME_DIR=/tmp/home/runtime","PULSE_RUNTIME_PATH=/tmp/home/runtime","HISTFILE=/dev/null","LANG=C.UTF-8","DISPLAY=:1"],
           "WorkingDir":if tty{"/tmp/work"}else{"/tmp"}});
        let (code, reply) = api("POST", &format!("containers/{}/exec", inst.cid), config).await?;
        ensure!(code == 201, "exec_create");
        let id = reply["Id"]
            .as_str()
            .filter(|s| is_digest(s))
            .context("exec_id")?;
        let mut tx = transport().await?;
        let body = json!({"Detach":false,"Tty":tty,"ConsoleSize":size});
        let request = Request::post(format!("/v1.{}/exec/{id}/start", version().await?))
            .header("Host", "localhost")
            .header("Content-Type", "application/json")
            .header("Connection", "Upgrade")
            .header("Upgrade", "tcp")
            .body(Full::new(Bytes::from(body.to_string())))?;
        let response = tx.send_request(request).await?;
        ensure!(response.status().as_u16() == 101, "exec_unavailable");
        let raw = TokioIo::new(hyper::upgrade::on(response).await?);
        let (mut stream, local) = duplex(128 * 1024);
        tokio::spawn(async move {
            let (mut source, mut sink) = tokio::io::split(raw);
            let (mut down, mut up) = tokio::io::split(&mut stream);
            tokio::select! {
                _=tokio::io::copy(&mut down,&mut sink)=>{},
                _=async {
                    if tty {tokio::io::copy(&mut source,&mut up).await?;}
                    else {
                        let mut bytes=[0u8;16384];
                        loop{
                            let mut header=[0u8;8];
                            source.read_exact(&mut header).await?;
                            ensure!(header[0]==1,"unexpected_stream");
                            let mut rem=u32::from_be_bytes(header[4..8].try_into()?) as usize;
                            ensure!(rem<=MAX_FRAME,"oversize_frame");
                            while rem>0{
                                let n=rem.min(bytes.len());
                                source.read_exact(&mut bytes[..n]).await?;
                                up.write_all(&bytes[..n]).await?;
                                rem-=n;
                            }
                        }
                    }
                    Ok::<_,anyhow::Error>(())
                }=>{}
            }
        });
        Ok(local)
    }
}

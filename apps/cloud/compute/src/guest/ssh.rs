//! An interactive SSH server over an already authorized exec stream.
//! No listener, host login, stored credential, forwarding or command API.
use anyhow::{ensure, Context, Result};
use russh::{
    keys::{Algorithm, PrivateKey, PublicKey},
    server::{self, Auth, ChannelOpenHandle, Msg, Session, VerifiedPublicKey},
    Channel, ChannelId, ChannelMsg, MethodKind, MethodSet, Pty,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{unix::AsyncFd, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, Interest},
    process::Command,
    task::JoinHandle,
    time::timeout,
};

pub fn run() -> Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = rt.block_on(serve());
    rt.shutdown_timeout(Duration::from_millis(150));
    result
}
async fn serve() -> Result<()> {
    let mut input = tokio::io::BufReader::new(tokio::io::stdin());
    let mut hello = Vec::new();
    timeout(
        Duration::from_secs(12),
        (&mut input).take(256).read_until(b'\n', &mut hello),
    )
    .await??;
    ensure!(hello.pop() == Some(b'\n'), "public key required");
    let client = PublicKey::from_openssh(std::str::from_utf8(&hello)?)?;
    ensure!(
        client.algorithm() == Algorithm::Ed25519,
        "invalid session key"
    );
    let identity = PrivateKey::random(&mut rand10::rng(), Algorithm::Ed25519)?;
    let mut out = tokio::io::stdout();
    out.write_all(format!("{}\n", identity.public_key().to_openssh()?).as_bytes())
        .await?;
    out.flush().await?;
    let mut methods = MethodSet::empty();
    methods.push(MethodKind::PublicKey);
    let mut config = server::Config::default();
    config.methods = methods;
    config.keys = vec![identity];
    config.max_auth_attempts = 3;
    config.auth_rejection_time = Duration::from_millis(300);
    config.auth_rejection_time_initial = Some(Duration::ZERO);
    config.inactivity_timeout = Some(Duration::from_secs(1800));
    config.channel_buffer_size = 16;
    let session = timeout(
        Duration::from_secs(15),
        server::run_stream(
            Arc::new(config),
            tokio::io::join(input, out),
            Shell {
                client,
                channel: None,
                size: None,
                worker: None,
            },
        ),
    )
    .await??;
    session.await?;
    Ok(())
}

struct Shell {
    client: PublicKey,
    channel: Option<Channel<Msg>>,
    size: Option<libc::winsize>,
    worker: Option<JoinHandle<()>>,
}
impl Drop for Shell {
    fn drop(&mut self) {
        if let Some(task) = self.worker.take() {
            task.abort()
        }
    }
}
fn size(cols: u32, rows: u32) -> libc::winsize {
    libc::winsize {
        ws_row: rows.clamp(10, 100) as u16,
        ws_col: cols.clamp(24, 240) as u16,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}
impl server::Handler for Shell {
    type Error = anyhow::Error;
    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth> {
        Ok(
            if user == "ninoid" && key.public_key.key_data() == self.client.key_data() {
                Auth::Accept
            } else {
                Auth::reject()
            },
        )
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<()> {
        if self.channel.is_none() && self.worker.is_none() {
            self.channel = Some(channel);
            reply.accept().await;
        }
        Ok(())
    }
    async fn pty_request(
        &mut self,
        id: ChannelId,
        _: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        s: &mut Session,
    ) -> Result<()> {
        if self.channel.as_ref().is_some_and(|ch| ch.id() == id) && self.size.is_none() {
            self.size = Some(size(cols, rows));
            s.channel_success(id)?;
        } else {
            s.channel_failure(id)?;
        }
        Ok(())
    }
    async fn shell_request(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        if self.channel.as_ref().is_none_or(|ch| ch.id() != id) || self.size.is_none() {
            s.channel_failure(id)?;
            return Ok(());
        }
        let channel = self.channel.take().context("missing channel")?;
        let initial = self.size.take().context("missing pty")?;
        let handle = s.handle();
        s.channel_success(id)?;
        self.worker = Some(tokio::spawn(async move {
            let exit = terminal(channel, &handle, initial).await.unwrap_or(1);
            let _ = handle.exit_status_request(id, exit).await;
            let _ = handle.eof(id).await;
            let _ = handle.close(id).await;
        }));
        Ok(())
    }
    async fn exec_request(&mut self, id: ChannelId, _: &[u8], s: &mut Session) -> Result<()> {
        s.channel_failure(id)?;
        Ok(())
    }
    async fn subsystem_request(&mut self, id: ChannelId, _: &str, s: &mut Session) -> Result<()> {
        s.channel_failure(id)?;
        Ok(())
    }
}

fn pty(mut size: libc::winsize) -> io::Result<(AsyncFd<File>, File)> {
    let (mut master, mut slave) = (-1, -1);
    // SAFETY: openpty writes two new owned descriptors and reads the initial
    // dimensions. No name buffer or caller-supplied termios is passed.
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the descriptors are disjoint and were just acquired above.
    let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
    // SAFETY: both files remain open here. Only the master's reads and
    // writes are asynchronous. The slave is dup2'd onto standard I/O.
    unsafe {
        for file in [&master, &slave] {
            if libc::fcntl(file.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        let fd = master.as_raw_fd();
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // SAFETY: AsyncFd exclusively owns this open File. Its descriptor
    // stays unchanged until the registration is dropped.
    Ok((
        unsafe { AsyncFd::register(master) }.map_err(io::Error::from)?,
        slave,
    ))
}
async fn terminal(
    mut channel: Channel<Msg>,
    server: &server::Handle,
    initial: libc::winsize,
) -> Result<u32> {
    let (master, slave) = pty(initial)?;
    let mut command = Command::new("/usr/bin/tmux");
    command
        .args([
            "-u",
            "-L",
            "studio",
            "new-session",
            "-A",
            "-D",
            "-s",
            "work",
            "-c",
            "/tmp/work",
        ])
        .current_dir("/tmp/work")
        .kill_on_drop(true)
        .stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(slave);
    // SAFETY: the child has the slave as stdin. Only async-signal-safe
    // session/terminal setup runs between fork and exec.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    drop(command);
    let mut buf = [0u8; 8192];
    loop {
        tokio::select! {
            item=channel.wait()=>match item{
                Some(ChannelMsg::Data{data})=>{
                    let mut part=&data[..];
                    while !part.is_empty(){
                        let n=master.async_io(Interest::WRITABLE,|mut f| f.write(part)).await?;
                        ensure!(n>0,"tty closed");
                        part=&part[n..];
                    }
                }
                Some(ChannelMsg::WindowChange{col_width,row_height,..})=>{
                    let ws=size(col_width,row_height);
                    // SAFETY: the master remains open, and the kernel only reads this struct.
                    unsafe{libc::ioctl(master.get_ref().as_raw_fd(),libc::TIOCSWINSZ as _,&ws);}
                }
                None|Some(ChannelMsg::Eof|ChannelMsg::Close)=>return Ok(0),
                _=>{}
            },
            read=master.async_io(Interest::READABLE,|mut f| f.read(&mut buf))=>{
                match read{
                    Ok(0)=>break,
                    Err(e) if e.raw_os_error()==Some(libc::EIO)=>break,
                    Ok(n)=>server.data(channel.id(),buf[..n].to_vec()).await.map_err(|_|anyhow::anyhow!("channel ended"))?,
                    Err(e)=>return Err(e.into()),
                }
            }
        }
    }
    Ok(timeout(Duration::from_secs(2), child.wait())
        .await??
        .code()
        .unwrap_or(1) as u32)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dimensions_bounded() {
        let v = size(u32::MAX, 0);
        assert_eq!((v.ws_col, v.ws_row), (240, 10));
    }
}

//! One interactive terminal per process. Ticket negotiation uses a pinned TLS
//! client. No credentials, tickets or terminal bytes go into command history.
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::io::{self, IsTerminal, Read, Write};
use tokio::signal::unix::{signal, SignalKind};
use tokio_tungstenite::tungstenite::Message;

struct RawMode(libc::termios);
impl RawMode {
    fn enter() -> io::Result<Self> {
        let mut saved = std::mem::MaybeUninit::<libc::termios>::uninit();
        // SAFETY: stdin is a TTY and tcgetattr initializes the complete
        // termios value on success. Only modify a local copy.
        unsafe {
            if libc::tcgetattr(libc::STDIN_FILENO, saved.as_mut_ptr()) != 0 {
                return Err(io::Error::last_os_error());
            }
            let previous = saved.assume_init();
            let mut raw = previous;
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(previous))
        }
    }
}
impl Drop for RawMode {
    fn drop(&mut self) {
        // SAFETY: saved state is from the same descriptor in enter().
        unsafe {
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &self.0);
        }
        let _ = io::stdout().write_all(b"\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[0m\r\n");
    }
}
pub async fn run(token: &str, name: &str) -> Result<()> {
    ensure!(
        io::stdin().is_terminal() && io::stdout().is_terminal(),
        "terminal requires a TTY"
    );
    ensure!(identifier(name), "invalid computer name");
    let mut req = json!({"op":"session.open","mode":"terminal","computer":name});
    // SAFETY: TIOCGWINSZ writes winsize into caller-owned memory. A
    // headless PTY may leave its size unset, so keep defaults in that case.
    unsafe {
        let mut ws = std::mem::zeroed::<libc::winsize>();
        if libc::ioctl(libc::STDIN_FILENO, libc::TIOCGWINSZ, &mut ws) == 0
            && ws.ws_row > 0
            && ws.ws_col > 0
        {
            req["rows"] = json!(ws.ws_row.clamp(10, 100));
            req["columns"] = json!(ws.ws_col.clamp(24, 240));
        }
    }
    let value = control::client_request(token, req).await?;
    if let Some(reason) = value["error"].as_str() {
        return Err(anyhow!(
            "{reason}. Use computer hold <name> before attaching."
        ));
    }
    let mut socket = timeout(
        Duration::from_secs(8),
        control::attach(value["ticket"].as_str().context("ticket required")?),
    )
    .await??;
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    eprintln!("Attached to {name}. Press Ctrl-] to detach. Use computer release {name} --wait to save and return control.");
    let _guard = RawMode::enter()?;
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    std::thread::spawn(move || {
        let mut bytes = [0u8; 4096];
        let mut input = io::stdin().lock();
        while let Ok(n) = input.read(&mut bytes) {
            if n == 0 || tx.blocking_send(bytes[..n].to_vec()).is_err() {
                break;
            }
            if bytes[..n].contains(&29) {
                break;
            }
        }
    });
    loop {
        tokio::select! {
            _=term.recv()=>break,
            _=hup.recv()=>break,
            _=interrupt.recv()=>break,
            key=rx.recv()=>{
                let Some(mut data)=key else{break};
                let detach=data.iter().position(|b| *b==29);
                if let Some(pos)=detach{data.truncate(pos);}
                if !data.is_empty(){timeout(Duration::from_secs(5),socket.send(Message::binary(data))).await??;}
                if detach.is_some(){break;}
            },
            message=socket.next()=>{
                let Some(frame)=message else{break};
                match frame? {
                    Message::Binary(bytes)=>{
                        ensure!(bytes.len()<=65536,"invalid frame");
                        let mut out=io::stdout().lock();
                        out.write_all(&bytes)?;
                        out.flush()?;
                    }
                    Message::Close(_)=>break,
                    _=>{}
                }
            }
        }
    }
    let _ = timeout(Duration::from_secs(1), socket.close(None)).await;
    Ok(())
}

//! One-time session capabilities. A project token is only sent to HTTPS.
//! A ticket is short lived, bound to one verified route, and never put in
//! the URL. A single interactive writer may span multiple reconnects.
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashSet;
use tokio_tungstenite::tungstenite::Message;

pub const PATH: &str = "/api/compute/v1/session";
pub const PROTOCOL: &str = "ninoid.session.v1";
const TTL: u64 = 20;

pub struct Ticket {
    owner: String,
    name: String,
    mode: String,
    size: [u16; 2],
    target: Route,
    issued: Instant,
}
type Active = Arc<Mutex<HashSet<(i64, i64)>>>;
#[derive(Default)]
pub struct Tickets {
    pending: Mutex<HashMap<String, Ticket>>,
    active: Active,
}
pub struct Writer {
    ticket: Ticket,
    active: Active,
}
impl Drop for Writer {
    fn drop(&mut self) {
        let r = &self.ticket.target;
        self.active.lock().unwrap().remove(&(r.unit, r.generation));
    }
}
// Docker takes [rows, columns]. Keep each dimension bounded even for a
// malformed controller frame so a terminal cannot request unbounded buffers.
pub(crate) fn terminal_size(q: &Value) -> Option<[u16; 2]> {
    let dim = |key: &str, default: u16, lo: u16, hi: u16| match q.get(key) {
        None => Some(default),
        Some(value) => value
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .filter(|n| (lo..=hi).contains(n)),
    };
    Some([dim("rows", 28, 10, 100)?, dim("columns", 100, 24, 240)?])
}
impl Tickets {
    pub fn valid_mode(q: &Value) -> bool {
        match q["mode"].as_str() {
            Some("desktop" | "ssh") => q.get("rows").is_none() && q.get("columns").is_none(),
            Some("terminal") => terminal_size(q).is_some(),
            _ => false,
        }
    }
    pub async fn issue(&self, db: &Client, hash: &str, q: &Value) -> Result<Value> {
        let name = q["computer"].as_str().context("computer")?;
        let mode = q["mode"].as_str().context("mode")?;
        let until = Instant::now() + Duration::from_secs(4);
        loop {
            if let Some(route) = target(db, hash, "computer", name).await? {
                let ticket = random_token();
                let mut map = self.pending.lock().unwrap();
                map.retain(|_, v| v.issued.elapsed() < Duration::from_secs(TTL));
                if map.len() >= 256 {
                    return Ok(json!({"error":"overloaded","retryAfterMs":1000}));
                }
                let receipt = json!({"ticket":ticket,"path":PATH,"protocol":PROTOCOL,"mode":mode,"generation":route.generation,
                    "expiresIn":TTL,"computer":name});
                map.insert(
                    digest(&ticket),
                    Ticket {
                        owner: hash.into(),
                        name: name.into(),
                        mode: mode.into(),
                        size: terminal_size(q).context("invalid terminal size")?,
                        target: route,
                        issued: Instant::now(),
                    },
                );
                return Ok(receipt);
            }
            if Instant::now() >= until {
                return Ok(json!({"error":"not_ready","retryAfterMs":500}));
            }
            sleep(Duration::from_millis(75)).await;
        }
    }
    pub fn take(&self, protocols: &str) -> Option<Writer> {
        let mut protocols = protocols.split(',').map(str::trim);
        if protocols.next() != Some(PROTOCOL) {
            return None;
        }
        let token = protocols.next()?.strip_prefix("ticket.")?;
        if protocols.next().is_some() || token.len() != 64 {
            return None;
        }
        let ticket = self.pending.lock().unwrap().remove(&digest(token))?;
        if ticket.issued.elapsed() >= Duration::from_secs(TTL)
            || !self
                .active
                .lock()
                .unwrap()
                .insert((ticket.target.unit, ticket.target.generation))
        {
            return None;
        }
        Some(Writer {
            ticket,
            active: self.active.clone(),
        })
    }
}
// A PTY and RFB carry byte streams. A browser can emit one message per
// key, or one per pointer event. Batch only adjacent stream data so those
// messages cannot exhaust a node mailbox while holding just a few bytes.
// Bound work by both time and frame count, even on an always-readable socket.
const INPUT_LIMIT: usize = 65536;
async fn read_input<S>(first: Message, socket: &mut S) -> Result<(Vec<u8>, bool)>
where
    S: futures_util::Stream<
            Item = std::result::Result<Message, tokio_tungstenite::tungstenite::Error>,
        > + Unpin,
{
    let end = tokio::time::Instant::now() + Duration::from_millis(2);
    ensure!(first.len() <= INPUT_LIMIT, "input frame too large");
    let mut data = first.into_data().to_vec();
    for _ in 1..256 {
        if data.len() >= 16384 || tokio::time::Instant::now() >= end {
            break;
        }
        match tokio::time::timeout_at(end, socket.next()).await {
            Err(_) => break,
            Ok(None) => return Ok((data, true)),
            Ok(Some(frame)) => {
                let m = frame?;
                if m.is_close() {
                    return Ok((data, true));
                }
                if m.is_ping() || m.is_pong() {
                    continue;
                }
                ensure!(m.len() <= INPUT_LIMIT, "input frame too large");
                data.extend_from_slice(&m.into_data());
            }
        }
    }
    Ok((data, false))
}
impl Writer {
    async fn revalidate(&self, db: &Client) -> Result<()> {
        let t = &self.ticket;
        let route = timeout(
            Duration::from_secs(1),
            target(db, &t.owner, "computer", &t.name),
        )
        .await??;
        ensure!(route.as_ref() == Some(&t.target), "input lease expired");
        Ok(())
    }
    pub async fn pipe(&self, db: &Client, hub: &Hub, mut ws: control::Peer) -> Result<()> {
        self.revalidate(db).await?;
        let [rows, columns] = self.ticket.size;
        let mut channel = hub.open(
            &self.ticket.target,
            &self.ticket.mode,
            json!({"rows":rows,"columns":columns}),
        )?;
        let first = timeout(Duration::from_secs(6), channel.incoming.recv())
            .await?
            .context("link missing")?;
        ensure!(first["type"] == "open", "unable to open channel");
        let mut renewed = Instant::now();
        let mut tick = tokio::time::interval(Duration::from_millis(600));
        let mut last = Instant::now();
        loop {
            tokio::select! {
                _=tick.tick()=>{
                    if last.elapsed()>Duration::from_secs(1800){break;}
                    self.revalidate(db).await?;
                    renewed=Instant::now();
                }
                client=ws.next()=>{
                    let Some(value)=client else {break};
                    let m=value?;
                    if m.is_close(){break;}
                    if m.is_ping()||m.is_pong(){continue;}
                    let (data,closed)=read_input(m,&mut ws).await?;
                    if renewed.elapsed()>Duration::from_millis(100){
                        self.revalidate(db).await?;
                        renewed=Instant::now();
                    }
                    last=Instant::now();
                    for bytes in data.chunks(INPUT_LIMIT) {
                        let msg=json!({"op":"link","type":"bytes","id":channel.id,"data":B64.encode(bytes)});
                        timeout(Duration::from_secs(2),channel.registration.tx.send(msg)).await??;
                    }
                    if closed {break}
                }
                data=channel.incoming.recv()=>{
                    let Some(packet)=data else{break};
                    if packet["type"]!="bytes"{break;}
                    let bytes=B64.decode(packet["data"].as_str().context("decode")?)?;
                    ensure!(bytes.len()<=65536,"output frame too large");
                    timeout(Duration::from_secs(2),ws.send(Message::binary(bytes))).await??;
                }
            }
        }
        let _ = ws.close(None).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // The two-millisecond batch budget must not depend on OS scheduling.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn bounded_stream_batch_preserves_order_and_close() {
        use futures_util::stream;
        let started = tokio::time::Instant::now();
        let (bytes, closed) = read_input(Message::text("slow"), &mut stream::pending())
            .await
            .unwrap();
        assert_eq!(bytes, b"slow");
        assert!(!closed);
        assert_eq!(started.elapsed(), Duration::from_millis(2));

        let mut tail = stream::iter([
            Ok(Message::Ping(vec![b'p'].into())),
            Ok(Message::binary([0, 128, 255].to_vec())),
            Ok(Message::text("a")),
            Ok(Message::Close(None)),
            Ok(Message::text("late")),
        ]);
        let (bytes, closed) = read_input(Message::text("b"), &mut tail).await.unwrap();
        assert!(closed);
        assert_eq!(bytes, [b'b', 0, 128, 255, b'a']);
        let mut full = stream::iter([Ok(Message::binary(vec![8; INPUT_LIMIT]))]);
        let (bytes, closed) = read_input(Message::text("a"), &mut full).await.unwrap();
        assert!(!closed);
        assert_eq!(bytes.chunks(INPUT_LIMIT).count(), 2);
        assert_eq!(bytes.len(), INPUT_LIMIT + 1);
        assert_eq!(bytes[0], b'a');
        let mut bad = stream::iter([Ok(Message::binary(vec![0; INPUT_LIMIT + 1]))]);
        assert!(read_input(Message::text("ok"), &mut bad).await.is_err());
    }
    fn issue(tickets: &Tickets, age: u64) -> String {
        let key = random_token();
        tickets.pending.lock().unwrap().insert(
            digest(&key),
            Ticket {
                issued: Instant::now() - Duration::from_secs(age),
                name: "pc".into(),
                owner: "scope".into(),
                mode: "terminal".into(),
                size: [28, 100],
                target: Route {
                    node: "one".into(),
                    unit: 1,
                    generation: 3,
                    version: 0,
                    revision: 5,
                    epoch: 7,
                },
            },
        );
        format!("{PROTOCOL}, ticket.{key}")
    }
    #[test]
    fn bounded_pty() {
        assert_eq!(
            terminal_size(&json!({"rows":22,"columns":40})),
            Some([22, 40])
        );
        assert_eq!(terminal_size(&json!({})), Some([28, 100]));
        for bad in [
            json!({"columns":0}),
            json!({"rows":1000}),
            json!({"columns":-1}),
            json!({"rows":"two"}),
        ] {
            assert_eq!(terminal_size(&bad), None);
        }
        assert!(!Tickets::valid_mode(
            &json!({"mode":"desktop","columns":60})
        ));
    }
    #[test]
    fn only_one_writer_and_each_ticket_once() {
        let tickets = Tickets::default();
        let expired = issue(&tickets, 21);
        assert!(tickets.take(&expired).is_none());
        let key = issue(&tickets, 0);
        let active = tickets.take(&key).unwrap();
        let other = issue(&tickets, 0);
        assert!(tickets.take(&other).is_none());
        drop(active);
        assert!(tickets.take(&key).is_none());
        assert!(tickets.take(&other).is_none());
        assert!(tickets.take(&issue(&tickets, 0)).is_some());
    }
}

//! Node-side multiplexer. Only a current, locally reconciled allocation may
//! receive an open request. Every stream ends with its node session.
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use engine::{bridge::Mode, Node, Work};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use tokio_tungstenite::tungstenite::Message;

type Tx = mpsc::Sender<Value>;
type Beat = (Value, oneshot::Sender<Value>);
pub struct Link {
    pub(super) wake: Arc<tokio::sync::Notify>,
    beats: mpsc::Sender<Beat>,
    driver: JoinHandle<Result<()>>,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.driver.abort();
    }
}
impl Link {
    pub fn new(node: Arc<Node>, socket: control::Socket, epoch: i64) -> Self {
        let wake = Arc::new(tokio::sync::Notify::new());
        let (beats, rx) = mpsc::channel(1);
        Self {
            beats,
            driver: tokio::spawn(run(node, socket, rx, epoch, wake.clone())),
            wake,
        }
    }
    pub async fn exchange(&self, q: Value) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.beats
            .send((q, tx))
            .await
            .map_err(|_| anyhow!("session closed"))?;
        rx.await.context("session closed")
    }
}
struct Pump {
    id: i64,
    generation: i64,
    mode: Mode,
    tx: Tx,
    task: JoinHandle<Result<()>>,
}
impl Drop for Pump {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Pump {
    fn valid(&self, index: &HashMap<i64, Work>) -> bool {
        !self.task.is_finished()
            && index
                .get(&self.id)
                .is_some_and(|w| w.gen == self.generation && self.mode.permitted(w))
    }
}
async fn run(
    node: Arc<Node>,
    mut socket: control::Socket,
    mut beats: mpsc::Receiver<Beat>,
    epoch: i64,
    wake: Arc<tokio::sync::Notify>,
) -> Result<()> {
    let (out, mut responses) = mpsc::channel::<Value>(48);
    let mut waiting: Option<oneshot::Sender<Value>> = None;
    let mut index = HashMap::<i64, Work>::new();
    let mut web = HashMap::<i64, Pump>::new();
    let mut streams = HashMap::<u64, Pump>::new();
    loop {
        tokio::select! {
            // Fairly service both directions, even when a burst keeps the
            // receive socket readable. Heartbeats use their own mailbox.
            Some((request,ack))=beats.recv(),if waiting.is_none()=>{
                waiting=Some(ack);
                socket.send(Message::text(request.to_string())).await?;
            }
            incoming=socket.next()=>{
                let m=incoming.context("disconnected")??;
                if m.is_ping() || m.is_pong(){continue;}
                ensure!(m.len()<=MAX_FRAME,"frame too large");
                let q:Value=serde_json::from_slice(&m.into_data())?;
                if q["op"]=="wake"{
                    if q["epoch"]==epoch{wake.notify_one();}
                    continue;
                }
                if q["op"]!="link" {
                    if let Some(v)=q["items"].as_array(){
                        index.clear();
                        for item in v {
                            if item["interactive"]!=true && item["service"]["kind"]!="app"{continue;}
                            let w:Work=serde_json::from_value(item.clone())?;
                            if w.cid.is_some() && w.state=="ready"{index.insert(w.id,w);}
                        }
                        web.retain(|_,p|p.valid(&index));streams.retain(|_,p|p.valid(&index));
                    }
                    if let Some(sink)=waiting.take(){let _=sink.send(q);}
                    else {return Err(anyhow!("unsolicited node control reply"))}
                    continue;
                }
                let id=q["id"].as_u64().context("missing stream")?;
                let close=json!({"op":"link","id":id,"type":"close"});
                let mode=match q["type"].as_str(){
                    Some("web")=>Mode::Web,Some("terminal")=>Mode::Terminal,Some("desktop")=>Mode::Desktop,Some("ssh")=>Mode::Ssh,
                    Some("close")=>{streams.remove(&id);continue;}
                    Some("bytes")=>{
                        if !streams.get(&id).is_some_and(|s|s.tx.try_send(q).is_ok()) {
                            streams.remove(&id);out.try_send(close).map_err(|_|anyhow!("overload"))?;
                        }
                        continue;
                    }
                    _=>bail_unexpected()?,
                };
                let unit=q["unit"].as_i64().context("unit")?;
                let Some(w)=index.get(&unit).filter(|w|mode.permitted(w)&&q["generation"]==w.gen
                    && q["version"]==w.service.as_ref().map_or(0,|s|s.version))
                else{out.try_send(close).map_err(|_|anyhow!("overload"))?;continue;};
                let size=if mode==Mode::Terminal{
                    let Some(size)=gateway::sessions::terminal_size(&q["request"])else{
                        out.try_send(close).map_err(|_|anyhow!("overload"))?;continue
                    };
                    size
                }else{[28,100]};
                let launch=||{
                    let (tx,rx)=mpsc::channel(24);
                    let task=tokio::spawn(bridge(node.clone(),w.clone(),mode,id,out.clone(),rx,size));
                    Pump{id:w.id,generation:w.gen,mode,tx,task}
                };
                if mode==Mode::Web{
                    if web.get(&unit).is_some_and(|p|p.task.is_finished()){web.remove(&unit);}
                    if web.entry(unit).or_insert_with(launch).tx.try_send(q).is_err(){
                        let busy=json!({"op":"link","type":"busy","id":id,"unit":unit,"generation":w.gen});
                        // Do not reset the node lease for one rejected stream.
                        // If the wire itself failed the controller reports an
                        // uncertain outcome; it never retries blindly.
                        let _=out.try_send(busy);
                    }
                }else if streams.len()<16&&!streams.values().any(|p|p.id==unit&&p.mode==mode){
                    streams.insert(id,launch());
                }else{
                    out.try_send(close).map_err(|_|anyhow!("overload"))?;
                }
            }
            Some(packet)=responses.recv()=>{
                socket.send(Message::text(packet.to_string())).await?;
            }
        }
    }
}
fn bail_unexpected() -> Result<Mode> {
    Err(anyhow!("invalid bridge kind"))
}
async fn bridge(
    node: Arc<Node>,
    w: Work,
    mode: Mode,
    id: u64,
    out: Tx,
    rx: mpsc::Receiver<Value>,
    size: [u16; 2],
) -> Result<()> {
    let result = async {
        let stream = timeout(Duration::from_secs(6), node.bridge(&w, mode, size)).await??;
        let (read, write) = tokio::io::split(stream);
        if mode == Mode::Web {
            tokio::select! {r=web_send(write,rx)=>r,r=web_recv(read,&out,w.id,w.gen)=>r}
        } else {
            out.send(json!({"op":"link","type":"open","id":id})).await?;
            tokio::select! {r=send_bytes(write,rx)=>r,r=receive_bytes(read,id,&out)=>r}
        }
    }
    .await;
    let _ = out.send(json!({"op":"link","type":"close","id":id})).await;
    if result.is_err() {
        eprintln!("workload bridge ended: {mode:?}");
    }
    result
}
async fn web_send(
    mut write: impl AsyncWriteExt + Unpin,
    mut rx: mpsc::Receiver<Value>,
) -> Result<()> {
    while let Some(q) = rx.recv().await {
        let mut line = serde_json::to_vec(&json!({"id":q["id"],"request":q["request"]}))?;
        ensure!(line.len() <= 180000, "large message");
        line.push(b'\n');
        write.write_all(&line).await?;
    }
    Ok(())
}
async fn web_recv(
    read: impl AsyncReadExt + Unpin,
    out: &Tx,
    unit: i64,
    generation: i64,
) -> Result<()> {
    let mut read = BufReader::new(read);
    loop {
        let mut line = Vec::new();
        (&mut read)
            .take(800001)
            .read_until(b'\n', &mut line)
            .await?;
        ensure!(line.last() == Some(&b'\n'), "stream closed");
        let r: Value = serde_json::from_slice(&line)?;
        // Only this relay can supply replies. The controller checks the unit
        // and generation as well as the correlation ID before forwarding.
        out.send(json!({"op":"link","type":"reply","unit":unit,"generation":generation,"id":r["id"],"response":r["response"]})).await?;
    }
}
async fn send_bytes(
    mut write: impl AsyncWriteExt + Unpin,
    mut rx: mpsc::Receiver<Value>,
) -> Result<()> {
    while let Some(msg) = rx.recv().await {
        let data = B64.decode(msg["data"].as_str().context("data")?)?;
        ensure!(data.len() <= 65536, "oversize");
        write.write_all(&data).await?;
    }
    Ok(())
}
async fn receive_bytes(mut read: impl AsyncReadExt + Unpin, id: u64, out: &Tx) -> Result<()> {
    let mut data = [0u8; 32768];
    loop {
        let n = read.read(&mut data).await?;
        if n == 0 {
            break;
        }
        out.send(json!({"op":"link","type":"bytes","id":id,"data":B64.encode(&data[..n])}))
            .await?;
    }
    Ok(())
}

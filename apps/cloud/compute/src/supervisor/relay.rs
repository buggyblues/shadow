//! Optional local process failover. Terminate no TLS here. Two stable
//! loopback listeners keep their own limits, deadlines and transport roles.
use super::*;
use std::io::{BufRead, BufReader, Read};
use std::process::ChildStdout;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};

#[derive(Clone, Copy, Default, Debug, PartialEq)]
struct Route {
    term: i64,
    clients: u16,
    nodes: u16,
}
impl Route {
    fn read(line: &str) -> Option<Self> {
        let (term, clients, nodes): (i64, u16, u16) = serde_json::from_str(line).ok()?;
        (term > 0 && clients > 0 && nodes > 0 && clients != nodes).then_some(Self {
            term,
            clients,
            nodes,
        })
    }
    fn advance(&mut self, next: Self) -> bool {
        if next.term <= self.term {
            return false;
        }
        *self = next;
        true
    }
}

#[derive(Clone)]
pub(super) struct Routes(watch::Sender<Route>);

impl Routes {
    pub(super) async fn start() -> Result<Self> {
        ensure!(
            !control::shared_fixture(),
            "standby requires distinct node and client listeners"
        );
        let client = TcpListener::bind(("127.0.0.1", read("port")?.parse::<u16>()?)).await?;
        let node = TcpListener::bind(("127.0.0.1", 0)).await?;
        for (path, listener) in [("address", &client), ("node.address", &node)] {
            let tmp = format!("{path}.tmp");
            fs::write(&tmp, listener.local_addr()?.to_string())?;
            fs::rename(tmp, path)?;
        }
        let (tx, rx) = watch::channel(Route::default());
        tokio::spawn(accept(client, rx.clone(), false));
        tokio::spawn(accept(node, rx, true));
        Ok(Self(tx))
    }
    pub(super) fn candidate(&self, pipe: ChildStdout) -> Result<()> {
        // Only the supervised controller inherits this private pipe.
        let tx = self.0.clone();
        std::thread::Builder::new()
            .name("listen-ready".into())
            .spawn(move || {
                let mut line = String::new();
                if BufReader::new(pipe.take(128)).read_line(&mut line).is_err() {
                    return;
                }
                if let Some(next) = Route::read(&line) {
                    if tx.send_if_modified(|route| route.advance(next)) {
                        eprintln!("routing controller term={}", next.term);
                    }
                }
            })?;
        Ok(())
    }
}

async fn accept(listener: TcpListener, rx: watch::Receiver<Route>, node: bool) {
    let slots = Arc::new(Semaphore::new(if node {
        metrics::NODE_CONNECTIONS
    } else {
        metrics::CLIENT_CONNECTIONS
    }));
    loop {
        let Ok((mut client, _)) = listener.accept().await else {
            sleep(Duration::from_millis(100)).await;
            continue;
        };
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let mut current = rx.clone();
        let route = *current.borrow_and_update();
        if route.term <= 0 {
            continue;
        }
        let port = if node { route.nodes } else { route.clients };
        tokio::spawn(async move {
            let _keep = permit;
            let bridge = async {
                client.set_nodelay(true)?;
                let mut upstream = timeout(
                    Duration::from_millis(750),
                    TcpStream::connect(("127.0.0.1", port)),
                )
                .await??;
                upstream.set_nodelay(true)?;
                tokio::io::copy_bidirectional(&mut client, &mut upstream).await?;
                Ok::<(), anyhow::Error>(())
            };
            // Do not replay bytes or transfer a session to another controller.
            tokio::select! {
                biased;
                _=current.changed()=>{},
                _=bridge=>{}
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_new_fully_bound_terms_can_publish() {
        for bad in ["[0,10,20]", "[1,0,20]", "[5,11,11]", "[1,4,65536]", "bad"] {
            assert!(Route::read(bad).is_none());
        }
        let mut active = Route::default();
        let current = Route::read("[7,111,222]").unwrap();
        assert!(active.advance(current));
        assert!(!active.advance(Route::read("[7,333,444]").unwrap()));
        assert!(!active.advance(Route::read("[6,555,666]").unwrap()));
        assert_eq!(active, current);
    }
}

use super::*;
use std::process::{Child, Command, Stdio};
use tokio::task::JoinSet;

fn start(mode: &str) -> Result<Child> {
    let log = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(format!("{mode}.log"))?;
    let c = Command::new(env::current_exe()?)
        .arg(mode)
        .stderr(Stdio::from(log))
        .spawn()?;
    fs::write(format!("{mode}.pid"), c.id().to_string())?;
    Ok(c)
}
fn kill(c: &mut Child) -> Result<()> {
    c.kill()?;
    c.wait()?;
    Ok(())
}
fn stats(pid: u32) -> (u64, u64, u64) {
    let f = read(&format!("/proc/{pid}/stat"));
    let parts: Vec<_> = f.split_whitespace().collect();
    let status = read(&format!("/proc/{pid}/status"));
    let val = |k: &str| -> u64 {
        status
            .lines()
            .find(|l| l.starts_with(k))
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap()
    };
    (
        parts[13].parse::<u64>().unwrap() + parts[14].parse::<u64>().unwrap(),
        val("VmRSS:"),
        val("VmHWM:"),
    )
}
async fn wait(db: &Client, condition: &str) -> Result<u128> {
    let now = Instant::now();
    loop {
        if db
            .query_one(&format!("select {condition}"), &[])
            .await?
            .get::<_, bool>(0)
        {
            return Ok(now.elapsed().as_millis());
        }
        if now.elapsed() > Duration::from_secs(18) {
            return Err(format!("timed out: {condition}").into());
        }
        sleep(Duration::from_millis(20)).await;
    }
}
fn req(t: i32, p: i32, k: i32, op: &str) -> Value {
    json!({"t":t,"p":p,"k":k,"op":op,"token":read(&format!("{t}-{p}.token")),"cpu":100,"mem":48})
}
async fn auth(db: &Client) -> Result<()> {
    let mut s = connect().await?;
    assert_eq!(
        call(&mut s, json!({"op":"register","token":"invalid"})).await?,
        "denied"
    );
    let mut r = req(1, 1, 99, "create");
    r["t"] = json!(2);
    assert_eq!(call(&mut s, r).await?, "denied");
    let mut r = req(1, 1, 99, "drop");
    r["p"] = json!(2);
    assert_eq!(call(&mut s, r).await?, "denied");
    let r = req(1, 1, 99, "get");
    assert_eq!(call(&mut s, r.clone()).await?, "missing");
    db.execute(
        "update grants set enabled=false where tenant=1 and project=1",
        &[],
    )
    .await?;
    assert_eq!(call(&mut s, r).await?, "denied");
    db.execute(
        "update grants set enabled=true where tenant=1 and project=1",
        &[],
    )
    .await?;
    Ok(())
}
async fn stress(n: usize, db: &Client, services: [u32; 3]) -> Result<()> {
    let initial = services.map(stats);
    let before = Instant::now();
    let mut joins = JoinSet::new();
    for i in 0..n {
        let r = req(
            1 + (i % 2) as i32,
            1 + ((i / 2) % 2) as i32,
            i as i32,
            "create",
        );
        joins.spawn(async move {
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>((connect().await?, r))
        });
    }
    let mut sockets = vec![];
    while let Some(res) = joins.join_next().await {
        sockets.push(res??);
    }
    let setup = before.elapsed().as_millis();
    let start = Instant::now();
    let mut jobs = JoinSet::new();
    for (mut s, r) in sockets {
        jobs.spawn(async move {
            let mut results = Vec::new();
            for j in 0..8 {
                let mut q = r.clone();
                q["k"] = json!(num(&r["k"])? + 1000 * j);
                let now = Instant::now();
                let reply = call(&mut s, q).await?;
                results.push((now.elapsed().as_micros(), reply));
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>((s, results))
        });
    }
    let mut live = vec![];
    let mut accepted = 0;
    let mut lat = vec![];
    while let Some(res) = jobs.join_next().await {
        let (s, results) = res??;
        live.push(s);
        for (us, v) in results {
            match v.as_str() {
                Some("accepted") => accepted += 1,
                Some("quota" | "full") => {}
                _ => return Err(format!("unexpected response {v}").into()),
            }
            lat.push(us);
        }
    }
    let elapsed = start.elapsed().as_secs_f64();
    assert_eq!(accepted, 4);
    lat.sort_unstable();
    let resources = services.map(stats);
    let used: Vec<_> = resources
        .iter()
        .zip(initial)
        .map(|(r, i)| json!({"cpuTicks":r.0-i.0,"rssKiB":r.1,"peakKiB":r.2}))
        .collect();
    drop(live);
    wait(
        db,
        "count(*)=4 and bool_and(state='ready') and count(distinct cid)=4 from work",
    )
    .await?;
    let ready = start.elapsed().as_millis();
    println!(
        "{}",
        json!({"clients":n,"requests":lat.len(),"accepted":accepted,"setupMs":setup,"decisionMs":(elapsed*1000.)as u64,"rps":(lat.len() as f64/elapsed) as u64,"p95us":lat[(lat.len()*95).div_ceil(100)-1],"p99us":lat[(lat.len()*99).div_ceil(100)-1],"allReadyMs":ready,"usage":used})
    );
    Ok(())
}
async fn check(db: &Client) -> Result<()> {
    let mut s = connect().await?;
    let rows = db.query("select tenant,project,key from work", &[]).await?;
    for row in &rows {
        let mut q = req(row.get(0), row.get(1), row.get(2), "create");
        let mut attack = q.clone();
        attack["token"] = json!(read(&format!("{}-1.token", 3 - row.get::<_, i32>(0))));
        for op in ["get", "drop"] {
            attack["op"] = json!(op);
            assert_eq!(call(&mut s, attack.clone()).await?, "denied");
        }
        assert_eq!(call(&mut s, q.clone()).await?, "ready");
        q["mem"] = json!(50);
        assert_eq!(call(&mut s, q.clone()).await?, "conflict");
        q["token"] = json!(read(&format!("{}-1.token", 3 - row.get::<_, i32>(0))));
        assert_eq!(call(&mut s, q).await?, "denied");
    }
    assert_eq!(
        db.query_one(
            "select count(*) from (select tenant from work group by tenant having count(*)=2) x",
            &[]
        )
        .await?
        .get::<_, i64>(0),
        2
    );
    Ok(())
}
async fn recovery(db: &Client, c: &mut Child, n: &mut Child, s: &mut Child) -> Result<()> {
    let mut client = connect().await?;
    // Force an outage after concurrent writes to the TLS streams, while the
    // service is processing replays of previously committed operations.
    let mut clients = JoinSet::new();
    for _ in 0..128 {
        clients.spawn(connect());
    }
    let mut sockets = Vec::new();
    while let Some(x) = clients.join_next().await {
        sockets.push(x??);
    }
    let mut workers = JoinSet::new();
    let rows = db
        .query("select tenant,project,key from work order by id", &[])
        .await?;
    let gate = Arc::new(tokio::sync::Barrier::new(129));
    for (i, mut socket) in sockets.into_iter().enumerate() {
        let row = &rows[i % 4];
        let q = req(row.get(0), row.get(1), row.get(2), "create");
        let gate = gate.clone();
        workers.spawn(async move {
            socket.send(msg(q.clone())).await?;
            gate.wait().await;
            let frame = socket.next().await.ok_or("closed")??;
            let mut reply: Value = serde_json::from_str(frame.to_text()?)?;
            let mut misses = 0;
            let mut done = 0;
            while done < 8 {
                match reply.as_str() {
                    Some("ready") => done += 1,
                    Some("unavailable") => {
                        misses += 1;
                        sleep(Duration::from_millis(20)).await;
                    }
                    _ => return Err("wrong replay".into()),
                }
                if done == 8 {
                    break;
                }
                if misses > 100 {
                    return Err("retry limit".into());
                }
                reply = call(&mut socket, q.clone()).await?;
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(misses)
        });
    }
    gate.wait().await;
    let at = Instant::now();
    kill(s)?;
    assert_eq!(
        call(&mut client, req(1, 1, 9999, "create")).await?,
        "unavailable"
    );
    sleep(Duration::from_millis(50)).await;
    *s = start("scheduler")?;
    let mut misses = 0;
    while let Some(x) = workers.join_next().await {
        misses += x??;
    }
    let sched = at.elapsed().as_millis();
    assert!(misses > 0);
    let verify = "count(*)=4 and bool_and(verified=(select epoch from machine)) from work";
    kill(n)?;
    let lost = wait(db, "clock_timestamp()-beat>interval '1500 ms' from machine").await?;
    assert_eq!(
        call(&mut client, req(1, 1, 9999, "create")).await?,
        "offline"
    );
    let epoch: i64 = db.query_one("select epoch from machine", &[]).await?.get(0);
    let at = Instant::now();
    *n = start("node")?;
    wait(
        db,
        &format!("epoch>{epoch} and beat is not null from machine"),
    )
    .await?;
    wait(db, verify).await?;
    let rejoin = at.elapsed().as_millis();
    assert!(!db
        .query_one("select report($1,1,'deleted','')", &[&epoch])
        .await?
        .get::<_, bool>(0));
    let epoch: i64 = db.query_one("select epoch from machine", &[]).await?.get(0);
    let at = Instant::now();
    kill(c)?;
    *c = start("controller")?;
    wait(
        db,
        &format!("epoch>{epoch} and beat is not null from machine"),
    )
    .await?;
    wait(db, verify).await?;
    let control = at.elapsed().as_millis();
    check(db).await?;
    println!(
        "{}",
        json!({"replayRecoveryMs":sched,"retryResponses":misses,"offlineMs":lost,"nodeReverifyMs":rejoin,"controllerReverifyMs":control})
    );
    Ok(())
}
pub async fn run() -> Result<()> {
    assert_eq!(env::args().nth(1).as_deref(), Some("bench"));
    let db = database().await?;
    let mut scheduler = start("scheduler")?;
    let mut controller = start("controller")?;
    for _ in 0..100 {
        if fs::metadata("address").is_ok() {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    let mut node = start("node")?;
    wait(&db, "beat is not null from machine").await?;
    auth(&db).await?;
    let n = env::var("CLIENTS").unwrap_or("128".into()).parse()?;
    assert!((4..=320).contains(&n));
    stress(n, &db, [controller.id(), scheduler.id(), node.id()]).await?;
    check(&db).await?;
    recovery(&db, &mut controller, &mut node, &mut scheduler).await?;
    let mut s = connect().await?;
    for r in db.query("select tenant,project,key from work", &[]).await? {
        assert_eq!(
            call(&mut s, req(r.get(0), r.get(1), r.get(2), "drop")).await?,
            "deleting"
        );
    }
    wait(&db, "count(*)=4 and bool_and(state='deleted') from work").await?;
    wait(&db, "count(*)=4 and count(stopped)=4 from meter").await?;
    println!("{}", json!({"deleted":4,"meterClosed":4,"verified":true}));
    for mut child in [node, controller, scheduler] {
        kill(&mut child)?;
    }
    Ok(())
}

// Lab-only supervisor. Keep the database and credentials scoped to run.sh.
pub async fn serve(smoke: bool) -> Result<()> {
    let db = database().await?;
    let mut controller = start("controller")?;
    let mut scheduler = start("scheduler")?;
    for _ in 0..100 {
        if fs::metadata("address").is_ok() && fs::metadata("scheduler.sock").is_ok() {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    let mut node = start("node")?;
    wait(&db, "beat is not null from machine").await?;
    let mut client = connect().await?;
    if call(&mut client, req(1, 1, 0, "get")).await? != "missing" {
        return Err("service probe".into());
    }
    eprintln!(
        "ready: wss://localhost:{}/lab (private directory {})",
        read("address").split_once(':').ok_or("port")?.1,
        env::current_dir()?.display()
    );
    let epoch: i64 = db.query_one("select epoch from machine", &[]).await?.get(0);
    if smoke {
        node.kill()?;
    }
    let mut retries = 0;
    let since = Instant::now();
    loop {
        sleep(Duration::from_millis(250)).await;
        for (mode, child) in [
            ("controller", &mut controller),
            ("scheduler", &mut scheduler),
            ("node", &mut node),
        ] {
            if child.try_wait()?.is_some() {
                retries += 1;
                if retries > 8 {
                    return Err("service restart budget exhausted".into());
                }
                *child = start(mode)?;
            }
        }
        if smoke && retries > 0 {
            wait(
                &db,
                &format!("epoch>{epoch} and beat is not null from machine"),
            )
            .await?;
            println!("supervisor: node registered again");
            for mut child in [node, controller, scheduler] {
                kill(&mut child)?;
            }
            return Ok(());
        }
        if smoke && since.elapsed() > Duration::from_secs(10) {
            return Err("supervisor timeout".into());
        }
    }
}

//! Bounded load generator for a disposable native cluster. Compiled only
//! in the lab client. The supervised controller and guest are native builds.
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use std::path::{Path, PathBuf};

const BOT: &str = r#"import sys,json
for line in sys.stdin:
    event=json.loads(line)
    if event['type']=='hello':
        print(json.dumps(dict(type='ready',protocol=1)),flush=True)
        continue
    n=event['state'].get('n',0)+1
    print(json.dumps(dict(id=event['id'],reply=str(n)+' '+event['text'],state=dict(n=n))),flush=True)
"#;
const APP: &str = r#"from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
class Server(ThreadingHTTPServer):
    request_queue_size=64
class Echo(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass
    def do_GET(self):
        body=self.path.encode()+b' '+b'x'*1024
        self.send_response(200)
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
Server(('127.0.0.1',int(os.environ['PORT'])),Echo).serve_forever()
"#;

struct Scope {
    name: String,
    driver: engine::Node,
    groups: BTreeMap<String, PathBuf>,
    processes: BTreeMap<String, u32>,
}
fn matches_body(v: &Value, path: &str) -> bool {
    v["version"] == 1
        && v["status"] == 200
        && v["data"] == B64.encode(format!("{path} {}", "x".repeat(1024)))
}
fn stats(dir: &Path) -> Result<Value> {
    let read = |f: &str| fs::read_to_string(dir.join(f));
    let val = |f: &str| -> Result<u64> { Ok(read(f)?.trim().parse()?) };
    let cpu = read("cpu.stat")?;
    let field = |name: &str| -> Result<u64> {
        Ok(cpu
            .lines()
            .find_map(|l| l.strip_prefix(name))
            .context("missing cpu.stat")?
            .parse()?)
    };
    Ok(
        json!({"cpuUs":field("usage_usec ")?,"throttledUs":field("throttled_usec ")?,
        "bytes":val("memory.current")?,"peakBytes":val("memory.peak")?,"pids":val("pids.current")?}),
    )
}
fn proc_stat(pid: u32) -> Result<Value> {
    let prefix = format!("/proc/{pid}");
    let s = fs::read_to_string(format!("{prefix}/status"))?;
    let mem = |name: &str| -> Result<u64> {
        Ok(s.lines()
            .find_map(|l| l.strip_prefix(name))
            .and_then(|t| t.split_whitespace().next())
            .context("missing proc")?
            .parse()?)
    };
    let cpu = fs::read_to_string(format!("{prefix}/stat"))?;
    let mut f = cpu
        .rsplit_once(") ")
        .context("process")?
        .1
        .split_whitespace()
        .skip(11);
    let ticks =
        f.next().context("user")?.parse::<u64>()? + f.next().context("system")?.parse::<u64>()?;
    Ok(json!({"rssKiB":mem("VmRSS:")?,"hwmKiB":mem("VmHWM:")?,"cpuTicks":ticks}))
}
fn check_memory() -> Result<()> {
    let avail = fs::read_to_string("/proc/meminfo")?
        .lines()
        .find_map(|l| {
            l.strip_prefix("MemAvailable:")?
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
        })
        .context("memory")?;
    ensure!(avail >= 700 * 1024, "insufficient memory headroom");
    Ok(())
}
impl Scope {
    async fn init(&mut self) -> Result<()> {
        let machine = json!({"op":"computer.create","computer":self.name,"runtime":"runc","mem":256,"cpu":500});
        call("demo", machine).await?;
        for (kind, source) in [("app", APP), ("bot", BOT)] {
            let ack=call("demo",json!({"op":format!("{kind}.deploy"),"name":self.name,
                "runtime":"runc","cpu":500,"mem":192,"entry":"main.py","files":{"main.py":source},"key":"first","version":0})).await?;
            ensure!(ack["version"] == 1, "expected fresh service");
        }
        for k in ["bot", "app"] {
            until(
                "demo",
                json!({"op":format!("{k}.get"),"name":self.name}),
                |r| r["ready"] == true,
            )
            .await?;
        }
        wait_ready("demo", &self.name).await?;
        tool(
            "demo",
            &self.name,
            "file.put",
            json!({"name":"story.txt","text":"scene\n".repeat(10922)}),
        )
        .await?;
        let w = call(
            "demo",
            json!({"op":"app.request","name":self.name,"path":"/warm"}),
        )
        .await?;
        ensure!(matches_body(&w, "/warm"), "warm-up");
        let fleet = admin(json!({"op":"fleet.list","tenant":"local","project":"demo"})).await?;
        for c in fleet["items"]
            .as_array()
            .context("fleet")?
            .iter()
            .filter(|c| c["online"] == true)
        {
            let class = c["kind"].as_str().context("kind")?;
            let tag = format!("c{}-g{}", c["id"], c["generation"]);
            let name = format!("{}-vm1-{tag}", self.driver.instance);
            let data = Command::new("docker")
                .args(["inspect", "--type", "container", &name])
                .output()?;
            ensure!(data.status.success(), "missing test unit");
            let v: Value = serde_json::from_slice(&data.stdout)?;
            let labels = &v[0]["Config"]["Labels"];
            let id = v[0]["Id"].as_str().context("id")?;
            ensure!(
                labels["ninoid.compute"] == self.driver.instance
                    && labels["ninoid.env"] == tag
                    && id.len() == 64
                    && id.bytes().all(|c| c.is_ascii_hexdigit())
                    && v[0]["HostConfig"]["NetworkMode"] == "none",
                "test identity"
            );
            let group = [
                format!("/sys/fs/cgroup/system.slice/docker-{id}.scope"),
                format!("/sys/fs/cgroup/docker/{id}"),
            ]
            .into_iter()
            .map(PathBuf::from)
            .find(|p| p.is_dir())
            .context("no cgroup")?;
            self.groups.insert(class.into(), group);
        }
        ensure!(self.groups.len() == 3, "expected three isolated workloads");
        let parent = read("cloud.pid")?.parse::<u32>()?;
        let children = fs::read_to_string(format!("/proc/{parent}/task/{parent}/children"))?;
        for child in children.split_whitespace() {
            let id = child.parse::<u32>()?;
            let root = format!("/proc/{id}");
            ensure!(
                fs::read_link(format!("{root}/cwd"))? == env::current_dir()?,
                "wrong supervisor"
            );
            let cmd = fs::read_to_string(format!("{root}/cmdline"))?;
            let role = cmd
                .trim_end_matches('\0')
                .rsplit('\0')
                .next()
                .context("role")?;
            ensure!(
                matches!(role, "controller" | "scheduler" | "node"),
                "unknown service"
            );
            self.processes.insert(role.into(), id);
        }
        ensure!(self.processes.len() == 3, "supervisor incomplete");
        Ok(())
    }
    fn snapshot(&self) -> Result<Value> {
        let mut v = json!({});
        for (k, g) in &self.groups {
            v[k] = stats(g)?;
        }
        for (k, &pid) in &self.processes {
            v[k] = proc_stat(pid)?;
        }
        Ok(v)
    }
    async fn finish(&self) -> Result<()> {
        for k in ["app", "bot"] {
            let p = raw("demo", json!({"op":format!("{k}.get"),"name":self.name})).await?;
            if p["version"] == 1 {
                call("demo",json!({"op":format!("{k}.stop"),"name":self.name,"version":1,"confirm":self.name})).await?;
            }
        }
        let v = raw("demo", json!({"op":"computer.get","computer":self.name})).await?;
        if v["name"] == self.name {
            call(
                "demo",
                json!({"op":"computer.delete","computer":self.name,"confirm":self.name}),
            )
            .await?;
        }
        until("admin", json!({"op":"cluster.status"}), |v| {
            v["placed"] == 0
        })
        .await?;
        Ok(())
    }
    async fn round(&self, clients: usize, repeats: usize, mixed: bool) -> Result<Value> {
        check_memory()?;
        let mut joining = JoinSet::new();
        let connect = Instant::now();
        for i in 0..clients {
            joining.spawn(async move { Ok::<_, anyhow::Error>((i, control::connect().await?)) });
        }
        let mut sockets = Vec::new();
        while let Some(r) = joining.join_next().await {
            sockets.push(r??);
        }
        let connect_ms = connect.elapsed().as_millis();
        let before = self.snapshot()?;
        let epoch = admin(json!({"op":"node.list"})).await?["items"][0]["epoch"].clone();
        let token = Arc::new(token("demo")?);
        let mut threads = JoinSet::new();
        let at = Instant::now();
        for (i, mut conn) in sockets {
            let name = self.name.clone();
            let secret = token.clone();
            threads.spawn(async move{
                let mut rows=Vec::with_capacity(repeats);
                for j in 0..repeats {
                    let key=format!("{name}-{i}-{j}");
                    let path=format!("/{i}/{j}");
                    let (kind,mut q)=match (mixed,i%4) {
                        (true,0)=>("bot",json!({"op":"bot.send","key":key,"text":key,"name":name,"session":"solo"})),
                        (true,1)=>("computer",json!({"op":"task.submit","key":key,"tool":"project.digest","computer":name})),
                        _=>("app",json!({"op":"app.request","name":name,"path":path})),
                    };
                    q["token"]=json!(&*secret);
                    let start=Instant::now();
                    let reply=control::exchange(&mut conn,&q).await?;
                    let elapsed=start.elapsed().as_micros() as u64;
                    let status=reply["error"].as_str().unwrap_or("ok");
                    if status=="ok"{
                        if kind=="app"{ensure!(matches_body(&reply,&path),"misrouted application response");}
                        else {ensure!(reply["id"].is_i64() && reply["replayed"]!=true,"unexpected receipt");}
                    }
                    let mut row=json!({"class":kind,"code":status,"us":elapsed});
                    if kind!="app" && status=="ok"{
                        row["id"]=reply["id"].clone();
                        row["key"]=json!(key);
                    }
                    rows.push(row);
                }
                Ok::<_,anyhow::Error>((conn,rows))
            });
        }
        let mut results = Vec::new();
        let mut open = Vec::new();
        while let Some(row) = threads.join_next().await {
            let (socket, mut rows) = row??;
            open.push(socket);
            results.append(&mut rows);
        }
        let request_us = at.elapsed().as_micros();
        let at_capacity = self.snapshot()?;
        drop(open);
        let mut n = 0;
        if mixed {
            until("admin", json!({"op":"cluster.status"}), |v| {
                v["queued"] == 0 && v["running"] == 0
            })
            .await?;
        }
        let work_us = at.elapsed().as_micros();
        let after = self.snapshot()?;
        let node = admin(json!({"op":"node.list"})).await?;
        ensure!(
            node["items"][0]["epoch"] == epoch && node["items"][0]["online"] == true,
            "lost node lease"
        );
        if mixed {
            let mut ids = BTreeSet::new();
            results.sort_by_key(|r| r["id"].as_i64());
            for row in &mut results {
                let Some(id) = row["id"].as_i64() else {
                    continue;
                };
                ensure!(ids.insert(id), "duplicate task");
                let is_bot = row["class"] == "bot";
                let v = if is_bot {
                    call(
                        "demo",
                        json!({"op":"bot.receipt","name":self.name,"key":row["key"]}),
                    )
                    .await?
                } else {
                    call("demo", json!({"op":"task.get","id":id})).await?
                };
                ensure!(v["state"] == "succeeded" && v["id"] == id, "task failed");
                if is_bot {
                    n += 1;
                    ensure!(
                        v["reply"] == format!("{n} {}", row["key"].as_str().unwrap()),
                        "unordered actor state"
                    );
                } else {
                    ensure!(
                        v["result"]["files"] == 1 && v["result"]["sha256"].is_string(),
                        "workspace digest missing"
                    );
                }
                row["waitMs"] = v["waitMs"].clone();
                row["runMs"] = v["runMs"].clone();
                row.as_object_mut().unwrap().remove("key");
            }
        }
        Ok(
            json!({"clients":clients,"repeats":repeats,"mixed":mixed,"connectMs":connect_ms,
          "requestUs":request_us,"workUs":work_us,"before":before,"afterResponses":at_capacity,"after":after,
          "requests":results,"sameNodeEpoch":true,"turns":n}),
        )
    }
    async fn exercise(&mut self) -> Result<Value> {
        let at = Instant::now();
        self.init().await?;
        let cold_ms = at.elapsed().as_millis();
        let mut rounds = Vec::new();
        for clients in [1usize, 8, 32, 64, 128, 256] {
            rounds.push(self.round(clients, (256 / clients).max(1), false).await?);
            sleep(Duration::from_millis(300)).await;
        }
        rounds.push(self.round(256, 1, true).await?);
        let ticks = Command::new("getconf").arg("CLK_TCK").output()?;
        let hz = std::str::from_utf8(&ticks.stdout)?.trim().parse::<u64>()?;
        Ok(
            json!({"test":"native-products","runtime":"runc","readyMs":cold_ms,"ticksPerSecond":hz,
          "rounds":rounds,"checkedInstances":true,"validatedOutputs":true}),
        )
    }
}
pub async fn run() -> Result<()> {
    ensure!(
        read("test-only")? == read("instance")?,
        "disposable home required"
    );
    let driver = engine::Node::load().await?;
    ensure!(
        driver.driver == "native" && driver.name == "vm1",
        "native node required"
    );
    let _lock = service_lock("pressure")?;
    check_memory()?;
    let status = admin(json!({"op":"cluster.status"})).await?;
    ensure!(
        status["placed"] == 0 && status["pending"] == 0 && status["queue_cap"] == 64,
        "requires an idle cluster"
    );
    let mut ctx = Scope {
        name: format!("load-{}", &random_token()[..10]),
        driver,
        groups: BTreeMap::new(),
        processes: BTreeMap::new(),
    };
    let result = ctx.exercise().await;
    ctx.finish().await?;
    let mut report = result?;
    report["cleaned"] = json!(true);
    println!("{report}");
    Ok(())
}

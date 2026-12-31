use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
struct Slot {
    p: Child,
    tx: Option<ChildStdin>,
    rx: mpsc::Receiver<(Instant, String)>,
    cg: String,
    owner: String,
}
impl Drop for Slot {
    fn drop(&mut self) {
        let _ = self.p.kill();
        let _ = self.p.wait();
    }
}
fn read(file: &str) -> String {
    fs::read_to_string(file).unwrap_or_default()
}
fn field(file: &str, key: &str) -> u64 {
    read(file)
        .lines()
        .find(|l| l.starts_with(key))
        .and_then(|s| s.split_whitespace().nth(1)?.parse().ok())
        .unwrap_or_default()
}
fn avail() -> u64 {
    field("/proc/meminfo", "MemAvailable:") / 1024
}
fn spawn(rt: &str, id: &str, i: usize) -> Slot {
    let owner = format!("{}{i}", if i.is_multiple_of(2) { "a" } else { "b" });
    let name = format!("{id}-{rt}-{i}");
    let mut c = Command::new("timeout");
    c.args([
        "-k",
        "5",
        "160",
        "docker",
        "run",
        "--rm",
        "--pull=never",
        "--name",
        &name,
        "--label",
        &format!("shadow.p7={id}"),
        "--cpus=.5",
        "--memory=144m",
        "--memory-swap=144m",
        "--pids-limit=140",
        "--network=none",
        "--cap-add=SYS_ADMIN",
        "--cap-add=NET_ADMIN",
        "--security-opt=seccomp=unconfined",
        "--security-opt=apparmor=unconfined",
        "--security-opt=no-new-privileges",
        "-i",
        "-w",
        "/bundle",
        &format!("{id}:runner"),
    ]);
    if rt == "runc" {
        c.args([
            "/tools/runc",
            "--root=/run/runc",
            "--rootless=true",
            "run",
            "--no-new-keyring",
            "work",
        ]);
    } else {
        c.args([
            "/tools/runsc",
            "--root=/run/gvisor",
            "--ignore-cgroups",
            "--platform=systrap",
            "--network=none",
            "run",
            "work",
        ]);
    }
    let mut p = c
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let tx = p.stdin.take().unwrap();
    let out = p.stdout.take().unwrap();
    let (send, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if send.send((Instant::now(), line)).is_err() {
                break;
            }
        }
    });
    Slot {
        p,
        tx: Some(tx),
        rx,
        cg: String::new(),
        owner,
    }
}
fn receive(s: &Slot, start: Instant, prefix: &str) -> u128 {
    let (end, out) =
        s.rx.recv_timeout(Duration::from_secs(60))
            .expect("no response");
    assert!(out.starts_with(prefix), "expected {prefix}, saw {out}");
    end.duration_since(start).as_millis()
}
fn sum(slots: &[Slot], file: &str) -> u64 {
    slots
        .iter()
        .map(|s| {
            read(&format!("{}/{file}", s.cg))
                .trim()
                .parse::<u64>()
                .unwrap()
        })
        .sum()
}
fn cpu(slots: &[Slot]) -> u64 {
    slots
        .iter()
        .map(|s| field(&format!("{}/cpu.stat", s.cg), "usage_usec "))
        .sum()
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let id = &args[1];
    let rt = &args[2];
    let n: usize = args[3].parse().unwrap();
    assert!(id.starts_with("sp7-") && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'));
    assert!(matches!(rt.as_str(), "runc" | "runsc") && (1..=6).contains(&n));
    let free = avail();
    assert!(
        free >= 600 + n as u64 * 144,
        "insufficient free memory {free}"
    );
    let start = Instant::now();
    let mut slots: Vec<_> = (0..n).map(|i| spawn(rt, id, i)).collect();
    let mut startup = vec![];
    for s in &slots {
        startup.push(receive(
            s,
            start,
            if rt == "runsc" {
                "ready 4.19.0-gvisor"
            } else {
                "ready 6."
            },
        ));
    }
    let names: Vec<_> = (0..n).map(|i| format!("{id}-{rt}-{i}")).collect();
    let out = Command::new("docker")
        .args(["inspect", "-f", "{{.Id}}"])
        .args(names)
        .output()
        .unwrap();
    assert!(out.status.success());
    for (s, cid) in slots
        .iter_mut()
        .zip(String::from_utf8(out.stdout).unwrap().lines())
    {
        s.cg = format!("/sys/fs/cgroup/system.slice/docker-{cid}.scope");
        assert_eq!(read(&format!("{}/memory.max", s.cg)).trim(), "150994944");
        assert_eq!(read(&format!("{}/cpu.max", s.cg)).trim(), "50000 100000");
        writeln!(s.tx.as_mut().unwrap(), "{}", s.owner).unwrap();
    }
    for s in &slots {
        receive(s, start, &format!("bound {}", s.owner));
    }
    let idle = sum(&slots, "memory.current");
    let boot_cpu = cpu(&slots);
    let rounds: usize = std::env::var("ROUNDS")
        .unwrap_or("4".into())
        .parse()
        .unwrap();
    assert!((1..=17).contains(&rounds));
    for round in 0..rounds {
        assert!(avail() > 540);
        let before = cpu(&slots);
        let at = Instant::now();
        for s in &mut slots {
            writeln!(s.tx.as_mut().unwrap(), "{round}").unwrap();
        }
        let mut code = vec![];
        let mut done = vec![];
        for s in &slots {
            code.push(receive(s, at, &format!("code {} {round}", s.owner)));
            done.push(receive(
                s,
                at,
                &format!("done {} {round} 0a4408c567579e3b", s.owner),
            ));
        }
        let us = cpu(&slots) - before;
        let wall = done.iter().max().unwrap();
        let peak = sum(&slots, "memory.peak");
        let now = sum(&slots, "memory.current");
        let left = avail();
        println!("{{\"rt\":\"{rt}\",\"n\":{n},\"round\":{round},\"freeMiB\":{free},\"leftMiB\":{left},\"startupMs\":{startup:?},\"bootCpuUs\":{boot_cpu},\"idle\":{idle},\"codeMs\":{code:?},\"doneMs\":{done:?},\"wallMs\":{wall},\"cpuUs\":{us},\"peak\":{peak},\"current\":{now}}}");
    }
    if std::env::var_os("BURST").is_some() {
        assert_eq!(rounds, 1);
        burst(&mut slots, rt);
    }
    for s in &mut slots {
        drop(s.tx.take());
    }
    for s in &mut slots {
        assert!(s.p.wait().unwrap().success());
    }
}

// Separate run: two tenants submit 32 simultaneous requests each to four
// dedicated, prewarmed workers. Tenant and slot assignment never change.
fn burst(slots: &mut [Slot], rt: &str) {
    use std::sync::{Arc, Barrier};
    assert_eq!(slots.len(), 4);
    let gate = Arc::new(Barrier::new(65));
    let before = cpu(slots);
    let mut events = thread::scope(|scope| {
        let mut clients = vec![];
        for (index, slot) in slots.iter_mut().enumerate() {
            let (push, queue) =
                mpsc::channel::<(usize, Instant, mpsc::Sender<(Instant, Instant)>)>();
            scope.spawn(move || {
                for (key, _, reply) in queue {
                    let dispatch = Instant::now();
                    writeln!(slot.tx.as_mut().unwrap(), "{key}").unwrap();
                    receive(slot, dispatch, &format!("code {} {key}", slot.owner));
                    receive(
                        slot,
                        dispatch,
                        &format!("done {} {key} 0a4408c567579e3b", slot.owner),
                    );
                    reply.send((dispatch, Instant::now())).unwrap();
                }
            });
            for j in 0..16 {
                let key = 1 + index + 4 * j;
                let push = push.clone();
                let gate = gate.clone();
                clients.push(scope.spawn(move || {
                    let (response, wait) = mpsc::channel();
                    gate.wait();
                    let submitted = Instant::now();
                    push.send((key, submitted, response)).unwrap();
                    let (sent, done) = wait.recv_timeout(Duration::from_secs(110)).unwrap();
                    (key, submitted, sent, done)
                }));
            }
        }
        gate.wait();
        clients
            .into_iter()
            .map(|c| c.join().unwrap())
            .collect::<Vec<_>>()
    });
    let used = cpu(slots) - before;
    let peak = sum(slots, "memory.peak");
    events.sort_by_key(|x| x.1);
    let start = events[0].1;
    let spans: Vec<_> = events
        .iter()
        .map(|&(key, submitted, sent, done)| {
            [
                key as u128,
                (submitted - start).as_micros(),
                (sent - start).as_micros(),
                (done - start).as_micros(),
            ]
        })
        .collect();
    println!("{{\"rt\":\"{rt}\",\"cpuUs\":{used},\"peak\":{peak},\"spans\":{spans:?}}}");
}

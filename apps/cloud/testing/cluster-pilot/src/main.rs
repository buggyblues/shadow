// Isolated, fixed-fixture prototype. No network listener or user-supplied workloads.
use std::{
    env,
    io::Write,
    process::{Command, Stdio},
    time::Instant,
};
fn docker(args: &[&str]) -> String {
    let o = Command::new("docker").args(args).output().unwrap();
    assert!(
        o.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8(o.stdout).unwrap().trim().into()
}
fn sql(id: &str, q: &str) -> String {
    let mut c = Command::new("docker")
        .args([
            "exec",
            "-i",
            &format!("{id}-pg"),
            "psql",
            "-XqAt",
            "-U",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    c.stdin.take().unwrap().write_all(q.as_bytes()).unwrap();
    let o = c.wait_with_output().unwrap();
    assert!(o.status.success());
    String::from_utf8(o.stdout).unwrap().trim().into()
}
fn owned(id: &str, name: &str) -> String {
    let raw = docker(&[
        "inspect",
        "--type=container",
        "-f",
        "{{index .Config.Labels \"shadow.pilot\"}} {{.Id}}",
        name,
    ]);
    let (owner, cid) = raw.split_once(' ').unwrap();
    assert_eq!(owner, id);
    cid.into()
}
fn child(id: &str, mode: &str) -> std::process::Child {
    Command::new(env::current_exe().unwrap())
        .args([id, mode])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}
fn worker(id: &str, mode: &str) {
    let mut q = format!(
        "INSERT INTO barrier VALUES ('{mode}');\nDO $$ BEGIN PERFORM wait_peer(); END $$;\n"
    );
    for i in 0..64 {
        let t = if (i % 2 == 0) == (mode == "left") {
            "a"
        } else {
            "b"
        };
        let k = i / 2;
        q += &format!("SELECT reserve('{t}',{k},{});\n", k % 2 + 1);
    }
    print!("{}", sql(id, &q));
}
fn main() {
    let args: Vec<_> = env::args().collect();
    let id = &args[1];
    assert!(
        id.starts_with("sp4-") && id.len() == 16 && id[4..].bytes().all(|c| c.is_ascii_hexdigit())
    );
    let label = format!("shadow.pilot={id}");
    let name = format!("{id}-a0");
    match args[2].as_str() {
        "left" | "right" => return worker(id, &args[2]),
        "lost" => {
            assert_eq!(
                sql(id, "select state from env where tenant='a' and request=0;"),
                "reserved"
            );
            docker(&[
                "run",
                "-d",
                "--pull=never",
                "--runtime=runc",
                "--label",
                &label,
                "--name",
                &name,
                "--network=none",
                "--read-only",
                "--user=65534:65534",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--pids-limit=16",
                "--memory=64m",
                "--cpus=0.15",
                "--tmpfs",
                "/tmp:rw,nosuid,nodev,noexec,size=4m",
                "--entrypoint",
                "/bin/sh",
                "node:24-alpine",
                "-c",
                "echo intact >/tmp/test && exec sleep 180",
            ]);
            std::process::exit(42)
        }
        "recover" => {
            let cid = owned(id, &name);
            assert_eq!(
                docker(&["inspect", "-f", "{{.State.Running}}", &cid]),
                "true"
            );
            assert_eq!(docker(&["exec", &cid, "cat", "/tmp/test"]), "intact");
            assert_eq!(sql(id,"begin;
        update env set state='ready' where tenant='a' and request=0 and generation=1 and state='reserved';
        insert into usage_event select tenant,request,generation from env where tenant='a' and request=0 and state='ready' and generation=1 on conflict do nothing;
        commit; select count(*) from usage_event;"),"1");
            print!("{cid}");
            return;
        }
        "run" => {}
        _ => panic!(),
    }
    let start = Instant::now();
    sql(id, include_str!("../schema.sql"));
    // Run a last-slot race on a single pool row.
    sql(id, "UPDATE pool SET slots=1;");
    let racing = Instant::now();
    let a = child(id, "left");
    let b = child(id, "right");
    let mut results = Vec::new();
    for c in [a, b] {
        let o = c.wait_with_output().unwrap();
        assert!(o.status.success());
        results.push(String::from_utf8(o.stdout).unwrap());
    }
    let lines: Vec<_> = results.iter().flat_map(|x| x.lines()).collect();
    let count = |s: &str| lines.iter().filter(|x| **x == s).count();
    assert_eq!((count("ok"), count("repeat"), count("full")), (1, 1, 126));
    let race = racing.elapsed().as_millis();
    let quota = sql(
        id,
        "UPDATE pool SET slots=4;
        SELECT reserve('a',0,1);
        SELECT reserve('b',0,1);
        SELECT reserve('a',1,2);
        SELECT reserve('a',2,1);
        SELECT reserve('b',1,2);
        SELECT reserve('a',0,2);
        SELECT count(*) FROM env;",
    );
    let values: Vec<_> = quota.lines().collect();
    assert!(matches!(&values[..2], ["ok", "repeat"] | ["repeat", "ok"]));
    assert_eq!(&values[2..], ["ok", "quota", "ok", "conflict", "4"]);
    for (t, other) in [("a", "b"), ("b", "a")] {
        assert_eq!(sql(id,&format!("SET ROLE pilot_{t};
        SELECT count(*) FROM env;
        SELECT count(*) FROM env WHERE tenant='{other}';
        WITH u AS (UPDATE env SET note='other' WHERE tenant='{other}' RETURNING *) SELECT count(*) FROM u;")),"2\n0\n0");
    }
    let before = Instant::now();
    assert_eq!(child(id, "lost").wait().unwrap().code(), Some(42));
    let create = before.elapsed().as_millis();
    let cid = owned(id, &name);
    let before = Instant::now();
    for _ in 0..2 {
        let o = child(id, "recover").wait_with_output().unwrap();
        assert!(o.status.success());
        assert_eq!(o.stdout, cid.as_bytes());
    }
    let recovery = before.elapsed().as_millis();
    assert_eq!(sql(id,"UPDATE pool SET draining=true;
        UPDATE env SET generation=2 WHERE tenant='a' AND request=0;
        WITH u AS (UPDATE env SET state='deleted' WHERE tenant='a' AND request=0 AND generation=1 RETURNING *) SELECT count(*) FROM u;
        SELECT reserve('a',3,1);"),"0\ndrain");
    let before = Instant::now();
    docker(&["rm", "-f", &cid]);
    assert_eq!(
        docker(&["ps", "-aq", "--filter", &format!("name=^/{name}$")]),
        ""
    );
    assert_eq!(
        sql(
            id,
            "UPDATE pool SET draining=false;
        SELECT reserve('a',5,1);
        UPDATE env SET state='deleted' WHERE generation=2;
        SELECT reserve('a',5,1);
        SELECT reserve('b',5,1);
        SELECT count(*) FROM env WHERE tenant='b' AND state='reserved';"
        ),
        "full\nok\nfull\n2"
    );
    println!("{{\"raceMs\":{race},\"requests\":{},\"accepted\":{},\"replays\":{},\"full\":{},\"createAndExitMs\":{create},\"twoRecoveriesMs\":{recovery},\"removeAndReadmitMs\":{},\"totalMs\":{}}}",lines.len(),count("ok"),count("repeat"),count("full"),before.elapsed().as_millis(),start.elapsed().as_millis());
}

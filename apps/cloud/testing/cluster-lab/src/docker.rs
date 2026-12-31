use super::*;
use http_body_util::{BodyExt, Full};
use hyper::{body::Bytes, client::conn::http1, Request};
use hyper_util::rt::TokioIo;

async fn api(method: &str, path: &str, body: Value) -> Result<(u16, Value)> {
    let io = UnixStream::connect("/var/run/docker.sock").await?;
    let (mut tx, conn) = http1::handshake(TokioIo::new(io)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = Request::builder()
        .method(method)
        .uri(format!("/v1.41/containers/{path}"))
        .header("Host", "localhost")
        .header("Content-Type", "application/json")
        .body(Full::new(Bytes::from(if body.is_null() {
            String::new()
        } else {
            body.to_string()
        })))?;
    let res = tx.send_request(req).await?;
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await?.to_bytes();
    if status >= 400 && status != 404 {
        return Err(format!("docker {method} {status}").into());
    }
    Ok((
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)?
        },
    ))
}
async fn inspect(name: &str, run: &str) -> Result<Option<(String, bool)>> {
    let (code, o) = api("GET", &format!("{name}/json"), Value::Null).await?;
    if code == 404 {
        return Ok(None);
    }
    if o["Config"]["Labels"]["shadow.lab"] != run || o["Name"] != format!("/{name}") {
        return Err("ownership mismatch".into());
    }
    Ok(Some((
        o["Id"].as_str().ok_or("cid")?.into(),
        o["State"]["Running"] == true,
    )))
}
pub async fn reconcile(w: &Value) -> Result<Value> {
    let run = read("run");
    let id = w[0].as_i64().ok_or("id")?;
    let name = format!("{run}-env-{id}");
    let mut instance = inspect(&name, &run).await?;
    if let Some((ref cid, _)) = instance {
        if !w[4].is_null() && w[4] != *cid {
            return Err("unexpected instance".into());
        }
    }
    if w[1] == "deleting" {
        if let Some((cid, _)) = instance {
            api("DELETE", &format!("{cid}?force=true&v=true"), Value::Null).await?;
        }
        if inspect(&name, &run).await?.is_some() {
            return Err("delete still pending".into());
        }
        return Ok(json!([id, "deleted", ""]));
    }
    if instance.is_none() {
        if !w[4].is_null() {
            return Err("lost existing environment".into());
        }
        let cpu = w[2]
            .as_i64()
            .filter(|x| (100..=200).contains(x))
            .ok_or("cpu")?;
        let mem = w[3]
            .as_i64()
            .filter(|x| (48..=96).contains(x))
            .ok_or("mem")?;
        let (code,_)=api("POST",&format!("create?name={name}"),json!({
 "Image":read("image"),"User":"65534:65534","Entrypoint":["/bin/sleep"],"Cmd":["1800"],
 "Labels":{"shadow.lab":run},"HostConfig":{"NetworkMode":"none","ReadonlyRootfs":true,
 "CapDrop":["ALL"],"SecurityOpt":["no-new-privileges"],"PidsLimit":16,"NanoCpus":cpu*1000000,"Memory":mem*1048576,"MemorySwap":mem*1048576,"Runtime":"runc"}
 })).await?;
        if code != 201 {
            return Err("create failed".into());
        }
        instance = inspect(&name, &run).await?;
    }
    let (cid, running) = instance.ok_or("not found")?;
    if !running {
        api("POST", &format!("{cid}/start"), Value::Null).await?;
        if inspect(&name, &run).await? != Some((cid.clone(), true)) {
            return Err("not running".into());
        }
    }
    Ok(json!([id, "ready", cid]))
}

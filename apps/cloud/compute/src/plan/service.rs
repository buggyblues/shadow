use crate::{
    oauth::{now, Provider},
    personal::{own_process, private_socket, stamp, Permit, Quota},
    profile::{Profile, Storage},
    registry::Registry,
};
use anyhow::{anyhow, ensure, Result};
use std::{
    fs,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::Path,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::{interval, timeout, MissedTickBehavior},
};

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Request {
    Authorize(Permit),
    Limit(Quota),
}

pub const PAUSED: &str =
    "ChatGPT plan paused. Review https://chatgpt.com/settings/usage then explicitly resume.";

// No RPC for listing, refreshing, signing in or exporting a renewable credential.
// The gateway identity and the exact registered grant must both match.
async fn handoff(stream: &mut UnixStream, profile: &Profile) -> Result<bool> {
    ensure!(own_process(stream), "wrong peer");
    let mut bytes = Vec::new();
    (&mut *stream).take(1025).read_to_end(&mut bytes).await?;
    ensure!(bytes.len() <= 1024, "invalid request");
    let (permit, limit) = match serde_json::from_slice(&bytes)? {
        Request::Authorize(permit) => (permit, None),
        Request::Limit(Quota { permit, stamp }) => (permit, Some(stamp)),
    };
    let s = &profile.site;
    ensure!(
        permit.credential == s.credential
            && permit.owner == s.owner
            && permit.model == format!("openai/{}", s.model)
            && profile.binding().as_deref() == Some(&permit.binding),
        "outside grant"
    );
    let session = profile
        .session
        .as_ref()
        .ok_or_else(|| anyhow!("sign-in required"))?;
    ensure!(
        !session.rotating && !session.paused && !session.disconnecting,
        "unavailable"
    );
    if let Some(expected) = limit {
        ensure!(
            expected == stamp(session.access.as_bytes()),
            "outdated session"
        );
        return Ok(true);
    }
    ensure!(session.expires > now() + 3, "not available");
    stream.write_all(session.access.as_bytes()).await?;
    stream.shutdown().await?;
    Ok(false)
}

async fn renew(
    storage: &Storage,
    provider: &Provider,
    db: &Registry,
    profile: &mut Profile,
    first: bool,
) -> Result<u64> {
    let registration = profile
        .registration
        .as_deref()
        .ok_or_else(|| anyhow!("missing registration"))?;
    let saved = profile
        .session
        .as_ref()
        .ok_or_else(|| anyhow!("login required"))?;
    ensure!(!saved.disconnecting, "finish signing out first");
    ensure!(!saved.paused, PAUSED);
    ensure!(
        !saved.rotating,
        "refresh was interrupted; log out and sign in again"
    );
    // Check the current Ninoid grant before spending a rotating refresh token.
    db.change(
        profile,
        "check",
        saved.expires.saturating_sub(now()).clamp(1, 90),
    )
    .await?;
    let rotate = now() >= saved.earliest && saved.expires.saturating_sub(now()) <= 60;
    if rotate {
        profile.session.as_mut().unwrap().rotating = true;
        storage.save(profile)?;
        let replacement = provider
            .refresh(registration, profile.session.as_ref().unwrap())
            .await?;
        profile.session = replacement;
        storage.save(profile)?;
        if profile.session.is_none() {
            db.change(profile, "logout", 0).await?;
            return Err(anyhow!("renewable session ended; sign in again"));
        }
    }
    let current = profile.session.as_ref().unwrap();
    if first || rotate {
        provider
            .catalog(&current.access, &profile.site.model)
            .await?;
    }
    let valid = current.expires.saturating_sub(now());
    ensure!(valid > 3, "the plan requires sign-in");
    db.change(profile, "renew", valid).await?;
    Ok(valid.saturating_sub(5).clamp(1, 30))
}

pub async fn serve(
    storage: &Storage,
    provider: &Provider,
    db: &Registry,
    profile: &mut Profile,
    path: &Path,
) -> Result<()> {
    private_socket(path)?;
    if let Ok(meta) = path.symlink_metadata() {
        ensure!(
            meta.file_type().is_socket() && meta.uid() == unsafe { libc::geteuid() },
            "unsafe socket"
        );
        ensure!(
            UnixStream::connect(path).await.is_err(),
            "broker already active"
        );
        fs::remove_file(path)?;
    }
    let listener = UnixListener::bind(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    let mut delay = renew(storage, provider, db, profile, true).await?;
    println!("Personal plan broker ready");
    let mut tick = interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    tick.tick().await;
    let mut check_at = now() + delay;
    loop {
        tokio::select! {biased;
            _=tokio::signal::ctrl_c()=>break,
            _=tick.tick()=>{
              if now()>=check_at{
                delay=renew(storage,provider,db,profile,false).await?;
                check_at=now()+delay;
              }
            },
            result=listener.accept()=>{
              let (mut stream,_)=result?;
              // Fail closed. No untrusted bytes or diagnostics in logs.
              if let Ok(Ok(true))=timeout(Duration::from_millis(750),handoff(&mut stream,profile)).await {
                  profile.session.as_mut().unwrap().paused=true;
                  storage.save(profile)?;
                  let _=stream.write_u8(1).await;
                  // Allow the rejected inference to close its receipt, then
                  // release idle compute without waiting a full heartbeat TTL.
                  // This cannot re-enable a revoked grant. The encrypted hold
                  // remains authoritative even if the registry is unreachable.
                  let _=timeout(Duration::from_secs(3),db.change(profile,"renew",1)).await;
                  return Err(anyhow!(PAUSED))
              }
            }
        }
    }
    let _ = fs::remove_file(path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::{Session, Site};
    use serde_json::{json, Value};

    async fn rpc(p: &Profile, body: &Value) -> (Option<bool>, Vec<u8>) {
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        tx.write_all(&serde_json::to_vec(body).unwrap())
            .await
            .unwrap();
        tx.shutdown().await.unwrap();
        let result = handoff(&mut rx, p).await.ok();
        drop(rx);
        let mut bytes = vec![];
        tx.read_to_end(&mut bytes).await.unwrap();
        (result, bytes)
    }

    #[tokio::test]
    async fn peer_is_scoped_to_a_single_account_and_active_session() {
        let mut p = Profile {
            host: "host".into(),
            registration: Some("app".into()),
            subject: Some("user".into()),
            site: Site {
                owner: "actor".into(),
                credential: "cred".into(),
                model: "model".into(),
                project: "project".into(),
            },
            session: Some(Session {
                access: "fake-access".into(),
                refresh: "fake-refresh".into(),
                expires: now() + 900,
                earliest: 0,
                rotating: false,
                disconnecting: false,
                paused: false,
            }),
        };
        let permit = json!({"owner":"actor","credential":"cred","model":"openai/model","binding":p.binding()});
        let (ok, access) = rpc(&p, &permit).await;
        assert_eq!(ok, Some(false));
        assert_eq!(access, b"fake-access");
        for field in ["owner", "model", "credential", "binding", "unexpected"] {
            let mut bad = permit.clone();
            bad[field] = json!("foreign");
            assert_eq!(rpc(&p, &bad).await, (None, vec![]));
        }
        let alert = json!({"permit":permit,"stamp":stamp(&access)});
        assert_eq!(rpc(&p, &alert).await, (Some(true), vec![]));
        p.session.as_mut().unwrap().access = "new-access".into();
        assert_eq!(rpc(&p, &alert).await, (None, vec![]));
        for flag in 0..4 {
            let s = p.session.as_mut().unwrap();
            s.rotating = flag == 0;
            s.paused = flag == 1;
            s.disconnecting = flag == 2;
            if flag == 3 {
                s.expires = now();
            }
            assert_eq!(rpc(&p, &permit).await, (None, vec![]));
        }
    }
}

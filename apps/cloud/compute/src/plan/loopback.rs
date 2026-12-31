//! Single-use, numeric-loopback OAuth redirect. Never log the authorization
//! URL, raw callback, error description or code.
use anyhow::{anyhow, ensure, Result};
use http_body_util::Full;
use hyper::{
    body::{Bytes, Incoming},
    header, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use openidconnect::{CsrfToken, Nonce, PkceCodeChallenge, PkceCodeVerifier};
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{net::TcpListener, sync::oneshot, time::timeout};
use url::Url;

use crate::profile::Profile;
const DYNAMIC: &str = "dynamic_agent_client";
const ISSUER: &str = "https://auth.openai.com";
const CALLBACK: &str = "/auth/callback";
pub(super) const RESOURCE: &str = "https://api.openai.com/v1";
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

pub(super) struct Code {
    pub value: String,
    pub client: String,
    pub verifier: PkceCodeVerifier,
    pub nonce: Nonce,
    pub redirect: String,
}

enum Answer {
    Authorized(String, String),
    Denied,
}
struct Attempt {
    launch: String,
    host: String,
    url: String,
    state: CsrfToken,
    known: Option<String>,
    finish: Mutex<Option<oneshot::Sender<Answer>>>,
}

fn decode(query: &str, expected: &str, known: Option<&str>) -> Option<Answer> {
    if query.len() > 8192 {
        return None;
    }
    let mut q = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if q.insert(k, v).is_some() {
            return None;
        }
    }
    if q.get("state")? != expected || q.get("iss").is_some_and(|s| s != ISSUER) {
        return None;
    }
    if q.contains_key("error") {
        return Some(Answer::Denied);
    }
    let code = q.get("code")?;
    let id = q.get("client_id").map(|s| s.as_ref()).or(known)?;
    if id == DYNAMIC
        || known.is_some_and(|c| id != c)
        || id.is_empty()
        || id.len() > 256
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        || code.is_empty()
        || !code.bytes().all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    Some(Answer::Authorized(code.to_string(), id.into()))
}
fn handle<B>(pending: &Attempt, req: Request<B>) -> Response<Full<Bytes>> {
    let mut reply = Response::builder()
        .header(header::CACHE_CONTROL, "no-store")
        .header("referrer-policy", "no-referrer")
        .header(
            "content-security-policy",
            "default-src 'none'; frame-ancestors 'none'",
        )
        .header("x-content-type-options", "nosniff")
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    if req.method() == hyper::Method::GET
        && req
            .headers()
            .get(header::HOST)
            .is_some_and(|h| h == pending.host.as_str())
        && req.uri().authority().is_none()
    {
        if req.uri().path() == pending.launch && req.uri().query().is_none() {
            reply = reply.header(header::LOCATION, &pending.url);
            return reply
                .status(StatusCode::FOUND)
                .body(Full::default())
                .unwrap();
        }
        if req.uri().path() == CALLBACK {
            if let Some(result) = decode(
                req.uri().query().unwrap_or_default(),
                pending.state.secret(),
                pending.known.as_deref(),
            ) {
                if let Some(sender) = pending.finish.lock().unwrap().take() {
                    let _ = sender.send(result);
                    return reply
                        .body(Full::new(Bytes::from_static(
                            b"Return to Ninoid to check the result. You can close this tab.",
                        )))
                        .unwrap();
                }
            }
        }
    }
    reply
        .status(StatusCode::BAD_REQUEST)
        .body(Full::new(Bytes::from_static(
            b"Invalid or expired sign-in.",
        )))
        .unwrap()
}

pub(super) async fn authorize(profile: &Profile, port: u16) -> Result<Code> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let host = listener.local_addr()?.to_string();
    let redirect = format!("http://{host}{CALLBACK}");
    let nonce = Nonce::new_random();
    let state = CsrfToken::new_random();
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let mut auth = Url::parse("https://auth.openai.com/api/accounts/authorize")?;
    if profile.registration.is_none() {
        auth.query_pairs_mut()
            .append_pair("agent_name_hint", "Ninoid");
    }
    auth.query_pairs_mut().extend_pairs([
        (
            "client_id",
            profile.registration.as_deref().unwrap_or(DYNAMIC),
        ),
        ("ext_agent_host_id", &profile.host),
        ("response_type", "code"),
        ("redirect_uri", &redirect),
        ("scope", SCOPES),
        ("resource", RESOURCE),
        ("state", state.secret()),
        ("nonce", nonce.secret()),
        ("code_challenge_method", "S256"),
        ("code_challenge", challenge.as_str()),
    ]);
    let (send, mut receiver) = oneshot::channel();
    let launch = format!("/continue/{}", CsrfToken::new_random().secret());
    // Local link only. Do not put any provider token in a URL.
    println!("Continue with ChatGPT in your browser: http://{host}{launch}");
    let attempt = Arc::new(Attempt {
        host,
        launch,
        state,
        known: profile.registration.clone(),
        url: auth.into(),
        finish: Mutex::new(Some(send)),
    });
    let result = timeout(Duration::from_secs(300), async {
        loop {
            let Ok((conn, source)) = listener.accept().await else {
                return Err(anyhow!("callback unavailable"));
            };
            ensure!(source.ip().is_loopback(), "loopback only");
            let attempt = attempt.clone();
            let svc = hyper::service::service_fn(move |req: Request<Incoming>| {
                let response = handle(&attempt, req);
                async move { Ok::<_, Infallible>(response) }
            });
            let _ = timeout(
                Duration::from_secs(3),
                hyper::server::conn::http1::Builder::new()
                    .max_buf_size(16_384)
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(conn), svc),
            )
            .await;
            if let Ok(answer) = receiver.try_recv() {
                break Ok(answer);
            }
        }
    })
    .await
    .map_err(|_| anyhow!("sign-in timed out"))??;
    let Answer::Authorized(value, client) = result else {
        return Err(anyhow!("sign-in declined"));
    };
    Ok(Code {
        value,
        client,
        nonce,
        redirect,
        verifier,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_mixed_or_ambiguous_callbacks() {
        for bad in [
            "state=y&code=z&client_id=id",
            "state=x&code=z",
            "state=x&code=z&client_id=dynamic_agent_client",
            "state=x&state=x&code=z&client_id=id",
            "state=x&code=z&client_id=id&iss=other",
        ] {
            assert!(decode(bad, "x", None).is_none());
        }
        assert!(decode("state=x&code=z&client_id=different", "x", Some("id")).is_none());
        assert!(matches!(
            decode("state=x&code=z", "x", Some("id")),
            Some(Answer::Authorized(..))
        ));
        assert!(matches!(
            decode("state=x&code=z&error=access_denied", "x", None),
            Some(Answer::Denied)
        ));
    }
}

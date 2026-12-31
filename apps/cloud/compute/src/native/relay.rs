//! Pinned Ninoid model connections. The caller cannot choose the destination,
//! transport, headers, model or output budget. Hold the bounded transcript
//! until the final usage record and last authorization check have succeeded.
use crate::{
    connection::Material,
    ledger::{Proof, Receipt},
    usage, Gateway,
};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    client::conn::http1,
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::time::{sleep, timeout};

type Reply = Response<Full<Bytes>>;
type Forwarded = (Bytes, bool, usage::Tokens);
const MAX_BODY: usize = 2 * 1024 * 1024;
pub fn reject(status: StatusCode) -> Reply {
    Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .body(Full::new(Bytes::new()))
        .expect("constant response")
}

fn local_text(v: &Value) -> bool {
    match v {
        Value::Object(map) => map.iter().all(|(k, x)| {
            !matches!(
                k.as_str(),
                "image_url"
                    | "file_url"
                    | "file_id"
                    | "audio_url"
                    | "video_url"
                    | "input_audio"
                    | "server_url"
                    | "server_label"
                    | "container"
                    | "vector_store_ids"
                    | "fileData"
                    | "file_data"
                    | "inlineData"
                    | "inline_data"
                    | "fileUri"
                    | "file_uri"
                    | "cachedContent"
                    | "cached_content"
                    | "mcp_servers"
                    | "remoteTool"
                    | "remote_tool"
                    | "urlContext"
                    | "webFetch"
            ) && (k != "type"
                || !matches!(
                    x.as_str(),
                    Some(
                        "input_image"
                            | "image_url"
                            | "input_file"
                            | "computer_use_preview"
                            | "file_search"
                            | "code_interpreter"
                            | "web_search"
                            | "web_search_preview"
                            | "mcp"
                            | "image"
                            | "document"
                            | "server_tool_use"
                            | "url"
                    )
                ))
                && local_text(x)
        }),
        Value::Array(a) => a.iter().all(local_text),
        _ => true,
    }
}

// Codex groups local MCP functions under a namespace. Validate the leaves,
// not just the wrapper. Never opt in to provider-side execution or lookups.
fn local_functions(tools: &Value, chat: bool) -> bool {
    let function = |tool: &Value| tool["type"] == "function" && tool.get("tools").is_none();
    tools.as_array().is_some_and(|items| {
        items.iter().all(|tool| {
            function(tool)
                || (!chat
                    && tool["type"] == "namespace"
                    && tool["tools"]
                        .as_array()
                        .is_some_and(|nested| !nested.is_empty() && nested.iter().all(function)))
        })
    })
}

fn accept(bytes: &[u8], path: &str, max_output: u64) -> Option<(Bytes, bool, String)> {
    let mut body: Value = serde_json::from_slice(bytes).ok()?;
    let requested_stream = body.get("stream").map_or(Some(false), Value::as_bool)?;
    let (family, name, input, stream) = match path {
        "/v1/chat/completions" => (
            "openai",
            body["model"].as_str()?,
            "messages",
            requested_stream,
        ),
        "/v1/responses" => ("openai", body["model"].as_str()?, "input", requested_stream),
        "/v1/messages" | "/v1/messages?beta=true" => (
            "anthropic",
            body["model"].as_str()?,
            "messages",
            requested_stream,
        ),
        _ => {
            if body.get("model").is_some() || body.get("stream").is_some() {
                return None;
            }
            let (name, method) = path.strip_prefix("/v1beta/models/")?.split_once(':')?;
            let stream = match method {
                "generateContent" => false,
                "streamGenerateContent?alt=sse" => true,
                _ => return None,
            };
            ("gemini", name, "contents", stream)
        }
    };
    if name.len() > 113
        || !name.as_bytes().first()?.is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    {
        return None;
    }
    let model = format!("{family}/{name}");
    // Project authorization, the signed turn and the active tariff must all bind this exact model.
    if let Some(tools) = body.get("tools").filter(|v| !v.is_null()) {
        let valid = match family {
            "anthropic" => tools.as_array()?.iter().all(|t| {
                t.get("type").is_none_or(|kind| kind == "custom")
                    && t["name"].is_string()
                    && t["input_schema"].is_object()
            }),
            "gemini" => tools.as_array()?.iter().all(|t| {
                t.as_object().is_some_and(|o| o.len() == 1)
                    && t["functionDeclarations"]
                        .as_array()
                        .is_some_and(|items| items.iter().all(|d| d["name"].is_string()))
            }),
            _ => local_functions(tools, path == "/v1/chat/completions"),
        };
        if !valid {
            return None;
        }
    }
    if !body[input].is_array()
        || ["conversation", "prompt", "web_search_options", "extra_body"]
            .iter()
            .any(|key| body.get(*key).is_some_and(|v| !v.is_null()))
        || !local_text(&body)
        || body.get("n").is_some_and(|v| v != 1)
        || body.get("background").is_some_and(|v| v != false)
        || body
            .get("previous_response_id")
            .is_some_and(|v| !v.is_null())
    {
        return None;
    }
    let map = body.as_object_mut()?;
    for field in [
        "user",
        "metadata",
        "service_tier",
        "prompt_cache_key",
        "prompt_cache_retention",
        "safety_identifier",
        "include_obfuscation",
        "store",
    ] {
        map.remove(field);
    }
    let max = ["max_tokens", "max_output_tokens", "max_completion_tokens"]
        .iter()
        .filter_map(|k| map.remove(*k).and_then(|v| v.as_u64()))
        .fold(max_output, u64::min);
    if max == 0 {
        return None;
    }
    match path {
        "/v1/chat/completions" => {
            map.insert("max_tokens".into(), max.into());
            if stream {
                map.insert("stream_options".into(), json!({"include_usage":true}));
            }
        }
        "/v1/responses" => {
            map.insert("max_output_tokens".into(), max.into());
            map.insert("store".into(), false.into());
        }
        _ if family == "anthropic" => {
            map.insert("max_tokens".into(), max.into());
        }
        _ => {
            if map.contains_key("generation_config") {
                return None;
            }
            let cfg = map
                .entry("generationConfig")
                .or_insert_with(|| json!({}))
                .as_object_mut()?;
            if cfg.get("candidateCount").is_some_and(|v| v != 1)
                || cfg.contains_key("max_output_tokens")
                || cfg.contains_key("candidate_count")
                || cfg
                    .get("responseModalities")
                    .is_some_and(|v| v != &json!(["TEXT"]))
            {
                return None;
            }
            let limit = cfg
                .get("maxOutputTokens")
                .map_or(Some(max), Value::as_u64)?
                .min(max);
            if limit == 0 {
                return None;
            }
            cfg.insert("maxOutputTokens".into(), limit.into());
        }
    }
    Some((serde_json::to_vec(&body).ok()?.into(), stream, model))
}

#[cfg(not(feature = "native-lab"))]
async fn connect(
    host: &'static str,
) -> anyhow::Result<tokio_rustls::client::TlsStream<tokio::net::TcpStream>> {
    use std::net::IpAddr;
    use tokio_rustls::{
        rustls::{pki_types::ServerName, ClientConfig, RootCertStore},
        TlsConnector,
    };
    let destinations: Vec<_> = tokio::net::lookup_host((host, 443))
        .await?
        .filter(|addr| match addr.ip() {
            IpAddr::V4(ip) => {
                !(ip.is_loopback()
                    || ip.is_private()
                    || ip.is_link_local()
                    || ip.is_multicast()
                    || ip.is_unspecified()
                    || ip.is_broadcast()
                    || ip.is_documentation()
                    || ip.octets()[0] == 0)
            }
            IpAddr::V6(ip) => {
                !(ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_multicast()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
                    || ip.to_ipv4_mapped().is_some())
            }
        })
        .take(16)
        .collect();
    anyhow::ensure!(!destinations.is_empty(), "no public destination");
    let tcp = tokio::net::TcpStream::connect(destinations.as_slice()).await?;
    anyhow::ensure!(
        tcp.local_addr()?.ip() != tcp.peer_addr()?.ip(),
        "no local destination"
    );
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let cfg = ClientConfig::builder_with_provider(Arc::new(ninoid_cloud::tls_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from(host)?, tcp)
        .await?)
}

struct Inference<'a> {
    path: &'a str,
    bytes: Bytes,
    stream: bool,
    max: i32,
    model: &'a str,
}
#[cfg(feature = "personal-plan")]
fn plan_limit(body: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct Denial {
        error: Reason,
    }
    #[derive(serde::Deserialize)]
    struct Reason {
        code: String,
    }
    serde_json::from_slice::<Denial>(body)
        .is_ok_and(|d| d.error.code == "subscription_sharing_usage_limit_exceeded")
}

#[cfg(feature = "personal-plan")]
async fn check_limit(g: &Gateway, quota: &crate::personal::Quota, body: Incoming) -> Option<()> {
    use tokio::io::AsyncReadExt;
    let data = Limited::new(body, 16384).collect().await.ok()?.to_bytes();
    if plan_limit(&data) {
        let mut conn =
            crate::connection::contact(g.personal_plan_socket.as_deref()?, quota).await?;
        let _ = conn.read_u8().await.ok()?;
    }
    Some(())
}

async fn infer(
    g: &Gateway,
    proof: &Proof,
    material: Material,
    call: Inference<'_>,
) -> Result<Forwarded, Option<StatusCode>> {
    let Inference {
        path,
        bytes,
        stream,
        max,
        model,
    } = call;
    let _tenant = g
        .active
        .admit(&material.principal, g.per_principal)
        .ok_or(Some(StatusCode::TOO_MANY_REQUESTS))?;
    #[cfg(not(feature = "native-lab"))]
    let tcp = connect(material.host)
        .await
        .map_err(|_| Some(StatusCode::SERVICE_UNAVAILABLE))?;
    #[cfg(feature = "native-lab")]
    let tcp = tokio::net::UnixStream::connect(&g.fixture_socket)
        .await
        .map_err(|_| Some(StatusCode::SERVICE_UNAVAILABLE))?;
    let (mut client, pump) = http1::Builder::new()
        .max_buf_size(32768)
        .handshake(TokioIo::new(tcp))
        .await
        .map_err(|_| Some(StatusCode::SERVICE_UNAVAILABLE))?;
    if !proof.live(&g.db, model).await {
        return Err(Some(StatusCode::FORBIDDEN));
    }
    // Drop the connection immediately on lost lease or timeout.
    let conn = tokio::spawn(pump);
    struct Guard(tokio::task::JoinHandle<hyper::Result<()>>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _guard = Guard(conn);
    let target = match (material.host, path) {
        ("api.deepseek.com", "/v1/messages" | "/v1/messages?beta=true") => "/anthropic/v1/messages",
        ("api.anthropic.com", _) => "/v1/messages",
        _ => path,
    };
    let mut req = Request::post(target).header("host", material.host);
    if model.starts_with("anthropic/") {
        req = req.header("anthropic-version", "2023-06-01");
    }
    let name = match material.host {
        "api.anthropic.com" => "x-api-key",
        "generativelanguage.googleapis.com" => "x-goog-api-key",
        _ => "authorization",
    };
    let req = req
        .header(name, material.authorization)
        .header("connection", "close")
        .header("accept-encoding", "identity")
        .header("content-type", "application/json")
        .body(Full::new(bytes))
        .map_err(|_| Some(StatusCode::BAD_REQUEST))?;
    let r = client.send_request(req).await.map_err(|_| None)?;
    if !r.status().is_success() {
        let denied = matches!(r.status().as_u16(), 400 | 401 | 403 | 404 | 413 | 422 | 429);
        let status = r.status();
        eprintln!("model backend returned {}", status.as_u16());
        #[cfg(feature = "personal-plan")]
        if let (StatusCode::TOO_MANY_REQUESTS, Some(quota)) = (status, material.quota.as_ref()) {
            // Do not expose any upstream error or infer a quota-reset time.
            let _ = timeout(Duration::from_secs(2), check_limit(g, quota, r.into_body())).await;
        }
        return Err(
            denied.then_some(if status == StatusCode::TOO_MANY_REQUESTS {
                status
            } else {
                StatusCode::BAD_GATEWAY
            }),
        );
    }
    let data = Limited::new(r.into_body(), MAX_BODY)
        .collect()
        .await
        .map_err(|_| None)?
        .to_bytes();
    let bill = usage::parse(&data, stream, path, max).ok_or_else(|| {
        eprintln!("model response missing complete receipt");
        None
    })?;
    Ok((data, stream, bill))
}

async fn admit(
    capacity: &tokio::sync::Semaphore,
    wait: Duration,
) -> Option<tokio::sync::SemaphorePermit<'_>> {
    if wait.is_zero() {
        return capacity.try_acquire().ok();
    }
    timeout(wait, capacity.acquire()).await.ok()?.ok()
}

pub async fn serve(req: Request<Incoming>, g: Arc<Gateway>) -> Reply {
    use StatusCode as S;
    if req.method() != "POST" || req.uri().authority().is_some() {
        return reject(S::NOT_FOUND);
    }
    let Some(path) = req.uri().path_and_query().map(|v| v.as_str().to_owned()) else {
        return reject(S::NOT_FOUND);
    };
    let (parts, body) = req.into_parts();
    if parts.headers.contains_key("content-encoding") {
        return reject(S::BAD_REQUEST);
    }
    let Ok(read) = timeout(
        Duration::from_secs(8),
        Limited::new(body, MAX_BODY).collect(),
    )
    .await
    else {
        return reject(S::REQUEST_TIMEOUT);
    };
    let Ok(v) = read else {
        return reject(S::PAYLOAD_TOO_LARGE);
    };
    let Some((data, stream, model)) = accept(&v.to_bytes(), &path, g.max_output) else {
        return reject(S::BAD_REQUEST);
    };
    let Some(proof) = Proof::verify(&parts.headers, &g.signing, &model) else {
        return reject(S::FORBIDDEN);
    };
    // Only authenticated envelopes may queue. Revalidate the lease, claim,
    // grant and budget in reserve() after acquiring a permit, never before.
    let Some(_permit) = admit(&g.capacity, g.admission).await else {
        let mut reply = reject(S::TOO_MANY_REQUESTS);
        reply
            .headers_mut()
            .insert("retry-after", hyper::header::HeaderValue::from_static("1"));
        return reply;
    };
    let max = match proof.reserve(&g.db, &model).await {
        Some(-1) => return reject(S::FORBIDDEN),
        Some(-2) => return reject(S::CONFLICT),
        Some(-4) => return reject(S::PAYMENT_REQUIRED),
        Some(n) if n > 0 => n,
        _ => return reject(S::SERVICE_UNAVAILABLE),
    };
    let material = match proof.connection(&g.db, &model).await {
        Ok(Some(row)) => Material::open(&row, &g, &model, path == "/v1/responses" && stream).await,
        _ => None,
    };
    let Some(material) = material else {
        proof.finish(&g.db, Receipt::Rejected).await;
        return reject(S::FORBIDDEN);
    };
    let result = {
        let until_revoked = async {
            loop {
                sleep(Duration::from_millis(500)).await;
                if !proof.live(&g.db, &model).await {
                    return;
                }
            }
        };
        tokio::select! {
            r=timeout(g.inference_timeout,infer(&g,&proof,material,Inference{path:&path,bytes:data,stream,max,model:&model}))=>r.unwrap_or(Err(None)),
            ()=until_revoked=>{
                proof.finish(&g.db,Receipt::Unknown).await;
                return reject(S::FORBIDDEN)
            }
        }
    };
    let (data, stream, tokens) = match result {
        Ok(r) => r,
        Err(e) => {
            proof
                .finish(
                    &g.db,
                    if e.is_some() {
                        Receipt::Rejected
                    } else {
                        Receipt::Unknown
                    },
                )
                .await;
            return reject(e.unwrap_or(S::BAD_GATEWAY));
        }
    };
    if !proof.live(&g.db, &model).await {
        proof.finish(&g.db, Receipt::Unknown).await;
        return reject(S::FORBIDDEN);
    }
    if !proof.finish(&g.db, Receipt::Settled(tokens)).await {
        return reject(S::SERVICE_UNAVAILABLE);
    }
    Response::builder()
        .header("cache-control", "no-store")
        .header(
            "content-type",
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .body(Full::new(data))
        .expect("constant response")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn admission_expires_without_leaking_capacity() {
        let slots = tokio::sync::Semaphore::new(1);
        let first = admit(&slots, Duration::ZERO).await.unwrap();
        assert!(admit(&slots, Duration::ZERO).await.is_none());
        assert!(admit(&slots, Duration::from_millis(1)).await.is_none());
        let (two, _) = tokio::join!(admit(&slots, Duration::from_secs(1)), async { drop(first) });
        assert!(two.is_some());
        drop(two);
        assert_eq!(slots.available_permits(), 1);
    }
    #[test]
    fn namespaces_only_contain_local_calls() {
        let only = json!([{"type":"namespace","name":"ninoid","tools":[{"type":"function","name":"list_files"}]}]);
        assert!(local_functions(&only, false));
        assert!(!local_functions(&only, true));
        for bad in [
            "web_search",
            "mcp",
            "file_search",
            "custom",
            "code_interpreter",
            "namespace",
        ] {
            assert!(!local_functions(
                &json!([{"type":"namespace","tools":[{"type":bad}]}]),
                false
            ));
        }
        assert!(!local_functions(&json!([{"type":"namespace"}]), false));
        assert!(!local_functions(
            &json!([{"type":"function","tools":[{"type":"web_search"}]}]),
            false
        ));
    }

    #[cfg(feature = "personal-plan")]
    #[test]
    fn pause_only_for_a_positive_plan_quota_response() {
        assert!(plan_limit(
            br#"{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}"#
        ));
        for code in [
            "rate_limit_exceeded",
            "subscription_sharing_usage_unavailable",
            "invalid_grant",
            "usage_limit_exceeded",
        ] {
            let body = json!({"error":{"code":code,"message":"subscription_sharing_usage_limit_exceeded"}});
            assert!(!plan_limit(&serde_json::to_vec(&body).unwrap()));
        }
        assert!(!plan_limit(b"not json"));
    }

    #[test]
    fn wire_route_binds_the_model_and_caps_native_calls() {
        let a=br#"{"model":"sonnet","messages":[],"max_tokens":500,"tools":[{"name":"local","input_schema":{}}]}"#;
        let (body, _, id) = accept(a, "/v1/messages?beta=true", 99).unwrap();
        assert_eq!(id, "anthropic/sonnet");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["max_tokens"],
            99
        );
        assert!(accept(a, "/v1/messages?url=other", 99).is_none());
        assert!(accept(br#"{"model":"x","messages":[],"tools":[{"type":"web_search_20250305","name":"web_search","input_schema":{}}]}"#,"/v1/messages",99).is_none());
        let path = "/v1beta/models/gemini-1:streamGenerateContent?alt=sse";
        let (body, stream, id) = accept(
            br#"{"contents":[],"generationConfig":{"maxOutputTokens":100}}"#,
            path,
            55,
        )
        .unwrap();
        assert!(stream);
        assert_eq!(id, "gemini/gemini-1");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["generationConfig"]["maxOutputTokens"],
            55
        );
        for bad in [
            json!({"tools":[{"googleSearch":{}}]}),
            json!({"model":"other"}),
            json!({"cachedContent":"x"}),
            json!({"generationConfig":{"candidateCount":2}}),
        ] {
            let mut v = bad;
            v["contents"] = json!([]);
            assert!(accept(&serde_json::to_vec(&v).unwrap(), path, 55).is_none());
        }
        assert!(accept(
            br#"{"contents":[]}"#,
            "/v1beta/models/../x:generateContent",
            3
        )
        .is_none());
    }

    #[test]
    fn external_inputs_are_not_text() {
        assert!(!local_text(
            &json!({"messages":[{"content":[{"type":"input_image","image_url":"https://example.invalid/image"}]}]})
        ));
        assert!(!local_text(
            &json!({"tools":[{"type":"mcp","server_url":"https://example.invalid"}]})
        ));
        assert!(local_text(
            &json!({"input":[{"type":"message","content":"what is 17+3"}]})
        ));
    }
}

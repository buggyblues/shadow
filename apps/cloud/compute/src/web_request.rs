//! The public app handler can address a release-local path only. It cannot
//! select a peer, port or protocol. No project credentials, cookies, forwarded
//! headers or ambient proxies cross from the gateway to the application.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Bytes, client::conn::http1, header::CONTENT_TYPE, Method, Request, Uri};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::{net::TcpStream, time::timeout};

pub const MAX_BODY: usize = 96 * 1024;
pub const MAX_RESPONSE: usize = 512 * 1024;
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebRequest {
    pub method: String,
    pub path: String,
    pub data: String,
    pub content_type: String,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebResponse {
    pub status: u16,
    pub content_type: String,
    pub data: String,
}
impl WebRequest {
    pub fn validate(&self) -> Result<Vec<u8>> {
        let uri: Uri = self.path.parse()?;
        ensure!(
            self.path.starts_with('/')
                && !self.path.starts_with("//")
                && !self.path.contains(['\\', '#'])
                && self.path.len() <= 2048
                && uri.authority().is_none()
                && uri.scheme().is_none(),
            "invalid_path"
        );
        ensure!(
            matches!(
                self.method.as_str(),
                "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH"
            ),
            "invalid_method"
        );
        ensure!(
            self.data.len() <= MAX_BODY.div_ceil(3) * 4,
            "body_too_large"
        );
        let bytes = B64.decode(&self.data)?;
        ensure!(
            bytes.len() <= MAX_BODY
                && (bytes.is_empty() || !matches!(self.method.as_str(), "GET" | "HEAD")),
            "invalid_body"
        );
        ensure!(
            matches!(
                self.content_type.as_str(),
                "application/json"
                    | "application/octet-stream"
                    | "text/plain"
                    | "application/x-www-form-urlencoded"
            ),
            "invalid_type"
        );
        Ok(bytes)
    }
    /// Only called by ninoid-guest inside the release network namespace.
    pub async fn local(&self) -> Result<WebResponse> {
        let bytes = self.validate()?;
        timeout(Duration::from_secs(5), async {
            let tcp = TcpStream::connect(("127.0.0.1", 8080)).await?;
            tcp.set_nodelay(true)?;
            let (mut sender, driver) = http1::handshake(TokioIo::new(tcp)).await?;
            tokio::spawn(async move {
                let _ = driver.await;
            });
            let request = Request::builder()
                .method(Method::from_bytes(self.method.as_bytes())?)
                .uri(&self.path)
                .header("Host", "localhost")
                .header(CONTENT_TYPE, &self.content_type)
                .header("Connection", "close")
                .body(Full::new(Bytes::from(bytes)))?;
            let response = sender.send_request(request).await?;
            let status = response.status().as_u16();
            ensure!((200..=599).contains(&status), "invalid_status");
            let content_type = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|h| h.to_str().ok())
                .filter(|v| v.len() <= 192)
                .unwrap_or("application/octet-stream")
                .to_owned();
            let data = Limited::new(response.into_body(), MAX_RESPONSE)
                .collect()
                .await
                .map_err(|_| anyhow::anyhow!("response_limit"))?
                .to_bytes();
            Ok(WebResponse {
                status,
                content_type,
                data: B64.encode(data),
            })
        })
        .await
        .context("application_timeout")?
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn path_only_and_fixed_headers() {
        let mut req = WebRequest {
            method: "GET".into(),
            path: "/ready?q=ok".into(),
            content_type: "application/json".into(),
            data: String::new(),
        };
        assert!(req.validate().is_ok());
        for path in [
            "https://other.invalid/",
            "//external",
            "/bad\r\nHeader: value",
            "*",
            "/a#frag",
            "/a\\b",
        ] {
            req.path = path.into();
            assert!(req.validate().is_err(), "{path}");
        }
        req.path = "/".into();
        req.data = B64.encode(b"test");
        assert!(req.validate().is_err());
        req.method = "POST".into();
        assert!(req.validate().is_ok());
        req.content_type = "text/plain\r\nX: value".into();
        assert!(req.validate().is_err());
    }
}

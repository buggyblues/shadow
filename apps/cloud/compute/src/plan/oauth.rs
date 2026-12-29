//! Fixed public OpenID Connect and Responses endpoints. No provider errors,
//! URLs, JSON, token values or prompt data enter the status channel.
use crate::{
    loopback::{Code, RESOURCE},
    profile::{Profile, Session},
};
use anyhow::{anyhow, ensure, Result};
use openidconnect::{
    core::{CoreIdToken, CoreIdTokenVerifier, CoreJsonWebKeySet, CoreJwsSigningAlgorithm},
    AccessToken, AccessTokenHash, ClientId, IssuerUrl,
};
use reqwest::{Client, RequestBuilder, Response};
use serde::{de::DeserializeOwned, Deserialize};
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zeroize::{Zeroize, Zeroizing};

const ISSUER: &str = "https://auth.openai.com";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const KEYS: &str = "https://auth.openai.com/.well-known/jwks.json";
const MODELS: &str = "https://api.openai.com/v1/models";
const METADATA: &str = "https://auth.openai.com/.well-known/openid-configuration";
const REVOKE: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
pub(crate) struct Provider {
    client: Client,
}
pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn endpoint(url: &'static str) -> String {
    // A lab build can connect only through its private Unix fixture, never
    // through the public network. Production has no endpoint override.
    if cfg!(feature = "native-lab") {
        url.replacen("https://", "http://", 1)
    } else {
        url.to_owned()
    }
}
async fn object<T: DeserializeOwned>(response: Response) -> Result<T> {
    ensure!(
        response.status().as_u16() == 200,
        "provider declined the request"
    );
    decode(response).await
}

async fn decode<T: DeserializeOwned>(mut response: Response) -> Result<T> {
    let mut body = Zeroizing::new(Vec::new());
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("incomplete provider response"))?
    {
        ensure!(
            body.len() + bytes.len() <= 1024 * 1024,
            "oversized provider response"
        );
        body.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&body).map_err(|_| anyhow!("unexpected provider response"))
}
async fn request<T: DeserializeOwned>(builder: RequestBuilder) -> Result<T> {
    object(
        builder
            .send()
            .await
            .map_err(|_| anyhow!("provider unavailable"))?,
    )
    .await
}
#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    #[serde(default)]
    refresh_token: String,
    expires_in: u64,
    token_type: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    earliest_refresh_at: Option<serde_json::Value>,
}
impl Drop for Tokens {
    fn drop(&mut self) {
        self.access_token.zeroize();
        self.refresh_token.zeroize();
        self.id_token.zeroize();
    }
}
impl Tokens {
    fn session(mut self, login: bool, at: u64) -> Result<Session> {
        if login || self.scope.is_some() {
            let has = |s: &str| {
                self.scope
                    .as_deref()
                    .unwrap_or_default()
                    .split_ascii_whitespace()
                    .any(|v| v == s)
            };
            ensure!(
                has("chatgpt.tokens.use.direct") && has("resource.invoke") && has("offline_access"),
                "ChatGPT plan usage was not granted"
            );
        }
        let access = &self.access_token;
        ensure!(
            self.token_type.eq_ignore_ascii_case("bearer")
                && (10..=16384).contains(&access.len())
                && access.as_bytes().iter().all(u8::is_ascii_graphic)
                && (10..=16384).contains(&self.refresh_token.len())
                && cfg!(feature = "native-lab") == access.starts_with("ninoid-fixture-")
                && cfg!(feature = "native-lab")
                    == self.refresh_token.starts_with("ninoid-fixture-"),
            "unusable credentials"
        );
        ensure!(
            (15..=86400).contains(&self.expires_in),
            "invalid token lifetime"
        );
        let earliest = match self.earliest_refresh_at.as_ref() {
            None | Some(serde_json::Value::Null) => at,
            Some(value) => value
                .as_u64()
                .or_else(|| value.as_str()?.parse().ok())
                .ok_or_else(|| anyhow!("unknown refresh window"))?,
        };
        Ok(Session {
            access: std::mem::take(&mut self.access_token),
            refresh: std::mem::take(&mut self.refresh_token),
            expires: at + self.expires_in,
            earliest,
            rotating: false,
            paused: false,
            disconnecting: false,
        })
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RefreshCode {
    Name(String),
    Detail { code: String },
}

#[derive(Deserialize)]
struct RefreshError {
    error: RefreshCode,
}

impl RefreshError {
    fn terminal(&self) -> bool {
        let (RefreshCode::Name(code) | RefreshCode::Detail { code }) = &self.error;
        matches!(
            code.as_str(),
            "invalid_grant"
                | "invalid_refresh_token"
                | "token_expired"
                | "refresh_token_expired"
                | "refresh_token_invalidated"
                | "refresh_token_reused"
        )
    }
}

#[derive(Deserialize)]
struct Models {
    models: Vec<Model>,
}
#[derive(Deserialize)]
struct Model {
    slug: String,
    visibility: Option<String>,
}
#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    revocation_endpoint: String,
}

impl Provider {
    pub fn new(_dir: &Path) -> Result<Self> {
        let builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .retry(reqwest::retry::never());
        #[cfg(feature = "native-lab")]
        let builder = builder.unix_socket(_dir.join("issuer.sock"));
        #[cfg(not(feature = "native-lab"))]
        let builder = builder.https_only(true);
        Ok(Self {
            client: builder
                .build()
                .map_err(|_| anyhow!("cannot initialize TLS"))?,
        })
    }

    pub async fn login(&self, profile: &mut Profile, auth: Code) -> Result<()> {
        let at = now();
        let tokens: Tokens = request(self.client.post(endpoint(TOKEN)).form(&[
            ("grant_type", "authorization_code"),
            ("client_id", &auth.client),
            ("code", &auth.value),
            ("code_verifier", auth.verifier.secret()),
            ("redirect_uri", &auth.redirect),
            ("resource", RESOURCE),
        ]))
        .await?;
        let id: CoreIdToken = tokens
            .id_token
            .as_deref()
            .ok_or_else(|| anyhow!("missing ID token"))?
            .parse()
            .map_err(|_| anyhow!("invalid ID token"))?;
        let keys: CoreJsonWebKeySet = request(self.client.get(endpoint(KEYS))).await?;
        let verifier = CoreIdTokenVerifier::new_public_client(
            ClientId::new(auth.client.clone()),
            IssuerUrl::new(ISSUER.into())?,
            keys,
        )
        .set_allowed_algs([CoreJwsSigningAlgorithm::RsaSsaPkcs1V15Sha256]);
        let invalid = || anyhow!("ID token validation failed");
        let claims = id.claims(&verifier, &auth.nonce).map_err(|_| invalid())?;
        if let Some(hash) = claims.access_token_hash() {
            let computed = AccessTokenHash::from_token(
                &AccessToken::new(tokens.access_token.clone()),
                id.signing_alg().map_err(|_| invalid())?,
                id.signing_key(&verifier).map_err(|_| invalid())?,
            )
            .map_err(|_| invalid())?;
            ensure!(&computed == hash, "token binding failed")
        }
        let subject = claims.subject().as_str();
        ensure!(
            !subject.is_empty()
                && profile.subject.as_deref().is_none_or(|s| s == subject)
                && profile
                    .registration
                    .as_deref()
                    .is_none_or(|c| c == auth.client),
            "account changed"
        );
        // Registration and permission to use the plan are different.
        // Keep only verified account identifiers when consent is declined.
        profile.subject = Some(subject.into());
        profile.registration = Some(auth.client);
        profile.session = Some(tokens.session(true, at)?);
        Ok(())
    }

    pub async fn catalog(&self, token: &str, model: &str) -> Result<()> {
        let list: Models = request(self.client.get(endpoint(MODELS)).bearer_auth(token)).await?;
        ensure!(
            list.models
                .iter()
                .any(|m| m.slug == model && m.visibility.as_deref() == Some("list")),
            "the selected model is not available to this account"
        );
        Ok(())
    }

    // None means the issuer positively confirmed a terminal refresh error.
    // With an ambiguous exchange the stored, in-progress marker must remain.
    pub async fn refresh(&self, client: &str, previous: &Session) -> Result<Option<Session>> {
        let at = now();
        ensure!(at >= previous.earliest, "not yet eligible for refresh");
        let response = self
            .client
            .post(endpoint(TOKEN))
            .form(&[
                ("grant_type", "refresh_token"),
                ("client_id", client),
                ("resource", RESOURCE),
                ("refresh_token", &previous.refresh),
            ])
            .send()
            .await
            .map_err(|_| anyhow!("refresh status unknown"))?;
        if matches!(response.status().as_u16(), 400 | 401 | 403) {
            let error: RefreshError = decode(response).await?;
            ensure!(
                error.terminal(),
                "refresh declined; check client configuration"
            );
            return Ok(None);
        }
        let tokens: Tokens = object(response).await?;
        ensure!(
            tokens.refresh_token != previous.refresh,
            "expected a replacement refresh token"
        );
        tokens.session(false, at).map(Some)
    }

    pub async fn revoke(&self, client: &str, refresh: &str) -> bool {
        for delay in [0, 1, 3] {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            let Ok(meta) = request::<Discovery>(self.client.get(endpoint(METADATA))).await else {
                continue;
            };
            if meta.issuer != ISSUER || meta.revocation_endpoint != REVOKE {
                return false;
            }
            let result = self
                .client
                .post(endpoint(REVOKE))
                .form(&[
                    ("token", refresh),
                    ("token_type_hint", "refresh_token"),
                    ("client_id", client),
                ])
                .send()
                .await;
            if let Ok(response) = result {
                if response.status().as_u16() == 200 {
                    return true;
                }
                if !response.status().is_server_error() {
                    return false;
                }
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tokens(scope: Option<&str>) -> Tokens {
        let prefix = if cfg!(feature = "native-lab") {
            "ninoid-fixture-"
        } else {
            "example-"
        };
        serde_json::from_value(json!({
            "access_token":format!("{prefix}access"),"refresh_token":format!("{prefix}refresh"),
            "token_type":"Bearer","expires_in":3600,"scope":scope,"earliest_refresh_at":800
        }))
        .unwrap()
    }
    #[test]
    fn explicit_permission_at_login_and_no_scope_escalation() {
        for scope in [
            None,
            Some("resource.invoke offline_access chatgpt.tokens.use.direct_other"),
            Some("offline_access chatgpt.tokens.use.direct"),
            Some("resource.invoke chatgpt.tokens.use.direct"),
        ] {
            assert!(tokens(scope).session(true, 100).is_err());
        }
        let scope = "chatgpt.tokens.use.direct resource.invoke offline_access";
        let session = tokens(Some(scope)).session(true, 100).unwrap();
        assert_eq!((session.earliest, session.expires), (800, 3700));
        assert!(!session.paused && !session.rotating && !session.disconnecting);
        assert!(tokens(None).session(false, 100).is_ok());
        assert!(tokens(Some("openid")).session(false, 100).is_err());
    }

    #[test]
    fn only_documented_terminal_refresh_errors_disconnect_the_account() {
        for code in [
            "invalid_grant",
            "invalid_refresh_token",
            "token_expired",
            "refresh_token_expired",
            "refresh_token_invalidated",
            "refresh_token_reused",
        ] {
            for error in [json!(code), json!({"code":code})] {
                let denial: RefreshError = serde_json::from_value(json!({"error":error})).unwrap();
                assert!(denial.terminal());
            }
        }
        for code in [
            "invalid_client",
            "rate_limited",
            "invalid_grant_hidden",
            "temporary_unavailable",
        ] {
            let denial: RefreshError =
                serde_json::from_value(json!({"error":code,"error_description":"invalid_grant"}))
                    .unwrap();
            assert!(!denial.terminal());
        }
    }
}

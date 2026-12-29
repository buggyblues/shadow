//! Ninoid's trusted model boundary. Only a live, reserved turn can address
//! one encrypted ProviderVault record. Never return its secret to the caller.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use hyper::header::HeaderValue;
use ring::aead::{Aad, LessSafeKey, Nonce};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio_postgres::Row;
use zeroize::Zeroizing;

pub struct Material {
    pub host: &'static str,
    pub principal: String,
    pub authorization: HeaderValue,
    #[cfg(feature = "personal-plan")]
    pub quota: Option<crate::personal::Quota>,
}

fn destination(
    vendor: &str,
    provider: &str,
    protocol: &str,
    endpoint: &str,
) -> Option<&'static str> {
    match (vendor, provider, protocol, endpoint) {
        (
            "deepseek",
            "ninoid.model-providers:deepseek",
            "openai-compatible",
            "https://api.deepseek.com/v1",
        ) => Some("api.deepseek.com"),
        ("openai", "ninoid.model-providers:openai", "openai", "https://api.openai.com/v1") => {
            Some("api.openai.com")
        }
        (
            "anthropic",
            "ninoid.model-providers:anthropic",
            "anthropic",
            "https://api.anthropic.com/v1",
        ) => Some("api.anthropic.com"),
        (
            "google",
            "ninoid.model-providers:google",
            "openai-compatible",
            "https://generativelanguage.googleapis.com/v1beta/openai",
        ) => Some("generativelanguage.googleapis.com"),
        _ => None,
    }
}

// Ninoid ProviderVault stores nonce || tag || ciphertext. The associated
// data is the original JSON array, not user-provided routing metadata.
fn unseal(vault: &LessSafeKey, fields: [&str; 5], encoded: &str) -> Option<HeaderValue> {
    if encoded.len() > 8192 {
        return None;
    }
    let mut sealed = Zeroizing::new(STANDARD.decode(encoded).ok()?);
    if sealed.len() <= 28 {
        return None;
    }
    let nonce = Nonce::try_assume_unique_for_key(&sealed[..12]).ok()?;
    let associated = serde_json::to_vec(&[
        "account-model-connection",
        fields[0],
        fields[1],
        fields[2],
        fields[3],
        fields[4],
    ])
    .ok()?;
    sealed[12..].rotate_left(16);
    let key = vault
        .open_in_place(nonce, Aad::from(associated), &mut sealed[12..])
        .ok()?;
    if !(8..=4096).contains(&key.len()) || !key.iter().all(u8::is_ascii_graphic) {
        return None;
    }
    // Lab binaries are deliberately unable to forward real account secrets.
    if cfg!(feature = "native-lab") != key.starts_with(b"ninoid-fixture-") {
        return None;
    }
    bearer(key)
}
fn bearer(key: &[u8]) -> Option<HeaderValue> {
    let mut bytes = Zeroizing::new(Vec::with_capacity(7 + key.len()));
    bytes.extend_from_slice(b"Bearer ");
    bytes.extend_from_slice(key);
    let mut value = HeaderValue::from_bytes(&bytes).ok()?;
    value.set_sensitive(true);
    Some(value)
}

impl Material {
    pub async fn open(
        row: &Row,
        gateway: &crate::Gateway,
        model: &str,
        _plan_compatible: bool,
    ) -> Option<Self> {
        let field = |i| row.try_get::<_, &str>(i).ok();
        let (vendor, id, principal, provider, protocol, endpoint, sealed) = (
            field(0)?,
            field(1)?,
            field(2)?,
            field(3)?,
            field(4)?,
            field(5)?,
            field(6)?,
        );
        match (vendor, model.split_once('/')?.0) {
            ("openai" | "chatgpt" | "deepseek", "openai")
            | ("anthropic" | "deepseek", "anthropic")
            | ("google", "gemini") => (),
            _ => return None,
        }
        #[cfg(feature = "personal-plan")]
        if vendor == "chatgpt" {
            if !_plan_compatible
                || provider != "ninoid.model-providers:chatgpt-plan"
                || protocol != "chatgpt-plan"
                || endpoint != "https://api.openai.com/v1"
            {
                return None;
            }
            let permit = crate::personal::Permit {
                credential: id.into(),
                owner: principal.into(),
                model: model.into(),
                binding: sealed.strip_prefix("ninoid-plan-v1:")?.into(),
            };
            let (authorization, quota) = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                personal_session(gateway.personal_plan_socket.as_deref()?, permit),
            )
            .await
            .ok()??;
            return Some(Self {
                host: "api.openai.com",
                principal: principal.into(),
                authorization,
                quota: Some(quota),
            });
        }
        let vault = &gateway.vault;
        let host = destination(vendor, provider, protocol, endpoint)?;
        let mut authorization =
            unseal(vault, [id, principal, provider, protocol, endpoint], sealed)?;
        if vendor == "anthropic" || vendor == "google" {
            authorization =
                HeaderValue::from_bytes(authorization.as_bytes().strip_prefix(b"Bearer ")?).ok()?;
            authorization.set_sensitive(true);
        }
        Some(Self {
            host,
            principal: principal.into(),
            authorization,
            #[cfg(feature = "personal-plan")]
            quota: None,
        })
    }
}

#[cfg(feature = "personal-plan")]
pub(super) async fn contact(
    socket: &std::path::Path,
    request: &impl serde::Serialize,
) -> Option<tokio::net::UnixStream> {
    use tokio::{io::AsyncWriteExt, net::UnixStream};
    crate::personal::private_socket(socket).ok()?;
    let mut channel = UnixStream::connect(socket).await.ok()?;
    if !crate::personal::own_process(&channel) {
        return None;
    }
    channel
        .write_all(&serde_json::to_vec(request).ok()?)
        .await
        .ok()?;
    channel.shutdown().await.ok()?;
    Some(channel)
}

#[cfg(feature = "personal-plan")]
async fn personal_session(
    socket: &std::path::Path,
    permit: crate::personal::Permit,
) -> Option<(HeaderValue, crate::personal::Quota)> {
    use tokio::io::AsyncReadExt;
    let channel = contact(socket, &permit).await?;
    let mut key = Zeroizing::new(Vec::new());
    channel.take(16385).read_to_end(&mut key).await.ok()?;
    if !(10..=16384).contains(&key.len())
        || !key.iter().all(u8::is_ascii_graphic)
        || cfg!(feature = "native-lab") != key.starts_with(b"ninoid-fixture-")
    {
        return None;
    }
    Some((
        bearer(&key)?,
        crate::personal::Quota {
            permit,
            stamp: crate::personal::stamp(&key),
        },
    ))
}

// Only resident calls take a slot. No permanent or unbounded tenant map.
#[derive(Default)]
pub struct Active(Mutex<HashMap<String, usize>>);
pub struct Permit<'a>(&'a Active, &'a str);
impl Active {
    pub fn admit<'a>(&'a self, principal: &'a str, limit: usize) -> Option<Permit<'a>> {
        let mut counts = self.0.lock().ok()?;
        let count = counts.entry(principal.to_owned()).or_default();
        if *count >= limit {
            return None;
        }
        *count += 1;
        Some(Permit(self, principal))
    }
}
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if let Ok(mut counts) = self.0 .0.lock() {
            if let Some(count) = counts.get_mut(self.1) {
                *count -= 1;
                if *count == 0 {
                    counts.remove(self.1);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::aead::{UnboundKey, AES_256_GCM};
    #[test]
    fn opens_provider_vault_format_only_for_the_original_context() {
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &[3; 32]).unwrap());
        let mut sealed = vec![4; 12];
        let mut plain = if cfg!(feature = "native-lab") {
            b"ninoid-fixture-example".to_vec()
        } else {
            b"test-only-value".to_vec()
        };
        let mut fields = [
            "a",
            "b",
            "ninoid.model-providers:deepseek",
            "openai-compatible",
            "https://api.deepseek.com/v1",
        ];
        let aad=br#"["account-model-connection","a","b","ninoid.model-providers:deepseek","openai-compatible","https://api.deepseek.com/v1"]"#;
        let tag = key
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key([4; 12]),
                Aad::from(aad),
                &mut plain,
            )
            .unwrap();
        sealed.extend_from_slice(tag.as_ref());
        sealed.extend_from_slice(&plain);
        let encoded = STANDARD.encode(&sealed);
        assert!(unseal(&key, fields, &encoded).unwrap().is_sensitive());
        sealed[22] ^= 1;
        assert!(unseal(&key, fields, &STANDARD.encode(sealed)).is_none());
        fields[1] = "another-owner";
        assert!(unseal(&key, fields, &encoded).is_none());
        assert!(destination(
            "deepseek",
            fields[2],
            fields[3],
            "https://example.invalid/v1"
        )
        .is_none());
        assert!(destination(
            "deepseek",
            fields[2],
            fields[3],
            "https://api.deepseek.com/v1"
        )
        .is_some());
    }
    #[test]
    fn releases_one_principal_independently() {
        let slots = Active::default();
        let slot = slots.admit("alice", 1).unwrap();
        assert!(slots.admit("alice", 1).is_none());
        assert!(slots.admit("bob", 1).is_some());
        drop(slot);
        assert!(slots.0.lock().unwrap().is_empty());
    }
}

//! Application configuration is deliberately outside the source manifest. Only the
//! controller has the key. A node receives values for its own launch, never the key.
use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ring::{aead, hmac};
use workload::Environment;
use zeroize::Zeroizing;

fn key() -> Result<Zeroizing<Vec<u8>>> {
    let bytes = Zeroizing::new(endpoint::private(std::path::Path::new("app.key"))?);
    ensure!(bytes.len() == 64, "application key unavailable");
    Ok(bytes)
}

fn cipher(material: &[u8]) -> Result<aead::LessSafeKey> {
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &material[..32]).map_err(|_| anyhow!("key"))?,
    ))
}

fn seal(material: &[u8], aad: &[u8], vars: &Environment) -> Result<String> {
    let nonce: [u8; 12] = rand::random();
    let mut bytes = Zeroizing::new(serde_json::to_vec(vars)?);
    cipher(material)?
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(aad),
            &mut *bytes,
        )
        .map_err(|_| anyhow!("seal"))?;
    let mut envelope = nonce.to_vec();
    envelope.extend_from_slice(&bytes);
    Ok(B64.encode(envelope))
}
fn open(material: &[u8], aad: &[u8], sealed: &str) -> Result<Environment> {
    let mut buf = Zeroizing::new(B64.decode(sealed)?);
    ensure!(buf.len() >= 28, "short envelope");
    let (nonce, data) = buf.split_at_mut(12);
    let plaintext = cipher(material)?
        .open_in_place(
            aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| anyhow!("nonce"))?,
            aead::Aad::from(aad),
            data,
        )
        .map_err(|_| anyhow!("environment binding"))?;
    let values: Environment = serde_json::from_slice(plaintext)?;
    values.validate()?;
    Ok(values)
}

pub(super) fn prepare(q: &Value, scope: &Scope<'_>) -> Result<(String, Option<String>)> {
    let Some(env) = q.get("environment") else {
        return Ok((digest(serde_json::to_vec(q)?), None));
    };
    let vars: Environment = serde_json::from_value(env.clone())?;
    ensure!(scope.kind == Kind::App, "application only");
    vars.validate()?;
    if vars.is_empty() {
        return Ok((digest(serde_json::to_vec(q)?), None));
    }
    let next = q["version"]
        .as_i64()
        .and_then(|n| n.checked_add(1))
        .context("version")?;
    let identity = (scope.tenant, scope.project, scope.name, next);
    let aad = serde_json::to_vec(&identity)?;
    let material = key()?;
    let mac = hmac::Key::new(hmac::HMAC_SHA256, &material[32..]);
    let payload = Zeroizing::new(serde_json::to_vec(q)?);
    let fingerprint = B64.encode(hmac::sign(&mac, &payload).as_ref());
    Ok((fingerprint, Some(seal(&material, &aad, &vars)?)))
}

fn decode(value: Value) -> Result<Value> {
    let material = key()?;
    let aad = serde_json::to_vec(&value["identity"])?;
    let vars = open(&material, &aad, value["data"].as_str().context("box")?)?;
    Ok(serde_json::to_value(vars)?)
}

pub(crate) fn supply(reply: &mut Value) {
    // Handle each assignment independently. A missing key may never start the
    // affected program without its variables or stall an unrelated assignment.
    let Some(items) = reply.get_mut("items").and_then(Value::as_array_mut) else {
        return;
    };
    for item in items {
        let Some(service) = item.get_mut("service").and_then(Value::as_object_mut) else {
            continue;
        };
        if let Some(envelope) = service.remove("sealed").filter(|v| !v.is_null()) {
            match decode(envelope) {
                Ok(vars) => {
                    service.insert("environment".into(), vars);
                }
                Err(_) => {
                    service.remove("manifest");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn variables_are_bound_to_exact_application_and_release() -> Result<()> {
        let material = [42; 64];
        let vars: Environment = serde_json::from_value(json!({"API_KEY":"one-use-test-value"}))?;
        let aad = b"owner/project/app1/2";
        let envelope = seal(&material, aad, &vars)?;
        assert_ne!(envelope, seal(&material, aad, &vars)?);
        assert_eq!(
            open(&material, aad, &envelope)?.0["API_KEY"],
            "one-use-test-value"
        );
        for other in [
            "other/project/app1/2",
            "owner/project/app2/2",
            "owner/project/app1/3",
        ] {
            assert!(open(&material, other.as_bytes(), &envelope).is_err());
        }
        assert!(!format!("{vars:?}").contains("one-use"));
        for k in [
            "PATH",
            "LD_PRELOAD",
            "NINOID_VERSION",
            "NODE_OPTIONS",
            "HOST",
            "PYTHONHOME",
            "ENV",
        ] {
            let env = Environment(std::collections::BTreeMap::from([(
                k.into(),
                "untrusted".into(),
            )]));
            assert!(env.validate().is_err());
        }
        Ok(())
    }
}

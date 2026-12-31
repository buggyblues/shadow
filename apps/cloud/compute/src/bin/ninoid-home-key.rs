//! Offline rotation of NPH3 private home wrapping keys. This role receives
//! only sealed keys and payload hashes, never a user's encrypted profile.
#[path = "../native/local.rs"]
mod local;
use anyhow::{anyhow, ensure, Context, Result};
use clap::Parser;
use ring::{
    aead, hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fmt::Write,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

#[derive(Parser)]
struct Args {
    /// Absolute path of the current private 32-byte binary key.
    #[arg(long)]
    from_key: PathBuf,
    /// Separate file for the next independent private key. Back it up first.
    #[arg(long)]
    to_key: PathBuf,
    /// Commit the verified rotation in one transaction. Default is a dry run.
    #[arg(long)]
    apply: bool,
}

#[path = "../native/binary_key.rs"]
mod binary_key;
fn root(path: &Path) -> Result<hmac::Key> {
    let buf = binary_key::read_key(path)?;
    Ok(hmac::Key::new(hmac::HMAC_SHA256, &*buf))
}
fn hex(data: &[u8]) -> String {
    let mut text = String::with_capacity(2 * data.len());
    for b in data {
        write!(text, "{b:02x}").unwrap();
    }
    text
}
fn fingerprint(key: &hmac::Key) -> String {
    hex(hmac::sign(key, b"private-home-v3/cluster").as_ref())
}
fn derive(root: &hmac::Key, domain: &str) -> Result<aead::LessSafeKey> {
    aead::UnboundKey::new(
        &aead::AES_256_GCM,
        hmac::sign(root, domain.as_bytes()).as_ref(),
    )
    .map(aead::LessSafeKey::new)
    .map_err(|_| anyhow!("key unavailable"))
}

fn unwrap_key(key: &aead::LessSafeKey, aad: &[u8], wrapper: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(wrapper.len() == 60, "invalid header");
    let nonce = aead::Nonce::try_assume_unique_for_key(&wrapper[..12])
        .map_err(|_| anyhow!("invalid nonce"))?;
    // Node writes the authentication tag before the ciphertext.
    let mut bytes = Zeroizing::new(Vec::with_capacity(48));
    bytes.extend_from_slice(&wrapper[28..]);
    bytes.extend_from_slice(&wrapper[12..28]);
    let data = key
        .open_in_place(nonce, aead::Aad::from(aad), &mut bytes)
        .map_err(|_| anyhow!("checkpoint authentication failed"))?;
    ensure!(data.len() == 32, "invalid data key");
    bytes.truncate(32);
    Ok(bytes)
}
fn rewrap(
    old: &hmac::Key,
    next: &hmac::Key,
    domain: &str,
    aad: &[u8],
    wrapper: &[u8],
) -> Result<Vec<u8>> {
    let key = unwrap_key(&derive(old, domain)?, aad, wrapper)?;
    let mut buf = key.clone();
    let mut nonce = [0u8; 12];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| anyhow!("randomness unavailable"))?;
    let recipient = derive(next, domain)?;
    let tag = recipient
        .seal_in_place_separate_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(aad),
            &mut buf,
        )
        .map_err(|_| anyhow!("key rotation failed"))?;
    let out = [nonce.as_slice(), tag.as_ref(), buf.as_slice()].concat();
    ensure!(
        unwrap_key(&recipient, aad, &out)? == key,
        "failed key verification"
    );
    Ok(out)
}

const ROLE: &str = "
SELECT NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  AND NOT has_schema_privilege('public','CREATE')
  AND NOT EXISTS (SELECT FROM unnest(ARRAY['cloud_workstations','cloud_computer_private_homes',
        'cloud_private_home_policy','cloud_computers']) r(name)
      WHERE has_table_privilege('public.'||r.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
         OR has_any_column_privilege('public.'||r.name,'SELECT,INSERT,UPDATE'))
  AND has_function_privilege('public.private_home_headers_v1(text)','EXECUTE')
  AND has_function_privilege('public.private_home_rewrap_v1(text,text,jsonb)','EXECUTE')
FROM pg_catalog.pg_roles WHERE rolname=current_user";

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = Args::parse();
    let old = root(&args.from_key)?;
    let next = root(&args.to_key)?;
    let from = fingerprint(&old);
    let to = fingerprint(&next);
    ensure!(from != to, "separate keys required");
    let config = std::env::var("DATABASE_URL")?
        .parse::<tokio_postgres::Config>()
        .map_err(|_| anyhow!("invalid database configuration"))?;
    ensure!(
        local::local_ledger(&config),
        "loopback or Unix socket required"
    );
    let (mut db, connection) = config
        .connect(tokio_postgres::NoTls)
        .await
        .map_err(|_| anyhow!("database unavailable"))?;
    tokio::spawn(connection);
    let tx = db.transaction().await?;
    tx.batch_execute("SET LOCAL search_path = pg_catalog, public, pg_temp; SET LOCAL statement_timeout='60s'; SET LOCAL lock_timeout='2s'; SET LOCAL idle_in_transaction_session_timeout='60s'").await?;
    let permitted: bool = tx.query_one(ROLE, &[]).await?.try_get(0)?;
    ensure!(
        permitted,
        "a dedicated EXECUTE-only home rotation role is required"
    );
    let rows=tx.query("SELECT * FROM public.private_home_headers_v1($1)", &[&from])
        .await.map_err(|_|anyhow!("cannot obtain private headers: verify current key, stopped desktops and complete NPH3 checkpoints"))?;
    let mut changes = Vec::with_capacity(rows.len());
    for row in rows {
        let id: &str = row.try_get("machine")?;
        let owner: &str = row.try_get("owner_id")?;
        let workspace: &str = row.try_get("workspace")?;
        let anchor: &str = row.try_get("checkpoint")?;
        let digest: &str = row.try_get("cipher_digest")?;
        let wrapper: &[u8] = row.try_get("wrapped")?;
        let domain = format!("private-home-v3/key/{id}/{owner}/{workspace}");
        let aad = format!("private-home-v3/wrap/{anchor}/{digest}");
        let updated = rewrap(&old, &next, &domain, aad.as_bytes(), wrapper)?;
        changes.push(
            serde_json::json!({"id":id,"anchor":anchor,"wrapper":hex(&updated),"digest":digest}),
        );
    }
    let count = changes.len();
    let body = serde_json::Value::Array(changes);
    // Exercise the same SQL guards and post-write checks during rehearsal.
    let updated: i32 = tx
        .query_one(
            "SELECT public.private_home_rewrap_v1($1,$2,$3)",
            &[&from, &to, &body],
        )
        .await
        .map_err(|_| anyhow!("rotation failed; transaction aborted"))?
        .try_get(0)?;
    ensure!(updated as usize == count, "incomplete rotation");
    let check = tx
        .query("SELECT * FROM public.private_home_headers_v1($1)", &[&to])
        .await
        .map_err(|_| anyhow!("rotation verification failed"))?;
    ensure!(check.len() == count, "checkpoint count changed");
    for (row, item) in check
        .iter()
        .zip(body.as_array().context("missing headers")?)
    {
        let id: &str = row.try_get("machine")?;
        let anchor: &str = row.try_get("checkpoint")?;
        let data: &[u8] = row.try_get("wrapped")?;
        let digest: &str = row.try_get("cipher_digest")?;
        ensure!(
            id == item["id"]
                && anchor == item["anchor"]
                && digest == item["digest"]
                && hex(data) == item["wrapper"],
            "rotation verification failed"
        );
    }
    if args.apply {
        tx.commit()
            .await
            .map_err(|_| anyhow!("commit uncertain; verify active key before switching nodes"))?;
    } else {
        tx.rollback().await?;
    }
    println!("verified={count} committed={}", args.apply);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_data_key_and_binds_scope_and_snapshot() {
        let old = hmac::Key::new(hmac::HMAC_SHA256, &[5; 32]);
        let new = hmac::Key::new(hmac::HMAC_SHA256, &[8; 32]);
        let domain = "private-home-v3/key/desktop/owner/workspace";
        let aad = b"private-home-v3/wrap/checkpoint/hash";
        let input = [9; 32];
        let mut bytes = input;
        let nonce = [7; 12];
        let tag = derive(&old, domain)
            .unwrap()
            .seal_in_place_separate_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(aad.as_slice()),
                &mut bytes,
            )
            .unwrap();
        let wrapper = [nonce.as_slice(), tag.as_ref(), bytes.as_slice()].concat();
        let result = rewrap(&old, &new, domain, aad, &wrapper).unwrap();
        assert_ne!(result, wrapper);
        assert_eq!(
            unwrap_key(&derive(&new, domain).unwrap(), aad, &result)
                .unwrap()
                .as_slice(),
            input
        );
        for (key, scope, associated, header) in [
            (&old, domain, aad.as_slice(), result.as_slice()),
            (&new, "another account", aad, &result),
            (&new, domain, b"other checkpoint", &result),
            (&new, domain, aad, &result[..59]),
        ] {
            assert!(unwrap_key(&derive(key, scope).unwrap(), associated, header).is_err());
        }
    }
}

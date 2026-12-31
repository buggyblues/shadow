//! An optional single-owner broker. No hosted or self-hosted process can
//! select a provider URL, socket path or account from a model request.
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::{os::unix::fs::MetadataExt, path::Path};
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Permit {
    pub credential: String,
    pub owner: String,
    pub model: String,
    pub binding: String,
}
// Bind delayed quota notifications to the exact session that sent the
// request. No token, upstream body, or user-controlled string in this RPC.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Quota {
    pub permit: Permit,
    pub stamp: [u8; 32],
}
pub(crate) fn stamp(access: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(access).into()
}

pub(crate) fn private_socket(path: &Path) -> Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("missing socket directory"))?;
    let m = dir.symlink_metadata()?;
    ensure!(
        path.is_absolute()
            && dir.canonicalize()? == dir
            && m.is_dir()
            && m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o077 == 0,
        "expected private socket directory"
    );
    Ok(())
}
pub(crate) fn own_process(stream: &tokio::net::UnixStream) -> bool {
    stream
        .peer_cred()
        .is_ok_and(|cred| cred.uid() == unsafe { libc::geteuid() })
}

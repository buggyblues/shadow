//! Shared, deliberately small contract between Ninoid client, controller and guest.
use serde_json::Value;
use sha2::{Digest, Sha256};

/// All private clients and servers use the same explicit Cargo-selected
/// provider. The pinned ring backend does not offer post-quantum groups.
#[allow(deprecated)]
pub fn tls_provider() -> tokio_rustls::rustls::crypto::CryptoProvider {
    tokio_rustls::rustls::crypto::ring::default_provider()
}

pub const VERSION: i64 = 1;
pub const MAX_FILES: usize = 96;
pub const MAX_ASSET: usize = 8 * 1024 * 1024;
pub const CHUNK: usize = 64 * 1024;
pub const MAX_FILE: usize = 96 * 1024;
pub const MAX_WORKSPACE: usize = 256 * 1024;
pub const MAX_FRAME: usize = 2 * 1024 * 1024;

pub fn digest(s: impl AsRef<[u8]>) -> String {
    Sha256::digest(s.as_ref())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub fn random_token() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|v| format!("{v:02x}")).collect()
}
pub fn identifier(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}
// A runtime binding can be longer than a public computer name.
pub fn valid_binding(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}
// File names are portable logical keys, never filesystem paths on the host.
pub fn file_name(name: &str) -> bool {
    (1..=192).contains(&name.len())
        && name.split('/').all(|part| {
            !matches!(part, "" | ".." | ".")
                && !part.contains(['\\', ':'])
                && !part.chars().any(char::is_control)
        })
}
pub fn file_size(files: &Value) -> usize {
    files
        .as_object()
        .map(|m| m.values().filter_map(Value::as_str).map(str::len).sum())
        .unwrap_or_default()
}
pub fn verified_chunk(v: &Value, offset: usize) -> anyhow::Result<Vec<u8>> {
    use anyhow::{ensure, Context};
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    ensure!(v["offset"] == offset, "offset_mismatch");
    let encoded = v["data"].as_str().context("missing_data")?;
    ensure!(encoded.len() <= CHUNK.div_ceil(3) * 4, "chunk_size");
    let raw = B64.decode(encoded)?;
    ensure!(
        !raw.is_empty() && raw.len() <= CHUNK && v["sha256"] == digest(&raw),
        "checksum_mismatch"
    );
    Ok(raw)
}

pub const MAX_REPORT: usize = 8192;
pub fn document_name(tool: &str, name: &str) -> bool {
    let (prefix, suffixes): (&str, &[&str]) = match tool {
        "input.read" => ("inputs/", &["txt", "csv", "json", "md"]),
        "report.create" => ("reports/", &["md"]),
        _ => return false,
    };
    let Some((base, ext)) = name.strip_prefix(prefix).and_then(|s| s.rsplit_once('.')) else {
        return false;
    };
    suffixes.contains(&ext)
        && (1..=48).contains(&base.len())
        && base.as_bytes()[0].is_ascii_alphanumeric()
        && base
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub fn document_input(tool: &str, input: &Value) -> bool {
    let Some(args) = input.as_object() else {
        return false;
    };
    input["name"]
        .as_str()
        .is_some_and(|name| document_name(tool, name))
        && match tool {
            "input.read" => args.len() == 1,
            "report.create" => {
                args.len() == 2
                    && input["text"].as_str().is_some_and(|s| {
                        !s.trim().is_empty() && s.len() <= MAX_REPORT && !s.contains('\0')
                    })
            }
            _ => false,
        }
}
pub const TOOLS: &[&str] = &[
    "input.read",
    "report.create",
    "file.put",
    "file.get",
    "file.list",
    "file.remove",
    "text.stats",
    "text.search",
    "project.digest",
    "asset.digest",
    "media.thumbnail",
    "media.preview",
    "agent.verify",
    "system.info",
];
pub fn valid_tool(tool: &str) -> bool {
    TOOLS.contains(&tool)
}

/// Only positive, explicit server backpressure is retryable. A completed
/// or uncertain job is never retried. Honor the floor with a jittered cap.
pub fn retry_delay(error: &Value, attempt: u32) -> Option<u64> {
    if !error.get("error").is_some_and(Value::is_string) {
        return None;
    }
    let floor = error["retryAfterMs"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 60_000)?;
    let upper = floor
        .saturating_mul(1 << attempt.min(5))
        .clamp(floor, 8_000.max(floor));
    let lower = floor.max(upper * 3 / 4);
    Some(rand::random_range(lower..=upper + 150))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_path_tricks() {
        for path in [
            "/root",
            "../test",
            "a/../b",
            "a//b",
            "C:\\windows",
            "a/./b",
            "a/",
            "a\0b",
        ] {
            assert!(!file_name(path));
        }
        for path in ["README.md", "素材/样例.tsv", ".config/tool.json"] {
            assert!(file_name(path));
        }
    }
    #[test]
    fn ids_and_tokens() {
        assert!(identifier("t-1"));
        for item in ["", "../", "a/b", "t x", "-flag", "_"] {
            assert!(!identifier(item))
        }
        let a = random_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, random_token());
    }
    #[test]
    fn retry_is_bounded() {
        use serde_json::json;
        for r in [
            json!({"state":"unknown","retryAfterMs":150}),
            json!({"error":"quota"}),
            json!({"error":"denied","retryAfterMs":0}),
        ] {
            assert_eq!(retry_delay(&r, 1), None);
        }
        let q = json!({"error":"tenant_full","retryAfterMs":500});
        assert!((500..=650).contains(&retry_delay(&q, 0).unwrap()));
        assert!((6000..=8150).contains(&retry_delay(&q, u32::MAX).unwrap()));
    }
    #[test]
    fn no_command_tool() {
        assert!(!valid_tool("shell"));
        assert!(!valid_tool("docker.run"));
    }
}

pub mod scheduler;

pub mod workload;

pub mod web_request;

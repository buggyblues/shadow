//! Immutable 64 KiB upload chunks. Both server and CLI verify the whole object.
//! No server-supplied name is ever interpreted as a client filesystem path.
use crate::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use clap::Subcommand;
use std::path::{Path, PathBuf};

#[derive(Subcommand)]
pub enum Assets {
    List {
        computer: String,
    },
    Status {
        computer: String,
        asset: String,
    },
    /// Repeat with the same name and bytes to resume a partial transfer
    Put {
        computer: String,
        asset: String,
        source: String,
    },
    /// Verify chunk and full-object digests before creating a new local file
    Get {
        computer: String,
        asset: String,
        destination: PathBuf,
    },
    Delete {
        computer: String,
        asset: String,
        #[arg(long)]
        confirm: String,
    },
}

pub async fn execute(operation: Assets, home: &Path, profile: &str) -> Result<Value> {
    let (computer, asset, op) = match &operation {
        Assets::List { computer } => (computer, "", "asset.list"),
        Assets::Put {
            computer, asset, ..
        } => (computer, asset.as_str(), "asset.begin"),
        Assets::Status { computer, asset }
        | Assets::Get {
            computer, asset, ..
        }
        | Assets::Delete {
            computer, asset, ..
        } => (computer, asset.as_str(), "asset.status"),
    };
    let mut q = json!({"op":op,"computer":computer,"asset":asset});
    let bytes = if let Assets::Put { source, .. } = &operation {
        let data = cli::bytes(source, MAX_ASSET)?;
        ensure!(!data.is_empty(), "empty asset");
        q["bytes"] = json!(data.len());
        q["sha256"] = json!(digest(&data));
        data
    } else {
        vec![]
    };
    let cwd = env::current_dir()?;
    env::set_current_dir(home)?;
    let token = cli::local_profile(profile)?;
    let mut socket = timeout(Duration::from_secs(5), control::connect()).await??;
    macro_rules! send {
        ($body:expr) => {{
            let mut body = $body;
            body["token"] = json!(&token);
            let reply = control::exchange(&mut socket, &body).await?;
            if reply.get("error").is_some() {
                return Ok(reply);
            }
            reply
        }};
    }
    let mut info = send!(q);
    if matches!(operation, Assets::List { .. } | Assets::Status { .. }) {
        return Ok(info);
    }
    let upload = info["id"].as_i64().context("upload id")?;
    let size = info["bytes"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= MAX_ASSET as u64)
        .context("invalid size")? as usize;
    let mut req = json!({"upload":upload,"computer":computer,"asset":asset});
    match &operation {
        Assets::Put { .. } => {
            ensure!(
                size == bytes.len() && digest(&bytes) == info["sha256"],
                "upload identity mismatch"
            );
            let resumed = info["received"].as_u64().context("offset")? as usize;
            ensure!(
                resumed <= size && (resumed == size || resumed.is_multiple_of(CHUNK)),
                "invalid offset"
            );
            for pos in (resumed..size).step_by(CHUNK) {
                let block = &bytes[pos..size.min(pos + CHUNK)];
                let part = json!({"op":"asset.part","computer":computer,"asset":asset,"upload":upload,"offset":pos,
                    "data":B64.encode(block),"sha256":digest(block)});
                let result = send!(part);
                ensure!(
                    result["id"] == upload
                        && result["received"]
                            .as_u64()
                            .is_some_and(|n| n >= (pos + block.len()) as u64),
                    "chunk not acknowledged"
                );
            }
            req["op"] = json!("asset.finish");
            info = send!(req);
            ensure!(
                info["complete"] == true && digest(bytes) == info["sha256"],
                "incomplete upload"
            );
            info["resumedFrom"] = json!(resumed);
        }
        Assets::Get { destination, .. } => {
            ensure!(info["complete"] == true, "incomplete asset");
            req["op"] = json!("asset.read");
            let mut content = Vec::with_capacity(size);
            for pos in (0..size).step_by(CHUNK) {
                req["offset"] = json!(pos);
                let result = send!(req.clone());
                let block = verified_chunk(&result, pos)?;
                ensure!(block.len() == CHUNK.min(size - pos), "short chunk");
                content.extend(block);
            }
            ensure!(
                digest(&content) == info["sha256"],
                "asset checksum mismatch"
            );
            cli::write_new(&cwd.join(destination), &content)?;
        }
        Assets::Delete { confirm, .. } => {
            req["op"] = json!("asset.delete");
            req["confirm"] = json!(confirm);
            info = send!(req);
        }
        _ => unreachable!(),
    }
    Ok(info)
}

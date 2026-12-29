//! Transfer a home revision through the existing node lease. A relay sees
//! one verified chunk at a time. Neither side accepts paths from this wire.
use super::*;
use sha2::{Digest, Sha256};

pub(super) fn mounts(w: &Work) -> Result<Value> {
    let mut mounts = json!({"/tmp":"rw,nosuid,nodev,noexec,mode=1777,size=32m"});
    if w.storage_mib > 0 {
        ensure!(
            w.service.is_none()
                && matches!(w.storage_mib, 8 | 16 | 32 | 64)
                && w.mem >= w.storage_mib * 4,
            "invalid_storage"
        );
        mounts["/data"] = json!(format!(
            "rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000,size={}m",
            w.storage_mib
        ));
    }
    Ok(mounts)
}

pub(super) struct Transfer<'a> {
    pub work: &'a Work,
    pub reader: &'a node::Reader,
    pub cid: &'a str,
    pub binding: &'a str,
    pub seq: i64,
}
impl Transfer<'_> {
    async fn exchange(&self, direction: &str, offset: usize, chunk: Value) -> Result<Value> {
        let (reply, rx) = tokio::sync::oneshot::channel();
        let q = json!({"drive":direction,"computer":self.work.id,"gen":self.work.gen,"cid":self.cid,
                     "seq":self.seq,"offset":offset,"chunk":chunk});
        self.reader
            .send((q, reply))
            .await
            .map_err(|_| anyhow!("reader_closed"))?;
        rx.await.context("drive_channel")
    }

    pub async fn restore(&self, stream: &mut Channel, request: &Value) -> Result<()> {
        let size = request["driveBytes"].as_u64().context("drive_length")? as usize;
        ensure!(
            size <= self.work.storage_mib as usize * 1048576,
            "drive_limit"
        );
        for pos in (0..size).step_by(CHUNK) {
            let mut chunk = self.exchange("read", pos, Value::Null).await?;
            let n = verified_chunk(&chunk, pos)?.len();
            ensure!(n == CHUNK.min(size - pos), "drive_length");
            chunk["op"] = json!("drive");
            chunk["action"] = json!("upload");
            chunk["binding"] = json!(self.binding);
            chunk["seq"] = json!(self.seq);
            chunk["storageMiB"] = json!(self.work.storage_mib);
            stream.write(&chunk).await?;
            let reply = stream.next().await?;
            ensure!(
                reply["seq"] == self.seq && reply["received"] == pos + n,
                "drive_upload"
            );
        }
        Ok(())
    }

    pub async fn checkpoint(&self, stream: &mut Channel, manifest: &Value) -> Result<()> {
        let size = manifest["bytes"].as_u64().context("drive_length")? as usize;
        ensure!(
            size <= self.work.storage_mib as usize * 1048576,
            "drive_limit"
        );
        let mut hash = Sha256::new();
        for pos in (0..size).step_by(CHUNK) {
            stream.write(&json!({"op":"drive","action":"download","offset":pos,"seq":self.seq,"binding":self.binding})).await?;
            let chunk = stream.next().await?;
            ensure!(
                chunk["seq"] == self.seq && chunk["op"] == "drive",
                "drive_reply"
            );
            let data = verified_chunk(&chunk, pos)?;
            let n = data.len();
            ensure!(n == CHUNK.min(size - pos), "drive_length");
            hash.update(data);
            let receipt = self.exchange("write", pos, chunk).await?;
            ensure!(receipt["received"] == pos + n, "drive_commit");
        }
        let got = hash
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        ensure!(manifest["sha256"] == got, "drive_checksum");
        Ok(())
    }
}

pub(super) fn unchanged(request: &Value, manifest: &Value) -> bool {
    request["automatic"] == true
        && request["driveHash"].as_str().is_some_and(|v| v.len() == 64)
        && request["driveBytes"].is_u64()
        && request["driveHash"] == manifest["sha256"]
        && request["driveBytes"] == manifest["bytes"]
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reuse_requires_a_matching_automatic_save() {
        let key = digest("sample");
        let value = json!({"bytes":6,"sha256":key});
        let mut request = json!({"automatic":true,"driveBytes":6,"driveHash":key});
        assert!(unchanged(&request, &value));
        for wrong in [
            json!({"bytes":7,"sha256":key}),
            json!({"bytes":6,"sha256":digest("update")}),
            json!({}),
        ] {
            assert!(!unchanged(&request, &wrong));
        }
        request["automatic"] = json!(false);
        assert!(!unchanged(&request, &value));
        assert!(!unchanged(&json!({"automatic":true}), &json!({})));
    }
}

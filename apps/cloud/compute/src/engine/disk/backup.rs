//! Operator-only offline backup sets. The operator, never the archive, chooses
//! the image. Home contents pass through a private stdin/stdout pipe. The new
//! cluster must remain paused with credentials invalidated until all homes are
//! imported and a human explicitly enrolls a node.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    process::Stdio,
};

const MAX_HOMES: usize = 256;
const MAX_MANIFEST: u64 = 128 * 1024;
const MANIFEST: &str = "manifest.json";
const DATABASE: &str = "compute.dump";

#[derive(Serialize, Deserialize, Debug, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct Receipt {
    bytes: u64,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Set {
    version: u32,
    database: Receipt,
    homes: BTreeMap<i64, Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota: Option<pool::Contract>,
}

fn private_directory(root: &Path) -> Result<()> {
    let m = root.symlink_metadata()?;
    ensure!(
        root.is_absolute() && m.is_dir() && m.mode() & 0o777 == 0o700,
        "private_backup_directory_required"
    );
    Ok(())
}
fn open(root: &Path, name: &str) -> Result<File> {
    let f = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(name))?;
    let m = f.metadata()?;
    ensure!(
        m.is_file()
            && m.mode() & 0o777 == 0o600
            && m.nlink() == 1
            && m.uid() == root.metadata()?.uid(),
        "private_backup_member_required"
    );
    Ok(f)
}
fn create(root: &Path, name: &str) -> Result<File> {
    Ok(OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(root.join(name))?)
}
fn receipt(root: &Path, name: &str) -> Result<Receipt> {
    let mut file = open(root, name)?;
    let before = file.metadata()?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    let mut bytes = 0;
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        bytes += n as u64;
    }
    let after = file.metadata()?;
    ensure!(
        bytes > 0
            && bytes == before.len()
            && bytes == after.len()
            && before.modified()? == after.modified()?,
        "backup_changed"
    );
    Ok(Receipt {
        bytes,
        sha256: hash.finalize().iter().map(|b| format!("{b:02x}")).collect(),
    })
}
fn name(id: i64) -> String {
    format!("home-{id}.tar")
}
fn checked(root: &Path) -> Result<Set> {
    private_directory(root)?;
    let file = open(root, MANIFEST)?;
    ensure!(
        file.metadata()?.len() <= MAX_MANIFEST,
        "backup_manifest_size"
    );
    let snapshot: Set = serde_json::from_reader(file.take(MAX_MANIFEST + 1))?;
    ensure!(
        snapshot.version == 1
            && snapshot.homes.len() <= MAX_HOMES
            && snapshot.homes.keys().all(|id| *id > 0),
        "unsupported_backup"
    );
    ensure!(
        snapshot.database == receipt(root, DATABASE)?,
        "backup_database_mismatch"
    );
    for (id, expected) in &snapshot.homes {
        ensure!(
            &receipt(root, &name(*id))? == expected,
            "backup_disk_mismatch"
        );
    }
    ensure!(
        fs::read_dir(root)?.count() == snapshot.homes.len() + 2,
        "unexpected_backup_member"
    );
    Ok(snapshot)
}
pub fn verify(root: &Path, for_restore: bool) -> Result<Value> {
    let snapshot = checked(root)?;
    if for_restore {
        if let Some(quota) = &snapshot.quota {
            quota.destination()?;
        } else if !snapshot.homes.is_empty() {
            ensure!(
                std::env::var_os("NINOID_DISK_POOL").is_none(),
                "restore_pool_mismatch"
            );
        }
    }
    Ok(
        json!({"verified":true,"projectQuotas":snapshot.quota.is_some(),"version":snapshot.version,"disks":snapshot.homes.len(),
        "diskArchiveBytes":snapshot.homes.values().map(|r|r.bytes).sum::<u64>(),
        "databaseBytes":snapshot.database.bytes,"manifestSha256":receipt(root,MANIFEST)?.sha256}),
    )
}

pub(super) fn offline_guest() -> tokio::process::Command {
    let mut command = tokio::process::Command::new("docker");
    command
        .env_remove("DOCKER_CONTEXT")
        .env_remove("DOCKER_TLS_VERIFY")
        .env_remove("DOCKER_CERT_PATH")
        .env(
            "DOCKER_HOST",
            format!("unix://{}", super::super::socket_path()),
        )
        .args([
            "run",
            "--rm",
            "--pull=never",
            "--runtime=runc",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=1000:1000",
            "--pids-limit=24",
            "--memory=192m",
            "--memory-swap=192m",
            "--cpus=0.65",
            "--log-driver=none",
            "--entrypoint=/ninoid-guest",
            "--mount",
        ])
        .kill_on_drop(true);
    command
}
async fn transfer(image: &str, volume: &Volume, file: File, restore: bool) -> Result<()> {
    let mut command = offline_guest();
    command.arg(format!(
        "type=volume,source={},target=/workspace{}",
        volume.name,
        if restore && volume.slot.is_some() {
            ",volume-nocopy"
        } else if restore {
            ""
        } else {
            ",readonly,volume-nocopy"
        }
    ));
    if restore {
        command
            .arg("-i")
            .stdin(Stdio::from(file))
            .stdout(Stdio::null());
    } else {
        command.stdin(Stdio::null()).stdout(Stdio::from(file));
    }
    let exit = command
        .args([
            image,
            "home-archive",
            if restore { "unpack" } else { "pack" },
        ])
        .status()
        .await?;
    ensure!(exit.success(), "guest_archive_failed");
    volume.verify().await
}

pub async fn run(root: &Path, restore_image: Option<String>) -> Result<()> {
    private_directory(root)?;
    let restore = restore_image.is_some();
    let db = store::connect_db("postgres").await?;
    let safe:bool=db.query_one("SELECT NOT EXISTS(SELECT FROM compute.computers WHERE node IS NOT NULL OR desired='running')
            AND NOT EXISTS(SELECT FROM compute.jobs WHERE state IN ('queued','running'))
            AND (NOT $1 OR ((SELECT paused FROM compute.cluster)
                AND NOT EXISTS(SELECT FROM compute.nodes WHERE enabled)
                AND NOT EXISTS(SELECT FROM compute.projects WHERE enabled)
                AND NOT EXISTS(SELECT FROM compute.delegations WHERE enabled)))",&[&restore]).await?.get(0);
    ensure!(safe, "offline_cluster_required");
    let mut manifest = if restore {
        ensure!(
            Path::new("restore.pending").exists(),
            "new_cluster_required"
        );
        checked(root)?
    } else {
        Set {
            version: 1,
            quota: None,
            database: receipt(root, DATABASE)?,
            homes: BTreeMap::new(),
        }
    };
    let instance = read("instance")?;
    let source = if restore {
        None
    } else {
        Some(Node::load().await?)
    };
    let image = restore_image
        .or_else(|| source.as_ref().map(|n| n.image.clone()))
        .context("guest_image")?;
    ensure!(
        image
            .strip_prefix("sha256:")
            .is_some_and(super::super::is_digest),
        "expected_local_image_id"
    );
    let (code, metadata) =
        super::super::api("GET", &format!("images/{image}/json"), Value::Null).await?;
    ensure!(
        code == 200
            && metadata["Id"] == image
            && metadata["Config"]["Labels"]["ninoid.guest"] == "compute-v1"
            && metadata["Config"]["Volumes"]
                .as_object()
                .is_none_or(|x| x.is_empty()),
        "unexpected_guest_image"
    );
    let target = if restore {
        manifest
            .quota
            .as_ref()
            .map(pool::Contract::destination)
            .transpose()?
    } else {
        None
    };
    let local = target
        .as_ref()
        .or_else(|| source.as_ref()?.disk_pool.as_ref());
    let mut expected_node: Option<String> = None;
    let rows=db.query("SELECT c.id,c.tenant,c.disk_node,replace(c.disk_key::text,'-',''),c.disk_initialized,n.owner,c.disk_slot,n.disk_pool
        FROM compute.computers c LEFT JOIN compute.nodes n ON n.name=c.disk_node
        WHERE c.disk_key IS NOT NULL ORDER BY c.id LIMIT 257",&[]).await?;
    ensure!(rows.len() <= MAX_HOMES, "too_many_homes");
    let mut volumes = BTreeMap::new();
    for row in rows {
        let id: i64 = row.try_get(0)?;
        let tenant: String = row.try_get(1)?;
        let node: String = row.try_get(2)?;
        let key: String = row.try_get(3)?;
        let initialized: bool = row.try_get(4)?;
        let owner: Option<String> = row.try_get(5)?;
        ensure!(
            initialized && id > 0 && owner.as_ref() == Some(&tenant),
            "invalid_disk_binding"
        );
        if let Some(n) = &source {
            ensure!(
                n.name == node && n.disk_tenant.as_ref() == Some(&tenant),
                "backup_requires_local_node"
            );
        }
        ensure!(
            expected_node.get_or_insert_with(|| node.clone()) == &node,
            "backup_requires_local_node"
        );
        let slot: Option<i32> = row.try_get(6)?;
        let original: Option<Value> = row.try_get(7)?;
        if !restore {
            manifest.quota = local.map(pool::Pool::contract);
        }
        ensure!(
            original == manifest.quota.as_ref().map(|q| json!(q))
                && slot.is_some() == original.is_some(),
            "backup_pool_mismatch"
        );
        let volume = Volume::bound(&instance, &node, id, &key, !restore, false)?.pooled(
            local,
            slot.map(u16::try_from).transpose()?,
            local.map(pool::Pool::id),
            &image,
            false,
        )?;
        ensure!(
            volume.exists().await? != restore,
            "unexpected_disk_presence"
        );
        volumes.insert(id, volume);
    }
    if restore {
        ensure!(
            manifest.homes.keys().eq(volumes.keys()),
            "backup_inventory_mismatch"
        );
    }
    let mut created = Vec::new();
    let result = async {
        for (id, volume) in &volumes {
            let key = name(*id);
            if restore {
                created.push(*id);
            }
            volume.prepare().await?;
            if restore {
                transfer(&image, volume, open(root, &key)?, true).await?;
            } else {
                let file = create(root, &key)?;
                transfer(&image, volume, file.try_clone()?, false).await?;
                file.sync_all()?;
                manifest.homes.insert(*id, receipt(root, &key)?);
            }
        }
        if let Some(pool) = &target {
            // Only after every home has been imported, bind the paused,
            // credential-free database to the independently initialized pool.
            let name = expected_node.as_ref().context("missing_restore_node")?;
            let original = json!(manifest.quota);
            let count = db
                .execute(
                    "UPDATE compute.nodes SET disk_pool=$1 WHERE name=$2 AND NOT enabled
              AND disk_pool=$3 AND (SELECT paused FROM compute.cluster)",
                    &[&pool.public(), name, &original],
                )
                .await?;
            ensure!(count == 1, "restore_pool_mismatch");
        }
        if !restore {
            open(root, DATABASE)?.sync_all()?;
            let mut file = create(root, MANIFEST)?;
            file.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
            file.sync_all()?;
            File::open(root)?.sync_all()?;
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    if result.is_err() {
        // The target is new and remains locked. Only undo volumes created by
        // this invocation, using the same ownership check as a normal delete.
        for id in created {
            if let Some(mut volume) = volumes.remove(&id) {
                volume.delete = true;
                if volume.dispose().await.is_err() {
                    eprintln!("Manual review required for staged home {id}");
                }
            }
        }
    }
    result?;
    println!(
        "{}",
        json!({"disks":manifest.homes.len(),"manifestSha256":receipt(root,MANIFEST)?.sha256,
             "diskArchiveBytes":manifest.homes.values().map(|r|r.bytes).sum::<u64>()})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;
    #[test]
    fn corrupt_omitted_unexpected_and_linked_members_are_rejected() {
        let root = std::env::temp_dir().join(format!("ninoid-set-{}", random_token()));
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        create(&root, DATABASE)
            .unwrap()
            .write_all(b"metadata")
            .unwrap();
        create(&root, "home-3.tar")
            .unwrap()
            .write_all(b"previous")
            .unwrap();
        let manifest = Set {
            version: 1,
            quota: None,
            database: receipt(&root, DATABASE).unwrap(),
            homes: BTreeMap::from([(3, receipt(&root, "home-3.tar").unwrap())]),
        };
        create(&root, MANIFEST)
            .unwrap()
            .write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        assert!(verify(&root, false).is_ok());
        create(&root, "other").unwrap();
        assert!(verify(&root, false).is_err());
        fs::remove_file(root.join("other")).unwrap();
        fs::write(root.join("home-3.tar"), b"replaced").unwrap();
        assert!(verify(&root, false).is_err());
        fs::remove_file(root.join("home-3.tar")).unwrap();
        assert!(verify(&root, false).is_err());
        std::os::unix::fs::symlink(DATABASE, root.join("home-3.tar")).unwrap();
        assert!(verify(&root, false).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

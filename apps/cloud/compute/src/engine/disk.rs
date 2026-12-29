//! Local, executable Linux home. Dedicated and operator-enabled nodes only.
//! The controller supplies an opaque identity, never a Docker driver, volume
//! name, path, mount option or host directory. A missing committed disk is
//! an incident. It must never be replaced with an empty home.
use super::*;
pub mod backup;
pub mod pool;

/// Optional diagnostics never cause a healthy instance to fail. The node
/// projects trusted scalar types only, even when a guest is compromised.
pub(super) fn usage(value: &Value) -> Option<Value> {
    const MAX: u64 = (1 << 53) - 1;
    let a = value["allocatedBytes"].as_u64().filter(|v| *v <= MAX)?;
    let b = value["logicalBytes"].as_u64().filter(|v| *v <= MAX)?;
    let files = value["files"].as_u64().filter(|v| *v <= 32768)?;
    let partial = value["partial"].as_bool()?;
    let age = value["ageMs"].as_u64().filter(|v| *v <= 12000)?;
    Some(json!({"allocatedBytes":a,"logicalBytes":b,"files":files,"partial":partial,"ageMs":age}))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Disk {
    pub key: String,
    #[serde(default)]
    pub slot: Option<u16>,
    #[serde(default)]
    pub pool: Option<String>,
    pub tenant: String,
    pub initialized: bool,
    pub delete: bool,
}

pub(super) struct Volume {
    name: String,
    labels: Value,
    slot: Option<pool::Slot>,
    initialized: bool,
    delete: bool,
}

impl Node {
    pub(super) fn volume(&self, w: &Work) -> Result<Option<Volume>> {
        let Some(disk) = &w.disk else { return Ok(None) };
        ensure!(
            self.driver == "native"
                && self.disk_tenant.as_ref() == Some(&disk.tenant)
                && identifier(&disk.tenant)
                && w.runtime == "runc"
                && w.storage_mib == 0
                && w.service.is_none()
                && w.id >= 0
                && disk.key.len() == 32
                && disk
                    .key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && (!disk.delete || w.state == "removing"),
            "disk_not_permitted"
        );
        Ok(Some(
            Volume::bound(
                &self.instance,
                &self.name,
                w.id,
                &disk.key,
                disk.initialized,
                disk.delete,
            )?
            .pooled(
                self.disk_pool.as_ref(),
                disk.slot,
                disk.pool.as_deref(),
                &self.image,
                w.id == 0,
            )?,
        ))
    }

    pub(super) fn mounts_match(&self, w: &Work, o: &Value) -> Result<bool> {
        let expected = self.volume(w)?;
        let Some(mounts) = o["Mounts"].as_array() else {
            return Ok(false);
        };
        let mut matched = false;
        for mount in mounts {
            if mount["Type"] == "tmpfs"
                && (mount["Destination"] == "/tmp"
                    || (mount["Destination"] == "/data" && w.storage_mib > 0))
            {
                continue;
            }
            let Some(v) = expected.as_ref() else {
                return Ok(false);
            };
            if matched
                || mount["Type"] != "volume"
                || mount["Name"] != v.name
                || mount["Driver"] != "local"
                || mount["RW"] != true
                || mount["Destination"] != "/workspace"
            {
                return Ok(false);
            }
            matched = true;
        }
        Ok(matched == expected.is_some())
    }
}

impl Volume {
    fn bound(
        instance: &str,
        node: &str,
        id: i64,
        key: &str,
        initialized: bool,
        delete: bool,
    ) -> Result<Self> {
        ensure!(
            identifier(instance)
                && instance.len() <= 24
                && identifier(node)
                && node.len() <= 24
                && id >= 0
                && key.len() == 32
                && key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "invalid_volume_identity"
        );
        Ok(Self {
            slot: None,
            name: format!("{instance}-{node}-home-{key}"),
            labels: json!({"ninoid.compute":instance,"ninoid.node":node,"ninoid.computer":id.to_string(),
                "ninoid.disk":key,"ninoid.kind":"linux-home-v1"}),
            initialized,
            delete,
        })
    }
    fn pooled(
        mut self,
        pool: Option<&pool::Pool>,
        slot: Option<u16>,
        id: Option<&str>,
        image: &str,
        probe: bool,
    ) -> Result<Self> {
        self.slot = pool::Slot::bind(pool, slot, id, image, probe)?;
        if let Some(s) = &self.slot {
            self.labels["ninoid.disk.pool"] = s.pool.public()["id"].clone();
            self.labels["ninoid.disk.slot"] = json!(s.index.to_string());
        }
        Ok(self)
    }
    pub(super) fn mount(&self) -> Value {
        let mut m =
            json!({"Type":"volume","Source":self.name,"Target":"/workspace","ReadOnly":false});
        if self.slot.is_some() {
            m["VolumeOptions"] = json!({"NoCopy":true});
        }
        m
    }
    fn opts(&self) -> Value {
        self.slot.as_ref().map_or(
            Value::Null,
            |s| json!({"type":"none","o":"bind","device":s.home()}),
        )
    }
    fn owns(&self, v: &Value) -> bool {
        v["Name"] == self.name
            && v["Driver"] == "local"
            && v["Scope"] == "local"
            && v["Labels"] == self.labels
            && (v["Options"] == self.opts() || (self.slot.is_none() && v["Options"] == json!({})))
    }
    async fn exists(&self) -> Result<bool> {
        let (status, v) = api("GET", &format!("volumes/{}", self.name), Value::Null).await?;
        if status == 404 {
            return Ok(false);
        }
        ensure!(status == 200 && self.owns(&v), "disk_ownership_mismatch");
        Ok(true)
    }
    pub(super) fn measured(&self) -> Result<Option<Value>> {
        self.slot
            .as_ref()
            .map(|s| {
                let m = s.verify(&self.name)?;
                Ok(json!({"bytes":m.bytes,"inodes":m.inodes}))
            })
            .transpose()
    }
    pub(super) async fn verify(&self) -> Result<()> {
        if let Some(s) = &self.slot {
            s.verify(&self.name)?;
        }
        ensure!(self.exists().await?, "disk_missing");
        Ok(())
    }
    pub(super) async fn prepare(&self) -> Result<()> {
        ensure!(!self.delete, "disk_deleting");
        let exists = self.exists().await?;
        let _guard = self
            .slot
            .as_ref()
            .map(|s| s.lock(&self.name, self.initialized, false, exists))
            .transpose()?;
        if !exists {
            ensure!(!self.initialized, "disk_missing");
            let (status, created) = api(
                "POST",
                "volumes/create",
                json!({
                "Name":self.name,"Labels":self.labels,"Driver":"local","DriverOpts":self.opts()}),
            )
            .await?;
            ensure!(status == 201 && self.owns(&created), "disk_create_failed");
            self.verify().await?;
        }
        self.idle().await
    }
    async fn idle(&self) -> Result<()> {
        // Do not mount an existing volume if another generation still has
        // a reference, even if that container is currently stopped.
        let path = format!(
            "containers/json?all=1&filters=%7B%22volume%22%3A%5B%22{}%22%5D%7D",
            self.name
        );
        let (status, users) = api("GET", &path, Value::Null).await?;
        ensure!(status == 200 && users == json!([]), "disk_in_use");
        Ok(())
    }
    pub(super) async fn dispose(&self) -> Result<()> {
        ensure!(self.delete, "disk_delete_not_requested");
        let exists = self.exists().await?;
        let guard = self
            .slot
            .as_ref()
            .map(|s| s.lock(&self.name, self.initialized, true, exists))
            .transpose()?;
        if exists {
            self.idle().await?;
        }
        if let Some(g) = &guard {
            if g.released {
                return Ok(());
            }
            g.clearing(&self.name)?;
        }
        if exists {
            let (status, _) = api("DELETE", &format!("volumes/{}", self.name), Value::Null).await?;
            ensure!(
                matches!(status, 204 | 404) && !self.exists().await?,
                "disk_cleanup_pending"
            );
        }
        if let Some(g) = &guard {
            g.release(&self.name).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Node, Work) {
        let n = serde_json::from_value(
            json!({"name":"n1","driver":"native","runtimes":["runc"],"cpu":1000,"mem":768,"slots":2,
            "image":"image","instance":"test","disk_tenant":"studio"}),
        )
        .unwrap();
        let w = serde_json::from_value(
            json!({"id":41,"gen":2,"runtime":"runc","cpu":500,"mem":256,"state":"starting",
            "disk":{"key":"a".repeat(32),"tenant":"studio","delete":false,"initialized":true}}),
        )
        .unwrap();
        (n, w)
    }
    #[test]
    fn home_usage_never_projects_untrusted_details() {
        let v = json!({"allocatedBytes":4096,"logicalBytes":1048576,"files":1,"partial":false,
            "ageMs":515,"fileName":"private","limitBytes":8192});
        let projected = usage(&v).unwrap();
        assert_eq!(projected.as_object().unwrap().len(), 5);
        assert!(projected.get("fileName").is_none());
        assert!(projected.get("limitBytes").is_none());
        for (key, bad) in [
            ("files", json!(32769)),
            ("ageMs", json!(12001)),
            ("partial", json!(1)),
            ("logicalBytes", json!(9007199254740992u64)),
            ("allocatedBytes", json!(-1)),
        ] {
            let mut row = v.clone();
            row[key] = bad;
            assert!(usage(&row).is_none());
        }
    }
    #[test]
    fn dedicated_policy_and_stable_key() {
        let (mut n, mut w) = fixture();
        let name = n.volume(&w).unwrap().unwrap().name;
        w.gen += 1;
        assert_eq!(name, n.volume(&w).unwrap().unwrap().name);
        for bad in ["../local", "foreign", &"A".repeat(32), &"z".repeat(32)] {
            let mut wrong = w.clone();
            wrong.disk.as_mut().unwrap().key = bad.into();
            assert!(n.volume(&wrong).is_err());
        }
        w.disk.as_mut().unwrap().delete = true;
        assert!(n.volume(&w).is_err());
        w.state = "removing".into();
        assert!(n.volume(&w).is_ok());
        n.disk_tenant = Some("other".into());
        assert!(n.volume(&w).is_err());
        n.disk_tenant = None;
        assert!(n.volume(&w).is_err());
    }
    #[test]
    fn reject_foreign_options_and_mounts() {
        let (n, w) = fixture();
        let v = n.volume(&w).unwrap().unwrap();
        let actual = json!({"Labels":v.labels,"Name":v.name,"Scope":"local","Driver":"local","Options":null});
        assert!(v.owns(&actual));
        for (field, bad) in [
            ("Labels", json!({})),
            ("Scope", json!("global")),
            ("Driver", json!("foreign")),
            ("Name", json!("other")),
            ("Options", json!({"type":"bind"})),
        ] {
            let mut x = actual.clone();
            x[field] = bad;
            assert!(!v.owns(&x));
        }
        let mount = json!({"Name":v.name,"Type":"volume","Driver":"local","RW":true,"Destination":"/workspace"});
        assert!(n.mounts_match(&w, &json!({"Mounts":[mount]})).unwrap());
        for wrong in [
            json!([]),
            json!([mount, mount]),
            json!([mount,{"Type":"bind"}]),
            json!([{"Type":"tmpfs","Destination":"/workspace"}]),
        ] {
            assert!(!n.mounts_match(&w, &json!({"Mounts":wrong})).unwrap());
        }
    }
}

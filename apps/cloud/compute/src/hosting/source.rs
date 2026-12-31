//! Materialize user-supplied files, a pinned selection or a previous release.
//! No filesystem walks, implicit dependencies or mutable computer references.
use anyhow::{ensure, Context, Result};
use ninoid_cloud::{
    file_name, identifier,
    workload::{Kind, Manifest},
    MAX_FILES,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio_postgres::Row;

pub(super) struct Draft {
    pub manifest: Manifest,
    pub runtime: String,
    pub cpu: i32,
    pub mem: i32,
    pub rollback_from: Option<i64>,
    pub origin: Option<Value>,
}

impl Draft {
    pub(super) fn new(
        kind: Kind,
        q: &Value,
        files: BTreeMap<String, String>,
        origin: Option<Value>,
    ) -> Self {
        Self {
            manifest: Manifest {
                kind,
                entry: q["entry"].as_str().unwrap_or_default().to_owned(),
                files,
            },
            runtime: q
                .get("runtime")
                .map_or("systrap", |v| v.as_str().unwrap_or_default())
                .to_owned(),
            cpu: optional_integer(q, "cpu", 250),
            mem: optional_integer(q, "mem", 128),
            rollback_from: None,
            origin,
        }
    }

    pub(super) fn rollback(target: i64, row: Row) -> Result<Self> {
        Ok(Self {
            manifest: serde_json::from_value(row.get(0))?,
            runtime: row.get(1),
            cpu: row.get(2),
            mem: row.get(3),
            rollback_from: Some(target),
            origin: row.get(4),
        })
    }

    pub(super) fn validate(&self, expected: Kind) -> Result<(), &'static str> {
        if self.manifest.kind != expected || self.manifest.validate().is_err() {
            return Err("invalid_release");
        }
        if !matches!(self.runtime.as_str(), "systrap" | "runc")
            || !(100..=4000).contains(&self.cpu)
            || !(64..=4096).contains(&self.mem)
        {
            return Err("invalid_resources");
        }
        Ok(())
    }
}

fn optional_integer(q: &Value, k: &str, default: i32) -> i32 {
    q.get(k).map_or(default, |v| {
        v.as_i64().and_then(|n| i32::try_from(n).ok()).unwrap_or(-1)
    })
}

// The entry is always included. All other paths are explicit. Neither a
// mutable snapshot name nor the current working tree identifies a release.
pub(super) struct Selection<'a> {
    pub(super) id: &'a str,
    pub(super) computer: &'a str,
    pub(super) paths: Vec<String>,
}
impl<'a> Selection<'a> {
    pub(super) fn new(q: &'a Value) -> Result<Self> {
        let id = q["snapshotId"].as_str().context("missing snapshot id")?;
        ensure!(
            id.len() == 36
                && id.bytes().enumerate().all(|(i, c)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        c == b'-'
                    } else {
                        c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
                    }
                }),
            "invalid snapshot id"
        );
        let computer = q["computer"]
            .as_str()
            .filter(|s| identifier(s))
            .context("computer")?;
        let mut paths = vec![q["entry"].as_str().context("entry")?.to_owned()];
        if let Some(extra) = q.get("include") {
            let extra = extra.as_array().context("include")?;
            ensure!(extra.len() < MAX_FILES, "file limit");
            for path in extra {
                paths.push(path.as_str().context("path")?.to_owned());
            }
        }
        paths.sort_unstable();
        ensure!(
            paths.iter().all(|p| file_name(p)) && !paths.windows(2).any(|p| p[0] == p[1]),
            "invalid path"
        );
        Ok(Self {
            id,
            computer,
            paths,
        })
    }
    fn decode(&self, bytes: Value) -> Result<BTreeMap<String, String>> {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        let entries = bytes.as_object().context("missing files")?;
        ensure!(entries.len() == self.paths.len(), "incomplete selection");
        self.paths
            .iter()
            .map(|path| {
                let encoded = entries
                    .get(path)
                    .and_then(Value::as_str)
                    .context("missing path")?;
                Ok((path.clone(), String::from_utf8(B64.decode(encoded)?)?))
            })
            .collect()
    }

    pub(super) fn build(self, kind: Kind, q: &Value, row: Row) -> Result<Draft> {
        let files = self.decode(row.get(2))?;
        let origin = json!({
            "computer":self.computer,"snapshotId":self.id,"snapshot":row.get::<_,&str>(0),
            "revision":row.get::<_,i64>(1),"entry":q["entry"],"paths":self.paths,
        });
        Ok(Draft::new(kind, q, files, Some(origin)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn direct_releases_validate_kind_and_explicit_limits() {
        let make = |overrides: Value| {
            let mut q = json!({"entry":"notes.py"});
            q.as_object_mut()
                .unwrap()
                .extend(overrides.as_object().unwrap().clone());
            Draft::new(
                Kind::Bot,
                &q,
                BTreeMap::from([("notes.py".into(), "print(1)".into())]),
                None,
            )
        };
        let fresh = make(json!({}));
        assert_eq!(
            (fresh.runtime.as_str(), fresh.cpu, fresh.mem),
            ("systrap", 250, 128)
        );
        assert!(fresh.origin.is_none() && fresh.rollback_from.is_none());
        assert_eq!(fresh.validate(Kind::Bot), Ok(()));
        assert_eq!(fresh.validate(Kind::App), Err("invalid_release"));
        assert_eq!(
            make(json!({"cpu":100,"mem":4096,"runtime":"runc"})).validate(Kind::Bot),
            Ok(())
        );
        for bad in [
            json!({"cpu":99}),
            json!({"mem":63}),
            json!({"mem":4097}),
            json!({"cpu":4294967546_i64}),
            json!({"cpu":null}),
            json!({"runtime":false}),
            json!({"runtime":"host"}),
            json!({"mem":"128"}),
        ] {
            assert_eq!(make(bad).validate(Kind::Bot), Err("invalid_resources"));
        }
    }

    #[test]
    fn release_pins_identity_and_exact_selected_bytes() {
        let source = json!({"computer":"edit","snapshotId":"ab12cd00-9777-47a8-8877-0f5a2d26976e",
                          "entry":"main.py","include":["lib/a.py"]});
        let selection = Selection::new(&source).unwrap();
        let files = selection
            .decode(json!({"lib/a.py":"YQ==","main.py":"Yg=="}))
            .unwrap();
        assert_eq!(files["lib/a.py"], "a");
        assert_eq!(files["main.py"], "b");
        for invalid in [
            json!({"lib/a.py":"YQ=="}),
            json!({"lib/a.py":"YQ==","other":"Yg=="}),
            json!({"lib/a.py":"YQ==","main.py":"/w=="}),
            json!({"lib/a.py":"YQ==","main.py":"Yg==","secrets":""}),
        ] {
            assert!(selection.decode(invalid).is_err());
        }
        for value in [
            json!(null),
            json!(["main.py"]),
            json!(["../file"]),
            json!(["a", "a"]),
            json!(["/tmp/x"]),
            json!(vec!["x"; MAX_FILES]),
        ] {
            let mut invalid = source.clone();
            invalid["include"] = value;
            assert!(Selection::new(&invalid).is_err());
        }
        for (field, value) in [
            ("snapshotId", "draft"),
            ("computer", "../other"),
            ("entry", ""),
        ] {
            let mut invalid = source.clone();
            invalid[field] = json!(value);
            assert!(Selection::new(&invalid).is_err());
        }
    }
}

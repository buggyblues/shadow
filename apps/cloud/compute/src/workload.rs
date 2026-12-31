//! User-owned workloads. A release specifies bytes, not host paths, a command,
//! Docker flags, or an image reference. Hash the canonical manifest so the
//! controller, node and guest can independently verify a launch.
use crate::{digest, file_name, identifier, MAX_FILE, MAX_FILES};
use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fmt};

#[derive(Debug, Deserialize, Serialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    App,
    Bot,
}
impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Bot => "bot",
        }
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub kind: Kind,
    pub entry: String,
    pub files: BTreeMap<String, String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Driver {
    Static,
    Python,
    JavaScript,
}
impl Manifest {
    pub fn validate(&self) -> Result<Driver> {
        ensure!(
            self.files.contains_key(&self.entry) && file_name(&self.entry),
            "missing_entry"
        );
        ensure!(self.files.len() <= MAX_FILES, "file_limit");
        let mut n = 0;
        for (path, source) in &self.files {
            ensure!(file_name(path) && !source.contains('\0'), "invalid_source");
            ensure!(path.split('/').count() <= 24, "invalid_source");
            for (i, _) in path.match_indices('/') {
                ensure!(!self.files.contains_key(&path[..i]), "path_conflict");
            }
            n += path.len() + source.len();
        }
        ensure!(n <= MAX_FILE, "release_too_large");
        match self.entry.rsplit_once('.').map(|(_, ext)| ext) {
            Some("html") if self.kind == Kind::App => Ok(Driver::Static),
            Some("py") => Ok(Driver::Python),
            Some("js" | "mjs" | "cjs") => Ok(Driver::JavaScript),
            _ => bail!("unsupported_entry"),
        }
    }
    pub fn sha256(&self) -> String {
        digest(serde_json::to_vec(self).expect("manifest contains only strings"))
    }
}

// Never serialize the values into a public manifest, digest, event or process arguments.
// The control socket and the guest launch frame are the only plaintext boundaries.
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Environment(pub BTreeMap<String, String>);

impl std::fmt::Debug for Environment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Environment([redacted])")
    }
}
impl Drop for Environment {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.0.values_mut().for_each(Zeroize::zeroize);
    }
}
impl Environment {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(self.0.len() <= 32, "environment_limit");
        let mut bytes = 0;
        for (key, value) in &self.0 {
            ensure!(
                (1..=64).contains(&key.len())
                    && key.as_bytes()[0].is_ascii_uppercase()
                    && key
                        .bytes()
                        .all(|b| b == b'_' || b.is_ascii_uppercase() || b.is_ascii_digit())
                    && ![
                        "NODE", "PYTHON", "LD_", "DYLD_", "NPM_", "PIP_", "SHADOW_", "NINOID_",
                        "BASH_", "GIT_", "SSL_", "OPENSSL_", "TMP", "RUST_", "LC_", "MALLOC_",
                        "GLIBC_", "GCONV_", "LOADER_"
                    ]
                    .iter()
                    .any(|p| key.starts_with(p))
                    && !matches!(
                        key.as_str(),
                        "ENV"
                            | "HOME"
                            | "HOST"
                            | "PATH"
                            | "PORT"
                            | "LANG"
                            | "SHELL"
                            | "PWD"
                            | "IFS"
                            | "TZ"
                            | "CDPATH"
                            | "FPATH"
                            | "LANGUAGE"
                            | "NLSPATH"
                    ),
                "reserved_variable"
            );
            ensure!(
                (1..=4096).contains(&value.len()) && !value.contains(['\0', '\n', '\r']),
                "invalid_value"
            );
            bytes += key.len() + value.len();
        }
        ensure!(bytes <= 16384, "environment_limit");
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Release {
    #[serde(default, skip_serializing_if = "Environment::is_empty")]
    pub environment: Environment,
    pub version: i64,
    pub sha256: String,
    pub manifest: Manifest,
}
impl Release {
    pub fn verify(&self) -> Result<Driver> {
        ensure!(
            self.version > 0 && self.manifest.sha256() == self.sha256,
            "mismatched_release"
        );
        self.environment.validate()?;
        ensure!(
            self.manifest.kind == Kind::App || self.environment.is_empty(),
            "wrong_kind"
        );
        self.manifest.validate()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Action {
    Promote,
    Reject,
    Restart,
    Fail,
    Suspend,
    Wait,
}
/// Never make an unverified candidate active. A healthy old version can keep
/// serving while its replacement starts, fails, or waits for capacity.
pub fn transition(
    candidate: bool,
    state: &str,
    desired: &str,
    healthy: bool,
    expired: bool,
    restarts: i32,
    grant: bool,
) -> Action {
    if !grant || desired != "running" {
        return Action::Suspend;
    }
    if candidate && healthy && state == "ready" {
        return Action::Promote;
    }
    if candidate && (expired || state == "failed") {
        return Action::Reject;
    }
    if state == "failed" {
        return if restarts < 3 {
            Action::Restart
        } else {
            Action::Fail
        };
    }
    Action::Wait
}
pub fn service_name(s: &str) -> bool {
    identifier(s)
        && s.len() <= 48
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.ends_with('-')
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_requires_content_and_entry_agreement() {
        let mut m = Manifest {
            kind: Kind::App,
            entry: "index.html".into(),
            files: BTreeMap::from([("index.html".into(), "test".into())]),
        };
        assert_eq!(m.validate().unwrap(), Driver::Static);
        let sha256 = m.sha256();
        let mut r = Release {
            environment: Default::default(),
            version: 1,
            sha256,
            manifest: m.clone(),
        };
        assert!(r.verify().is_ok());
        r.manifest.files.insert("index.html".into(), "oops".into());
        assert!(r.verify().is_err());
        for name in ["abc", "my-bot", "bot-2"] {
            assert!(service_name(name));
        }
        for name in ["Hidden", "a_", "a/..", "a.b", "a-"] {
            assert!(!service_name(name));
        }
        for path in ["/root", ".", "../file", "a//b", "index.html/file"] {
            m.files.insert(path.into(), "bad".into());
            assert!(m.validate().is_err());
            m.files.remove(path);
        }
        m.kind = Kind::Bot;
        assert!(m.validate().is_err());
    }
    #[test]
    fn publish_only_healthy_and_current() {
        use Action::*;
        let choose = |candidate, state, health, expired, attempt, grant| {
            transition(candidate, state, "running", health, expired, attempt, grant)
        };
        assert_eq!(choose(true, "ready", true, false, 0, true), Promote);
        assert_eq!(choose(true, "ready", false, false, 0, true), Wait);
        assert_eq!(choose(true, "ready", true, false, 0, false), Suspend);
        assert_eq!(choose(true, "pending", false, true, 0, true), Reject);
        assert_eq!(choose(true, "failed", false, false, 0, true), Reject);
        assert_eq!(choose(false, "failed", false, false, 0, true), Restart);
        assert_eq!(choose(false, "failed", false, false, 3, true), Fail);
        assert_eq!(choose(false, "ready", false, true, 0, true), Wait);
    }
}

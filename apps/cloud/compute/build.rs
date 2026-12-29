//! Keep original browser dependencies available beside the optional desktop bundle.
//! Only paths and digests on the allowlist may become HTTP resources.
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

fn checksum(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn main() {
    println!("cargo:rerun-if-changed=viewer-libs.txt");
    println!("cargo:rerun-if-env-changed=NINOID_WEB_LIBS");
    println!("cargo:rerun-if-env-changed=NINOID_DESKTOP_BUNDLE");
    println!("cargo:rerun-if-changed=viewer-rfb.sha256");
    let bundle = env::var_os("NINOID_DESKTOP_BUNDLE")
        .map(PathBuf::from)
        .or_else(|| {
            std::path::Path::new("viewer-rfb.mjs")
                .is_file()
                .then(|| PathBuf::from("viewer-rfb.mjs"))
        });
    let mut viewer = "headless";
    let root = if let Some(dir) = env::var_os("NINOID_WEB_LIBS") {
        PathBuf::from(dir)
    } else if std::path::Path::new("viewer-libs").is_dir() {
        PathBuf::from("viewer-libs")
    } else {
        PathBuf::from("../../../packages/sdk/node_modules")
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("viewer.rs");
    let mut source = String::from(
        "fn viewer_asset(path:&str) -> Option<(&'static str, &'static [u8])> { match path {\n",
    );
    let guard = root.join("@xterm/xterm/lib/xterm.mjs");
    println!("cargo:rerun-if-changed={}", guard.display());
    if guard.is_file() {
        viewer = "modules";
        // Use a different entry path for the packed browser client so the
        // original entry and all its relative imports remain accessible.
        let entry = if let Some(path) = bundle {
            println!("cargo:rerun-if-changed={}", path.display());
            let bytes = fs::read(&path).expect("Cannot read desktop bundle");
            let digest = checksum(&bytes);
            assert_eq!(
                digest,
                include_str!("viewer-rfb.sha256").trim(),
                "Desktop bundle mismatch"
            );
            viewer = "bundle";
            path
        } else {
            root.join("@novnc/novnc/core/rfb.js")
        }
        .canonicalize()
        .unwrap();
        source.push_str(&format!(
            "\"/viewer/v1/@novnc/novnc/core/client.js\" => Some((\"application/javascript\",include_bytes!({entry:?}))),\n"
        ));
        for line in include_str!("viewer-libs.txt").lines() {
            let (sha, file) = line.split_once("  ").unwrap();
            assert!(file.starts_with("@novnc/novnc/") || file.starts_with("@xterm/xterm/"));
            assert!(!file.contains(".."));
            let path = root.join(file);
            println!("cargo:rerun-if-changed={}", path.display());
            let data =
                fs::read(&path).unwrap_or_else(|_| panic!("Missing viewer dependency: {file}"));
            assert_eq!(sha, checksum(&data), "Pin mismatch for {file}");
            let mime = if file.ends_with(".js") || file.ends_with(".mjs") {
                "application/javascript"
            } else if file.ends_with(".css") {
                "text/css"
            } else {
                "text/plain"
            };
            let disk = path.canonicalize().unwrap();
            source.push_str(&format!(
                "\"/viewer/v1/{file}\" => Some(({mime:?},include_bytes!({disk:?}))),\n"
            ));
        }
    } else {
        println!("cargo:warning=Headless build. Install SDK dependencies for the embedded terminal and desktop.");
    }
    source.push_str("_ => None } }\n");
    println!("cargo:rustc-env=NINOID_BUILT_VIEWER={viewer}");
    fs::write(out, source).unwrap();
}

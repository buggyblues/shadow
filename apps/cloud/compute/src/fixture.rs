//! Reproduce the P7 harness only on a private test VM. This module is not
//! compiled in normal builds. The pinned root image is chosen by the operator.
//! Never accept a command, a mount or an image from a project.
use super::*;
pub(super) fn nested(mut spec: Value, rt: &str) -> Value {
    spec["Entrypoint"] = match rt {
        "runsc" => json!([
            "/tools/runsc",
            "--root=/run/gvisor",
            "--ignore-cgroups",
            "--platform=systrap",
            "--network=none",
            "run",
            "work"
        ]),
        "runc" => json!([
            "/tools/runc",
            "--root=/run/runc",
            "--rootless=true",
            "run",
            "--no-new-keyring",
            "work"
        ]),
        _ => unreachable!(),
    };
    spec["User"] = json!("0:0");
    spec["WorkingDir"] = json!("/bundle");
    let h = &mut spec["HostConfig"];
    h["Runtime"] = json!("runc");
    h["ReadonlyRootfs"] = json!(false);
    h.as_object_mut().unwrap().remove("CapDrop");
    h["CapAdd"] = json!(["SYS_ADMIN", "NET_ADMIN"]);
    h["SecurityOpt"] = json!([
        "seccomp=unconfined",
        "apparmor=unconfined",
        "no-new-privileges"
    ]);
    spec
}

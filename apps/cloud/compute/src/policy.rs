//! One complete record per managed scope. Absence never means deletion. These
//! files cannot change credentials, trust ownership, a runtime, or a drain.
use super::*;
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Document {
    version: u8,
    cluster: String,
    cluster_id: String,
    limit: i32,
    tenants: Vec<Tenant>,
    projects: Vec<Project>,
    nodes: Vec<Node>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Tenant {
    tenant: String,
    pool: String,
    weight: i32,
    machines: i32,
    active: i32,
    pending: i32,
    reserved_pending: i32,
    cpu: i32,
    mem: i32,
    monthly_limit: i32,
    #[serde(rename = "allowRunc")]
    _allow_runc: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Project {
    tenant: String,
    project: String,
    machines: i32,
    active: i32,
    pending: i32,
    cpu: i32,
    mem: i32,
    monthly_limit: i32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    node: String,
    slots: i32,
}

pub fn valid(v: &Value) -> bool {
    let Ok(doc) = serde_json::from_value::<Document>(v.clone()) else {
        return false;
    };
    if doc.version != 1
        || !identifier(&doc.cluster)
        || !identifier(&doc.cluster_id)
        || !(1..=4096).contains(&doc.limit)
        || doc.tenants.len() + doc.projects.len() + doc.nodes.len() > 512
    {
        return false;
    }
    let mut names = HashSet::new();
    for t in doc.tenants {
        let Tenant {
            tenant,
            pool,
            weight,
            machines,
            active,
            pending,
            reserved_pending,
            cpu,
            mem,
            monthly_limit,
            ..
        } = t;
        if !identifier(&tenant)
            || !identifier(&pool)
            || !names.insert(tenant)
            || !(1..=100).contains(&weight)
            || !(1..=256).contains(&machines)
            || !(1..=128).contains(&active)
            || !(1..=1024).contains(&pending)
            || !(0..=pending).contains(&reserved_pending)
            || !(100..=1_000_000).contains(&cpu)
            || !(64..=1_000_000).contains(&mem)
            || monthly_limit < 0
        {
            return false;
        }
    }
    let mut pairs = HashSet::new();
    for p in doc.projects {
        if !identifier(&p.tenant)
            || !identifier(&p.project)
            || !pairs.insert((p.tenant, p.project))
            || !(0..=256).contains(&p.machines)
            || !(0..=128).contains(&p.active)
            || !(0..=1024).contains(&p.pending)
            || !(p.cpu == 0 || (100..=1_000_000).contains(&p.cpu))
            || !(p.mem == 0 || (64..=1_000_000).contains(&p.mem))
            || p.monthly_limit < 0
        {
            return false;
        }
    }
    names.clear();
    doc.nodes.into_iter().all(|n| {
        identifier(&n.node)
            && n.node.len() <= 24
            && names.insert(n.node)
            && (1..=128).contains(&n.slots)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> Value {
        json!({"version":1,"cluster":"vm","clusterId":"unique","limit":16,
          "tenants":[{"tenant":"studio","pool":"dedicated","weight":1,"machines":1,"active":1,"pending":8,
                      "reservedPending":2,"cpu":500,"mem":144,"monthlyLimit":0,"allowRunc":false}],
          "nodes":[{"node":"vm1","slots":2}],"projects":[{"tenant":"studio","project":"demo",
             "machines":0,"active":0,"pending":0,"cpu":0,"mem":0,"monthlyLimit":0}]})
    }
    #[test]
    fn require_explicit_fields_and_no_secrets() {
        let mut doc = example();
        assert!(valid(&doc));
        doc["tenants"][0]
            .as_object_mut()
            .unwrap()
            .remove("allowRunc");
        assert!(!valid(&doc));
        for name in [
            "digest",
            "token",
            "rotate",
            "op",
            "sharedPreview",
            "enabled",
        ] {
            let mut doc = example();
            doc["nodes"][0][name] = json!(true);
            assert!(!valid(&doc));
        }
    }
    #[test]
    fn reject_duplicates_and_out_of_range_limits() {
        for scope in ["tenants", "projects", "nodes"] {
            let mut doc = example();
            doc[scope] = json!([doc[scope][0], doc[scope][0]]);
            assert!(!valid(&doc));
        }
        let mut doc = example();
        doc["projects"][0]["cpu"] = json!(5);
        assert!(!valid(&doc));
        let mut doc = example();
        doc["tenants"][0]["reservedPending"] = json!(9);
        assert!(!valid(&doc));
    }
}

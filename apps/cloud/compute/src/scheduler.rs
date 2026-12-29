//! Plan a bounded batch from one locked, credential-free snapshot. The same
//! accounting is used for ready, starting, failed and retiring containers.
//! Only the node's removal acknowledgement releases a reservation.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Deserialize)]
pub struct Resources {
    cpu: u64,
    mem: u64,
    active: u64,
}

#[derive(Debug, Deserialize)]
struct Host {
    name: String,
    pool: String,
    owner: Option<String>,
    runtimes: Vec<String>,
    offered: Vec<String>,
    #[serde(default)]
    features: BTreeSet<String>,
    driver: String,
    online: bool,
    draining: bool,
    epoch: i64,
    #[serde(flatten)]
    limit: Resources,
}

#[derive(Debug, Deserialize)]
struct Tenant {
    name: String,
    pool: String,
    enabled: bool,
    allow_runc: bool,
    weight: u64,
    fair: u64,
    served: u64,
    #[serde(flatten)]
    limit: Resources,
}

#[derive(Debug, Deserialize)]
struct Project {
    tenant: String,
    project: String,
    enabled: bool,
    #[serde(flatten)]
    limit: Resources,
}

#[derive(Debug, Deserialize)]
struct Computer {
    id: i64,
    tenant: String,
    project: String,
    cpu: u64,
    mem: u64,
    runtime: String,
    #[serde(default)]
    requirements: BTreeSet<String>,
    generation: i64,
    node: Option<String>,
    disk_node: Option<String>,
    #[serde(default)]
    move_node: Option<String>,
    state: String,
    desired: String,
    owner_mode: bool,
    verified: Option<i64>,
    running: bool,
    head: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct Snapshot {
    nodes: Vec<Host>,
    tenants: Vec<Tenant>,
    projects: Vec<Project>,
    computers: Vec<Computer>,
}
#[derive(Debug, Serialize, PartialEq)]
struct Placement {
    id: i64,
    generation: i64,
    node: String,
    epoch: i64,
}
#[derive(Debug, Serialize, PartialEq)]
struct Dispatch {
    #[serde(skip)]
    node: String,
    job: i64,
    computer: i64,
    generation: i64,
    epoch: i64,
}

#[derive(Debug, Serialize, Default)]
pub struct Plan {
    placements: Vec<Placement>,
    dispatches: Vec<Dispatch>,
}
impl Plan {
    pub fn targets(&self) -> Vec<String> {
        self.placements
            .iter()
            .map(|p| &p.node)
            .chain(self.dispatches.iter().map(|d| &d.node))
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .cloned()
            .collect()
    }
    pub fn len(&self) -> usize {
        self.placements.len() + self.dispatches.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
#[derive(Debug, Default, Clone, Copy)]
struct Usage {
    cpu: u64,
    mem: u64,
    active: u64,
    placed: u64,
}
impl Usage {
    fn reserve(&mut self, c: &Computer) {
        self.cpu += c.cpu;
        self.mem += c.mem;
        self.placed += 1;
        self.active += u64::from(c.running || c.state == "removing");
    }
    fn covered(self, limit: &Resources) -> bool {
        self.cpu <= limit.cpu && self.mem <= limit.mem
    }
    fn fits(self, c: &Computer, limit: &Resources) -> bool {
        self.cpu + c.cpu <= limit.cpu && self.mem + c.mem <= limit.mem
    }
}
impl Host {
    fn supports(&self, t: &Tenant, c: &Computer) -> bool {
        self.online
            && c.disk_node.as_ref().is_none_or(|name| *name == self.name)
            && self.pool == t.pool
            && self.owner.as_ref().is_none_or(|owner| owner == &t.name)
            && self.runtimes.contains(&c.runtime)
            && self.offered.contains(&c.runtime)
            && c.requirements.is_subset(&self.features)
            && match c.runtime.as_str() {
                "systrap" => true,
                "runc" => {
                    t.allow_runc
                        && (self.owner.as_ref() == Some(&t.name)
                            || (cfg!(feature = "p7-lab") && self.driver == "p7-lab"))
                }
                _ => false,
            }
    }
}
struct Candidate<'a> {
    pc: &'a Computer,
    tenant: usize,
    project: usize,
}
impl Snapshot {
    /// At most 16 placements and 32 dispatches per transaction. Hardware
    /// and tenant caps are hard. A project limit of zero inherits the tenant
    /// bound (the store normalizes it before constructing this snapshot).
    pub fn plan(&self) -> Plan {
        let mut out = Plan::default();
        let hosts: BTreeMap<_, _> = self
            .nodes
            .iter()
            .enumerate()
            .map(|(i, h)| (h.name.as_str(), i))
            .collect();
        let tenants: BTreeMap<_, _> = self
            .tenants
            .iter()
            .enumerate()
            .map(|(i, t)| (t.name.as_str(), i))
            .collect();
        let projects: BTreeMap<_, _> = self
            .projects
            .iter()
            .enumerate()
            .map(|(i, p)| ((p.tenant.as_str(), p.project.as_str()), i))
            .collect();
        let mut hu = vec![Usage::default(); self.nodes.len()];
        let mut tu = vec![Usage::default(); self.tenants.len()];
        let mut pu = vec![Usage::default(); self.projects.len()];
        let mut pending = Vec::new();
        let mut heads = Vec::new();
        for c in &self.computers {
            let host = c.node.as_deref().and_then(|name| hosts.get(name).copied());
            let tenant = tenants.get(c.tenant.as_str()).copied();
            let project = projects
                .get(&(c.tenant.as_str(), c.project.as_str()))
                .copied();
            // Keep the source charged until its removal receipt. A destination
            // reserves headroom throughout the move. Tenant/project pay once.
            if let Some(h) = c.move_node.as_deref().and_then(|n| hosts.get(n)) {
                hu[*h].cpu += c.cpu;
                hu[*h].mem += c.mem;
                hu[*h].placed += 1;
            }
            if c.node.is_some() || c.move_node.is_some() {
                if let Some(h) = host {
                    hu[h].reserve(c);
                }
                if let Some(t) = tenant {
                    tu[t].reserve(c);
                }
                if let Some(p) = project {
                    pu[p].reserve(c);
                }
            }
            let (Some(t), Some(p)) = (tenant, project) else {
                continue;
            };
            let a = &self.tenants[t];
            if c.desired != "running" || !a.enabled || !self.projects[p].enabled || a.weight == 0 {
                continue;
            }
            let entry = Candidate {
                pc: c,
                tenant: t,
                project: p,
            };
            match (&*c.state, host, c.head) {
                ("pending", None, _) if c.node.is_none() => pending.push(entry),
                ("ready", Some(h), Some(job))
                    if !c.running
                        && !c.owner_mode
                        && c.verified == Some(self.nodes[h].epoch)
                        && self.nodes[h].supports(a, c) =>
                {
                    heads.push((entry, h, job));
                }
                _ => {}
            }
        }

        // Process acknowledged handoffs first without charging twice.
        for k in &pending {
            let Some(target) = &k.pc.move_node else {
                continue;
            };
            let Some(&h) = hosts.get(target.as_str()) else {
                continue;
            };
            let n = &self.nodes[h];
            let t = &self.tenants[k.tenant];
            if out.placements.len() < 16
                && k.pc.disk_node.is_none()
                && !n.draining
                && n.supports(t, k.pc)
                && hu[h].covered(&n.limit)
                && tu[k.tenant].covered(&t.limit)
                && pu[k.project].covered(&self.projects[k.project].limit)
            {
                out.placements.push(Placement {
                    id: k.pc.id,
                    generation: k.pc.generation,
                    node: n.name.clone(),
                    epoch: n.epoch,
                });
            }
        }
        pending.retain(|k| k.pc.move_node.is_none());
        // Prefer the tenant with fewer machines. Among compatible nodes
        // spread the load before using the stable node name as a tie breaker.
        for _ in out.placements.len()..16 {
            let mut best = None;
            for (i, k) in pending.iter().enumerate() {
                let t = &self.tenants[k.tenant];
                if !tu[k.tenant].fits(k.pc, &t.limit)
                    || !pu[k.project].fits(k.pc, &self.projects[k.project].limit)
                {
                    continue;
                }
                for (h, n) in self.nodes.iter().enumerate() {
                    if n.draining || !n.supports(t, k.pc) || !hu[h].fits(k.pc, &n.limit) {
                        continue;
                    }
                    let key = (tu[k.tenant].placed, k.pc.id, hu[h].placed, &n.name, i, h);
                    if best.is_none_or(|current| key < current) {
                        best = Some(key)
                    }
                }
            }
            let Some((_, _, _, _, i, h)) = best else {
                break;
            };
            let k = pending.swap_remove(i);
            let host = &self.nodes[h];
            hu[h].reserve(k.pc);
            tu[k.tenant].reserve(k.pc);
            pu[k.project].reserve(k.pc);
            out.placements.push(Placement {
                id: k.pc.id,
                generation: k.pc.generation,
                node: host.name.clone(),
                epoch: host.epoch,
            });
        }

        // Fixed point virtual service time. Reuse the persisted last service
        // stamp for ties. A single computer can contribute only its FIFO head.
        let mut clocks: Vec<_> = self.tenants.iter().map(|a| (a.fair, a.served)).collect();
        let mut stamp = self
            .tenants
            .iter()
            .map(|a| a.served)
            .max()
            .unwrap_or_default();
        let mut used = BTreeSet::new();
        for _ in 0..32 {
            let Some(i) = heads
                .iter()
                .enumerate()
                .filter(|(_, (k, h, _))| {
                    !used.contains(&k.pc.id)
                        && hu[*h].active < self.nodes[*h].limit.active
                        && tu[k.tenant].active < self.tenants[k.tenant].limit.active
                        && pu[k.project].active < self.projects[k.project].limit.active
                })
                .min_by_key(|(_, (k, _, job))| (clocks[k.tenant], *job))
                .map(|(i, _)| i)
            else {
                break;
            };
            let (k, h, job) = heads.swap_remove(i);
            used.insert(k.pc.id);
            hu[h].active += 1;
            tu[k.tenant].active += 1;
            pu[k.project].active += 1;
            let t = &self.tenants[k.tenant];
            stamp += 1;
            let delta = (1_000_000_000 + t.weight / 2) / t.weight;
            clocks[k.tenant] = (clocks[k.tenant].0.saturating_add(delta), stamp);
            out.dispatches.push(Dispatch {
                node: self.nodes[h].name.clone(),
                job,
                computer: k.pc.id,
                generation: k.pc.generation,
                epoch: self.nodes[h].epoch,
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    fn data() -> Value {
        json!({"nodes":[{"name":"h","pool":"x","owner":null,"driver":"native","cpu":8000,"mem":16384,"active":12,"online":true,"draining":false,"epoch":41,"runtimes":["runc","systrap"],"offered":["runc","systrap"]}],
       "tenants":(["a","b"]).map(|t|json!({"name":t,"pool":"x","allow_runc":true,"enabled":true,"weight":if t=="a"{1}else{2},"cpu":8000,"mem":16000,"active":20,"served":0,"fair":0})),
       "projects":(["a","b"]).map(|t|json!({"project":"p","tenant":t,"enabled":true,"cpu":8000,"mem":16000,"active":20})),
       "computers":[]})
    }
    fn machine(id: i64, t: &str, pending: bool) -> Value {
        json!({"id":id,"tenant":t,"project":"p","cpu":500,"mem":128,"runtime":"systrap","generation":7,"state":if pending{"pending"}else{"ready"},
             "desired":"running","node":(!pending).then_some("h"),"verified":41,"running":false,"owner_mode":false,"head":(!pending).then_some(id*10)})
    }
    fn run(x: &Value) -> Plan {
        serde_json::from_value::<Snapshot>(x.clone())
            .unwrap()
            .plan()
    }
    #[test]
    fn destination_is_held_before_removal_and_not_charged_twice() {
        let mut x = data();
        x["nodes"][0]["cpu"] = json!(500);
        x["nodes"][0]["draining"] = json!(true);
        let mut b = x["nodes"][0].clone();
        b["name"] = json!("spare");
        b["draining"] = json!(false);
        x["nodes"].as_array_mut().unwrap().push(b);
        x["tenants"][0]["cpu"] = json!(500);
        x["projects"][0]["cpu"] = json!(500);
        x["computers"] = json!([machine(1, "a", false), machine(2, "b", true)]);
        x["computers"][0]["move_node"] = json!("spare");
        x["computers"][0]["state"] = json!("removing");
        assert!(run(&x).placements.is_empty());
        x["computers"][0]["state"] = json!("pending");
        x["computers"][0]["node"] = Value::Null;
        assert_eq!(
            run(&x).placements,
            vec![Placement {
                id: 1,
                generation: 7,
                node: "spare".into(),
                epoch: 41
            }]
        );
        x["nodes"][1]["online"] = json!(false);
        x["nodes"][0]["draining"] = json!(false);
        x["computers"].as_array_mut().unwrap().pop();
        assert!(run(&x).placements.is_empty());
        x["nodes"][1]["online"] = json!(true);
        x["nodes"][1]["cpu"] = json!(499);
        assert!(run(&x).placements.is_empty());
    }
    #[test]
    fn local_home_stays_on_its_first_node() {
        let mut x = data();
        x["computers"] = json!([machine(1, "a", true)]);
        x["computers"][0]["requirements"] = json!(["local-disk"]);
        x["computers"][0]["runtime"] = json!("runc");
        x["nodes"][0]["owner"] = json!("a");
        x["nodes"][0]["features"] = json!(["local-disk"]);
        assert_eq!(run(&x).placements.len(), 1);
        x["computers"][0]["disk_node"] = json!("removed");
        assert!(run(&x).placements.is_empty());
        x["computers"][0]["disk_node"] = json!("h");
        assert_eq!(run(&x).placements.len(), 1);
        x["nodes"][0]["owner"] = json!("b");
        assert!(run(&x).placements.is_empty());
    }
    #[test]
    fn incomplete_image_cannot_receive_a_desktop() {
        let mut x = data();
        x["computers"] = json!([machine(1, "a", true)]);
        x["computers"][0]["requirements"] = json!(["desktop", "terminal"]);
        x["nodes"][0]["features"] = json!(["terminal"]);
        assert!(run(&x).placements.is_empty());
        x["nodes"][0]["features"] = json!(["desktop", "terminal"]);
        assert_eq!(run(&x).placements.len(), 1);
    }
    #[test]
    fn weighted_service_avoids_fifo_monopoly() {
        let mut x = data();
        x["computers"] = json!((1..=32)
            .map(|i| machine(i, if i <= 16 { "a" } else { "b" }, false))
            .collect::<Vec<_>>());
        let p = run(&x);
        assert_eq!(p.dispatches.len(), 12);
        assert_eq!(p.dispatches.iter().filter(|d| d.computer <= 16).count(), 4);
        assert_eq!(p.dispatches[0].job, 10);
        assert_eq!(p.dispatches[1].job, 170);
        x["projects"][1]["active"] = json!(2);
        x["tenants"][0]["active"] = json!(3);
        assert_eq!(run(&x).dispatches.len(), 5);
    }
    #[test]
    fn only_verified_free_and_permitted() {
        let mut x = data();
        x["computers"] = json!((1..=10).map(|i| machine(i, "a", false)).collect::<Vec<_>>());
        for (i, key, v) in [
            (0, "verified", json!(40)),
            (1, "owner_mode", json!(true)),
            (2, "desired", json!("stopped")),
            (3, "running", json!(true)),
            (4, "state", json!("removing")),
            (5, "runtime", json!("runc")),
            (6, "head", Value::Null),
            (7, "project", json!("ungranted")),
        ] {
            x["computers"][i][key] = v;
        }
        x["nodes"][0]["active"] = json!(3);
        x["nodes"][0]["draining"] = json!(true);
        assert_eq!(
            run(&x).dispatches,
            vec![Dispatch {
                node: "h".into(),
                job: 90,
                computer: 9,
                generation: 7,
                epoch: 41
            }]
        );
        x["projects"][0]["enabled"] = json!(false);
        assert!(run(&x).is_empty());
    }
    #[test]
    fn reservations_count_retiring_and_failed() {
        let mut x = data();
        x["computers"] = json!([
            machine(1, "a", false),
            machine(2, "b", false),
            machine(3, "a", true),
            machine(4, "b", true)
        ]);
        x["computers"][0]["state"] = json!("removing");
        x["computers"][1]["state"] = json!("failed");
        x["nodes"][0]["cpu"] = json!(1500);
        x["projects"][0]["mem"] = json!(255);
        assert_eq!(run(&x).placements[0].id, 4);
        x["tenants"][1]["cpu"] = json!(999);
        assert!(run(&x).is_empty());
        x["tenants"][1]["cpu"] = json!(1000);
        x["nodes"][0]["mem"] = json!(383);
        assert!(run(&x).is_empty());
    }
    #[test]
    fn dedicated_domain_is_mandatory_for_runc() {
        let mut x = data();
        x["computers"] = json!([machine(1, "a", true)]);
        x["computers"][0]["runtime"] = json!("runc");
        assert!(run(&x).is_empty());
        for (field, value) in [
            ("owner", json!("b")),
            ("pool", json!("y")),
            ("online", json!(false)),
            ("offered", json!(["systrap"])),
            ("draining", json!(true)),
        ] {
            let mut y = x.clone();
            y["nodes"][0]["owner"] = json!("a");
            y["nodes"][0][field] = value;
            assert!(run(&y).is_empty());
        }
        x["nodes"][0]["owner"] = json!("a");
        assert_eq!(run(&x).placements[0].epoch, 41);
        x["tenants"][0]["allow_runc"] = json!(false);
        assert!(run(&x).is_empty());
    }
    #[test]
    fn batches_share_hosts_and_tenants() {
        let mut x = data();
        let h = x["nodes"][0].clone();
        x["nodes"].as_array_mut().unwrap().push(h);
        x["nodes"][1]["name"] = json!("h2");
        x["computers"] = json!((1..=50)
            .map(|i| machine(i, if i <= 25 { "a" } else { "b" }, true))
            .collect::<Vec<_>>());
        let p = run(&x);
        assert_eq!(p.placements.len(), 16);
        assert_eq!(p.placements.iter().filter(|v| v.node == "h").count(), 8);
        assert_eq!(p.placements.iter().filter(|v| v.id > 25).count(), 8);
    }
}

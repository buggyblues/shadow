//! One source for the picker, SDK, CLI, and actual create defaults. An
//! operator advertises capabilities found in a pinned image. Projects may
//! select a preset, never its executable, image, or embedded file payload.
use crate::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

struct Preset {
    id: &'static str,
    cpu: u32,
    mem: u32,
    requires: &'static [&'static str],
    initial: &'static [(&'static str, &'static str)],
}
const PRESETS: &[Preset] = &[
    Preset {
        id: "terminal",
        cpu: 500,
        mem: 256,
        requires: &["terminal", "python"],
        initial: &[("report.py", include_str!("../examples/report.py"))],
    },
    Preset {
        id: "development",
        cpu: 750,
        mem: 384,
        requires: &["terminal", "python", "local-disk"],
        initial: &[("report.py", include_str!("../examples/report.py"))],
    },
    Preset {
        id: "desktop",
        cpu: 750,
        mem: 384,
        requires: &["desktop", "terminal"],
        initial: &[],
    },
    Preset {
        id: "media",
        cpu: 1000,
        mem: 512,
        requires: &["ffmpeg"],
        initial: &[],
    },
    Preset {
        id: "site",
        cpu: 500,
        mem: 256,
        requires: &["terminal", "static"],
        initial: &[("index.html", include_str!("../examples/index.html"))],
    },
    Preset {
        id: "bot",
        cpu: 500,
        mem: 256,
        requires: &["terminal", "python"],
        initial: &[("notes.py", include_str!("../examples/notes.py"))],
    },
    Preset {
        id: "game",
        cpu: 750,
        mem: 384,
        requires: &["terminal", "python"],
        initial: &[("room.py", include_str!("../examples/room.py"))],
    },
    Preset {
        id: "render",
        cpu: 1000,
        mem: 768,
        requires: &["terminal", "blender"],
        initial: &[("scene.py", include_str!("../examples/scene.py"))],
    },
    Preset {
        id: "workspace",
        cpu: 250,
        mem: 144,
        requires: &["files"],
        initial: &[("outline.txt", "01\n02\n03\n")],
    },
    Preset {
        id: "custom",
        cpu: 500,
        mem: 144,
        requires: &[],
        initial: &[],
    },
];
pub fn ids() -> Vec<&'static str> {
    PRESETS.iter().map(|p| p.id).collect()
}

pub fn validate_change(q: &Value) -> bool {
    let Some(fields) = q.as_object() else {
        return false;
    };
    let positive = |k: &str| {
        q[k].as_u64()
            .is_some_and(|n| n >= 1 && n <= i32::MAX as u64)
    };
    if !q["computer"].as_str().is_some_and(identifier) {
        return false;
    }
    if q["op"] == "computer.autosave" {
        return fields.len() == 4
            && positive("version")
            && matches!(q["everySeconds"].as_u64(), Some(0 | 30 | 60 | 300 | 900));
    }
    if q["op"] == "computer.restart" {
        return fields.len() == 3 && positive("generation");
    }
    fields.len() == 7
        && positive("version")
        && q["offerVersion"]
            .as_u64()
            .is_some_and(|n| n <= i32::MAX as u64)
        && prepare(&mut json!({"cpu":q["cpu"],"mem":q["mem"],"storageMiB":q["storageMiB"]})).is_ok()
}

pub fn prepare(q: &mut Value) -> Result<()> {
    let input = q.as_object().context("object")?;
    ensure!(
        input.keys().all(|k| matches!(
            k.as_str(),
            "op" | "preset"
                | "computer"
                | "runtime"
                | "cpu"
                | "mem"
                | "storageMiB"
                | "region"
                | "os"
                | "offerVersion"
        )),
        "invalid_field"
    );
    ensure!(
        input.get("os").is_none_or(|v| v == "linux")
            && input
                .get("runtime")
                .is_none_or(|v| v == "runc" || v == "systrap")
            && input
                .get("region")
                .is_none_or(|v| v.as_str().is_some_and(identifier))
            && input
                .get("offerVersion")
                .is_none_or(|v| v.as_u64().is_some_and(|n| n <= i32::MAX as u64))
            && !(input.get("op").is_some_and(|v| v == "computer.quote")
                && input.contains_key("computer")),
        "invalid_configuration"
    );
    let id = input.get("preset").map_or(Some("custom"), Value::as_str);
    let p = PRESETS
        .iter()
        .find(|p| Some(p.id) == id)
        .context("unknown preset")?;
    for (key, default, min, max) in [("cpu", p.cpu, 100, 4000), ("mem", p.mem, 64, 4096)] {
        if q.get(key).is_none() {
            q[key] = json!(default);
        }
        ensure!(
            q[key].as_u64().is_some_and(|v| (min..=max).contains(&v)),
            "invalid quantity"
        );
    }
    q["preset"] = json!(p.id);
    let storage = q
        .get("storageMiB")
        .map_or(Some(0), Value::as_u64)
        .context("invalid storage")?;
    ensure!(
        matches!(storage, 0 | 8 | 16 | 32 | 64) && storage * 4 <= q["mem"].as_u64().unwrap_or(0),
        "invalid storage"
    );
    ensure!(
        p.id != "development" || storage == 0,
        "incompatible storage"
    );
    let mut features = p.requires.to_vec();
    if storage > 0 {
        features.push("drive")
    }
    q["_requires"] = json!(features);
    let mut files = json!({});
    for (path, content) in p.initial {
        files[*path] = json!(B64.encode(content));
    }
    q["_initial"] = files;
    Ok(())
}

/// Prices are optional, in millionths of one currency unit per resource
/// for a full month. All arithmetic uses safe integers, including in the UI.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rates {
    currency: String,
    vcpu: u64,
    memory_gib: u64,
    storage_gib: u64,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RateCard {
    version: u32,
    region: String,
    rates: Option<Rates>,
}
pub fn validate_offer(request: &Value) -> Result<()> {
    let mut object = request.as_object().context("offer")?.clone();
    object.remove("op");
    ensure!(object.contains_key("rates"), "missing rates");
    let offer: RateCard = serde_json::from_value(Value::Object(object))?;
    ensure!(
        identifier(&offer.region) && offer.version < i32::MAX as u32,
        "invalid offer"
    );
    if let Some(rates) = offer.rates {
        ensure!(
            rates.currency.len() == 3
                && rates.currency.bytes().all(|b| b.is_ascii_uppercase())
                && [rates.vcpu, rates.memory_gib, rates.storage_gib]
                    .iter()
                    .all(|&units| units <= 1_000_000_000),
            "invalid rates"
        );
    }
    Ok(())
}

impl RateCard {
    fn monthly(&self, cpu: u32, mem: u32, storage: u32) -> Option<u64> {
        let rates = self.rates.as_ref()?;
        let units = rates.vcpu * cpu as u64 * 1024
            + (rates.memory_gib * mem as u64 + rates.storage_gib * storage as u64) * 1000;
        Some((units + 512_000) / 1_024_000)
    }
}

#[derive(Deserialize)]
struct Capacity {
    offer: RateCard,
    remaining: u32,
    paused: bool,
    offers: Vec<Offer>,
}
#[derive(Deserialize)]
struct Offer {
    runtime: String,
    features: BTreeSet<String>,
    cpu: u32,
    mem: u32,
    free_cpu: u32,
    free_mem: u32,
}
impl Offer {
    fn supports(&self, p: &Preset, rt: &str, cpu: u32, mem: u32, storage: u32) -> bool {
        self.runtime == rt
            && (p.id != "development" || (storage == 0 && rt == "runc"))
            && self.cpu >= cpu
            && self.mem >= mem
            && p.requires.iter().all(|f| self.features.contains(*f))
            && (storage == 0 || (self.features.contains("drive") && storage * 4 <= mem))
    }
}

impl Capacity {
    fn capacity(&self, p: &Preset, rt: &str, cpu: u32, mem: u32, storage: u32) -> (bool, bool) {
        let mut supported = false;
        let mut free = false;
        for host in self
            .offers
            .iter()
            .filter(|h| h.supports(p, rt, cpu, mem, storage))
        {
            supported = true;
            free |= host.free_cpu >= cpu && host.free_mem >= mem;
        }
        (supported, free && self.remaining > 0 && !self.paused)
    }
}

/// A quote is a read, not a reservation. The DB rechecks location, offer
/// version, grants and resource limits in the create transaction.
pub fn quote(facts: Value, q: &Value) -> Result<Value> {
    let scope: Capacity = serde_json::from_value(facts)?;
    if q.get("region").is_some_and(|v| v != &scope.offer.region)
        || q.get("offerVersion")
            .is_some_and(|v| v != scope.offer.version)
    {
        return Ok(json!({"error":"stale_offer"}));
    }
    let p = PRESETS
        .iter()
        .find(|p| q["preset"] == p.id)
        .context("preset")?;
    let rt = q["runtime"].as_str().unwrap_or("systrap");
    let cpu = q["cpu"].as_u64().context("cpu")? as u32;
    let mem = q["mem"].as_u64().context("mem")? as u32;
    let storage = q["storageMiB"].as_u64().unwrap_or(0) as u32;
    let (supported, free) = scope.capacity(p, rt, cpu, mem, storage);
    Ok(
        json!({"os":"linux","preset":p.id,"cpu":cpu,"mem":mem,"storageMiB":storage,
        "runtime":rt,"offer":scope.offer,"monthlyMicros":scope.offer.monthly(cpu,mem,storage),
        "supported":supported,"free":free,"paused":scope.paused,"remaining":scope.remaining}),
    )
}

// Do not expose host identities, other tenants' reservations, actual amounts
// left on a shared host, or all nodes in the scheduling pool to the client.
pub fn options(facts: Value) -> Result<Value> {
    let scope: Capacity = serde_json::from_value(facts)?;
    let mut items = Vec::new();
    for p in PRESETS {
        let mut choices = Vec::new();
        for rt in ["systrap", "runc"] {
            let (supported, free) = scope.capacity(p, rt, p.cpu, p.mem, 0);
            let custom = p.id == "custom";
            if !supported && !(custom && scope.capacity(p, rt, 100, 64, 0).0) {
                continue;
            }
            let drive = scope
                .capacity(
                    p,
                    rt,
                    if custom { 100 } else { p.cpu },
                    if custom { 64 } else { p.mem },
                    8,
                )
                .0;
            let mut plans = Vec::new();
            for (tier, cpu, mem, preferred) in [
                ("compact", p.cpu, p.mem, 16),
                ("balanced", 1000.max(p.cpu + 250), 512.max(p.mem + 128), 32),
                ("performance", 1500, 1024, 64),
            ] {
                let storage = if scope.capacity(p, rt, cpu, mem, preferred).0 {
                    preferred
                } else {
                    0
                };
                let (ok, free) = scope.capacity(p, rt, cpu, mem, storage);
                if ok {
                    plans.push(json!({"tier":tier,"cpu":cpu,"mem":mem,"storageMiB":storage,
                    "free":free,"monthlyMicros":scope.offer.monthly(cpu,mem,storage)}));
                }
            }
            choices.push(json!({"runtime":rt,"free":free,"drive":drive,"plans":plans}));
        }
        if !choices.is_empty() {
            items.push(
                json!({"preset":p.id,"cpu":p.cpu,"mem":p.mem,"requires":p.requires,
                "initialFiles":p.initial.iter().map(|f|f.0).collect::<Vec<_>>(),"choices":choices}),
            );
        }
    }
    Ok(
        json!({"os":"linux","items":items,"remaining":scope.remaining,"paused":scope.paused,
              "offer":scope.offer,"storageMiB":[0,8,16,32,64]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_files_and_limits() {
        let mut seen = BTreeSet::new();
        for p in PRESETS {
            assert!(seen.insert(p.id));
            let mut q = json!({"preset":p.id,"computer":"dev"});
            prepare(&mut q).unwrap();
            assert_eq!(q["cpu"], p.cpu);
            assert_eq!(q["mem"], p.mem);
            for (path, content) in p.initial {
                assert!(file_name(path) && content.len() <= MAX_FILE);
                assert_eq!(
                    B64.decode(q["_initial"][*path].as_str().unwrap()).unwrap(),
                    content.as_bytes()
                )
            }
        }
        let mut custom = json!({"computer":"test","cpu":320,"mem":150});
        prepare(&mut custom).unwrap();
        assert_eq!(custom["cpu"], 320);
        assert_eq!(custom["preset"], "custom");
        for mut q in [
            json!({"preset":"unknown"}),
            json!({"preset":null}),
            json!({"_initial":{"a":"YQ=="}}),
            json!({"_requires":[]}),
            json!({"mem":2}),
            json!({"storageMiB":8,"preset":"development"}),
            json!({"storageMiB":null}),
            json!({"storageMiB":17}),
            json!({"storageMiB":64,"mem":144}),
            json!({"cpu":"500"}),
            json!({"image":"other"}),
        ] {
            assert!(prepare(&mut q).is_err());
        }
    }
    #[test]
    fn rendering_requires_a_real_blender_image() {
        let mut facts = json!({"paused":false,"remaining":2,"offer":{"region":"site","version":0,"rates":null},
         "offers":[{"runtime":"runc","cpu":1600,"mem":1024,"features":["terminal","python"],
         "free_cpu":1200,"free_mem":1024}]});
        let has = |facts: &Value, id: &str| {
            options(facts.clone()).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["preset"] == id)
        };
        assert!(has(&facts, "game"));
        assert!(!has(&facts, "render"));
        facts["offers"][0]["features"] = json!(["terminal", "blender"]);
        assert!(has(&facts, "render"));
        assert!(!has(&facts, "game"));
    }
    #[test]
    fn no_combining_features_across_hosts_or_leaking_occupancy() {
        let mut facts = json!({"paused":false,"remaining":1,"offer":{"region":"local","version":0,"rates":null},"offers":[
            {"runtime":"runc","cpu":2000,"mem":700,"features":["files","terminal"],"free_cpu":0,"free_mem":0},
            {"runtime":"runc","cpu":500,"mem":128,"features":["python","files","ffmpeg","terminal"],"free_cpu":500,"free_mem":128},
            {"runtime":"systrap","cpu":900,"mem":350,"features":["python","terminal"],"free_cpu":900,"free_mem":350}
        ]});
        let result = options(facts.clone()).unwrap();
        let presets: Vec<_> = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["preset"].as_str().unwrap())
            .collect();
        assert_eq!(presets, ["terminal", "bot", "workspace", "custom"]);
        let by_name = |name: &str| {
            result["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["preset"] == name)
                .unwrap()
        };
        for name in ["terminal", "bot"] {
            let choices = &by_name(name)["choices"];
            assert_eq!(choices.as_array().unwrap().len(), 1);
            assert_eq!(choices[0]["runtime"], "systrap");
            assert_eq!(choices[0]["free"], true);
            assert_eq!(choices[0]["plans"][0]["storageMiB"], 0);
        }
        assert_eq!(by_name("workspace")["choices"][0]["runtime"], "runc");
        assert_eq!(by_name("workspace")["choices"][0]["free"], false);
        assert!(!result.to_string().contains("free_cpu"));
        facts["remaining"] = json!(0);
        assert_eq!(
            options(facts).unwrap()["items"][0]["choices"][0]["free"],
            false
        );
    }

    #[test]
    fn price_validation_and_preflight() {
        let offer = json!({"region":"lab-zone","version":1,
             "rates":{"currency":"USD","vcpu":10_000_000,"memoryGib":5_000_000,"storageGib":1_000_000}});
        validate_offer(&offer).unwrap();
        for (k, v) in [
            ("currency", json!("usd")),
            ("vcpu", json!(0.1)),
            ("memoryGib", json!(1_000_000_001)),
            ("unexpected", json!(1)),
        ] {
            let mut bad = offer.clone();
            bad["rates"][k] = v;
            assert!(validate_offer(&bad).is_err());
        }
        let facts = json!({"offer":offer,"remaining":1,"paused":false,"offers":[
           {"runtime":"runc","cpu":2000,"mem":700,"features":["terminal","python"],"free_cpu":1800,"free_mem":550},
           {"runtime":"runc","cpu":500,"mem":300,"features":["drive","terminal","python"],"free_cpu":500,"free_mem":300}
        ]});
        let mut q = json!({"runtime":"runc","storageMiB":16,"preset":"terminal"});
        prepare(&mut q).unwrap();
        let valid = quote(facts.clone(), &q).unwrap();
        assert_eq!(valid["free"], true);
        assert_eq!(valid["monthlyMicros"], 6_265_625);
        q["cpu"] = json!(1000);
        assert_eq!(quote(facts.clone(), &q).unwrap()["supported"], false);
        q["offerVersion"] = json!(0);
        assert_eq!(quote(facts, &q).unwrap()["error"], "stale_offer");
        assert!(prepare(&mut json!({"os":"macos"})).is_err());
    }
}

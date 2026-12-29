//! Select a product profile from a closed set. No request accepts an image,
//! starter bytes, executable, quote, or target node from the planner.
use super::*;
use serde::Deserialize;

pub const PURPOSES: &[&str] = &[
    "documents",
    "python",
    "development",
    "automation",
    "desktop",
    "media",
    "website",
    "bot",
    "game",
    "render",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    op: String,
    context: String,
    purpose: String,
}

fn preset(purpose: &str) -> Result<(&'static str, u32)> {
    Ok(match purpose {
        "documents" => ("workspace", 0),
        "python" => ("terminal", 8),
        "development" | "automation" => ("development", 0),
        "desktop" => ("desktop", 16),
        "media" => ("media", 0),
        "website" => ("site", 0),
        "bot" => ("bot", 0),
        "game" => ("game", 0),
        "render" => ("render", 0),
        _ => anyhow::bail!("invalid purpose"),
    })
}

/// Quote from the same authorized node inventory used by the catalog. An
/// existing matching computer is checked again under the SQL writer lock,
/// before considering these hints or the cost of a new allocation.
pub fn plan(request: &Value, facts: &Value) -> Result<Value> {
    let plan: Plan = serde_json::from_value(request.clone())?;
    ensure!(
        plan.op == "computer.plan" && identifier(&plan.context),
        "invalid plan"
    );
    let (id, volume) = preset(&plan.purpose)?;
    let mut q = request.clone();
    q["_preset"] = json!(id);
    let name = format!("linux-{}", &random_token()[..12]);
    for runtime in ["systrap", "runc"] {
        if id == "development" && runtime != "runc" {
            continue;
        }
        let mut spec = json!({"op":"computer.create","os":"linux","computer":name,"preset":id,
            "runtime":runtime,"storageMiB":volume,"region":facts["offer"]["region"],
            "offerVersion":facts["offer"]["version"]});
        catalog::prepare(&mut spec)?;
        let quote = catalog::quote(facts.clone(), &spec)?;
        if quote["free"] == true {
            q["_create"] = spec;
            q["_quote"] = json!({"offer":quote["offer"],"monthlyMicros":quote["monthlyMicros"]});
            break;
        }
    }
    Ok(q)
}

/// Keep scope omission distinct from an empty or null project. An invalid
/// project name must never accidentally address the entire tenant.
pub fn valid_budget(q: &Value) -> bool {
    let Some(input) = q.as_object() else {
        return false;
    };
    let valid_name = |key: &str| q[key].as_str().is_some_and(identifier);
    if (input.contains_key("tenant") && !valid_name("tenant"))
        || (input.contains_key("project") && (!valid_name("project") || !valid_name("tenant")))
    {
        return false;
    }
    let only = |keys: &[&str]| {
        input.keys().all(|k| {
            matches!(k.as_str(), "op" | "tenant" | "project") || keys.contains(&k.as_str())
        })
    };
    let scoped = valid_name("tenant") && q["version"].as_u64().is_some_and(|x| x < i32::MAX as u64);
    match q["op"].as_str() {
        Some("budget.get") => only(&[]),
        Some("budget.set") => {
            scoped
                && only(&["version", "currency", "limitMicros"])
                && q["currency"]
                    .as_str()
                    .is_some_and(|s| s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase()))
                && q["limitMicros"]
                    .as_u64()
                    .is_some_and(|x| x <= 9_007_199_254_740_991)
        }
        Some("budget.clear") => scoped && only(&["version", "confirm"]) && valid_name("confirm"),
        _ => false,
    }
}

/// Authentication is still required on every replay. Exactly one budget shape
/// is accepted: reuse without new spend, explicit unpriced approval, or a
/// currency-denominated monthly cap.
pub fn valid_approval(q: &Value) -> bool {
    let Some(input) = q.as_object() else {
        return false;
    };
    if q["op"] != "computer.approve"
        || !q["context"].as_str().is_some_and(identifier)
        || !q["confirm"].as_str().is_some_and(identifier)
        || !q["proposal"].as_str().is_some_and(|v| {
            v.len() == 32
                && v.bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
        })
    {
        return false;
    }
    match input.len() {
        4 => true,
        5 => q["acceptUnpriced"] == true,
        6 => {
            q["maxMonthlyMicros"]
                .as_u64()
                .is_some_and(|v| v <= 9007199254740991)
                && q["currency"]
                    .as_str()
                    .is_some_and(|s| s.len() == 3 && s.bytes().all(|c| c.is_ascii_uppercase()))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn budget_scope_and_amount_must_be_explicit() {
        let set = json!({"op":"budget.set","tenant":"art","project":"demo","version":0,"limitMicros":0,"currency":"CNY"});
        assert!(valid_budget(&set));
        assert!(valid_budget(&json!({"op":"budget.get"})));
        assert!(!valid_budget(&json!({"op":"budget.get","project":"demo"})));
        assert!(valid_budget(
            &json!({"op":"budget.clear","tenant":"art","version":2,"confirm":"art"})
        ));
        for (k, v) in [
            ("project", Value::Null),
            ("project", json!("")),
            ("limitMicros", json!(9007199254740992u64)),
            ("limitMicros", json!(-1)),
            ("currency", json!("cny")),
            ("version", json!(2.5)),
            ("confirm", json!("art")),
        ] {
            let mut bad = set.clone();
            bad[k] = v;
            assert!(!valid_budget(&bad));
        }
    }

    fn facts() -> Value {
        json!({"remaining":1,"paused":false,"offer":{"region":"test","version":2,
            "rates":{"currency":"USD","vcpu":4000000,"memoryGib":1000000,"storageGib":500000}},
            "offers":(["runc","systrap"].map(|runtime|json!({"runtime":runtime,"cpu":1500,"mem":1024,"free_cpu":1500,
                "free_mem":1024,"features":["terminal","local-disk","desktop","python","static","files","ffmpeg","blender","drive"]})))})
    }
    #[test]
    fn closed_intents_prefer_sandbox_and_do_not_accept_injected_specs() {
        let f = facts();
        for mode in PURPOSES {
            let req = json!({"op":"computer.plan","purpose":mode,"context":"private"});
            let out = plan(&req, &f).unwrap();
            let disk = matches!(*mode, "development" | "automation");
            assert_eq!(
                out["_create"]["runtime"],
                if disk { "runc" } else { "systrap" }
            );
            assert!(out["_quote"]["monthlyMicros"].as_u64().unwrap() > 0);
            assert!(out["_create"]["_requires"].is_array());
            let mut q = req.clone();
            q["_create"] = json!({});
            assert!(plan(&q, &f).is_err());
        }
        let mut no_capacity = f;
        no_capacity["remaining"] = json!(0);
        let req = json!({"op":"computer.plan","purpose":"documents","context":"room"});
        assert!(plan(&req, &no_capacity).unwrap().get("_create").is_none());
        assert!(plan(
            &json!({"op":"computer.plan","purpose":"shell","context":"room"}),
            &no_capacity
        )
        .is_err());
    }
    #[test]
    fn approvals_reject_missing_or_mixed_price_fields() {
        let mut q =
            json!({"op":"computer.approve","context":"x","confirm":"pc","proposal":"0".repeat(32)});
        assert!(valid_approval(&q));
        q["maxMonthlyMicros"] = json!(1000);
        assert!(!valid_approval(&q));
        q["currency"] = json!("EUR");
        assert!(valid_approval(&q));
        q["acceptUnpriced"] = json!(true);
        assert!(!valid_approval(&q));
        q["currency"] = Value::Null;
        assert!(!valid_approval(&q));
    }
}

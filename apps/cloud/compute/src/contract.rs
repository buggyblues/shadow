//! Discoverable HTTPS contract. The node socket is a separate, private protocol.
//! The operation name is the discriminator; each variant is a named schema.
use super::*;
use std::sync::OnceLock;

pub const PATH: &str = "/api/compute/v1/openapi.json";
const TYPES: &str = "admin project agent";
// Name, roles, required fields, optional fields, response schema.
type Operation = (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
);
const OPS: &[Operation] = &[
    (
        "session.open",
        "project",
        "computer mode",
        "rows columns",
        "Session",
    ),
    ("session.save", "project", "computer", "", "Computer"),
    (
        "session.discard",
        "project",
        "computer confirm",
        "ifMatch",
        "Computer",
    ),
    (
        "app.deploy",
        "project",
        "name version entry files key",
        "runtime cpu mem environment",
        "Deployment",
    ),
    (
        "app.publish",
        "project",
        "name version computer snapshotId entry key",
        "runtime cpu mem include environment",
        "Deployment",
    ),
    ("app.list", "project", "", "after", "Page"),
    ("app.get", "project", "name", "", "HostedService"),
    ("app.logs", "project", "name", "version", "Release"),
    ("app.history", "project", "name", "", "Page"),
    (
        "app.rollback",
        "project",
        "name version target key",
        "environment",
        "Deployment",
    ),
    ("app.stop", "project", "name version confirm", "", "Ack"),
    ("app.delete", "project", "name version confirm", "", "Ack"),
    (
        "bot.deploy",
        "project",
        "name version entry files key",
        "runtime cpu mem",
        "Deployment",
    ),
    (
        "bot.publish",
        "project",
        "name version computer snapshotId entry key",
        "runtime cpu mem include",
        "Deployment",
    ),
    ("bot.list", "project", "", "after", "Page"),
    ("bot.get", "project", "name", "", "HostedService"),
    ("bot.logs", "project", "name", "version", "Release"),
    ("bot.history", "project", "name", "", "Page"),
    (
        "bot.rollback",
        "project",
        "name version target key",
        "",
        "Deployment",
    ),
    ("bot.stop", "project", "name version confirm", "", "Ack"),
    ("bot.send", "project", "name key session text", "", "Turn"),
    ("bot.receipt", "project", "name key", "", "Turn"),
    (
        "endpoint.issue",
        "project",
        "name host kind digest ttl",
        "allowWrite",
        "EndpointGrant",
    ),
    ("endpoint.list", "project", "", "", "EndpointList"),
    ("endpoint.revoke", "project", "id", "", "Ack"),
    (
        "endpoint.fetch",
        "endpoint",
        "name host",
        "method path data contentType",
        "WebResponse",
    ),
    (
        "endpoint.event",
        "endpoint",
        "name host key session text",
        "observeMs",
        "Turn",
    ),
    (
        "app.request",
        "project",
        "name",
        "method path data contentType",
        "WebResponse",
    ),
    ("whoami", TYPES, "", "", "Identity"),
    ("policy.export", "admin", "", "", "Policy"),
    ("policy.plan", "admin", "policy", "", "PolicyPlan"),
    ("policy.apply", "admin", "policy confirm", "", "PolicyPlan"),
    ("cluster.status", "admin", "", "", "ClusterStatus"),
    (
        "cluster.offer",
        "admin",
        "region version rates",
        "",
        "Offer",
    ),
    ("cluster.configure", "admin", "", "paused limit", "Ack"),
    (
        "budget.get",
        "admin project",
        "",
        "tenant project",
        "Budget",
    ),
    (
        "budget.set",
        "admin",
        "tenant version currency limitMicros",
        "project",
        "Budget",
    ),
    (
        "budget.clear",
        "admin",
        "tenant version confirm",
        "project",
        "Budget",
    ),
    ("node.list", "admin", "", "", "Page"),
    (
        "node.put",
        "admin",
        "node runtimes digest",
        "tenant pool sharedPreview slots cpu mem rotate",
        "Ack",
    ),
    ("node.slots", "admin", "node slots", "", "Ack"),
    ("node.drain", "admin", "node", "", "Ack"),
    ("node.resume", "admin", "node", "", "Ack"),
    ("node.disable", "admin", "node", "", "Ack"),
    (
        "fleet.list",
        "admin",
        "",
        "after tenant project node kind",
        "Fleet",
    ),
    (
        "fleet.sleep",
        "admin",
        "id node generation confirm",
        "",
        "Ack",
    ),
    (
        "fleet.move",
        "admin",
        "id node destination generation confirm",
        "",
        "Ack",
    ),
    (
        "fleet.replan",
        "admin",
        "id node destination generation confirm",
        "",
        "Ack",
    ),
    ("tenant.list", "admin", "", "", "Page"),
    (
        "tenant.put",
        "admin",
        "tenant",
        "pool weight machines active pending reservedPending cpu mem allowRunc monthlyLimit",
        "Ack",
    ),
    ("tenant.disable", "admin", "tenant", "", "Ack"),
    ("tenant.enable", "admin", "tenant", "", "Ack"),
    (
        "project.configure",
        "admin",
        "tenant project",
        "machines active pending cpu mem monthlyLimit",
        "Ack",
    ),
    ("project.list", "admin", "", "tenant", "Page"),
    (
        "project.issue",
        "admin",
        "tenant project digest",
        "ttl rotate",
        "Ack",
    ),
    ("project.revoke", "admin", "tenant project", "", "Ack"),
    (
        "usage",
        "admin",
        "",
        "tenant project hourlyPrice kind",
        "Usage",
    ),
    ("audit", "admin", "", "after tenant", "Page"),
    ("artifact.list", "project", "", "after status", "Page"),
    ("artifact.get", "project", "id", "", "Artifact"),
    ("artifact.read", "project", "id sha256", "", "Artifact"),
    ("artifact.approve", "project", "id sha256", "", "Artifact"),
    ("artifact.reject", "project", "id sha256", "", "Artifact"),
    (
        "artifact.remove",
        "project",
        "id sha256 confirm",
        "",
        "Artifact",
    ),
    ("events", "project", "", "after", "Page"),
    (
        "computer.select",
        "project agent",
        "context tool",
        "computer preset input",
        "Selection",
    ),
    (
        "computer.bind",
        "project agent",
        "context tool",
        "computer preset input",
        "Selection",
    ),
    ("computer.unbind", "project agent", "context id", "", "Ack"),
    ("computer.bindings", "project agent", "", "after", "Page"),
    (
        "computer.picker",
        "project agent",
        "context tool",
        "",
        "Picker",
    ),
    (
        "task.dispatch",
        "project agent",
        "context tool key",
        "computer preset input waitMs observeMs",
        "Task",
    ),
    ("computer.list", "project agent", "", "after", "Page"),
    ("computer.get", "project agent", "computer", "", "Computer"),
    ("computer.options", "project", "", "", "Catalog"),
    (
        "computer.plan",
        "project",
        "context purpose",
        "",
        "ProvisionPlan",
    ),
    (
        "computer.approve",
        "project",
        "context proposal confirm",
        "maxMonthlyMicros currency acceptUnpriced",
        "ProvisionReceipt",
    ),
    (
        "computer.quote",
        "project",
        "",
        "runtime cpu mem preset storageMiB os region offerVersion",
        "Quote",
    ),
    (
        "computer.create",
        "project",
        "computer",
        "runtime cpu mem preset storageMiB os region offerVersion",
        "Computer",
    ),
    (
        "computer.resize",
        "project",
        "computer cpu mem storageMiB version offerVersion",
        "",
        "Computer",
    ),
    (
        "computer.restart",
        "project",
        "computer generation",
        "",
        "Computer",
    ),
    ("computer.start", "project", "computer", "", "Computer"),
    ("computer.stop", "project", "computer", "", "Computer"),
    ("computer.sleep", "project", "computer", "", "Computer"),
    (
        "computer.autosave",
        "project",
        "computer everySeconds version",
        "",
        "Computer",
    ),
    ("computer.hold", "project", "computer", "", "Computer"),
    ("computer.release", "project", "computer", "", "Computer"),
    (
        "computer.delete",
        "project",
        "computer confirm",
        "",
        "Computer",
    ),
    ("access.list", "project", "computer", "", "Page"),
    (
        "access.issue",
        "project",
        "computer access digest tools",
        "ttl",
        "Ack",
    ),
    ("access.revoke", "project", "computer access", "", "Ack"),
    (
        "task.submit",
        "project agent",
        "computer key tool",
        "input waitMs",
        "Task",
    ),
    ("task.get", "project agent", "id", "", "Task"),
    ("task.cancel", "project agent", "id", "", "Task"),
    ("task.list", "project agent", "", "after computer", "Page"),
    ("snapshot.list", "project", "computer", "", "SnapshotPage"),
    (
        "snapshot.create",
        "project",
        "computer snapshot",
        "",
        "Computer",
    ),
    (
        "snapshot.restore",
        "project",
        "computer snapshot confirm",
        "snapshotId",
        "Computer",
    ),
    (
        "snapshot.delete",
        "project",
        "computer snapshot confirm",
        "snapshotId",
        "Computer",
    ),
    ("asset.list", "project", "computer", "", "Page"),
    (
        "asset.begin",
        "project",
        "computer asset bytes sha256",
        "",
        "Asset",
    ),
    (
        "asset.part",
        "project",
        "computer asset upload offset data sha256",
        "",
        "Asset",
    ),
    (
        "asset.finish",
        "project",
        "computer asset upload",
        "",
        "Asset",
    ),
    ("asset.status", "project", "computer asset", "", "Asset"),
    (
        "asset.read",
        "project",
        "computer asset upload offset",
        "",
        "Chunk",
    ),
    (
        "asset.delete",
        "project",
        "computer asset upload confirm",
        "",
        "Ack",
    ),
];
fn reference(name: &str) -> Value {
    json!({"$ref":format!("#/components/schemas/{name}")})
}
fn variants(s: &str) -> Vec<&str> {
    s.split_whitespace().collect()
}
fn range(min: i64, max: i64) -> Value {
    json!({"type":"integer","minimum":min,"maximum":max})
}
fn policy_schema() -> Value {
    let group = |op: &str, fields: &str| {
        let mut properties = json!({});
        let required = variants(fields);
        for &key in &required {
            properties[key] = field(op, key);
        }
        json!({"type":"array","maxItems":512,"items":{"type":"object","additionalProperties":false,
            "required":required,"properties":properties}})
    };
    json!({"type":"object","additionalProperties":false,
       "required":["version","cluster","clusterId","limit","nodes","projects","tenants"],
       "properties":{"version":{"const":1},"cluster":field("","cluster"),"clusterId":field("","clusterId"),"limit":field("","limit"),
         "nodes":group("node.slots","node slots"),
         "tenants":group("tenant.put","tenant pool machines weight cpu mem pending reservedPending active monthlyLimit allowRunc"),
         "projects":group("project.configure","tenant project machines cpu mem pending active monthlyLimit")}})
}
fn field(op: &str, k: &str) -> Value {
    match k {
        "ifMatch" => json!({"type":"object","additionalProperties":false,
            "required":["id","generation","workspace_seq"],"properties":{
            "id":field(op,"id"),"generation":field(op,"generation"),
            "workspace_seq":{"type":"integer","format":"int64","minimum":0}}}),
        "id" | "upload" | "generation" => json!({"type":"integer","format":"int64","minimum":1}),
        "name" | "after"
            if op.starts_with("bot.") || op.starts_with("app.") || op.starts_with("endpoint.") =>
        {
            json!({"type":"string","pattern":"^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$"})
        }
        "entry" => json!({"type":"string","minLength":1,"maxLength":192}),
        "rates" => json!({"type":["object","null"],"additionalProperties":false,
           "required":["vcpu","memoryGib","storageGib","currency"],
           "properties":{"currency":{"type":"string","pattern":"^[A-Z]{3}$"},
           "vcpu":range(0,1_000_000_000),"memoryGib":range(0,1_000_000_000),"storageGib":range(0,1_000_000_000)}}),
        "os" => json!({"const":"linux"}),
        "region" => json!({"type":"string","pattern":"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$"}),
        "offerVersion" => range(0, i32::MAX.into()),
        "everySeconds" => json!({"type":"integer","enum":[0,30,60,300,900]}),
        "version" if matches!(op, "computer.resize" | "computer.autosave") => {
            range(1, i32::MAX.into())
        }
        "version" if op == "cluster.offer" || op.starts_with("budget.") => {
            range(0, (i32::MAX - 1).into())
        }
        "storageMiB" => json!({"type":"integer","enum":[0,8,16,32,64]}),
        "tool" if op == "computer.picker" => {
            json!({"enum":["system.info","file.list","project.digest"]})
        }
        "purpose" => json!({"type":"string","enum":provision::PURPOSES}),
        "proposal" => json!({"type":"string","pattern":"^[0-9a-f]{32}$"}),
        "limitMicros" | "maxMonthlyMicros" => range(0, 9007199254740991),
        "currency" => json!({"type":"string","pattern":"^[A-Z]{3}$"}),
        "acceptUnpriced" => json!({"const":true}),
        "preset" => json!({"type":"string","enum":catalog::ids()}),
        "host" => {
            json!({"type":"string","format":"hostname","minLength":3,"maxLength":253,"pattern":"^[a-z0-9][a-z0-9.-]*[.][a-z0-9-]{2,63}$"})
        }
        "kind" if op == "endpoint.issue" => json!({"type":"string","enum":["app","bot"]}),
        "kind" => json!({"type":"string","enum":["computer","bot","app"]}),
        "snapshotId" => {
            json!({"type":"string","format":"uuid","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"})
        }
        "include" => {
            json!({"type":"array","uniqueItems":true,"maxItems":MAX_FILES-1,"items":field(op,"entry")})
        }
        "environment" => {
            json!({"type":"object","writeOnly":true,"maxProperties":32,"propertyNames":{"pattern":"^[A-Z][A-Z0-9_]{0,63}$"},"additionalProperties":{"type":"string","minLength":1,"maxLength":4096}})
        }
        "files" => {
            json!({"type":"object","minProperties":1,"maxProperties":MAX_FILES,"additionalProperties":{"type":"string","maxLength":MAX_FILE}})
        }
        "text" => json!({"type":"string","minLength":1,"maxLength":8192}),
        "version" => json!({"type":"integer","minimum":0}),
        "target" => json!({"type":"integer","minimum":1}),
        "rows" => range(10, 100),
        "columns" => range(24, 240),
        "mode" => json!({"enum":["terminal","desktop","ssh"]}),
        "method" => json!({"enum":["GET","HEAD","POST","PUT","PATCH","DELETE"]}),
        "path" => json!({"type":"string","pattern":"^/(?!/)","maxLength":2048}),
        "contentType" => {
            json!({"enum":["application/octet-stream","application/json","text/plain","application/x-www-form-urlencoded"]})
        }
        "data" if matches!(op, "app.request" | "endpoint.fetch") => {
            json!({"type":"string","contentEncoding":"base64","maxLength":web_request::MAX_BODY.div_ceil(3)*4})
        }
        "status" => json!({"type":"string","enum":["pending","approved","rejected","removed"]}),
        "policy" => policy_schema(),
        "confirm" if op == "policy.apply" => field(op, "sha256"),
        "confirm"
            if matches!(
                op,
                "fleet.sleep" | "fleet.move" | "fleet.replan" | "artifact.remove"
            ) =>
        {
            field(op, "id")
        }
        "after" => json!({"type":"integer","format":"int64","minimum":0}),
        "sha256" | "digest" => json!({"type":"string","pattern":"^[a-f0-9]{64}$"}),
        "allowWrite" | "paused" | "allowRunc" | "sharedPreview" | "rotate" => {
            json!({"type":"boolean"})
        }
        "limit" => range(1, 4096),
        "weight" => range(1, 100),
        "pending" if op == "project.configure" => range(0, 1024),
        "pending" => range(1, 1024),
        "reservedPending" => range(0, 1024),
        "active" | "machines" | "cpu" | "mem" if op == "project.configure" => {
            json!({"oneOf":[{"const":0},field("tenant.put",k)]})
        }
        "slots" | "active" => range(1, 128),
        "machines" => range(1, 256),
        "monthlyLimit" => range(0, i32::MAX.into()),
        "cpu" => range(
            100,
            if matches!(op, "computer.create" | "computer.quote" | "computer.resize")
                || op.ends_with(".deploy")
                || op.ends_with(".publish")
            {
                4000
            } else {
                1_000_000
            },
        ),
        "mem" => range(
            64,
            if matches!(op, "computer.create" | "computer.quote" | "computer.resize")
                || op.ends_with(".deploy")
                || op.ends_with(".publish")
            {
                4096
            } else {
                1_000_000
            },
        ),
        "ttl" => range(60, if op == "access.issue" { 86400 } else { 2592000 }),
        "waitMs" => range(100, 3600000),
        "observeMs" => range(0, 1500),
        "bytes" => range(1, MAX_ASSET as i64),
        "offset" => {
            json!({"type":"integer","minimum":0,"exclusiveMaximum":MAX_ASSET,"multipleOf":CHUNK})
        }
        "data" => {
            json!({"type":"string","contentEncoding":"base64","maxLength":4*CHUNK.div_ceil(3)})
        }
        "hourlyPrice" => json!({"type":"string","pattern":r"^[0-9]{1,8}(\.[0-9]{1,6})?$"}),
        "input" => {
            json!({"type":"object","description":"Tool input. Stored JSON must be at most 150000 bytes."})
        }
        "tool" => json!({"type":"string","enum":TOOLS}),
        "runtime" => json!({"type":"string","enum":["runc","systrap"]}),
        "tools" | "runtimes" => {
            json!({"type":"array","minItems":1,"items":field(op,if k=="tools"{"tool"}else{"runtime"})})
        }
        _ => {
            json!({"type":"string","pattern":"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$","maxLength":if matches!(k,"node"|"destination"){24}else{64}})
        }
    }
}
fn request(&(op, roles, required, extra, output): &Operation) -> Value {
    let mut properties = json!({"op":{"type":"string","const":op}});
    for key in variants(required).into_iter().chain(variants(extra)) {
        properties[key] = field(op, key);
    }
    let mut need = vec!["op"];
    need.extend(variants(required));
    let mut v = json!({"type":"object","required":need,"properties":properties,
        "x-compute-roles":variants(roles),"x-compute-response":output});
    if op == "computer.create"
        || op.starts_with("budget.")
        || op.starts_with("endpoint.")
        || matches!(
            op,
            "computer.options"
                | "computer.plan"
                | "computer.approve"
                | "computer.quote"
                | "computer.resize"
                | "computer.autosave"
                | "computer.restart"
                | "cluster.offer"
                | "computer.bind"
                | "computer.picker"
                | "computer.select"
                | "computer.bindings"
                | "computer.unbind"
                | "task.dispatch"
        )
        || op.ends_with(".publish")
        || op.ends_with(".deploy")
        || op.ends_with(".rollback")
    {
        v["additionalProperties"] = json!(false);
    }
    if op == "endpoint.issue" {
        v["if"] = json!({"properties":{"kind":{"const":"bot"}}});
        v["then"] = json!({"properties":{"allowWrite":{"const":false}}});
    }
    if op == "computer.approve" {
        v["dependentRequired"] =
            json!({"currency":["maxMonthlyMicros"],"maxMonthlyMicros":["currency"]});
        v["not"] = json!({"required":["acceptUnpriced","currency"]});
    }
    if op == "session.open" {
        v["if"] = json!({"properties":{"mode":{"enum":["desktop","ssh"]}}});
        v["then"] = json!({"not":{"anyOf":[{"required":["rows"]},{"required":["columns"]}]}});
    }
    if op == "node.put" {
        v["oneOf"] = json!([{"required":["tenant"],"properties":{"sharedPreview":{"const":false}}},
          {"required":["sharedPreview"],"properties":{"sharedPreview":{"const":true}},"not":{"required":["tenant"]}}]);
    }
    v
}
fn build() -> Value {
    let mut schemas = json!({
        "Error":{"type":"object","required":["error"],"properties":{"error":{"type":"string"},"retryAfterMs":{"type":"integer","minimum":0},"received":{"type":"integer"}}},
        "Ack":{"type":"object","required":["ok"],"properties":{"ok":{"const":true}}},
        "Page":{"type":"object","required":["items"],"properties":{"items":{"type":"array","items":{"type":"object"}}}},
        "Identity":{"type":"object","required":["role"],"properties":{"role":{"enum":["admin","project"]},"access":{"type":["string","null"]},"tools":{"type":["array","null"],"items":field("","tool")}}},
        "Policy":policy_schema(),
        "PolicyPlan":{"type":"object","required":["cluster","clusterId","fingerprint","applied","changes"],
          "properties":{"cluster":field("","cluster"),"clusterId":field("","clusterId"),"fingerprint":field("","sha256"),
            "applied":{"type":"boolean"},"changes":{"type":"array","items":{"type":"object","required":["op","before","after"],
              "properties":{"op":{"enum":["cluster.configure","node.slots","tenant.put","project.configure"]},"before":{"type":["object","null"]},"after":{"type":"object"}}}}}},
        "Usage":{"type":"object","required":["items","busyNodeSeconds","reservedSeconds","hourlyPrice","busyNodeCost","allocatedNodeSeconds","allocatedCost","allocationBasis"],
          "properties":{"items":{"type":"array","items":{"type":"object","required":["tenant","project","runtime","kind","total","succeeded","reserved_seconds","allocated_node_seconds","allocated_cost"],
            "properties":{"tenant":field("","tenant"),"project":field("","project"),"runtime":field("","runtime"),"kind":field("","kind"),"total":{"type":"integer"},"succeeded":{"type":"integer"},
              "reserved_seconds":{"type":"number"},"allocated_node_seconds":{"type":"number"},"allocated_cost":{"type":["number","null"]}}}},
            "busyNodeSeconds":{"type":"number"},"reservedSeconds":{"type":"number"},"busyNodeCost":{"type":["number","null"]},"hourlyPrice":{"type":["number","null"]},
            "allocatedNodeSeconds":{"type":"number"},"allocatedCost":{"type":["number","null"]},"allocationBasis":{"const":"reserved_mcpu"}}},
        "Pressure":{"type":"object","required":["uptimeSeconds","dedicatedNodeChannel","clients","clientLimit","nodeConnections","nodeLimit","droppedClients","droppedNodes","inflight","requestLimit","accepted","replays","backpressure","rejected","unavailable"],"properties":{"uptimeSeconds":{"type":"integer","minimum":0},"dedicatedNodeChannel":{"type":"boolean"},"clients":{"type":"integer","minimum":0},"clientLimit":{"type":"integer","minimum":0},"nodeConnections":{"type":"integer","minimum":0},"nodeLimit":{"type":"integer","minimum":0},"droppedClients":{"type":"integer","minimum":0},"droppedNodes":{"type":"integer","minimum":0},"inflight":{"type":"integer","minimum":0},"requestLimit":{"type":"integer","minimum":0},"accepted":{"type":"integer","minimum":0},"replays":{"type":"integer","minimum":0},"backpressure":{"type":"integer","minimum":0},"rejected":{"type":"integer","minimum":0},"unavailable":{"type":"integer","minimum":0}}},
        "ClusterStatus":{"type":"object","required":["pressure","oldestQueuedMs","name","paused","schedulerOnline","controllerTerm","schedulerTerm","queued","running","queue_cap","reservedQueue","unusedReservedQueue"],
          "properties":{"pressure":{"$ref":"#/components/schemas/Pressure"},"oldestQueuedMs":{"type":"integer","minimum":0},"name":{"type":"string"},"paused":{"type":"boolean"},"schedulerOnline":{"type":"boolean"},"controllerTerm":{"type":"integer","minimum":1},"schedulerTerm":{"type":"integer","minimum":0},"queue_cap":range(1,4096),"queued":{"type":"integer"},"running":{"type":"integer"},"reservedQueue":{"type":"integer"},"unusedReservedQueue":{"type":"integer"}}},
        "Computer":{"type":"object","required":["id","name","state","desired","runtime","generation","online","tools","owner_mode","workspace_state","workspace_seq"],
          "properties":{"id":field("","id"),"name":field("","computer"),"runtime":field("","runtime"),"generation":{"type":"integer","minimum":0},
          "owner_mode":{"type":"boolean"},"workspace_seq":{"type":"integer","minimum":0},
          "workspace_state":{"enum":["idle","opening","live","saving","checkpoint"]},
          "state":{"enum":["pending","starting","ready","removing","stopped","sleeping","failed","deleted"]},"desired":{"enum":["running","stopped","sleeping","deleted"]},"online":{"type":"boolean"},"tools":{"type":"array","items":field("","tool")}}},
        "Task":{"type":"object","required":["id","request_key","state","tool","computer","waitMs","runMs"],
          "properties":{"id":field("","id"),"request_key":field("","key"),"computer":field("","id"),"tool":field("","tool"),
            "state":{"enum":["queued","running","succeeded","failed","unknown","cancelled","expired"]},"replayed":{"type":"boolean"},"waitMs":{"type":"number"},"runMs":{"type":["number","null"]},"issue":{"type":["string","null"]}}},
        "Asset":{"type":"object","required":["id","name","bytes","received","sha256","complete"],"properties":{"id":field("","id"),"name":field("","asset"),"bytes":field("","bytes"),"received":{"type":"integer"},"sha256":field("","sha256"),"complete":{"type":"boolean"}}},
        "Artifact":{"type":"object","required":["id","job","attempt","generation","status","source","bytes","sha256","version","tool_version","image","runtime"],
           "properties":{"id":field("","id"),"job":field("","id"),"source":{"type":"object"},"status":field("","status"),
             "sha256":field("","sha256"),"bytes":range(1,MAX_FILE as i64),"version":{"type":["integer","null"]},"data":{"type":"string","contentEncoding":"base64"}}},
        "Chunk":{"type":"object","required":["offset","sha256","data"],"properties":{"offset":field("","offset"),"sha256":field("","sha256"),"data":field("","data")}}
    });
    for name in [
        "appResponses",
        "appThrottled",
        "appUncertain",
        "appDeclined",
        "appInflight",
        "appLimit",
    ] {
        schemas["Pressure"]["properties"][name] = json!({"type":"integer","minimum":0});
        schemas["Pressure"]["required"]
            .as_array_mut()
            .unwrap()
            .push(json!(name));
    }
    schemas["Fleet"] = json!({"type":"object","required":["items"],"properties":{"items":{"type":"array","items":{
        "type":"object","required":["id","kind","tenant","project","runtime","generation","state","online","draining","cpu","mem","queued","busy","owner_mode","movingTo","diskPinned","node"],
        "properties":{"id":field("","id"),"kind":field("","kind"),"tenant":field("","tenant"),"project":field("","project"),"runtime":field("","runtime"),
        "generation":{"type":"integer","minimum":0},"online":{"type":"boolean"},"draining":{"type":"boolean"},"queued":{"type":"integer","minimum":0},
        "node":{"type":["null","string"]},"movingTo":{"type":["null","string"]},"diskPinned":{"type":"boolean"},"busy":{"type":"boolean"},"owner_mode":{"type":"boolean"},"cpu":field("computer.create","cpu"),"mem":field("computer.create","mem")}}}}});
    schemas["Computer"]["properties"]["sessionModes"] =
        json!({"type":"array","items":field("","mode")});
    schemas["Computer"]["properties"]["started"] =
        json!({"type":["string","null"],"format":"date-time"});
    schemas["Computer"]["properties"]["config_version"] = range(1, i32::MAX.into());
    schemas["Computer"]["properties"]["metrics"] = json!({"type":["object","null"],"required":["sampled","cpuMilli","memoryBytes","processes","intervalMs"],
        "properties":{"sampled":{"type":"string","format":"date-time"},"cpuMilli":range(0,1_000_000),
          "memoryBytes":range(0,8_589_934_592),"processes":range(0,100000),"intervalMs":range(500,4000)}});
    schemas["Computer"]["properties"]["recent"] = json!({"type":"array","maxItems":8,"items":{"type":"object",
        "required":["id","at","kind"],"properties":{"id":field("","id"),"at":{"type":"string","format":"date-time"},"kind":{"type":"string"}}}});
    schemas["Computer"]["properties"]["autosave_seconds"] = field("", "everySeconds");
    schemas["Computer"]["properties"]["autosaving"] = json!({"type":"boolean"});
    for key in ["autosave_due", "saved_at"] {
        schemas["Computer"]["properties"][key] =
            json!({"type":["string","null"],"format":"date-time"});
    }
    schemas["Computer"]["properties"]["storage_mib"] = field("", "storageMiB");
    for key in ["drive_bytes", "drive_version"] {
        schemas["Computer"]["properties"][key] = json!({"type":"integer","minimum":0});
    }
    schemas["Computer"]["properties"]["preset"] = field("", "preset");
    schemas["Computer"]["properties"]["recoveries"] = json!({"type":"integer","minimum":0});
    schemas["Computer"]["properties"]["homeUsage"] = json!({"oneOf":[{"type":"null"},{"type":"object",
       "required":["allocatedBytes","logicalBytes","files","partial","limitBytes","sampled"],
       "additionalProperties":false,"properties":{
          "allocatedBytes":{"type":"integer","minimum":0,"maximum":9007199254740991u64},
          "logicalBytes":{"type":"integer","minimum":0,"maximum":9007199254740991u64},
          "files":{"type":"integer","minimum":0,"maximum":32768},
          "partial":{"type":"boolean"},"limitBytes":{"type":["integer","null"],"minimum":33554432,"maximum":17592186044416u64},
          "usedBytes":{"type":"integer","minimum":0,"maximum":17592186044416u64},
          "usedInodes":{"type":"integer","minimum":0,"maximum":100000000},
          "limitInodes":{"type":"integer","minimum":256,"maximum":100000000},"sampled":{"type":"string","format":"date-time"}}}]});
    schemas["Computer"]["properties"]["homeService"] = json!({"oneOf":[{"type":"null"},{"type":"object",
        "required":["state","starts","exit"],"additionalProperties":false,"properties":{
            "state":{"enum":["disabled","starting","running","backoff","invalid","failed"]},
            "starts":{"type":"integer","minimum":0},"exit":{"type":["null","integer"]},
            "schedule":{"type":["object","null"],"additionalProperties":false,
                "required":["total","enabled","failed","running","next","invalid"],"properties":{
                  "total":{"type":"integer","minimum":0,"maximum":8},
                  "enabled":{"type":"integer","minimum":0,"maximum":8},
                  "failed":{"type":"integer","minimum":0,"maximum":8},
                  "next":{"type":["null","integer"],"minimum":0,"maximum":253402300799u64},
                  "running":{"type":"boolean"},"invalid":{"type":"boolean"}}}}}]});
    schemas["Computer"]["properties"]["home"] =
        json!({"type":"string","enum":["none","temporary","checkpoint","local"]});
    schemas["Computer"]["properties"]["requirements"] =
        json!({"type":"array","items":{"type":"string"}});
    schemas["Selection"] = json!({"type":"object","required":["binding","context","reason","computer","generation","preset"],"properties":{
       "binding":{"type":["integer","null"],"minimum":1},"context":field("","context"),"computer":field("","computer"),
       "preset":field("","preset"),"generation":field("","generation"),"reason":{"enum":["automatic","manual","bound","grant"]}}});
    schemas["Task"]["properties"]["selection"] =
        json!({"anyOf":[reference("Selection"),{"type":"null"}]});
    schemas["Offer"] = json!({"type":"object","required":["version","region","rates"],"properties":{
        "version":field("","offerVersion"),"region":field("","region"),"rates":field("","rates")}});
    schemas["ClusterStatus"]["properties"]["offer"] = reference("Offer");
    schemas["Computer"]["properties"]["offer"] = reference("Offer");
    schemas["Computer"]["properties"]["os"] = field("", "os");
    let monthly = json!({"type":["integer","null"],"minimum":0});
    let action = json!({"enum":["create","reuse"]});
    schemas["Picker"] = json!({"type":"object","additionalProperties":false,
       "required":["context","tool","tenant","project","access","binding","recommended","targets"],
       "properties":{"context":field("","context"),"tool":field("computer.picker","tool"),
          "tenant":field("","tenant"),"project":field("","project"),"access":{"type":["string","null"]},
          "binding":{"oneOf":[{"type":"null"},{"type":"object","additionalProperties":false,
            "required":["computer","id"],"properties":{"computer":field("","computer"),"id":{"type":"integer","minimum":1}}}]},
          "recommended":{"type":["string","null"]},
          "targets":{"type":"array","maxItems":256,"items":{"type":"object","additionalProperties":false,
             "required":["name","runtime","ready","held","queue"],"properties":{"name":field("","computer"),
             "runtime":field("","runtime"),"ready":{"type":"boolean"},"held":{"type":"boolean"},
             "queue":{"type":"integer","minimum":0}}}}}});
    schemas["Budget"] = json!({"type":"object","additionalProperties":false,
      "required":["tenant","project","period","version","currency","limitMicros","committedMicros","activeMicros","availableMicros","unpricedActive","otherCurrencyUnits"],
      "properties":{"tenant":field("","tenant"),"project":{"type":["string","null"]},
        "period":{"type":"string","pattern":"^[0-9]{4}-[0-9]{2}$"},"version":field("","version"),
        "currency":{"type":["string","null"],"pattern":"^[A-Z]{3}$"},
        "limitMicros":monthly,"committedMicros":monthly,"activeMicros":monthly,"availableMicros":monthly,
        "unpricedActive":{"type":"integer","minimum":0},"otherCurrencyUnits":{"type":"integer","minimum":0}}});
    schemas["ProvisionPlan"] = json!({"type":"object","additionalProperties":false,
        "required":["action","proposal","purpose","context","computer","os","preset","runtime","cpu","mem",
            "storageMiB","binding","generation","region","offerVersion","currency","monthlyMicros","expires"],
        "properties":{"projectBudget":reference("Budget"),"action":action,"proposal":field("","proposal"),"purpose":field("","purpose"),
            "context":field("","context"),"computer":field("","computer"),"os":field("","os"),
            "preset":field("","preset"),"runtime":field("","runtime"),"cpu":field("computer.create","cpu"),
            "mem":field("computer.create","mem"),"storageMiB":field("","storageMiB"),
            "binding":{"type":["integer","null"],"minimum":1},"generation":{"type":["integer","null"],"minimum":0},
            "region":field("","region"),"offerVersion":{"type":["integer","null"],"minimum":0},
            "currency":{"type":["string","null"],"pattern":"^[A-Z]{3}$"},"monthlyMicros":monthly,
            "expires":{"type":"string","format":"date-time"}}});
    schemas["ProvisionReceipt"] = json!({"type":"object","additionalProperties":false,
        "required":["action","computer","context","binding","replayed"],"properties":{"projectBudget":reference("Budget"),"action":action,
        "computer":field("","computer"),"context":field("","context"),"binding":{"type":"integer","minimum":1},
        "replayed":{"type":"boolean"}}});
    schemas["Plan"] = json!({"type":"object","required":["tier","cpu","mem","storageMiB","monthlyMicros","free"],"properties":{
        "tier":{"enum":["compact","balanced","performance"]},"storageMiB":field("","storageMiB"),
        "cpu":field("computer.create","cpu"),"mem":field("computer.create","mem"),"monthlyMicros":monthly,"free":{"type":"boolean"}}});
    schemas["Quote"] = json!({"type":"object","required":["os","preset","runtime","cpu","mem","storageMiB","offer","monthlyMicros","supported","free","remaining","paused"],"properties":{
        "os":field("","os"),"preset":field("","preset"),"runtime":field("","runtime"),"cpu":field("computer.create","cpu"),"mem":field("computer.create","mem"),
        "storageMiB":field("","storageMiB"),"offer":reference("Offer"),"monthlyMicros":monthly,"supported":{"type":"boolean"},"free":{"type":"boolean"},
        "remaining":{"type":"integer","minimum":0},"paused":{"type":"boolean"}}});
    schemas["Catalog"] = json!({"type":"object","required":["os","offer","storageMiB","remaining","paused","items"],"properties":{
        "os":field("","os"),"offer":reference("Offer"),"storageMiB":{"type":"array","items":field("","storageMiB")},
        "remaining":{"type":"integer","minimum":0},"paused":{"type":"boolean"},
        "items":{"type":"array","items":{"type":"object","required":["preset","cpu","mem","initialFiles","requires","choices"],
        "properties":{"preset":field("","preset"),"cpu":field("computer.create","cpu"),"mem":field("computer.create","mem"),
        "initialFiles":{"type":"array","items":field("","entry")},"requires":{"type":"array","items":{"type":"string"}},
        "choices":{"type":"array","minItems":1,"items":{"type":"object","required":["runtime","free","drive","plans"],
            "properties":{"runtime":field("","runtime"),"free":{"type":"boolean"},"drive":{"type":"boolean"},"plans":{"type":"array","items":reference("Plan")}}}}}}}}});
    schemas["Deployment"] = json!({"type":"object","required":["name","kind","version","state","sha256","replayed"],
        "properties":{"name":field("app.get","name"),"kind":{"enum":["bot","app"]},"version":field("","target"),"sha256":field("","sha256"),"replayed":{"type":"boolean"},"state":{"type":"string"}}});
    schemas["Release"] = json!({"type":"object","required":["kind","name","version","state","sha256","ready","restarts","allocation"],
        "properties":{"name":field("app.get","name"),"kind":{"enum":["bot","app"]},"version":field("","target"),"sha256":field("","sha256"),"ready":{"type":"boolean"},"logs":{"type":"string"},
        "restarts":{"type":"integer","minimum":0},"allocation":{"type":"string"},"state":{"enum":["candidate","active","draining","replaced","failed","stopped"]}}});
    let paths =
        json!({"type":"array","items":field("","entry"),"maxItems":MAX_FILES,"uniqueItems":true});
    schemas["Snapshot"] = json!({"type":"object","required":["id","name","revision","created","paths"],
        "properties":{"id":field("","snapshotId"),"name":field("","snapshot"),"revision":{"type":"integer","minimum":0},
          "created":{"type":"string","format":"date-time"},"paths":paths}});
    schemas["Computer"]["properties"]["snapshot"] = reference("Snapshot");
    schemas["SnapshotPage"] = json!({"type":"object","required":["items"],"properties":{"items":{"type":"array","items":reference("Snapshot")}}});
    schemas["Release"]["properties"]["origin"] = json!({"type":["object","null"],"required":["computer","snapshot","snapshotId","entry","revision","paths"],
        "properties":{"computer":field("","computer"),"snapshot":field("","snapshot"),"snapshotId":field("","snapshotId"),"entry":field("","entry"),
        "revision":{"type":"integer","minimum":0},"paths":paths}});
    schemas["HostedService"] = json!({"type":"object","required":["name","kind","version","latest","active","ready"],
        "properties":{"name":field("app.get","name"),"kind":{"enum":["bot","app"]},"version":field("","target"),"latest":reference("Release"),"active":{"anyOf":[reference("Release"),{"type":"null"}]},"ready":{"type":"boolean"}}});
    schemas["EndpointGrant"] = json!({"type":"object","required":["ok","id","expires"],
       "properties":{"ok":{"const":true},"id":field("","id"),"expires":{"type":"string","format":"date-time"}}});
    schemas["EndpointList"] = json!({"type":"object","required":["items"],"properties":{"items":{"type":"array","maxItems":64,
        "items":{"type":"object","additionalProperties":false,"required":["id","host","kind","name","allowWrite","expires"],
        "properties":{"id":field("","id"),"host":field("","host"),"kind":field("endpoint.issue","kind"),
           "name":field("app.get","name"),"allowWrite":field("","allowWrite"),"expires":{"type":"string","format":"date-time"}}}}}});
    schemas["Turn"] = json!({"type":"object","required":["id","key","state"],
        "properties":{"id":field("","id"),"key":field("","key"),"state":{"type":"string"},"replayed":{"type":"boolean"},"reply":{"type":["string","null"]}}});
    for name in ["waitMs", "runMs"] {
        schemas["Turn"]["properties"][name] = json!({"type":["integer","null"],"minimum":0});
    }
    schemas["WebResponse"] = json!({"type":"object","required":["version","status","contentType","data"],
        "properties":{"version":field("","target"),"status":range(200,599),"contentType":{"type":"string"},"data":{"type":"string","contentEncoding":"base64","maxLength":web_request::MAX_RESPONSE.div_ceil(3)*4}}});
    schemas["Session"] = json!({"type":"object","required":["computer","generation","path","protocol","ticket","mode","expiresIn"],
     "properties":{"computer":field("","computer"),"mode":field("","mode"),"generation":field("","generation"),
       "path":{"const":gateway::sessions::PATH},"protocol":{"const":gateway::sessions::PROTOCOL},"ticket":field("","digest"),"expiresIn":{"const":20}}});
    let mut mapping = json!({});
    let mut options = vec![];
    for description in OPS {
        let name = format!("Request_{}", description.0.replace('.', "_"));
        let r = reference(&name);
        mapping[description.0] = r["$ref"].clone();
        options.push(r);
        schemas[&name] = request(description);
    }
    schemas["Request"] =
        json!({"oneOf":options,"discriminator":{"propertyName":"op","mapping":mapping}});
    let outputs: std::collections::BTreeSet<_> = OPS.iter().map(|op| op.4).collect();
    let alternatives: Vec<_> = outputs.into_iter().map(reference).collect();
    let mut responses = json!({"200":{"description":"Accepted or read. Check task state for execution outcome.","content":{"application/json":{"schema":{"anyOf":alternatives}}}}});
    for code in ["400", "403", "404", "409", "413", "415", "429", "503"] {
        responses[code] = json!({"description":"Rejected. Only a positive retryAfterMs suggests retry.",
        "headers":{"Retry-After":{"schema":{"type":"integer","minimum":1}}},
        "content":{"application/json":{"schema":reference("Error")}}});
    }
    json!({"openapi":"3.1.0","info":{"title":"Ninoid Compute","version":"1.0.0"},
      "paths":{
        "/healthz":{"get":{"operationId":"health","responses":{"200":{"description":"Process liveness"}}}},
        (PATH):{"get":{"operationId":"contract","responses":{"200":{"description":"OpenAPI JSON"}}}},
        (gateway::sessions::PATH):{"get":{"operationId":"interactiveSession",
          "description":"WebSocket upgrade. Call session.open first. Send its one-time ticket in Sec-WebSocket-Protocol. No URL credentials.",
          "parameters":[{"name":"Sec-WebSocket-Protocol","in":"header","required":true,"schema":{"type":"string","pattern":"^ninoid[.]session[.]v1, ?ticket[.][0-9a-f]{64}$"}}],
          "responses":{"101":{"description":"Binary terminal, SSH or RFB stream"},"403":{"description":"Invalid, expired or busy session"}}}},
        (control::RPC):{"post":{"operationId":"compute","security":[{"computeBearer":[]}],
          "requestBody":{"required":true,"content":{"application/json":{"schema":reference("Request")}}},
          "responses":responses}}},
      "components":{"securitySchemes":{"computeBearer":{"type":"http","scheme":"bearer"}},"schemas":schemas}})
}
pub fn count() -> usize {
    OPS.len()
}
pub fn encoded() -> &'static str {
    static DATA: OnceLock<String> = OnceLock::new();
    DATA.get_or_init(|| build().to_string())
}
// Use the operation table for strict source separation at the RPC boundary.
pub fn release_fields(q: &Value) -> bool {
    let Some(&(op, _, required, extra, _)) = OPS.iter().find(|r| q["op"] == r.0) else {
        return false;
    };
    if !(op.ends_with(".publish") || op.ends_with(".deploy") || op.ends_with(".rollback")) {
        return false;
    }
    variants(required).iter().all(|key| q.get(*key).is_some())
        && q.as_object().is_some_and(|obj| {
            obj.keys().all(|k| {
                k == "op"
                    || required
                        .split_whitespace()
                        .chain(extra.split_whitespace())
                        .any(|f| f == k)
            })
        })
}

pub fn operation(op: &str) -> Result<Value> {
    Ok(request(
        OPS.iter()
            .find(|r| r.0 == op)
            .context("unknown operation")?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unique_and_complete() {
        let doc = build();
        let schemas = &doc["components"]["schemas"];
        let map = schemas["Request"]["discriminator"]["mapping"]
            .as_object()
            .unwrap();
        assert_eq!(map.len(), OPS.len());
        for (op, _, _, _, reply) in OPS {
            assert!(schemas[*reply].is_object(), "{reply}");
            let def = doc
                .pointer(map[*op].as_str().unwrap().trim_start_matches('#'))
                .unwrap();
            assert_eq!(def["properties"]["op"]["const"], *op);
            for k in def["required"].as_array().unwrap() {
                assert!(def["properties"][k.as_str().unwrap()].is_object());
            }
        }
        assert!(operation("node.exec").is_err());
    }
}

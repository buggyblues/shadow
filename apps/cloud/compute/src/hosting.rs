//! Project-owned release registry and controller. The audience-facing
//! service name survives replacements. A candidate always gets a fresh,
//! fully reserved unit. No app or bot depends on an interactive machine.
use super::*;
use tokio::sync::Mutex;
use tokio_postgres::{types::ToSql, Client, Row, Transaction};
use workload::{Action, Kind};

pub(crate) mod environment;
mod source;
use source::{Draft, Selection};

const COLUMNS: &str = "jsonb_build_object(
    'name',r.name,'kind',r.kind,'version',r.version,'state',r.state,
    'sha256',r.sha256,'created',r.created,'switched',r.switched,'rolledBackFrom',r.rollback_from,'origin',r.origin,
    'runtime',h.runtime,'cpu',h.cpu,'mem',h.mem,'restarts',r.restarts,'issue',r.issue,
    'recoverable',r.manifest is not null,'ready',h.healthy and h.granted and r.state='active',
    'allocation',h.state,'generation',h.generation)";
fn failure(code: &str) -> Value {
    json!({"error":code})
}
pub struct Registry {
    db: Mutex<Client>,
}
impl Registry {
    pub async fn connect() -> Result<Self> {
        Ok(Self {
            db: Mutex::new(
                Arc::try_unwrap(store::connect_db("nc_controller").await?)
                    .expect("workload controller"),
            ),
        })
    }
    pub async fn request(&self, hash: &str, q: &Value) -> Result<Value> {
        let (kind, op) = q["op"]
            .as_str()
            .and_then(|s| s.split_once('.'))
            .context("op")?;
        let kind = match kind {
            "app" => Kind::App,
            "bot" => Kind::Bot,
            _ => return Ok(failure("denied")),
        };
        let name = q["name"].as_str().unwrap_or_default();
        if !workload::service_name(name) && op != "list" {
            return Ok(failure("invalid_name"));
        }
        if !matches!(
            op,
            "list"
                | "get"
                | "logs"
                | "history"
                | "deploy"
                | "publish"
                | "stop"
                | "delete"
                | "rollback"
                | "receipt"
        ) {
            return Ok(failure("invalid_request"));
        }
        if matches!(op, "publish" | "deploy" | "rollback") && !contract::release_fields(q) {
            return Ok(failure("invalid_request"));
        }
        let mut db = self.db.lock().await;
        let tx = db.transaction().await?;
        if matches!(op, "deploy" | "publish" | "rollback" | "stop" | "delete") {
            tx.batch_execute(
                "SET LOCAL idle_in_transaction_session_timeout='2s';
                 SELECT pg_advisory_xact_lock(20261226,2)",
            )
            .await?;
        }
        let Some(auth) = tx
            .query_opt(
                "select tenant,project from compute.project_scope($1)",
                &[&hash],
            )
            .await?
        else {
            return Ok(failure("denied"));
        };
        let tenant: &str = auth.get(0);
        let project: &str = auth.get(1);
        let scope = Scope {
            tenant,
            project,
            kind,
            name,
        };
        let result = match op {
            "list" | "get" | "history" | "logs" => scope.describe(&tx, op, q).await?,
            "deploy" | "publish" | "rollback" => scope.publish(&tx, q, hash, op).await?,
            "stop" => scope.stop(&tx, q).await?,
            "delete" if kind == Kind::App => scope.delete(&tx, q).await?,
            "receipt" if kind == Kind::Bot => {
                let Some(key) = q["key"].as_str().filter(|s| identifier(s)) else {
                    return Ok(failure("invalid_request"));
                };
                tx.query_one(
                    "select compute.bot_receipt($1,$2,$3)",
                    &[&hash, &name, &key],
                )
                .await?
                .try_get::<_, Option<Value>>(0)?
                .unwrap_or_else(|| failure("not_found"))
            }
            _ => failure("invalid_request"),
        };
        if result.get("error").is_none() {
            tx.commit().await?;
        }
        Ok(result)
    }
}
struct Scope<'a> {
    tenant: &'a str,
    project: &'a str,
    kind: Kind,
    name: &'a str,
}
impl Scope<'_> {
    // Keep a consistent parameter order for all service lookups.
    fn identity(&self) -> (&str, &str, &str, &str) {
        (self.tenant, self.project, self.kind.as_str(), self.name)
    }

    async fn describe(&self, tx: &Transaction<'_>, op: &str, q: &Value) -> Result<Value> {
        let (tenant, project, kind, name) = self.identity();
        if op == "list" {
            let after = q["after"].as_str().unwrap_or("");
            let query = format!(
                "select distinct on (r.name) {COLUMNS} || jsonb_build_object(
                     'activeVersion', (select v.version from compute.releases v
                         where v.tenant=r.tenant and v.project=r.project
                           and v.name=r.name and v.kind=r.kind and v.state='active'),
                     'activeReady', exists(select 1 from compute.release_health h2
                         where h2.tenant=r.tenant and h2.project=r.project
                           and h2.name=r.name and h2.kind=r.kind
                           and h2.phase='active' and h2.healthy and h2.granted))
                 from compute.releases r join compute.release_health h using(unit)
                 where r.tenant=$1 and r.project=$2 and r.kind=$3 and r.name>$4 and r.erased is null
                 order by r.name,r.version desc limit 100"
            );
            let items = tx
                .query(&query, &[&tenant, &project, &kind, &after])
                .await?
                .into_iter()
                .map(|r| r.get::<_, Value>(0))
                .collect::<Vec<_>>();
            return Ok(json!({"items":items}));
        }
        let version = if op == "logs" {
            q["version"].as_i64().unwrap_or(0)
        } else {
            0
        };
        let limit = if op == "logs" { 1 } else { 100 };
        let sql = format!(
            "select {COLUMNS},case when $5 then r.logs else '' end
             from compute.releases r join compute.release_health h using(unit)
             where r.tenant=$1 and r.project=$2 and r.kind=$3 and r.name=$4
               and r.erased is null and ($6=0::bigint or r.version=$6)
               and ($7=false or r.state='active' or r.version=(
                   select max(v.version) from compute.releases v
                   where v.tenant=$1 and v.project=$2 and v.kind=$3 and v.name=$4))
             order by r.version desc limit {limit}"
        );
        let items = tx
            .query(
                &sql,
                &[
                    &tenant,
                    &project,
                    &kind,
                    &name,
                    &(op == "logs"),
                    &version,
                    &(op == "get"),
                ],
            )
            .await?
            .into_iter()
            .map(|row| {
                let mut value: Value = row.get(0);
                if op == "logs" {
                    value["logs"] = json!(row.get::<_, String>(1))
                }
                value
            })
            .collect::<Vec<_>>();
        let Some(latest) = items.first() else {
            return Ok(failure("not_found"));
        };
        if op == "history" {
            return Ok(json!({"items":items}));
        }
        if op == "logs" {
            return Ok(latest.clone());
        }
        let active = items.iter().find(|r| r["state"] == "active");
        Ok(
            json!({"name":name,"kind":kind,"version":latest["version"],"latest":latest,"active":active,
            "ready":active.is_some_and(|v|v["ready"]==true)}),
        )
    }
    async fn publish(
        &self,
        tx: &Transaction<'_>,
        q: &Value,
        hash: &str,
        operation: &str,
    ) -> Result<Value> {
        let (tenant, project, kind, name) = self.identity();
        let Some(key) = q["key"].as_str().filter(|s| identifier(s)) else {
            return Ok(failure("invalid_key"));
        };
        let Some(base) = q["version"].as_i64().filter(|i| *i >= 0) else {
            return Ok(failure("invalid_version"));
        };
        let Ok((fingerprint, sealed)) = environment::prepare(q, self) else {
            return Ok(failure("invalid_environment"));
        };
        let replay = tx
            .query_opt(
                "select version,state,fingerprint,sha256,erased is not null from compute.releases
             where tenant=$1 and project=$2 and kind=$3 and name=$4 and request_key=$5",
                &[&tenant, &project, &kind, &name, &key],
            )
            .await?;
        if let Some(row) = replay {
            if row.get::<_, bool>(4) {
                return Ok(failure("retired"));
            }
            if row.get::<_, &str>(2) != fingerprint {
                return Ok(failure("conflict"));
            }
            return Ok(json!({
                "kind":kind,"name":name,"version":row.get::<_,i64>(0),"state":row.get::<_,&str>(1),
                "sha256":row.get::<_,&str>(3),"replayed":true
            }));
        }
        let current = tx
            .query_one(
                "select coalesce(max(version),0),coalesce(bool_or(state='candidate'),false),bool_or(erased is not null) is true
             from compute.releases where tenant=$1 and project=$2 and kind=$3 and name=$4",
                &[&tenant, &project, &kind, &name],
            )
            .await?;
        if current.get::<_, bool>(2) {
            return Ok(failure("retired"));
        }
        if current.get::<_, i64>(0) != base {
            return Ok(failure("stale_version"));
        }
        if current.get::<_, bool>(1) {
            return Ok(failure("deploying"));
        }
        // Recover every field together. A rollback must never silently adopt
        // today's defaults or mix the old program with a new source snapshot.
        let draft = match operation {
            "rollback" => {
                let Some(target) = q["target"].as_i64().filter(|i| *i > 0) else {
                    return Ok(failure("invalid_version"));
                };
                let sql = "select r.manifest,h.runtime,h.cpu,h.mem,r.origin
                        from compute.releases r join compute.release_health h using(unit)
                        where r.tenant=$1 and r.project=$2 and r.kind=$3 and r.name=$4
                          and r.version=$5 and r.switched is not null and r.manifest is not null";
                let previous = tx
                    .query_opt(sql, &[&tenant, &project, &kind, &name, &target])
                    .await?;
                let Some(row) = previous else {
                    return Ok(failure("not_recoverable"));
                };
                Draft::rollback(target, row)?
            }
            "publish" => {
                let Ok(pinned) = Selection::new(q) else {
                    return Ok(failure("invalid_source"));
                };
                let sql = "select snapshot,revision,files
                        from compute.snapshot_source($1,$2,$3,$4)";
                let snapshot = tx
                    .query_opt(sql, &[&hash, &pinned.computer, &pinned.id, &pinned.paths])
                    .await?;
                let Some(row) = snapshot else {
                    return Ok(failure("not_found"));
                };
                let Ok(draft) = pinned.build(self.kind, q, row) else {
                    return Ok(failure("invalid_source"));
                };
                draft
            }
            "deploy" => {
                let Ok(files) = serde_json::from_value(q["files"].clone()) else {
                    return Ok(failure("invalid_source"));
                };
                Draft::new(self.kind, q, files, None)
            }
            _ => return Ok(failure("invalid_request")),
        };
        if let Err(code) = draft.validate(self.kind) {
            return Ok(failure(code));
        }
        let Draft {
            manifest,
            runtime,
            cpu,
            mem,
            rollback_from,
            origin,
        } = draft;
        // A service must be admissible on the exact image that can run it.
        // Keep requirements on the unit for relocation, restarts and rollback.
        let mut needs = vec![match manifest.validate()? {
            workload::Driver::Python => "python",
            workload::Driver::JavaScript => "javascript",
            workload::Driver::Static => "static",
        }];
        if sealed.is_some() {
            needs.push("app-env");
        }
        let allocation: Value = tx
            .query_one(
                "select compute.allocate_service($1,$2,$3,$4,$5,$6)",
                &[&hash, &kind, &runtime, &cpu, &mem, &needs],
            )
            .await?
            .try_get(0)?;
        if allocation.get("error").is_some() {
            return Ok(allocation);
        }
        let id = allocation["id"]
            .as_i64()
            .context("missing release identity")?;
        let next = base + 1;
        let sha = manifest.sha256();
        let insert = "insert into compute.releases(
            unit,tenant,project,kind,name,version,request_key,fingerprint,
            state,manifest,sha256,rollback_from,origin,sealed_environment
        ) values ($1,$2,$3,$4,$5,$6,$7,$8,'candidate',$9,$10,$11,$12,$13)";
        let contents = serde_json::to_value(manifest)?;
        tx.execute(
            insert,
            &[
                &id,
                &tenant,
                &project,
                &kind,
                &name,
                &next,
                &key,
                &fingerprint,
                &contents,
                &sha,
                &rollback_from,
                &origin,
                &sealed,
            ],
        )
        .await?;
        tx.execute("select compute.release_event($1,'deploy')", &[&id])
            .await?;
        Ok(
            json!({"kind":kind,"name":name,"version":next,"state":"candidate","sha256":sha,"replayed":false}),
        )
    }
    // Keep allocation IDs for accounting and an irrecoverable tombstone. A delayed
    // publish or old link cannot bind the deleted routing name to a new program.
    async fn delete(&self, tx: &Transaction<'_>, q: &Value) -> Result<Value> {
        let (tenant, project, kind, name) = self.identity();
        if q["confirm"] != name {
            return Ok(failure("confirmation_required"));
        }
        let row=tx.query_one("select max(version),bool_or(state in ('candidate','active','draining')),bool_or(erased is not null)
            from compute.releases where tenant=$1 and project=$2 and kind=$3 and name=$4",
            &[&tenant,&project,&kind,&name]).await?;
        let Some(version) = row.get::<_, Option<i64>>(0) else {
            return Ok(failure("not_found"));
        };
        if q["version"].as_i64() != Some(version) {
            return Ok(failure("stale_version"));
        }
        if row.get::<_, bool>(1) {
            return Ok(failure("stop_required"));
        }
        if !row.get::<_, bool>(2) {
            let last=tx.query_one("select unit from compute.releases where tenant=$1 and project=$2 and kind=$3 and name=$4 and version=$5",
                &[&tenant,&project,&kind,&name,&version]).await?;
            tx.execute(
                "select compute.release_event($1,'deleted')",
                &[&last.get::<_, i64>(0)],
            )
            .await?;
            tx.execute("update compute.releases set manifest=null,origin=null,logs='',sealed_environment=null,
                fingerprint='',sha256='',request_key='#deleted-'||unit::text,erased=clock_timestamp()
                where tenant=$1 and project=$2 and kind=$3 and name=$4", &[&tenant,&project,&kind,&name]).await?;
        }
        Ok(json!({"ok":true,"kind":kind,"name":name,"version":version}))
    }
    async fn stop(&self, tx: &Transaction<'_>, q: &Value) -> Result<Value> {
        let (tenant, project, kind, name) = self.identity();
        if q["confirm"] != name {
            return Ok(failure("confirmation_required"));
        }
        let latest: Option<i64> = tx
            .query_one(
                "select max(version) from compute.releases
             where tenant=$1 and project=$2 and kind=$3 and name=$4 and erased is null",
                &[&tenant, &project, &kind, &name],
            )
            .await?
            .get(0);
        let Some(version) = latest else {
            return Ok(failure("not_found"));
        };
        if q["version"].as_i64() != Some(version) {
            return Ok(failure("stale_version"));
        }
        let rows = tx
            .query(
                "update compute.releases set state='stopped',retired=clock_timestamp()
             where tenant=$1 and project=$2 and kind=$3 and name=$4
               and state in ('candidate','active','draining') returning unit",
                &[&tenant, &project, &kind, &name],
            )
            .await?;
        for row in rows {
            end(tx, row.get(0), "stopped", false).await?;
        }
        Ok(json!({"ok":true,"kind":kind,"name":name,"version":version}))
    }
}
async fn end(tx: &Transaction<'_>, unit: i64, reason: &str, restart: bool) -> Result<()> {
    tx.execute(
        "select compute.end_release($1,$2,$3)",
        &[&unit, &reason, &restart],
    )
    .await?;
    Ok(())
}

/// Called under the same short lock as placement. All transitions reference
/// a specific version and unit. Process start and health probes run on nodes.
pub async fn reconcile(tx: &Transaction<'_>) -> Result<()> {
    let pending = "select unit,phase,state,desired,healthy,restarts,granted,kind,name,tenant,project,expired
        from compute.release_health
        where (phase='candidate' and (healthy or expired or state='failed' or desired<>'running' or not granted))
           or (phase='active' and (state='failed' or desired<>'running' or not granted))
           or (phase='draining' and drained)
        order by unit limit 64";
    let changes = tx.query(pending, &[]).await?;
    for r in changes {
        let id: i64 = r.get("unit");
        let phase: &str = r.get("phase");
        if phase == "draining" {
            tx.execute(
                "update compute.releases set state='replaced' where unit=$1 and state='draining'",
                &[&id],
            )
            .await?;
            end(tx, id, "replaced", false).await?;
            continue;
        }
        let candidate = phase == "candidate";
        match workload::transition(
            candidate,
            r.get("state"),
            r.get("desired"),
            r.get("healthy"),
            r.get("expired"),
            r.get("restarts"),
            r.get("granted"),
        ) {
            Action::Wait => continue,
            Action::Promote => promote(tx, &r).await?,
            Action::Restart => {
                tx.execute(
                    "update compute.releases set restarts=restarts+1,healthy=null where unit=$1",
                    &[&id],
                )
                .await?;
                end(tx, id, "restarting", true).await?;
            }
            Action::Reject | Action::Fail | Action::Suspend => {
                let (target, issue) =
                    if !r.get::<_, bool>("granted") || r.get::<_, &str>("desired") != "running" {
                        ("stopped", "grant_lost")
                    } else if r.get::<_, &str>("state") == "pending" {
                        ("failed", "capacity_timeout")
                    } else if candidate {
                        ("failed", "probe_failed")
                    } else {
                        ("failed", "restart_limit")
                    };
                // Exhausting the restart budget retires the process. An owner
                // may explicitly relaunch a previously promoted app with today's
                // settings. The DB trigger always scrubs the retired environment.
                // Never retain a rejected candidate or a revoked grant.
                let retire = if !candidate
                    && r.get::<_, &str>("kind") == "app"
                    && matches!(issue, "restart_limit" | "capacity_timeout")
                {
                    "update compute.releases set state=$2,issue=$3,retired=clock_timestamp() where unit=$1"
                } else {
                    "update compute.releases set state=$2,issue=$3,retired=clock_timestamp(),manifest=null where unit=$1"
                };
                tx.execute(retire, &[&id, &target, &issue]).await?;
                end(tx, id, issue, false).await?;
            }
        }
    }
    Ok(())
}

// Promotion is part of the scheduler transaction. A Bot must finish its
// current turn before switching. Old HTTP requests can drain after the switch.
async fn promote(tx: &Transaction<'_>, row: &Row) -> Result<()> {
    let id: i64 = row.get("unit");
    let tenant: &str = row.get("tenant");
    let project: &str = row.get("project");
    let kind: &str = row.get("kind");
    let name: &str = row.get("name");
    let service: &[&(dyn ToSql + Sync)] = &[&tenant, &project, &kind, &name];
    let active = "select unit,busy from compute.release_health
        where tenant=$1 and project=$2 and kind=$3 and name=$4 and phase='active'";
    if let Some(old) = tx.query_opt(active, service).await? {
        if kind == "bot" && old.get::<_, bool>("busy") {
            return Ok(());
        }
        let old_id: i64 = old.get("unit");
        let target = if kind == "app" {
            "draining"
        } else {
            "replaced"
        };
        let retire = "update compute.releases set state=$2,retired=clock_timestamp()
            where unit=$1 and state='active'";
        tx.execute(retire, &[&old_id, &target]).await?;
        if kind == "bot" {
            end(tx, old_id, "replaced", false).await?;
        }
    }
    let activate = "update compute.releases set state='active',switched=clock_timestamp()
        where unit=$1 and state='candidate'";
    let changed = tx.execute(activate, &[&id]).await?;
    ensure!(changed == 1, "stale promotion");
    tx.execute("select compute.release_event($1,'promoted')", &[&id])
        .await?;

    // Retain the latest five successful source versions. Historical
    // metadata and successful Bot receipts survive bundle eviction.
    let prune = "update compute.releases set manifest=null where unit in (
        select unit from compute.releases where tenant=$1 and project=$2 and kind=$3 and name=$4
          and switched is not null and state in ('replaced','stopped','failed')
        order by version desc offset 4)";
    tx.execute(prune, service).await?;
    Ok(())
}

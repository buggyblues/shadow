//! Studio owns authorization. This account has exactly two stored
//! procedures. Its login name determines one private project, never a command
//! line actor id.
use crate::profile::{Profile, Site};
use anyhow::{anyhow, ensure, Result};
use tokio_postgres::{Client, Config, NoTls};

const ROLE:&str="
SELECT NOT (rolsuper OR rolcreateRole OR rolcreatedb OR rolreplication OR rolbypassrls)
  AND NOT has_schema_privilege('public','CREATE')
  AND NOT EXISTS (SELECT FROM unnest(ARRAY['studio_personal_plan_brokers','studio_provider_credentials',
        'studio_model_grants','studio_projects','studio_native_model_bindings']) r(name)
      WHERE has_table_privilege('public.'||r.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
         OR has_any_column_privilege('public.'||r.name,'SELECT,INSERT,UPDATE'))
  AND has_function_privilege('public.application_personal_plan_v1()','EXECUTE')
  AND has_function_privilege('public.application_personal_session_v1(text,text,text,text,text,bigint)','EXECUTE')
FROM pg_catalog.pg_roles WHERE rolname=current_user";

pub struct Registry(Client);
impl Registry {
    pub async fn connect() -> Result<Self> {
        let config = std::env::var("DATABASE_URL")?
            .parse::<Config>()
            .map_err(|_| anyhow!("invalid database configuration"))?;
        ensure!(
            crate::local::local_ledger(&config),
            "local socket or authorized tunnel required"
        );
        let (db, connection) = config
            .connect(NoTls)
            .await
            .map_err(|_| anyhow!("project registry unavailable"))?;
        tokio::spawn(connection);
        db.batch_execute("SET search_path=pg_catalog,public,pg_temp;SET statement_timeout='5s';SET lock_timeout='2s'").await?;
        let restricted: bool = db.query_one(ROLE, &[]).await?.try_get(0)?;
        ensure!(restricted, "dedicated EXECUTE-only project role required");
        Ok(Self(db))
    }
    pub async fn site(&self) -> Result<(Site, Option<String>)> {
        let row=self.0.query_opt("SELECT owner_id,project_id,model,credential,binding FROM public.application_personal_plan_v1()", &[]).await?
            .ok_or_else(||anyhow!("no eligible private project for this login"))?;
        let site = Site {
            owner: row.try_get(0)?,
            project: row.try_get(1)?,
            model: row.try_get(2)?,
            credential: row.try_get(3)?,
        };
        ensure!(
            site.project
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && !site.project.is_empty(),
            "invalid project"
        );
        Ok((site, row.try_get(4)?))
    }
    pub async fn change(&self, profile: &Profile, action: &str, lifetime: u64) -> Result<()> {
        let s = &profile.site;
        let hash = profile.binding().ok_or_else(|| anyhow!("sign in first"))?;
        let seconds = lifetime.min(90) as i64;
        let ok: bool = self
            .0
            .query_one(
                "SELECT public.application_personal_session_v1($1,$2,$3,$4,$5,$6)",
                &[
                    &action,
                    &s.project,
                    &s.model,
                    &s.credential,
                    &hash,
                    &seconds,
                ],
            )
            .await
            .map_err(|_| anyhow!("cannot update project authorization"))?
            .try_get(0)?;
        ensure!(
            ok,
            "access unavailable; check the selected account, project, grant and model"
        );
        Ok(())
    }
}

//! Self-hosted personal ChatGPT plan. The hosted gateway never enables this by default.
#[path = "../native/binary_key.rs"]
mod binary_key;
#[path = "../native/local.rs"]
mod local;
#[path = "../plan/loopback.rs"]
mod loopback;
#[path = "../plan/oauth.rs"]
mod oauth;
#[path = "../native/personal.rs"]
mod personal;
#[path = "../plan/profile.rs"]
mod profile;
#[path = "../plan/registry.rs"]
mod registry;
#[path = "../plan/service.rs"]
mod service;
use anyhow::{anyhow, ensure, Result};
use clap::{Parser, Subcommand};
use oauth::{now, Provider};
use profile::{Profile, Storage};
use registry::Registry;
use std::{path::PathBuf, time::Duration};
#[derive(Parser)]
struct Args {
    /// Dedicated directory, mode 0700 and outside projects, backups and desktops.
    #[arg(long)]
    directory: PathBuf,
    /// Independent 32-byte key outside the directory.
    #[arg(long)]
    key_file: PathBuf,
    #[command(subcommand)]
    command: Action,
}
#[derive(Subcommand)]
enum Action {
    /// Display the preconfigured personal authorization scope.
    Status,
    /// Approve one project and one model. Bots still require separate consent.
    Login {
        #[arg(long)]
        project: String,
        #[arg(long)]
        model: String,
        /// Numeric loopback only. Forward this port if using a private VM.
        #[arg(long, default_value_t = 1455)]
        port: u16,
    },
    /// Resume a paused plan only after checking the provider's usage page.
    Resume {
        #[arg(long)]
        project: String,
        #[arg(long)]
        model: String,
    },
    /// Run alongside the private owner gateway.
    Serve {
        #[arg(long)]
        socket: PathBuf,
    },
    /// Stop serving first. Clear local tokens even if upstream is unavailable.
    Logout,
}

async fn logout(storage: &Storage, provider: &Provider, mut profile: Profile) -> Result<()> {
    // Persist intent first. A crash while the revocation request is pending
    // must never reactivate this profile on an automatic service restart.
    if let Some(session) = profile.session.as_mut() {
        session.disconnecting = true;
        storage.save(&profile)?;
    }
    let offline = async {
        let db = Registry::connect().await?;
        db.change(&profile, "logout", 0).await
    };
    let removed = matches!(
        tokio::time::timeout(Duration::from_secs(12), offline).await,
        Ok(Ok(()))
    );
    let remote = if let (Some(s), Some(client)) = (&profile.session, &profile.registration) {
        provider.revoke(client, &s.refresh).await
    } else {
        true
    };
    profile.session = None;
    storage.save(&profile)?;
    println!("Local credentials cleared. Studio revocation confirmed={removed}. Remote revocation confirmed={remote}.");
    ensure!(
        removed && remote,
        "verify the project grant and disconnect the app in ChatGPT Settings"
    );
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = Args::parse();
    let storage = Storage::new(&args.directory, &args.key_file)?;
    let provider = Provider::new(&args.directory)?;
    if matches!(args.command, Action::Logout) {
        let p = storage.read()?.ok_or_else(|| anyhow!("no profile"))?;
        return logout(&storage, &provider, p).await;
    }
    let db = Registry::connect().await?;
    let (site, known) = db.site().await?;
    let mut p = storage.open_or_register(site)?;
    ensure!(
        known.is_none() || p.binding() == known,
        "profile does not match this registration"
    );
    match args.command {
        Action::Status => {
            let state = match p.session.as_ref() {
                None => "signed out",
                Some(s) if s.disconnecting => "finish signing out",
                Some(s) if s.paused => service::PAUSED,
                Some(s) if s.rotating => "reconnect required",
                Some(s) if s.expires <= now() => "refresh required",
                _ => "local session saved",
            };
            println!(
                "Project {} | Model {} | {state}",
                p.site.project, p.site.model
            );
        }
        Action::Resume { project, model } => {
            ensure!(
                p.site.project == project && p.site.model == model,
                "wrong project or model"
            );
            let session = p.session.as_ref().ok_or_else(|| anyhow!("sign in first"))?;
            ensure!(
                !session.disconnecting && !session.rotating && session.paused,
                "no paused plan"
            );
            db.change(&p, "check", 1).await?;
            p.session.as_mut().unwrap().paused = false;
            storage.save(&p)?;
            println!("Run serve to recheck access. No pending requests will be replayed.");
        }
        Action::Login {
            project,
            model,
            port,
        } => {
            ensure!(
                p.site.project == project && p.site.model == model,
                "confirm the exact project and model shown by status"
            );
            ensure!(
                p.session.is_none(),
                "sign out before replacing this session"
            );
            println!("Ninoid | Use your ChatGPT plan for Codex in the personal project {project} with {model}. Runs can continue after you close the client. Manage access in ChatGPT Settings.");
            let code = loopback::authorize(&p, port).await?;
            let login = provider.login(&mut p, code).await;
            // A verified registration survives even if the plan grant was declined.
            storage.save(&p)?;
            login?;
            let session = p
                .session
                .as_ref()
                .ok_or_else(|| anyhow!("missing session"))?;
            provider.catalog(&session.access, &model).await?;
            db.change(&p, "connect", session.expires.saturating_sub(now()))
                .await?;
            println!("Connected. Run serve, then review and approve the Bot in Ninoid.");
        }
        Action::Serve { socket } => {
            service::serve(&storage, &provider, &db, &mut p, &socket).await?
        }
        Action::Logout => unreachable!(),
    }
    Ok(())
}

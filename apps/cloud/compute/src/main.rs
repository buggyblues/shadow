#[cfg(feature = "p7-lab")]
mod harness;
use anyhow::{anyhow, ensure, Context, Result};
use ninoid_cloud::*;
use serde_json::{json, Value};
use std::{
    env, fs,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
mod admission;
mod agent_mcp;
mod catalog;
mod contract;
mod control;
mod endpoint;
mod engine;
#[cfg(feature = "p7-lab")]
mod fixture;
mod gateway;
mod hosting;
mod hosting_cli;
mod metrics;
mod node;
mod policy;
mod provision;
mod ssh;
mod store;
mod terminal;
mod transport;
fn service_lock(role: &str) -> Result<fs::File> {
    let file = fs::File::create(format!("{role}.lock"))?;
    file.try_lock()
        .with_context(|| format!("a {role} already uses this home"))?;
    Ok(file)
}
fn read(path: &str) -> Result<String> {
    Ok(fs::read_to_string(path)
        .with_context(|| format!("read {path}"))?
        .trim()
        .into())
}
mod assets;
mod cli;
mod supervisor;
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    use clap::Parser;
    cli::Cli::parse().run().await
}

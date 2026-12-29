use super::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use clap::{Parser, Subcommand};
use std::{
    io::{Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

#[derive(Parser)]
#[command(
    version,
    about = "Ninoid Cloud • host your bots and apps, manage Linux computers and clusters",
    after_help = "Examples:\n  ninoid-cloud doctor\n  ninoid-cloud cluster status\n  ninoid-cloud tenant put acme --weight 2\n  ninoid-cloud project issue acme studio --save studio\n  ninoid-cloud -p studio bot deploy notes examples/notes.py --key notes-v1 --version 0 --wait\n  ninoid-cloud -p studio app deploy site examples/index.html --key site-v1 --version 0 --wait\n  ninoid-cloud -p studio computer create render --runtime systrap --wait\n  ninoid-cloud -p studio task run render system.info --key probe-01"
)]
pub struct Cli {
    #[arg(
        long,
        env = "NINOID_CLOUD_HOME",
        global = true,
        help = "Private cluster state or client profile directory"
    )]
    home: Option<PathBuf>,
    #[arg(
        short = 'p',
        long,
        env = "NINOID_CLOUD_PROFILE",
        global = true,
        default_value = "admin",
        help = "Name of a local credential file, without .token"
    )]
    profile: String,
    #[arg(
        long,
        global = true,
        help = "One JSON object per line, including API errors"
    )]
    json: bool,
    #[command(subcommand)]
    action: Action,
}
#[derive(Subcommand)]
enum Action {
    /// Prepare or inspect a dedicated Linux project-quota filesystem
    #[command(subcommand)]
    DiskPool(engine::disk::pool::Command),
    /// Identify this build. Does not connect to the service
    BuildInfo,
    /// Check a complete offline backup set without reading any credentials
    VerifySet {
        directory: PathBuf,
        #[arg(long)]
        for_restore: bool,
    },
    /// Check native node prerequisites locally without creating any resources
    Preflight {
        #[arg(long,default_value="runc",value_parser=["runc","systrap"])]
        runtime: String,
    },
    /// Export the OpenAPI document or a request schema. No credentials required
    Schema { operation: Option<String> },
    /// Test TLS, current credentials and control-plane readiness
    Doctor,
    /// Export aggregate metrics in text format. Use --json for a live snapshot
    Metrics,
    /// List local credential names and private file protection
    Profiles,
    /// Print the current grant scope without showing credentials
    Whoami,
    /// Link a private Studio account. Computer provisioning is disabled by default.
    StudioLink {
        #[arg(long)]
        directory: PathBuf,
        #[arg(long)]
        actor: String,
        #[arg(long)]
        project: String,
        #[arg(long)]
        bot: String,
        /// Permit user-confirmed proposals only for an unpriced project.
        #[arg(long, conflicts_with_all=["provision_currency","provision_max_monthly_micros"])]
        provision_unpriced: bool,
        /// Permit priced proposals in this one currency, within a per-computer ceiling.
        #[arg(long, requires = "provision_max_monthly_micros")]
        provision_currency: Option<String>,
        #[arg(long, requires = "provision_currency")]
        provision_max_monthly_micros: Option<u64>,
    },
    /// Emit a Ninoid Bot tools profile for a private computer grant
    AgentConfig {
        /// Permit separately delegated input.read and report.create capabilities
        #[arg(long)]
        reports: bool,
        #[arg(long)]
        actor: String,
        #[arg(long)]
        project: String,
        #[arg(long)]
        bot: String,
    },
    /// Serve a bounded MCP session on stdin/stdout
    AgentStdio {
        #[arg(long)]
        identity: String,
        #[arg(long)]
        pin: String,
        #[arg(long)]
        context: String,
    },
    /// Observe the cluster, pause scheduling or resume it
    #[command(subcommand)]
    Cluster(Cluster),
    /// Inspect or cap UTC monthly commitments. Amounts are integer millionths
    #[command(subcommand)]
    Budget(Budget),
    /// Configure quotas and policy (put replaces the complete policy)
    #[command(subcommand)]
    Tenant(Tenant),
    /// Issue or revoke a scoped project credential
    #[command(subcommand)]
    Project(Project),
    /// Lend a set of tools on one computer to a short-lived identity
    #[command(subcommand)]
    Access(Access),
    /// Register a compute node, drain it or change active slots
    #[command(subcommand)]
    Nodes(Nodes),
    /// Inspect cluster placement and safely release idle computers on draining nodes
    #[command(subcommand)]
    Fleet(Fleet),
    #[command(flatten)]
    Hosting(hosting_cli::Command),
    /// Grant, revoke or serve per-host application and Bot access
    #[command(subcommand)]
    Endpoint(endpoint::Command),
    /// Attach after computer hold. Ctrl-] detaches without releasing control
    Terminal { computer: String },
    /// Open a pinned interactive OpenSSH session after computer hold
    Ssh { computer: String },
    /// Manage cloud computers
    #[command(subcommand)]
    Computer(Computer),
    /// Enqueue, wait for, inspect and cancel registered tools
    #[command(subcommand)]
    Task(Task),
    /// Upload and download workspace files through the guest
    #[command(subcommand)]
    Files(Files),
    /// Resumable project assets up to 8 MiB per object
    #[command(subcommand)]
    Assets(assets::Assets),
    /// Inspect, approve, reject or export project render artifacts
    #[command(subcommand)]
    Artifacts(Artifacts),
    /// Save and restore a revision of the logical workspace
    #[command(subcommand)]
    Snapshot(Snapshot),
    /// Export, preview and atomically apply a private cluster policy
    #[command(subcommand)]
    Policy(Policy),
    /// Per-tenant job counters, CPU time and reserved intervals
    Usage {
        #[arg(long)]
        tenant: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long,value_parser=["computer","app","bot"])]
        kind: Option<String>,
        /// Estimate busy and allocated costs using a price per VM hour
        #[arg(long)]
        hourly_price: Option<String>,
    },
    /// Read project events or administrator audit records
    Events {
        #[arg(long, default_value_t = 0)]
        after: i64,
        #[arg(long)]
        audit: bool,
    },
    /// Send a JSON request via stdin (no inline credentials)
    Rpc,
    /// Private runtime entry points
    #[command(subcommand)]
    Service(Service),
    #[cfg(feature = "p7-lab")]
    #[command(hide = true)]
    Bench { scenario: String },
}
#[derive(Subcommand)]
enum Service {
    /// Validate and write an immutable local native node profile
    ConfigureNode {
        name: String,
        /// Enable executable, unreplicated local homes for one trusted private tenant
        #[arg(long)]
        disk_tenant: Option<String>,
        #[arg(long, env = "NINOID_DISK_POOL")]
        disk_pool: Option<PathBuf>,
        /// Pinned local Docker image ID including the sha256 prefix
        #[arg(long)]
        image: String,
        #[arg(long, required = true, value_delimiter = ',')]
        runtimes: Vec<String>,
        #[arg(long, default_value_t = 2000)]
        cpu: u64,
        #[arg(long, default_value_t = 576)]
        mem: u64,
        #[arg(long, default_value_t = 2)]
        slots: u64,
    },
    /// Offline guest replacement. Prefer ./cloud upgrade-image OLD_ID NEW_IMAGE
    ReplaceImage {
        from: String,
        image: String,
    },
    /// Offline archive transfer for a private Linux cluster
    Homes {
        directory: PathBuf,
        #[arg(long)]
        restore_image: Option<String>,
    },
    /// Show or validate a local HTTPS input policy. Pass --apply-if VERSION to atomically install
    Sources {
        /// Absolute path to the proposed policy or - for stdin
        file: Option<String>,
        /// Current local policy digest, or none for the initial install
        #[arg(long)]
        apply_if: Option<String>,
    },
    /// Check a pinned external writer and its synchronous peer without mutating data
    DatabaseCheck,
    /// Transactionally initialize or upgrade a dedicated compute database
    Migrate,
    /// Run all local services with restart supervision
    Serve {
        /// Elect two local candidates per control role, with a stable TLS ingress
        #[arg(long)]
        standby: bool,
    },
    Controller,
    Scheduler,
    Node,
}
#[derive(Subcommand)]
enum Cluster {
    Status,
    /// Set the cluster's location and full-month estimates in micro currency units
    Offer {
        #[arg(long)]
        region: String,
        #[arg(long)]
        version: u32,
        #[arg(long)]
        clear: bool,
        #[arg(long)]
        currency: Option<String>,
        #[arg(long)]
        vcpu: Option<u64>,
        #[arg(long)]
        memory_gib: Option<u64>,
        #[arg(long)]
        storage_gib: Option<u64>,
    },
    Pause,
    Resume,
    Limit {
        count: i32,
    },
}
#[derive(Subcommand)]
enum Policy {
    /// Print the editable JSON document (no credentials or grants)
    Export,
    /// Show differences without changing the service. Pass - for stdin
    Plan { file: String },
    /// Apply the reviewed changes if both documents still match the plan
    Apply {
        file: String,
        #[arg(long)]
        confirm: String,
    },
}
#[derive(Subcommand)]
enum Budget {
    /// Omit the scope with a project token. Operators must specify the tenant
    Get {
        tenant: Option<String>,
        #[arg(long, requires = "tenant")]
        project: Option<String>,
    },
    /// Set a ceiling. Zero refuses any new positive amount
    Set {
        tenant: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        version: u32,
        #[arg(long)]
        currency: String,
        #[arg(long)]
        limit_micros: u64,
    },
    /// Remove the cap, retaining all existing commitments and audit history
    Clear {
        tenant: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        version: u32,
        #[arg(long)]
        confirm: String,
    },
}
#[derive(Subcommand)]
enum Tenant {
    List,
    Put {
        name: String,
        #[arg(long, default_value = "default")]
        pool: String,
        #[arg(long, default_value_t = 1)]
        weight: i32,
        #[arg(long, default_value_t = 2)]
        machines: i32,
        #[arg(long, default_value_t = 2)]
        active: i32,
        #[arg(long, default_value_t = 16)]
        pending: i32,
        /// Non-borrowable positions within the cluster queue (0 disables)
        #[arg(long, default_value_t = 0)]
        reserved_pending: i32,
        #[arg(long, default_value_t = 1000)]
        cpu: i32,
        #[arg(long, default_value_t = 288)]
        mem: i32,
        #[arg(long, default_value_t = 0)]
        monthly_limit: i32,
        #[arg(long, help = "Allow trusted runc workloads on the assigned pool")]
        allow_runc: bool,
    },
    Enable {
        name: String,
    },
    Disable {
        name: String,
    },
}
#[derive(Subcommand)]
enum Project {
    /// Replace all project caps. A zero inherits the parent tenant's limit
    Configure {
        tenant: String,
        project: String,
        #[arg(long, default_value_t = 0)]
        machines: u32,
        #[arg(long, default_value_t = 0)]
        active: u32,
        #[arg(long, default_value_t = 0)]
        pending: u32,
        #[arg(long, default_value_t = 0)]
        cpu: u32,
        #[arg(long, default_value_t = 0)]
        mem: u32,
        #[arg(long, default_value_t = 0)]
        monthly_limit: u32,
    },
    List {
        #[arg(long)]
        tenant: Option<String>,
    },
    Issue {
        tenant: String,
        project: String,
        #[arg(long)]
        save: String,
        #[arg(long, default_value_t = 86400)]
        ttl: u32,
        #[arg(long)]
        rotate: bool,
    },
    Revoke {
        tenant: String,
        project: String,
    },
}
#[derive(Subcommand)]
enum Access {
    List {
        computer: String,
    },
    Issue {
        computer: String,
        name: String,
        #[arg(long, required = true, value_delimiter = ',')]
        tools: Vec<String>,
        #[arg(long, default_value_t = 3600)]
        ttl: u32,
        #[arg(long)]
        save: String,
    },
    Revoke {
        computer: String,
        name: String,
    },
}
#[derive(Subcommand)]
enum Nodes {
    List,
    Drain {
        name: String,
    },
    Resume {
        name: String,
    },
    Disable {
        name: String,
    },
    Slots {
        name: String,
        count: u32,
    },
    Put {
        name: String,
        #[arg(long, default_value = "default")]
        pool: String,
        #[arg(long)]
        tenant: Option<String>,
        /// Explicitly enrol a shared preview node, never implicit
        #[arg(long, conflicts_with = "tenant")]
        shared_preview: bool,
        #[arg(long, value_delimiter = ',', default_value = "systrap")]
        runtimes: Vec<String>,
        #[arg(long, default_value_t = 2000)]
        cpu: i32,
        #[arg(long, default_value_t = 576)]
        mem: i32,
        #[arg(long, default_value_t = 2)]
        slots: u32,
        #[arg(long, default_value = "node")]
        save: String,
        #[arg(long)]
        rotate: bool,
    },
}
#[derive(Subcommand)]
enum Fleet {
    List {
        #[arg(long,value_parser=["computer","app","bot"])]
        kind: Option<String>,
        #[arg(long)]
        node: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long, default_value_t = 0)]
        after: i64,
    },
    /// Move idle work off a draining node after verified removal. Pinned disks stay put
    Move {
        id: i64,
        #[arg(long)]
        node: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        generation: i64,
        #[arg(long)]
        confirm: i64,
    },
    /// Redirect a detached workload. --node identifies the existing reservation
    Replan {
        id: i64,
        #[arg(long)]
        node: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        generation: i64,
        #[arg(long)]
        confirm: i64,
    },
    /// Requires a draining node, an idle environment and its current generation
    Sleep {
        id: i64,
        #[arg(long)]
        node: String,
        #[arg(long)]
        generation: i64,
        /// Confirm by repeating the computer ID
        #[arg(long)]
        confirm: i64,
    },
}
#[derive(clap::Args)]
struct MachineSpec {
    #[arg(long, default_value = "systrap")]
    runtime: String,
    #[arg(long, default_value = "custom")]
    preset: String,
    #[arg(long)]
    cpu: Option<i32>,
    #[arg(long)]
    mem: Option<i32>,
    /// Private Linux home in MiB. 0 keeps only the project tree
    #[arg(long = "storage-mib")]
    storage_mib: Option<u32>,
    /// Restrict to an operator-advertised location
    #[arg(long)]
    region: Option<String>,
    /// Reject a changed offer
    #[arg(long)]
    offer_version: Option<u32>,
}
impl MachineSpec {
    fn request(self, op: &str) -> Value {
        let mut request = json!({"op":op,"preset":self.preset,"runtime":self.runtime,"os":"linux"});
        for (key, item) in [
            ("cpu", json!(self.cpu)),
            ("mem", json!(self.mem)),
            ("storageMiB", json!(self.storage_mib)),
            ("region", json!(self.region)),
            ("offerVersion", json!(self.offer_version)),
        ] {
            if !item.is_null() {
                request[key] = item;
            }
        }
        request
    }
}
#[derive(Subcommand)]
enum Computer {
    /// Ask for a Linux environment. This never reserves or creates a computer.
    Plan {
        context: String,
        purpose: String,
    },
    /// Confirm a proposal. Use an explicit cap for priced offers or acknowledge an unpriced node.
    Approve {
        context: String,
        proposal: String,
        #[arg(long)]
        confirm: String,
        #[arg(long, requires = "currency", conflicts_with = "accept_unpriced")]
        max_monthly_micros: Option<u64>,
        #[arg(long, requires = "max_monthly_micros")]
        currency: Option<String>,
        #[arg(long)]
        accept_unpriced: bool,
    },
    /// Recommend a running environment without reserving it
    Select(TargetSpec),
    /// Project a conversation's binding and read-only targets in one snapshot
    Picker {
        context: String,
        tool: String,
    },
    /// Pin this conversation until an explicit unbind
    Bind(TargetSpec),
    Bindings {
        #[arg(long, default_value_t = 0)]
        after: u64,
    },
    Unbind {
        context: String,
        #[arg(long)]
        id: u64,
    },
    /// Change limits while sleeping or stopped. Preserve private home and project files
    Resize {
        name: String,
        #[arg(long)]
        cpu: u32,
        #[arg(long)]
        mem: u32,
        #[arg(long)]
        storage_mib: u32,
        #[arg(long)]
        version: u32,
        #[arg(long)]
        offer_version: u32,
    },
    /// Restart a specific idle generation. Jobs and live workspaces block this action
    Restart {
        name: String,
        #[arg(long)]
        generation: u64,
        #[arg(long)]
        wait: bool,
    },
    /// Validate the exact configuration without reserving resources
    Quote(MachineSpec),
    /// Show presets compatible with this project's current nodes and limits
    Options,
    List {
        #[arg(long, default_value_t = 0)]
        after: i64,
    },
    Get {
        name: String,
    },
    Create {
        name: String,
        #[command(flatten)]
        spec: MachineSpec,
        #[arg(long)]
        wait: bool,
    },
    Start {
        name: String,
        #[arg(long)]
        wait: bool,
    },
    Stop {
        name: String,
        #[arg(long)]
        wait: bool,
    },
    Sleep {
        name: String,
        #[arg(long)]
        wait: bool,
    },
    Hold {
        name: String,
    },
    /// Set the interval in seconds on a persistent home. Use zero to disable.
    Autosave {
        name: String,
        #[arg(long)]
        every: u16,
        #[arg(long)]
        version: i32,
    },
    /// Commit the current interactive working tree and keep input
    Save {
        name: String,
        #[arg(long)]
        wait: bool,
    },
    /// Discard changes since the last save, replacing the running instance
    Discard {
        name: String,
        #[arg(long)]
        confirm: String,
        /// Only discard the exact workspace shown in computer get.
        #[arg(long, requires_all=["generation","workspace_seq"])]
        id: Option<i64>,
        #[arg(long, requires = "id")]
        generation: Option<i64>,
        #[arg(long, requires = "id")]
        workspace_seq: Option<i64>,
    },
    Release {
        name: String,
        #[arg(long)]
        wait: bool,
    },
    Delete {
        name: String,
        #[arg(long)]
        confirm: String,
        #[arg(long)]
        wait: bool,
    },
}
#[derive(clap::Args)]
struct TargetSpec {
    context: String,
    tool: String,
    #[arg(long)]
    computer: Option<String>,
    #[arg(long)]
    preset: Option<String>,
    #[arg(long, help = "JSON file or - for stdin")]
    input: Option<String>,
}
impl TargetSpec {
    fn request(self, op: &str) -> Result<Value> {
        let mut req = json!({"op":op,"context":self.context,"tool":self.tool});
        if let Some(computer) = self.computer {
            req["computer"] = json!(computer)
        }
        if let Some(preset) = self.preset {
            req["preset"] = json!(preset)
        }
        if let Some(path) = self.input {
            req["input"] = serde_json::from_slice(&bytes(&path, 150000)?)?
        }
        Ok(req)
    }
}
#[derive(Subcommand)]
enum Task {
    /// Pin and enqueue in one transaction. Retries use the original machine
    Dispatch {
        #[command(flatten)]
        target_spec: TargetSpec,
        #[arg(long)]
        key: String,
        #[arg(long, default_value_t = 120000)]
        wait_ms: u32,
        /// Try to include the committed result in the initial response
        #[arg(long,default_value_t=0,value_parser=clap::value_parser!(u32).range(0..=1500))]
        observe_ms: u32,
        #[arg(long,default_value_t=0,value_parser=clap::value_parser!(u32).range(0..=100))]
        retries: u32,
        #[arg(long)]
        detach: bool,
    },
    List {
        #[arg(long)]
        computer: Option<String>,
        #[arg(long, default_value_t = 0)]
        after: i64,
    },
    Get {
        id: i64,
    },
    Wait {
        id: i64,
    },
    Cancel {
        id: i64,
    },
    /// Submit once, optionally wait for completion. Reuse --key on transport errors.
    Run {
        computer: String,
        tool: String,
        #[arg(long)]
        key: String,
        #[arg(long, help = "JSON file or - for stdin")]
        input: Option<String>,
        #[arg(long, default_value_t = 120000)]
        wait_ms: u32,
        /// Max retries after an explicit, transient refusal. Keeps the job key
        #[arg(long, default_value_t = 0, value_parser=clap::value_parser!(u32).range(0..=100))]
        retries: u32,
        #[arg(long)]
        detach: bool,
    },
}
#[derive(Subcommand)]
enum Files {
    List {
        computer: String,
    },
    Put {
        computer: String,
        name: String,
        source: String,
        #[arg(long)]
        key: String,
    },
    Get {
        computer: String,
        name: String,
        destination: PathBuf,
    },
    Remove {
        computer: String,
        name: String,
        #[arg(long)]
        key: String,
    },
}
#[derive(Subcommand)]
enum Artifacts {
    List {
        #[arg(long, default_value_t = 0)]
        after: i64,
        #[arg(long)]
        status: Option<String>,
    },
    Get {
        id: i64,
    },
    Download {
        id: i64,
        destination: PathBuf,
        #[arg(long)]
        sha256: String,
    },
    Approve {
        id: i64,
        #[arg(long)]
        sha256: String,
    },
    Reject {
        id: i64,
        #[arg(long)]
        sha256: String,
    },
    Remove {
        id: i64,
        #[arg(long)]
        sha256: String,
        #[arg(long)]
        confirm: i64,
    },
}
#[derive(Subcommand)]
enum Snapshot {
    List {
        computer: String,
    },
    Create {
        computer: String,
        name: String,
    },
    Restore {
        computer: String,
        name: String,
        #[arg(long)]
        confirm: String,
    },
    Delete {
        computer: String,
        name: String,
        #[arg(long)]
        confirm: String,
    },
}
pub(super) fn bytes(file: &str, limit: usize) -> Result<Vec<u8>> {
    let r: Box<dyn Read> = if file == "-" {
        Box::new(std::io::stdin())
    } else {
        Box::new(fs::File::open(file)?)
    };
    let mut v = vec![];
    r.take((limit + 1) as u64).read_to_end(&mut v)?;
    ensure!(v.len() <= limit, "input exceeds {limit} bytes");
    Ok(v)
}
pub fn write_new(path: &Path, buf: &[u8]) -> Result<()> {
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    out.write_all(buf)?;
    out.sync_all()?;
    Ok(())
}
// A private, server-local mapping. Tokens and certificates stay in the
// authorized profile and are re-read by the Studio gateway on each use.
fn studio_key(actor: &str, project: &str, bot: &str) -> Result<String> {
    for part in [actor, project, bot] {
        ensure!(
            !part.is_empty()
                && part.len() <= 128
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.:@".contains(&c)),
            "invalid Studio identity"
        );
    }
    Ok(digest(serde_json::to_vec(&[actor, project, bot])?))
}

fn rpc_command(value: Value) -> Result<Value> {
    ensure!(
        value.is_object() && value.get("token").is_none(),
        "expected an object without a token"
    );
    Ok(value)
}
pub(super) fn local_profile(profile: &str) -> Result<String> {
    ensure!(identifier(profile), "invalid profile name");
    let path = format!("{profile}.token");
    let meta =
        fs::symlink_metadata(&path).with_context(|| format!("profile {profile} not found"))?;
    ensure!(
        meta.is_file() && meta.permissions().mode() & 0o077 == 0,
        "profile must be a private regular file (chmod 600)"
    );
    let token = read(&path)?;
    ensure!(token.len() == 64, "invalid credential file");
    Ok(token)
}
async fn poll(token: &str, mut v: Value, target: &str) -> Result<Value> {
    let now = Instant::now();
    let task = target == "job";
    let q = if task {
        json!({"op":"task.get","id":v["id"]})
    } else {
        json!({"op":"computer.get","computer":v["name"]})
    };
    loop {
        if v.get("error").is_some() {
            return Ok(v);
        }
        if task {
            if !matches!(v["state"].as_str(), Some("queued" | "running")) {
                return Ok(v);
            }
        } else if matches!(target, "saved" | "released") {
            if v["state"] == "failed" || v["issue"].is_string() {
                return Ok(json!({"error":v["issue"].as_str().unwrap_or("failed"),"computer":v}));
            }
            if v["state"] == "ready"
                && v["online"] == true
                && ((target == "saved" && v["workspace_state"] == "live")
                    || (target == "released"
                        && v["workspace_state"] == "idle"
                        && v["owner_mode"] == false))
            {
                return Ok(v);
            }
        } else if v["state"] == "failed"
            || (v["state"] == target && (target != "ready" || v["online"] == true))
        {
            return Ok(v);
        }
        if now.elapsed() > Duration::from_secs(180) {
            return Ok(
                json!({"error":"client_timeout","pending":q,"hint":"The request has not been cancelled."}),
            );
        }
        sleep(Duration::from_millis(250)).await;
        v = control::client_request(token, q.clone()).await?;
    }
}

impl Cli {
    pub async fn run(self) -> Result<()> {
        let home = self.home.unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default())
                .join(".config/ninoid/cloud/default")
        });
        let mut target = None;
        let mut provision = None;
        let mut destination = None;
        let mut artifact_download = None;
        let mut diagnostic = false;
        let mut expose_metrics = false;
        let mut max_retries = 0;
        let mut request = match self.action {
            Action::Budget(cmd) => {
                let mut request = match cmd {
                    Budget::Get { tenant, project } => {
                        json!({"op":"budget.get","tenant":tenant,"project":project})
                    }
                    Budget::Set {
                        tenant,
                        project,
                        version,
                        currency,
                        limit_micros,
                    } => {
                        json!({"op":"budget.set","tenant":tenant,"project":project,"version":version,"currency":currency,"limitMicros":limit_micros})
                    }
                    Budget::Clear {
                        tenant,
                        project,
                        version,
                        confirm,
                    } => {
                        json!({"op":"budget.clear","tenant":tenant,"project":project,"version":version,"confirm":confirm})
                    }
                };
                request.as_object_mut().unwrap().retain(|_, v| !v.is_null());
                request
            }
            Action::DiskPool(command) => return output(self.json, command.run()?, false),
            Action::Endpoint(command) => {
                return output(self.json, command.run(&home, &self.profile).await?, false)
            }
            Action::VerifySet {
                directory,
                for_restore,
            } => {
                return output(
                    self.json,
                    engine::disk::backup::verify(&directory, for_restore)?,
                    false,
                )
            }
            Action::BuildInfo => {
                return output(
                    self.json,
                    json!({
              "package":env!("CARGO_PKG_NAME"),"version":env!("CARGO_PKG_VERSION"),
              "os":env::consts::OS,"architecture":env::consts::ARCH,
              "protocol":VERSION, "viewer":env!("NINOID_BUILT_VIEWER"), "experimental":cfg!(feature="p7-lab"),
              "debug":cfg!(debug_assertions),"operations":contract::count(),
              "schemaSha256":digest(contract::encoded())}),
                    false,
                )
            }
            Action::Preflight { runtime } => {
                let result = engine::preflight(&runtime).await.unwrap_or_else(|e| {
                    eprintln!("Docker preflight failed: {e}");
                    json!({"error":"engine_unavailable","selected":runtime})
                });
                return output(self.json, result, false);
            }
            Action::Schema { operation } => {
                if let Some(op) = operation {
                    return output(self.json, contract::operation(&op)?, false);
                }
                println!("{}", contract::encoded());
                return Ok(());
            }
            Action::Service(role) => {
                env::set_current_dir(home)?;
                if Path::new("restore.pending").exists() {
                    ensure!(
                        matches!(&role, Service::Homes { .. } | Service::Migrate),
                        "restore_incomplete"
                    );
                }
                return match role {
                    Service::Homes {
                        directory,
                        restore_image,
                    } => engine::disk::backup::run(&directory, restore_image).await,
                    Service::ConfigureNode {
                        name,
                        disk_tenant,
                        disk_pool,
                        image,
                        runtimes,
                        cpu,
                        mem,
                        slots,
                    } => {
                        let mut config = json!({"disk_tenant":disk_tenant,"instance":read("instance")?,"name":name,"image":image,"driver":"native","runtimes":runtimes,"cpu":cpu,"mem":mem,"slots":slots});
                        if let Some(root) = disk_pool {
                            config["disk_pool"] = json!(engine::disk::pool::Pool::load(&root)?);
                        }
                        let n =
                            engine::Node::validate(serde_json::from_value(config.clone())?).await?;
                        let capabilities = n.probe().await?;
                        config["features"] = json!(engine::shared_features(&capabilities)?);
                        write_new(Path::new("node.json"), &serde_json::to_vec_pretty(&config)?)?;
                        println!("{}", json!({"configured":true,"capabilities":capabilities}));
                        Ok(())
                    }
                    Service::ReplaceImage { from, image } => {
                        println!("{}", engine::replace_image(from, image).await?);
                        Ok(())
                    }
                    Service::Controller => control::controller().await,
                    Service::Scheduler => store::scheduler().await,
                    Service::Node => node::run().await,
                    Service::Sources { file, apply_if } => output(
                        self.json,
                        engine::sources::policy(file.as_deref(), apply_if.as_deref())?,
                        false,
                    ),
                    Service::DatabaseCheck => {
                        output(self.json, store::database_probe().await?, false)
                    }
                    Service::Migrate => store::migrate().await,
                    Service::Serve { standby } => supervisor::run(standby).await,
                };
            }
            #[cfg(feature = "p7-lab")]
            Action::Bench { scenario } => {
                env::set_current_dir(home)?;
                return harness::run(&scenario).await;
            }
            Action::AgentConfig {
                reports,
                actor,
                project,
                bot,
            } => {
                let identity = studio_key(&actor, &project, &bot)?;
                let manifest =
                    agent_mcp::configuration(&home, &self.profile, &actor, &identity, reports)
                        .await?;
                return output(true, manifest, false);
            }
            Action::AgentStdio {
                identity,
                pin,
                context,
            } => {
                return agent_mcp::serve(&home, &self.profile, &identity, &pin, &context).await;
            }
            Action::StudioLink {
                directory,
                actor,
                project,
                bot,
                provision_unpriced,
                provision_currency,
                provision_max_monthly_micros,
            } => {
                use std::os::unix::fs::{DirBuilderExt, MetadataExt};
                let key = studio_key(&actor, &project, &bot)?;
                let directory = env::current_dir()?.join(directory);
                let home = home.canonicalize()?;
                let info = fs::metadata(&home)?;
                ensure!(
                    info.is_dir() && info.permissions().mode() & 0o077 == 0,
                    "use a private client profile directory (chmod 700)"
                );
                env::set_current_dir(&home)?;
                let token = local_profile(&self.profile)?;
                let identity = control::client_request(&token, json!({"op":"whoami"})).await?;
                ensure!(
                    identity["role"] == "project",
                    "use a project or delegated profile"
                );
                let addr: std::net::SocketAddr = read("address")?.parse()?;
                ensure!(
                    addr.ip() == std::net::Ipv4Addr::LOCALHOST && addr.port() != 0,
                    "Studio requires a pinned loopback connection"
                );
                if !directory.exists() {
                    fs::DirBuilder::new().mode(0o700).create(&directory)?;
                }
                let meta = fs::symlink_metadata(&directory)?;
                ensure!(
                    meta.is_dir()
                        && meta.uid() == info.uid()
                        && meta.permissions().mode() & 0o077 == 0,
                    "link directory must be private and owned by the same user"
                );
                let mut link = json!({"version":1,"actor":actor,"project":project,"bot":bot,
                    "home":home,"profile":self.profile,"tenant":identity["tenant"],
                    "computeProject":identity["project"],"access":identity["access"],
                    "certificate":digest(fs::read("cert.der")?),
                    "credential":digest(token.as_bytes())});
                if provision_unpriced || provision_currency.is_some() {
                    ensure!(
                        identity["access"].is_null() && identity["tools"].is_null(),
                        "provisioning requires an owner profile"
                    );
                    let policy = if provision_unpriced {
                        json!({"unpriced":true})
                    } else {
                        let currency = provision_currency.context("provisioning currency")?;
                        let limit = provision_max_monthly_micros.context("monthly ceiling")?;
                        ensure!(
                            currency.len() == 3
                                && currency.bytes().all(|b| b.is_ascii_uppercase())
                                && limit <= 9007199254740991,
                            "expected a three letter currency and a safe monthly ceiling"
                        );
                        json!({"currency":currency,"maxMonthlyMicros":limit})
                    };
                    link["provision"] = policy;
                }
                write_new(
                    &directory.join(format!("{key}.json")),
                    &serde_json::to_vec(&link)?,
                )?;
                return output(
                    self.json,
                    json!({"linked":true,"id":key,"project":identity["project"],
                      "access":identity["access"],"expires":identity["expires"]}),
                    false,
                );
            }
            Action::Ssh { computer } => {
                ensure!(!self.json, "ssh requires an interactive TTY");
                env::set_current_dir(&home)?;
                return ssh::run(&local_profile(&self.profile)?, &computer).await;
            }
            Action::Terminal { computer } => {
                ensure!(!self.json, "terminal requires an interactive TTY");
                env::set_current_dir(&home)?;
                return terminal::run(&local_profile(&self.profile)?, &computer).await;
            }
            Action::Hosting(cmd) => {
                let reply = hosting_cli::execute(cmd, &home, &self.profile).await?;
                return output(self.json, reply, true);
            }
            Action::Assets(cmd) => {
                let reply = assets::execute(cmd, &home, &self.profile).await?;
                return output(self.json, reply, false);
            }
            Action::Profiles => {
                let mut items = vec![];
                for entry in fs::read_dir(home)? {
                    let entry = entry?;
                    let path = entry.path();
                    let Some(name) = path.file_stem().and_then(|x| x.to_str()) else {
                        continue;
                    };
                    if path.extension().is_some_and(|ext| ext == "token") && identifier(name) {
                        let meta = path.symlink_metadata()?;
                        items.push(json!({"name":name,"private":meta.is_file() && meta.permissions().mode()&0o077==0,"selected":self.profile==name}));
                    }
                }
                items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
                println!("{}", json!({"items":items}));
                return Ok(());
            }
            Action::Rpc => rpc_command(serde_json::from_slice(&bytes("-", 200000)?)?)?,
            Action::Metrics => {
                expose_metrics = !self.json;
                json!({"op":"cluster.status"})
            }
            Action::Doctor => {
                diagnostic = true;
                json!({"op":"whoami"})
            }
            Action::Whoami => json!({"op":"whoami"}),
            Action::Policy(Policy::Export) => json!({"op":"policy.export"}),
            Action::Policy(Policy::Plan { file }) => {
                json!({"op":"policy.plan","policy":serde_json::from_slice::<Value>(&bytes(&file,200000)?)?})
            }
            Action::Policy(Policy::Apply { file, confirm }) => {
                json!({"op":"policy.apply","policy":serde_json::from_slice::<Value>(&bytes(&file,200000)?)?,"confirm":confirm})
            }
            Action::Usage {
                kind,
                tenant,
                project,
                hourly_price,
            } => {
                json!({"op":"usage","kind":kind,"tenant":tenant,"project":project,"hourlyPrice":hourly_price})
            }
            Action::Access(cmd) => match cmd {
                Access::List { computer } => json!({"op":"access.list","computer":computer}),
                Access::Issue {
                    computer,
                    name,
                    tools,
                    ttl,
                    save,
                } => {
                    ensure!(
                        save != "node" && tools.iter().all(|t| valid_tool(t)),
                        "invalid profile or tool"
                    );
                    provision = Some((save, false));
                    json!({"op":"access.issue","computer":computer,"access":name,"tools":tools,"ttl":ttl})
                }
                Access::Revoke { computer, name } => {
                    json!({"op":"access.revoke","computer":computer,"access":name})
                }
            },
            Action::Events { after, audit } => {
                json!({"op":if audit{"audit"}else{"events"},"after":after})
            }
            Action::Cluster(cmd) => match cmd {
                Cluster::Status => json!({"op":"cluster.status"}),
                Cluster::Offer {
                    region,
                    version,
                    clear,
                    currency,
                    vcpu,
                    memory_gib,
                    storage_gib,
                } => {
                    let rates=match (clear,currency,vcpu,memory_gib,storage_gib) {
                        (true,None,None,None,None)=>Value::Null,
                        (false,Some(c),Some(v),Some(m),Some(s))=>json!({"currency":c,"vcpu":v,"memoryGib":m,"storageGib":s}),
                        _=>anyhow::bail!("supply --clear or all four of --currency, --vcpu, --memory-gib and --storage-gib"),
                    };
                    json!({"op":"cluster.offer","region":region,"version":version,"rates":rates})
                }
                Cluster::Pause => json!({"op":"cluster.configure","paused":true}),
                Cluster::Resume => json!({"op":"cluster.configure","paused":false}),
                Cluster::Limit { count } => json!({"op":"cluster.configure","limit":count}),
            },
            Action::Tenant(cmd) => match cmd {
                Tenant::List => json!({"op":"tenant.list"}),
                Tenant::Put {
                    name,
                    pool,
                    weight,
                    machines,
                    active,
                    pending,
                    reserved_pending,
                    cpu,
                    mem,
                    monthly_limit,
                    allow_runc,
                } => {
                    json!({"op":"tenant.put","tenant":name,"pool":pool,"weight":weight,"machines":machines,"active":active,"pending":pending,"reservedPending":reserved_pending,"cpu":cpu,"mem":mem,"monthlyLimit":monthly_limit,"allowRunc":allow_runc})
                }
                Tenant::Enable { name } => json!({"op":"tenant.enable","tenant":name}),
                Tenant::Disable { name } => json!({"op":"tenant.disable","tenant":name}),
            },
            Action::Project(cmd) => match cmd {
                Project::Configure {
                    tenant,
                    project,
                    machines,
                    active,
                    pending,
                    cpu,
                    mem,
                    monthly_limit,
                } => {
                    json!({"op":"project.configure","tenant":tenant,"project":project,"machines":machines,
                    "active":active,"pending":pending,"cpu":cpu,"mem":mem,"monthlyLimit":monthly_limit})
                }
                Project::List { tenant } => json!({"op":"project.list","tenant":tenant}),
                Project::Issue {
                    tenant,
                    project,
                    save,
                    ttl,
                    rotate,
                } => {
                    ensure!(save != "node", "reserved profile");
                    provision = Some((save, rotate));
                    json!({"op":"project.issue","tenant":tenant,"project":project,"ttl":ttl})
                }
                Project::Revoke { tenant, project } => {
                    json!({"op":"project.revoke","tenant":tenant,"project":project})
                }
            },
            Action::Nodes(cmd) => match cmd {
                Nodes::List => json!({"op":"node.list"}),
                Nodes::Drain { name } => json!({"op":"node.drain","node":name}),
                Nodes::Resume { name } => json!({"op":"node.resume","node":name}),
                Nodes::Disable { name } => json!({"op":"node.disable","node":name}),
                Nodes::Slots { name, count } => {
                    json!({"op":"node.slots","node":name,"slots":count})
                }
                Nodes::Put {
                    name,
                    pool,
                    tenant,
                    shared_preview,
                    runtimes,
                    cpu,
                    mem,
                    slots,
                    save,
                    rotate,
                } => {
                    provision = Some((save, rotate));
                    json!({"op":"node.put","sharedPreview":shared_preview,"node":name,"pool":pool,"tenant":tenant,"runtimes":runtimes,"cpu":cpu,"mem":mem,"slots":slots})
                }
            },
            Action::Fleet(cmd) => match cmd {
                Fleet::List {
                    kind,
                    node,
                    tenant,
                    project,
                    after,
                } => {
                    json!({"op":"fleet.list","kind":kind,"node":node,"tenant":tenant,"project":project,"after":after})
                }
                Fleet::Move {
                    id,
                    node,
                    to,
                    generation,
                    confirm,
                } => {
                    json!({"op":"fleet.move","node":node,"destination":to,"id":id,"generation":generation,"confirm":confirm})
                }
                Fleet::Replan {
                    id,
                    node,
                    to,
                    generation,
                    confirm,
                } => {
                    json!({"op":"fleet.replan","node":node,"destination":to,"id":id,"generation":generation,"confirm":confirm})
                }
                Fleet::Sleep {
                    id,
                    node,
                    generation,
                    confirm,
                } => {
                    json!({"op":"fleet.sleep","node":node,"id":id,"generation":generation,"confirm":confirm})
                }
            },
            Action::Computer(cmd) => match cmd {
                Computer::Picker { context, tool } => {
                    json!({"op":"computer.picker","context":context,"tool":tool})
                }
                Computer::Select(spec) => spec.request("computer.select")?,
                Computer::Bind(spec) => spec.request("computer.bind")?,
                Computer::Bindings { after } => json!({"op":"computer.bindings","after":after}),
                Computer::Unbind { context, id } => {
                    json!({"op":"computer.unbind","context":context,"id":id})
                }
                Computer::Plan { context, purpose } => {
                    json!({"op":"computer.plan","context":context,"purpose":purpose})
                }
                Computer::Approve {
                    context,
                    proposal,
                    confirm,
                    max_monthly_micros,
                    currency,
                    accept_unpriced,
                } => {
                    let mut q = json!({"op":"computer.approve","context":context,"proposal":proposal,"confirm":confirm});
                    if let Some(price) = max_monthly_micros {
                        q["maxMonthlyMicros"] = json!(price);
                        q["currency"] = json!(currency);
                    }
                    if accept_unpriced {
                        q["acceptUnpriced"] = json!(true);
                    }
                    ensure!(provision::valid_approval(&q), "invalid approval");
                    q
                }
                Computer::Options => json!({"op":"computer.options"}),
                Computer::List { after } => json!({"op":"computer.list","after":after}),
                Computer::Get { name } => json!({"op":"computer.get","computer":name}),
                Computer::Quote(spec) => spec.request("computer.quote"),
                Computer::Create { name, spec, wait } => {
                    target = wait.then_some("ready");
                    let mut request = spec.request("computer.create");
                    request["computer"] = json!(name);
                    request
                }
                Computer::Resize {
                    name,
                    version,
                    cpu,
                    mem,
                    storage_mib,
                    offer_version,
                } => json!({"op":"computer.resize","computer":name,"cpu":cpu,"mem":mem,
                        "storageMiB":storage_mib,"version":version,"offerVersion":offer_version}),
                Computer::Restart {
                    name,
                    generation,
                    wait,
                } => {
                    target = wait.then_some("ready");
                    json!({"op":"computer.restart","computer":name,"generation":generation})
                }
                Computer::Start { name, wait } => {
                    target = wait.then_some("ready");
                    json!({"op":"computer.start","computer":name})
                }
                Computer::Stop { name, wait } => {
                    target = wait.then_some("stopped");
                    json!({"op":"computer.stop","computer":name})
                }
                Computer::Sleep { name, wait } => {
                    target = wait.then_some("sleeping");
                    json!({"op":"computer.sleep","computer":name})
                }
                Computer::Autosave {
                    name,
                    every,
                    version,
                } => {
                    ensure!(
                        matches!(every, 0 | 30 | 60 | 300 | 900) && version > 0,
                        "invalid autosave interval or version"
                    );
                    json!({"op":"computer.autosave","computer":name,"everySeconds":every,"version":version})
                }
                Computer::Hold { name } => json!({"op":"computer.hold","computer":name}),
                Computer::Save { name, wait } => {
                    target = wait.then_some("saved");
                    json!({"op":"session.save","computer":name})
                }
                Computer::Discard {
                    name,
                    confirm,
                    id,
                    generation,
                    workspace_seq,
                } => {
                    let mut q = json!({"op":"session.discard","computer":name,"confirm":confirm});
                    if let Some(id) = id {
                        q["ifMatch"] =
                            json!({"id":id,"generation":generation,"workspace_seq":workspace_seq});
                    }
                    q
                }
                Computer::Release { name, wait } => {
                    target = wait.then_some("released");
                    json!({"op":"computer.release","computer":name})
                }
                Computer::Delete {
                    name,
                    confirm,
                    wait,
                } => {
                    target = wait.then_some("deleted");
                    json!({"op":"computer.delete","computer":name,"confirm":confirm})
                }
            },
            Action::Task(cmd) => match cmd {
                Task::List { computer, after } => {
                    json!({"op":"task.list","computer":computer,"after":after})
                }
                Task::Get { id } => json!({"op":"task.get","id":id}),
                Task::Wait { id } => {
                    target = Some("job");
                    json!({"op":"task.get","id":id})
                }
                Task::Cancel { id } => json!({"op":"task.cancel","id":id}),
                Task::Dispatch {
                    target_spec,
                    key,
                    wait_ms,
                    observe_ms,
                    retries,
                    detach,
                } => {
                    let mut req = target_spec.request("task.dispatch")?;
                    req["key"] = json!(key);
                    req["waitMs"] = json!(wait_ms);
                    if observe_ms > 0 {
                        req["observeMs"] = json!(observe_ms);
                    }
                    max_retries = retries;
                    target = (!detach).then_some("job");
                    req
                }
                Task::Run {
                    computer,
                    tool,
                    key,
                    input,
                    wait_ms,
                    retries,
                    detach,
                } => {
                    let input: Value = if let Some(path) = input {
                        serde_json::from_slice(&bytes(&path, 150000)?)?
                    } else {
                        json!({})
                    };
                    max_retries = retries;
                    target = (!detach).then_some("job");
                    json!({"op":"task.submit","computer":computer,"key":key,"tool":tool,"input":input,"waitMs":wait_ms})
                }
            },
            Action::Files(cmd) => {
                target = Some("job");
                match cmd {
                    Files::List { computer } => {
                        json!({"op":"task.submit","computer":computer,"key":random_token(),"tool":"file.list"})
                    }
                    Files::Put {
                        computer,
                        name,
                        source,
                        key,
                    } => {
                        json!({"op":"task.submit","computer":computer,"key":key,"tool":"file.put","input":{"name":name,"data":B64.encode(bytes(&source,MAX_FILE)?)}})
                    }
                    Files::Get {
                        computer,
                        name,
                        destination: dst,
                    } => {
                        destination = Some(env::current_dir()?.join(dst));
                        json!({"op":"task.submit","computer":computer,"key":random_token(),"tool":"file.get","input":{"name":name}})
                    }
                    Files::Remove {
                        computer,
                        name,
                        key,
                    } => {
                        json!({"op":"task.submit","computer":computer,"key":key,"tool":"file.remove","input":{"name":name}})
                    }
                }
            }
            Action::Artifacts(cmd) => match cmd {
                Artifacts::List { after, status } => {
                    json!({"op":"artifact.list","after":after,"status":status})
                }
                Artifacts::Get { id } => json!({"op":"artifact.get","id":id}),
                Artifacts::Download {
                    id,
                    destination,
                    sha256,
                } => {
                    artifact_download =
                        Some((env::current_dir()?.join(destination), id, sha256.clone()));
                    json!({"op":"artifact.read","id":id,"sha256":sha256})
                }
                Artifacts::Approve { id, sha256 } => {
                    json!({"op":"artifact.approve","id":id,"sha256":sha256})
                }
                Artifacts::Reject { id, sha256 } => {
                    json!({"op":"artifact.reject","id":id,"sha256":sha256})
                }
                Artifacts::Remove {
                    id,
                    sha256,
                    confirm,
                } => json!({"op":"artifact.remove","id":id,"sha256":sha256,"confirm":confirm}),
            },
            Action::Snapshot(cmd) => match cmd {
                Snapshot::List { computer } => json!({"op":"snapshot.list","computer":computer}),
                Snapshot::Create { computer, name } => {
                    json!({"op":"snapshot.create","computer":computer,"snapshot":name})
                }
                Snapshot::Restore {
                    computer,
                    name,
                    confirm,
                } => {
                    json!({"op":"snapshot.restore","computer":computer,"snapshot":name,"confirm":confirm})
                }
                Snapshot::Delete {
                    computer,
                    name,
                    confirm,
                } => {
                    json!({"op":"snapshot.delete","computer":computer,"snapshot":name,"confirm":confirm})
                }
            },
        };
        env::set_current_dir(&home)
            .with_context(|| format!("open cluster home {}", home.display()))?;
        let auth = local_profile(&self.profile)?;
        let mut pending = None;
        if let Some((save, rotate)) = provision {
            ensure!(
                identifier(&save) && save != "admin",
                "reserved profile name"
            );
            let path = PathBuf::from(format!("{save}.token"));
            ensure!(
                rotate || !path.exists(),
                "profile exists; rotation requires --rotate"
            );
            let cred = random_token();
            request["digest"] = json!(digest(&cred));
            request["rotate"] = json!(rotate);
            let next = path.with_extension("pending");
            write_new(&next, cred.as_bytes())?;
            pending = Some((next, path, save));
        }
        let mut attempt = 0;
        let mut reply = loop {
            let r = control::client_request(&auth, request.clone())
                .await
                .with_context(|| {
                    if let Some((tmp, _, _)) = &pending {
                        format!(
                        "No definitive response. Preserve {} and verify the grant before rotating",
                        tmp.display()
                    )
                    } else {
                        "Request did not receive a definitive response".to_string()
                    }
                })?;
            if attempt >= max_retries {
                break r;
            }
            let Some(ms) = retry_delay(&r, attempt) else {
                break r;
            };
            sleep(Duration::from_millis(ms)).await;
            attempt += 1;
        };
        if let Some((next, path, save)) = pending {
            if reply["ok"] == true {
                fs::rename(next, path)?;
                reply["profile"] = json!(save)
            } else {
                fs::remove_file(next)?
            }
        }
        if expose_metrics && reply.get("error").is_none() {
            print!("{}", metrics::exposition(&reply)?);
            return Ok(());
        }
        if diagnostic && reply.get("error").is_none() {
            let mut report = json!({"tls":true,"address":read("address")?,"identity":reply});
            if report["identity"]["role"] == "admin" {
                report["cluster"] =
                    control::client_request(&auth, json!({"op":"cluster.status"})).await?;
                report["nodes"] = control::client_request(&auth, json!({"op":"node.list"})).await?
                    ["items"]
                    .clone();
                let cluster = &report["cluster"];
                if cluster["schedulerOnline"] != true
                    || cluster["nodes"].as_u64().unwrap_or(0) == 0
                    || (cluster["pressure"]["dedicatedNodeChannel"] == true
                        && cluster["pressure"]["nodeConnections"].as_u64().unwrap_or(0) == 0)
                {
                    report["error"] = json!("unhealthy")
                }
            }
            reply = report;
        }
        if let Some(wait) = target {
            reply = poll(&auth, reply, wait).await?
        }
        if let Some((path, id, sha)) = artifact_download.filter(|_| reply.get("error").is_none()) {
            let data = B64.decode(reply["data"].as_str().context("missing artifact")?)?;
            ensure!(
                reply["id"] == id
                    && reply["bytes"] == data.len()
                    && data.len() <= MAX_FILE
                    && digest(&data) == sha
                    && reply["sha256"] == sha,
                "artifact checksum mismatch"
            );
            write_new(&path, &data)?;
            reply.as_object_mut().unwrap().remove("data");
        }
        if let Some(output) = destination.filter(|_| reply["state"] == "succeeded") {
            let result = &mut reply["result"];
            let data = B64.decode(result["data"].as_str().context("missing file")?)?;
            ensure!(digest(&data) == result["sha256"], "file checksum mismatch");
            write_new(&output, &data)?;
            result.as_object_mut().unwrap().remove("data");
        }
        output(self.json, reply, target.is_some())
    }
}
fn output(json: bool, reply: Value, waited: bool) -> Result<()> {
    if json {
        println!("{reply}")
    } else {
        println!("{}", serde_json::to_string_pretty(&reply)?)
    }
    if reply.get("error").is_some()
        || waited
            && matches!(
                reply["state"].as_str(),
                Some("failed" | "cancelled" | "expired" | "unknown")
            )
    {
        std::process::exit(2)
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;
    #[test]
    fn valid_cli() {
        Cli::command().debug_assert();
    }
    #[test]
    fn blocks_inline_tokens() {
        assert!(rpc_command(json!({"op":"whoami","token":"key"})).is_err());
    }
    #[test]
    fn studio_identity_is_scoped() {
        assert_ne!(
            studio_key("abc", "dev", "bot").unwrap(),
            studio_key("abc", "dev", "bot2").unwrap()
        );
        assert!(studio_key("abc/def", "dev", "bot").is_err());
        assert!(studio_key("abc", "dev", "").is_err());
    }
}

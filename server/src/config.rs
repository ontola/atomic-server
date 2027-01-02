//! Parse CLI options, setup on boot, read .env values

use crate::errors::AtomicServerResult;
use clap::Parser;
use dotenv::dotenv;
use std::net::IpAddr;
use std::num::NonZeroUsize;
use std::path::PathBuf;

fn parse_http_workers(value: &str) -> Result<NonZeroUsize, String> {
    let workers = value
        .parse::<usize>()
        .map_err(|_| "HTTP workers must be an integer from 1 to 128".to_owned())?;
    if !(1..=128).contains(&workers) {
        return Err("HTTP workers must be an integer from 1 to 128".to_owned());
    }
    Ok(NonZeroUsize::new(workers).expect("range excludes zero"))
}

/// Store and share Atomic Data! Visit https://atomicdata.dev for more info. Pass no subcommands to launch the server. The `.env` of your current directory will be read.
#[derive(Clone, Parser, Debug)]
#[clap(about, author, version)]
pub struct Opts {
    /// The subcommand being run
    #[clap(subcommand)]
    pub command: Option<Command>,

    /// HTTP worker threads (1-128). Unset uses available CPUs, capped at 8.
    /// The process file-descriptor budget can reduce either value.
    #[clap(long, env = "ATOMIC_HTTP_WORKERS", value_parser = parse_http_workers)]
    pub http_workers: Option<NonZeroUsize>,

    /// Recreates the `/setup` Invite for creating a new Root User. Also re-runs various populate commands, and re-builds the index
    #[clap(long, env = "ATOMIC_INITIALIZE")]
    pub initialize: bool,

    /// Forces a re-import of the built-in ontologies and default server resources, ignoring the defaults fingerprint. Adds missing defaults and sets the schema of existing ones (requires, recommends, datatype, ...) to this build's; other values are kept. Normally unnecessary: the store re-seeds itself on open whenever the built-in defaults changed.
    #[clap(long, env = "ATOMIC_REPOPULATE_DEFAULTS")]
    pub repopulate_defaults: bool,

    /// Re-builds the indexes. Parses all the resources.
    /// Do this when updating requires it, or if you have issues with Collections / Queries / Search.
    #[clap(value_enum, long, env = "ATOMIC_REBUILD_INDEX")]
    pub rebuild_indexes: Option<RebuildIndexMode>,

    /// Use staging environments for services like LetsEncrypt
    #[clap(long, env = "ATOMIC_DEVELOPMENT")]
    pub development: bool,

    /// Which signed commit envelopes this node keeps per resource: `latest`
    /// (the envelope that produced the current state; the default) or `all`
    /// (every envelope, so History shows a verified signer per change).
    #[clap(long, default_value = "latest", env = "ATOMIC_ENVELOPE_RETENTION")]
    pub envelope_retention: String,

    /// How often the server deletes file blobs that no resource references any
    /// more (for example after a File was destroyed). A duration such as `24h`,
    /// `90m` or `7d`; a bare number is seconds. `0` or `off` disables the
    /// background sweep; `atomic-server gc-blobs` still works by hand.
    /// Only current state counts as a reference, not history: the bytes of a
    /// destroyed File are removed after `--blob-gc-grace`, and undoing the
    /// destroy later restores the File resource but not its bytes. On S3 the
    /// sweep only runs with `--blob-gc-s3-exclusive`.
    #[clap(long, default_value = "24h", env = "ATOMIC_BLOB_GC_INTERVAL")]
    pub blob_gc_interval: String,

    /// A blob written more recently than this is never garbage collected, so an
    /// upload whose File resource has not been committed yet survives. Same
    /// format as `--blob-gc-interval`; `0` removes the protection.
    #[clap(long, default_value = "72h", env = "ATOMIC_BLOB_GC_GRACE")]
    pub blob_gc_grace: String,

    /// Allow blob garbage collection to delete from S3-compatible storage. Set
    /// this to `true` only when the bucket and prefix belong to this node alone:
    /// the sweep only knows this node's database, so a second node sharing the
    /// bucket and prefix would have its files deleted. Without it the
    /// background sweep stays off (a warning is logged once) and
    /// `atomic-server gc-blobs` only accepts `--dry-run`. The local blob store
    /// is not affected.
    #[clap(
        long,
        default_value_t = false,
        action = clap::ArgAction::Set,
        env = "ATOMIC_BLOB_GC_S3_EXCLUSIVE"
    )]
    pub blob_gc_s3_exclusive: bool,

    /// Compact the store file at startup when it is at least
    /// `--auto-compact-min-mb` and at least `--auto-compact-min-reclaimable-percent`
    /// of it is dead space (pages freed by overwrites and deletes that redb
    /// never returns to the filesystem). The server listens only when the
    /// compaction is done: expect seconds per GB. `false` skips the check;
    /// `atomic-server compact` does the same by hand while the server is stopped.
    #[clap(
        long,
        default_value_t = true,
        action = clap::ArgAction::Set,
        env = "ATOMIC_AUTO_COMPACT"
    )]
    pub auto_compact: bool,

    /// Store files smaller than this many MiB are never compacted at
    /// startup: they open fast whatever their layout.
    #[clap(long, default_value_t = 256, env = "ATOMIC_AUTO_COMPACT_MIN_MB")]
    pub auto_compact_min_mb: u64,

    /// Startup compaction runs only when at least this percentage of the
    /// store file is reclaimable (0-100).
    #[clap(
        long,
        default_value_t = 30,
        env = "ATOMIC_AUTO_COMPACT_MIN_RECLAIMABLE_PERCENT"
    )]
    pub auto_compact_min_reclaimable_percent: u8,

    /// How many write requests per minute one signed agent may make (commits
    /// over HTTP or WebSocket, uploads, blob puts, peer sync pushes, resource
    /// posts) before the server answers `429 Too Many Requests`. The budget
    /// refills continuously, so a burst up to this size is fine. `0` disables
    /// the limit.
    #[clap(long, default_value = "6000", env = "ATOMIC_WRITE_RATE_LIMIT")]
    pub write_rate_limit: u32,

    /// The same budget for write requests that carry no signed agent, keyed by
    /// the connecting peer address. `0` disables the limit.
    #[clap(long, default_value = "60", env = "ATOMIC_ANONYMOUS_WRITE_RATE_LIMIT")]
    pub anonymous_write_rate_limit: u32,

    /// How many commits may be in flight (being applied or queued for the
    /// single redb writer) before the node starts telling clients to commit
    /// less often. Up to this many the `pace_ms` hint is 0. Clients that
    /// advertise `commit-pace` (WebSocket) or read `X-Atomic-Pace-Ms` (HTTP)
    /// then stretch their commit interval, so each commit carries more edits.
    /// The hint rises linearly to 10 s at `--commit-hard-limit`. See
    /// `docs/src/websockets.md`.
    #[clap(long, default_value_t = crate::write_load::DEFAULT_SOFT_LIMIT, env = "ATOMIC_COMMIT_SOFT_LIMIT")]
    pub commit_soft_limit: u32,

    /// How many commits may be in flight before new ones are refused up front
    /// with `BUSY` (WebSocket error code 12) or `503` with `Retry-After`
    /// (HTTP). Nothing is lost: the client keeps the edit and retries after the
    /// jittered delay. `0` disables both the pace hint and the refusal.
    #[clap(long, default_value_t = crate::write_load::DEFAULT_HARD_LIMIT, env = "ATOMIC_COMMIT_HARD_LIMIT")]
    pub commit_hard_limit: u32,

    /// The origin domain where the app is hosted, without the port and schema values.
    #[clap(long, default_value = "localhost", env = "ATOMIC_DOMAIN")]
    pub domain: String,

    /// Dedicated website base origin, e.g. https://sites.example.net. Each project uses a subdomain.
    /// Must be separate from Atomic editor and API domains. Omit to disable publishing.
    #[clap(long, env = "ATOMIC_WEBSITE_ORIGIN")]
    pub website_origin: Option<String>,

    /// Where people approve MCP clients (the data-browser), when that is not this server.
    /// A managed node whose app lives elsewhere sets it. Defaults to this server's own origin.
    #[clap(long, env = "ATOMIC_APP_URL")]
    pub app_url: Option<String>,

    // 9.883 is decimal for the `⚛` character.
    /// The port where the HTTP app is available. Set to 80 if you want this to be available on the network.
    #[clap(short, long, default_value = "9883", env = "ATOMIC_PORT")]
    pub port: u32,

    /// The port where the HTTPS app is available. Set to 443 if you want this to be available on the network.
    #[clap(
        long,
        default_value = "9884",
        env = "ATOMIC_PORT_HTTPS",
        requires = "https"
    )]
    pub port_https: u32,

    /// The IP address of the server. Set to :: if you want this to be available to other devices on your network.
    #[clap(long, default_value = "::", env = "ATOMIC_IP")]
    pub ip: IpAddr,

    /// The public URL of this server, scheme included, e.g. `https://atomic.example.com`.
    /// Set this when a reverse proxy or tunnel terminates TLS (or changes the
    /// port) in front of atomic-server: `--https` only means that atomic-server
    /// terminates TLS itself, so without this the server advertises itself as
    /// `http://` and browsers block the resulting requests as mixed content.
    /// If you leave this out, it is generated from `domain`, `port` and `https`.
    #[clap(long, env = "ATOMIC_SERVER_URL")]
    pub server_url: Option<String>,

    /// The integration proxy this server calls for plugins that work in the
    /// background (a sync that runs with nobody's tab open). An origin, such
    /// as `https://integrations.example.com`. Background requests go there
    /// and nowhere else, whatever a plugin or a person names; turning
    /// background work on is refused when the app uses another proxy. Empty
    /// turns background proxy access off. The default is the proxy the web
    /// app uses by default; this server sends it nothing until a person
    /// turns background work on for a plugin that uses it.
    #[clap(
        long,
        env = "ATOMIC_INTEGRATION_PROXY",
        default_value = "https://integrations.atomic.place"
    )]
    pub integration_proxy: String,

    /// How many background runs of plugins work at the same time on this
    /// server; the others wait their turn. Each may use up to
    /// `--background-memory-mb`, and holds a file it imports (at most 50 MB)
    /// while it stores it.
    #[clap(long, default_value = "1", env = "ATOMIC_BACKGROUND_SLICES")]
    pub background_slices: usize,

    /// The memory one background run of a plugin may use, in MiB. A run that
    /// needs more fails and says so; raise it for very large accounts.
    #[clap(long, default_value = "256", env = "ATOMIC_BACKGROUND_MEMORY_MB")]
    pub background_memory_mb: u32,

    /// The most memory one run of a plugin may use, in MiB, JavaScript and
    /// WebAssembly alike, whatever its installation was granted. A run that
    /// needs more fails and says so. Lower it on a server many people share.
    /// Background runs have their own option, `--background-memory-mb`.
    #[clap(long, default_value = "2000", env = "ATOMIC_PLUGIN_MEMORY_MB")]
    pub plugin_memory_mb: u32,

    /// How many runs of plugins' JavaScript work at the same time on this
    /// server, over all drives and everything that starts one; the others wait
    /// their turn. One drive gets at most all but one of them, and so do the
    /// runs people start by hand together. Two more, short ones, can check
    /// what a plugin is and prepare what it asks of an integration. So
    /// together they use at most `--plugin-memory-mb` times this number plus
    /// two. `--background-slices` limits background runs further.
    #[clap(long, default_value = "8", env = "ATOMIC_PLUGIN_RUNS_AT_ONCE")]
    pub plugin_runs_at_once: std::num::NonZeroUsize,

    /// Do not run the JavaScript of plugins on this server: no schedules,
    /// triggers, syncs or background work, and a request to run a plugin is
    /// refused. What people set up is kept, and continues when the server is
    /// started without this option. Apps and plugins in the browser still
    /// work, and so do WebAssembly plugins.
    #[clap(long, env = "ATOMIC_DISABLE_PLUGIN_RUNS")]
    pub disable_plugin_runs: bool,

    /// EXPERIMENTAL: accept and serve the key logs of Agents, with which someone
    /// can replace the key of their Agent and keep its address. The format can
    /// still change. A log that this server already holds also counts without
    /// this option.
    #[clap(long, env = "ATOMIC_ACCEPT_AGENT_LOGS")]
    pub accept_agent_logs: bool,

    /// Use HTTPS instead of HTTP.
    /// Will get certificates from LetsEncrypt fully automated.
    #[clap(long, env = "ATOMIC_HTTPS")]
    pub https: bool,

    /// Initializes DNS-01 challenge for LetsEncrypt. Use this if you want to use subdomains.
    #[clap(long, env = "ATOMIC_HTTPS_DNS", requires = "https")]
    pub https_dns: bool,

    /// The contact mail address for Let's Encrypt HTTPS setup
    #[clap(long, env = "ATOMIC_EMAIL")]
    pub email: Option<String>,

    /// How often (seconds) the notifier looks for things to tell people
    /// (`atomic_lib::notify`). 0 turns it off.
    #[clap(long, default_value = "30", env = "ATOMIC_NOTIFY_INTERVAL")]
    pub notify_interval: u64,

    /// A URL that receives each notification to be mailed, as a JSON POST, when
    /// no embedder sends mail itself. Without it, nothing is mailed.
    #[clap(long, env = "ATOMIC_NOTIFY_WEBHOOK")]
    pub notify_webhook: Option<String>,

    /// Exact origin of a private push service that devices may register.
    #[clap(long, env = "ATOMIC_NOTIFY_PRIVATE_PUSH_ORIGIN")]
    pub notify_private_push_origin: Option<url::Url>,

    /// Put titles and text in push messages. Off by default, because the push
    /// service between this server and the device (for example a public ntfy)
    /// would read them; turn it on when you run that service yourself.
    #[clap(long, env = "ATOMIC_NOTIFY_PUSH_CONTENT")]
    pub notify_push_content: bool,

    /// Link template for notifications outside the app (mail), with
    /// `{subject}` for what to open, e.g. `https://example.org/app/show?subject={subject}`.
    #[clap(long, env = "ATOMIC_NOTIFY_LINK")]
    pub notify_link: Option<String>,

    /// A Firebase service account JSON file. Turns on `POST /push/fcm/{token}`,
    /// which forwards push messages to Firebase Cloud Messaging, so apps that
    /// get pushes through FCM can register a plain URL as their push endpoint.
    /// Only the server of the app's publisher needs this.
    #[clap(long, env = "ATOMIC_PUSH_FCM_CREDENTIALS")]
    pub push_fcm_credentials: Option<std::path::PathBuf>,

    /// Custom JS script to include in the body of the HTML template
    #[clap(long, default_value = "", env = "ATOMIC_SCRIPT")]
    pub script: String,

    /// Path for atomic data config directory. Defaults to "~/.config/atomic/""
    #[clap(long, env = "ATOMIC_CONFIG_DIR")]
    pub config_dir: Option<PathBuf>,

    /// Path for atomic data store folder. Contains your Store, uploaded files and more. Default value depends on your OS.
    #[clap(long, env = "ATOMIC_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// Path for the atomic data cache folder. Contains search index, temp files and more. Default value depends on your OS.
    #[clap(long, env = "ATOMIC_CACHE_DIR")]
    pub cache_dir: Option<PathBuf>,

    /// CAUTION: Skip authentication checks, making all data publicly readable. Improves performance.
    #[clap(long, env = "ATOMIC_PUBLIC_MODE")]
    pub public_mode: bool,

    /// How much logs you want. Also influences what is sent to your trace service, if you've set one (e.g. OpenTelemetry)
    #[clap(value_enum, long, default_value = "info", env = "RUST_LOG")]
    pub log_level: LogLevel,

    /// How you want to trace what's going on with the server. Useful for monitoring performance and errors in production.
    /// Combine with `log_level` to get more or less data (`trace` is the most verbose)
    #[clap(value_enum, long, env = "ATOMIC_TRACING", default_value = "stdout")]
    pub trace: Tracing,

    /// Sentry DSN for error reporting. When set, panics and `error!`-level
    /// tracing events are sent to Sentry, with HTTP request context and
    /// recent log lines as breadcrumbs. Leave unset to disable entirely.
    /// `SENTRY_ENVIRONMENT` (e.g. `staging`, `production`) and
    /// `SENTRY_RELEASE` are read from the environment as well.
    #[clap(long, env = "SENTRY_DSN")]
    pub sentry_dsn: Option<String>,

    /// Sentry DSN for the bundled data-browser front-end. Injected into the
    /// served HTML so the browser reports its own errors. Separate from
    /// `--sentry-dsn` because browser DSNs are public. Leave unset to serve
    /// a front-end that never contacts Sentry (the default).
    #[clap(long, env = "SENTRY_DSN_BROWSER")]
    pub sentry_dsn_browser: Option<String>,

    /// Introduces random delays in the server, to simulate a slow connection. Useful for testing.
    #[clap(long, env = "ATOMIC_SLOW_MODE")]
    pub slow_mode: bool,
    /// Removes all remote resources from the store.
    #[clap(long, env = "ATOMIC_CLEAR_REMOTE_CACHE")]
    pub clear_remote_cache: bool,

    /// The base domain for multi-tenant hosting.
    /// If set, the server will allow serving subdomains of this domain (e.g. *.atomicserver.eu).
    ///
    /// Note that this does two things at once: it accepts subdomain `Host`
    /// headers *and* it becomes the store's base domain, which is what
    /// `Subject::from_raw` normalizes absolute URLs against. If you only need
    /// the former — answering for names a control plane routes to you, without
    /// changing how subjects are stored — use `--served-domain-suffix`.
    #[clap(long, env = "ATOMIC_BASE_DOMAIN")]
    pub base_domain: Option<String>,

    /// An extra domain whose subdomains this server answers for, e.g.
    /// `atomicserver.eu` so that `acme.atomicserver.eu` is treated as one of
    /// this server's own names.
    ///
    /// Deliberately separate from `--base-domain`. Only the set of `Host`
    /// headers the server trusts is affected: the request origin (what signed
    /// auth proofs bind to, and what served subjects are localized to) follows
    /// the hostname the request actually arrived on, instead of falling back to
    /// the configured origin and handing a visitor links to a different
    /// hostname than the one they typed. The store's own base domain is
    /// untouched, so nothing about how subjects are normalized or migrated
    /// changes — which is what makes this safe to switch on for a node that
    /// already holds data.
    ///
    /// This is what a managed node is given for hosted vanity subdomains; the
    /// mapping from such a hostname to a Drive is separate, and lives in
    /// `Tree::DriveMapping`.
    ///
    /// Takes a comma-separated list (`atomicserver.eu,atomic.place`), for a
    /// node that answers under two domains while it moves from one to the
    /// other.
    #[clap(long, env = "ATOMIC_SERVED_DOMAIN_SUFFIX")]
    pub served_domain_suffix: Option<String>,

    /// The public origin of a gateway that serves this server's MCP endpoint
    /// and its OAuth authorization server under its own name, such as a
    /// hosting provider's one address for every customer node
    /// (`https://mcp.example.com`).
    ///
    /// The gateway forwards `/mcp`, `/oauth/*` and
    /// `/.well-known/oauth-*` here with `X-Forwarded-Host` set to its own
    /// host. Requests for that host are then answered as that origin (issuer,
    /// resource and the `server` the consent page signs for), and `/server`
    /// advertises `<origin>/mcp` so the app shows that address under "Connect
    /// an app or agent". The server's own `/mcp` keeps working. Unset by
    /// default.
    #[clap(long, env = "ATOMIC_MCP_PUBLIC_ORIGIN")]
    pub mcp_public_origin: Option<String>,

    /// Other sites that may show this server's app inside a frame, as a
    /// comma-separated list of origins (`https://portal.example.com`,
    /// `http://homeassistant.local:8123`).
    ///
    /// Unset by default: the app page then only allows frames on its own
    /// origin (`frame-ancestors 'self'`). Each origin listed here is added to
    /// that directive. An origin is a scheme, a host and an optional port,
    /// nothing else; the server refuses to start on anything it cannot read
    /// as one. `/form` pages and published websites have their own policy
    /// and are not affected.
    #[clap(long, env = "ATOMIC_FRAME_ANCESTORS")]
    pub frame_ancestors: Option<String>,

    /// Other servers whose pages this server's app may show in a frame, as a
    /// comma-separated list of origins (`https://atomic.example.org`).
    ///
    /// Unset by default: frames then come from this server's own names only.
    /// The app shows the apps and plugin views of a drive on another server
    /// in frames of its own, so those need no entry here.
    /// Same format and checks as `--frame-ancestors`.
    #[clap(long, env = "ATOMIC_FRAME_SOURCES")]
    pub frame_sources: Option<String>,

    /// Serve one Drive as this server's front page.
    ///
    /// Set this to a Drive's subject (e.g. `internal:/` for the Drive at the
    /// server root, or a `did:ad:drive:...`) and visiting `/` opens that Drive
    /// directly — for signed-out visitors too. This is what you want when the
    /// server hosts a single site or wiki that the public should just see.
    ///
    /// Unset by default. Without it, `/` sends visitors without an Agent to the
    /// sign-in / welcome flow, which is the right behaviour for a multi-tenant
    /// server where the root is not a Drive, or not one everybody may read.
    ///
    /// The value is injected into the served HTML, so the browser routes to it
    /// on the first render without an extra request. Make sure the Drive is
    /// readable by the public Agent, or signed-out visitors will get an
    /// authorization error instead of the front page.
    #[clap(long, env = "ATOMIC_HOME_DRIVE")]
    pub home_drive: Option<String>,

    /// Friendly display name exchanged with other Atomic nodes on peer sync
    /// (`HELLO` frame). Pure display — never used for authorization. Defaults
    /// to the OS hostname if unset, then to "Unknown" if that fails.
    #[clap(long, env = "ATOMIC_DEVICE_NAME")]
    pub device_name: Option<String>,

    /// Who may create a **new** Drive on this node.
    ///
    /// `open` (the default) lets anyone who can reach the server create an
    /// account and store their data here. That is right for localhost and for a
    /// node you deliberately share with others; on a public address it is an
    /// open registration form for space on your disk.
    ///
    /// `owner` allows only the Agent named in `--owner-agent`. Reading what you
    /// shared, invited collaborators, and your own other devices are unaffected.
    ///
    /// Left unset, naming an `--owner-agent` selects `owner`.
    #[clap(value_enum, long, env = "ATOMIC_HOST_MODE")]
    pub host_mode: Option<crate::host_mode::HostMode>,

    /// The Agent ID that owns this node, e.g. `did:ad:agent:...`.
    ///
    /// The public ID only — never the secret. This node does not sign as you; it
    /// only recognises you. Copy it from Settings in any Atomic client, or from
    /// the `subject` field of your saved secret.
    #[clap(long, env = "ATOMIC_OWNER_AGENT")]
    pub owner_agent: Option<String>,

    /// A Drive whose members may create Drives on this node too, next to the
    /// `--owner-agent`. A member is an Agent named in that Drive's read, write
    /// or append rights; making the Drive public makes nobody a member.
    #[clap(long, env = "ATOMIC_MEMBER_DRIVE")]
    pub member_drive: Option<String>,
    /// Use the GPU (if available) for processing vector search embeddings.
    #[clap(long, env = "ATOMIC_GPU_INDEXING")]
    pub gpu_indexing: bool,

    /// OpenRouter API key for remote embeddings instead of local fastembed.
    #[clap(long, env = "OPENROUTER_API_KEY")]
    pub openrouter_api_key: Option<String>,

    /// OpenRouter embedding model id (required when `OPENROUTER_API_KEY` is set).
    #[clap(long, env = "OPENROUTER_EMBEDDING_MODEL")]
    pub openrouter_embedding_model: Option<String>,

    /// Optional embedding vector dimensions for OpenRouter (JSON `dimensions` field; not all models honor it). Empty string is treated as unset.
    #[clap(long, env = "OPENROUTER_EMBEDDING_DIMENSIONS")]
    pub openrouter_embedding_dimensions: Option<String>,

    /// Opt in to vector embedding models and Lance index builds for semantic search.
    /// Off by default: loading embedding models and indexing every write has a real
    /// performance cost, so it should be a deliberate choice rather than the default.
    #[clap(long, env = "ATOMIC_ENABLE_VECTOR_INDEX")]
    pub enable_vector_index: bool,

    /// Deprecated: vector indexing is now off by default. Kept only so existing
    /// scripts/deployments that pass this flag keep working; it is a no-op unless
    /// combined with `--enable-vector-index`, in which case it forces indexing off again.
    #[clap(long, env = "ATOMIC_SKIP_VECTOR_INDEX")]
    pub skip_vector_index: bool,
}

#[derive(clap::ValueEnum, Clone, Debug)]
pub enum Tracing {
    /// Log to STDOUT in your terminal
    Stdout,
    /// Create a file in the current directory with tracing data, that can be opened with the chrome://tracing/ URL
    Chrome,
    /// Log to a local OpenTelemetry service (e.g. Jaeger), using default ports
    Opentelemetry,
}

#[derive(clap::ValueEnum, Clone, Debug)]
pub enum LogLevel {
    Warn,
    Info,
    Debug,
    Trace,
}

#[derive(clap::ValueEnum, Clone, Debug, PartialEq)]
pub enum RebuildIndexMode {
    All,
    Atoms,
    Vector,
    Search,
}

#[derive(Parser, Clone, Debug)]
pub enum Command {
    /// Create and save a JSON-AD backup of the store.
    #[clap(name = "export")]
    Export(ExportOpts),
    /// Import a JSON-AD file or stream to the store. By default creates Commits for all changes, maintaining version history. Use --force to allow importing other types of files.
    #[clap(name = "import", trailing_var_arg = true)]
    Import(ImportOpts),
    /// Creates a `.env` file in your current directory that shows various options that you can set.
    #[clap(name = "generate-dotenv")]
    CreateDotEnv,
    /// Returns the currently selected options, based on the passed flags and parsed environment variables.
    #[clap(name = "show-config")]
    ShowConfig,
    /// Danger! Removes all data from the store.
    #[clap(name = "reset")]
    Reset,
    /// Compact the on-disk redb file (rebuilds page layout, truncates
    /// dead-page tail). Slow — typically minutes on a multi-GB store —
    /// but makes future boots dramatically faster because the open-time
    /// `fsync` cost scales with file size. Server MUST be stopped:
    /// redb takes an exclusive file lock and will fail otherwise.
    #[clap(name = "compact")]
    Compact,
    /// Delete file blobs that no resource references any more and are older
    /// than `--blob-gc-grace`. Frees disk or bucket space that destroying a
    /// File does not. With `--dry-run` it only reports what it would delete.
    /// With the local blob store the server MUST be stopped (redb takes an
    /// exclusive file lock); the running server also does this on its own every
    /// `--blob-gc-interval`.
    #[clap(name = "gc-blobs")]
    GcBlobs(GcBlobsOpts),
}

#[derive(Parser, Clone, Debug)]
pub struct GcBlobsOpts {
    /// Report the blobs and bytes that would be deleted; delete nothing.
    #[clap(long)]
    pub dry_run: bool,
}

#[derive(Parser, Clone, Debug)]
pub struct ExportOpts {
    /// Where the exported file should be saved  "~/.config/atomic/backups/{date}.json"
    #[clap(short)]
    pub path: Option<PathBuf>,
    /// Do not export resources that are externally defined, which are cached by this Server.
    #[clap(long)]
    pub only_internal: bool,
}

#[derive(Parser, Clone, Debug)]
pub struct ImportOpts {
    /// Path of the file to be imported.
    #[clap(long)]
    pub file: PathBuf,
    /// The URL of the  Importer (parent) Resource to be used.
    /// This will set the hierarchical location of the imported items.
    /// If not passed, the default Importer `/import` will be used.
    #[clap(long)]
    pub parent: Option<String>,
    /// Skip checks, allows for importing things like Commits.
    #[clap(long)]
    pub force: bool,
}

/// Start atomic-server, oi mate
#[derive(Parser, Clone, Debug)]
pub struct ServerOpts {}

/// Configuration for the server.
/// These values are set when the server initializes, and do not change while running.
/// These are constructed from [Opts], which in turn are constructed from CLI arguments and ENV variables.
#[derive(Clone, Debug)]
pub struct Config {
    /// CLI + ENV options
    pub opts: Opts,
    // ===  PATHS  ===
    /// Path for atomic data config. Used to construct most other paths.
    pub config_dir: PathBuf,
    /// Path where TLS key should be stored for HTTPS.
    pub key_path: PathBuf,
    /// Path where TLS certificate should be stored for HTTPS.
    pub cert_path: PathBuf,
    /// Path where TLS certificates should be stored for HTTPS.
    pub https_path: PathBuf,
    /// Path where config.toml is located, which contains info about the Agent
    pub config_file_path: PathBuf,
    /// Path where the public static files folder is located
    pub static_path: PathBuf,
    /// Path to where the store / database is located.
    pub store_path: PathBuf,
    pub plugin_path: PathBuf,
    /// Path to where the uploaded files are stored.
    pub uploads_path: PathBuf,
    /// Unused. Previously the Tantivy mmap directory; FTS now lives in the KV store.
    pub search_index_path: PathBuf,
    /// Path to where the vector search index for polarisdb is located
    pub vector_search_index_path: PathBuf,
    pub plugin_cache_path: PathBuf,
    /// If true, the initialization scripts will be ran (create first Drive, Agent, indexing, etc)
    pub initialize: bool,
    /// The base domain for multi-tenant hosting.
    pub base_domain: Option<String>,
    /// If true, runs `populate_all` on startup without full initialize (no index rebuild).
    pub repopulate_defaults: bool,
    /// Use the GPU (if available) for processing vector search embeddings.
    pub gpu_indexing: bool,

    /// OpenRouter API key for remote embeddings (empty strings are treated as unset).
    pub openrouter_api_key: Option<String>,
    /// OpenRouter embedding model id (required when `openrouter_api_key` is set).
    pub openrouter_embedding_model: Option<String>,
    /// Optional embedding dimensions for OpenRouter.
    pub openrouter_embedding_dimensions: Option<u32>,
    /// When true, vector models are not loaded and indexing is a no-op.
    pub skip_vector_index: bool,
    /// Who may enroll a new Drive here. Resolved once at boot from explicit
    /// configuration; see [`crate::host_mode`] for why it is never guessed.
    pub host_mode: crate::host_mode::HostModeConfig,
    /// When the store file is compacted before the server opens it for
    /// serving. Built from `--auto-compact*`; see
    /// [`atomic_lib::db::compaction::CompactionPolicy`].
    pub compaction: atomic_lib::db::compaction::CompactionPolicy,
    /// `--mcp-public-origin`, parsed and validated.
    pub mcp_public_origin: Option<McpPublicOrigin>,
    /// Set by the desktop app: a data folder that was copied from another
    /// computer then gets a NodeID of its own. A server keeps its NodeID when
    /// its data folder moves; see [`atomic_lib::sync::peer::start_on`].
    pub machine: Option<atomic_lib::sync::machine::Fingerprint>,
}

impl Config {
    /// Returns the origin URL (scheme + domain + port) based on the configuration.
    pub fn get_origin(&self) -> String {
        if let Some(url) = self.opts.server_url.as_deref().map(str::trim) {
            if !url.is_empty() {
                return url.trim_end_matches('/').to_string();
            }
        }

        let proto = if self.opts.https { "https" } else { "http" };
        let host = &self.opts.domain;
        let port = if self.opts.https {
            if self.opts.port_https == 443 {
                "".into()
            } else {
                format!(":{}", self.opts.port_https)
            }
        } else if self.opts.port == 80 {
            "".into()
        } else {
            format!(":{}", self.opts.port)
        };
        format!("{}://{}{}", proto, host, port)
    }

    /// Returns the base domain of the server (e.g. "atomicdata.dev").
    pub fn get_base_domain(&self) -> Option<String> {
        self.base_domain.clone()
    }

    /// Signals that this node was set up to be reached from outside. Used only
    /// to decide whether an Open node is warned at boot — never to pick the
    /// mode, which [`crate::host_mode`] explains at length.
    pub fn reachability(&self) -> crate::host_mode::Reachability {
        let port = if self.opts.https {
            self.opts.port_https
        } else {
            self.opts.port
        };

        crate::host_mode::Reachability {
            https: self.opts.https,
            public_domain: crate::host_mode::domain_looks_public(&self.opts.domain),
            web_port: matches!(port, 80 | 443),
        }
    }
}

/// True when the store path is under a throwaway test directory (e.g. `./.temp/...`).
fn store_path_looks_like_test_harness(store_path: &std::path::Path) -> bool {
    store_path.components().any(|c| c.as_os_str() == ".temp")
}

/// Parse .env and CLI options
pub fn read_opts() -> Opts {
    // Parse .env file (do this before parsing the CLI opts)

    match dotenv() {
        Ok(_) => println!(".env file found and parsed"),
        Err(_e) => (),
    }

    // Parse CLI options, .env values, set defaults
    Opts::parse()
}

pub fn build_temp_config(random_id: &str) -> AtomicServerResult<Config> {
    let opts = Opts::parse_from([
        "atomic-server",
        "--initialize",
        "--data-dir",
        &format!("./.temp/{}/db", random_id),
        "--config-dir",
        &format!("./.temp/{}/config", random_id),
        "--cache-dir",
        &format!("./.temp/{}/cache", random_id),
    ]);

    build_config(opts)
}

/// Creates the server config, reads .env values and sets defaults
pub fn build_config(opts: Opts) -> AtomicServerResult<Config> {
    // Directories & file system
    // Only resolve platform-specific dirs when not explicitly set (avoids panic on Android)
    let get_project_dirs = || directories::ProjectDirs::from("", "", "atomic-data");

    // Persistent user data
    let data_dir = match opts.data_dir.clone() {
        Some(dir) => dir,
        None => get_project_dirs()
            .map(|d| d.data_dir().to_owned())
            .unwrap_or_else(|| PathBuf::from("atomic-data/data")),
    };
    let mut store_path = data_dir.clone();
    store_path.push("store");

    let mut plugin_path = data_dir.clone();
    plugin_path.push("plugins");

    let mut uploads_path = data_dir.clone();
    uploads_path.push("uploads");

    let mut static_path = data_dir;
    static_path.push("static");

    // Config data
    let config_dir = if let Some(dir) = &opts.config_dir {
        dir.clone()
    } else {
        atomic_lib::config::default_config_dir_path()?
    };
    let config_file_path = config_dir.join("config.toml");

    let mut https_path = config_dir.clone();
    https_path.push("https");

    let mut cert_path = config_dir.clone();
    cert_path.push("https/cert.pem");

    let mut key_path = config_dir.clone();
    key_path.push("https/key.pem");

    // Cache data

    let cache_dir = match opts.cache_dir.clone() {
        Some(dir) => dir,
        None => get_project_dirs()
            .map(|d| d.cache_dir().to_owned())
            .unwrap_or_else(|| PathBuf::from("atomic-data/cache")),
    };

    let mut search_index_path = cache_dir.clone();
    search_index_path.push("search_index");

    let mut vector_search_index_path = cache_dir.clone();
    vector_search_index_path.push("vector_search_index");

    let mut plugin_cache_path = cache_dir.clone();
    plugin_cache_path.push("plugin_cache");

    // Keep search/vector indexes beside throwaway test stores so parallel `cargo test`
    // runs do not share the production cache dir (Tantivy lock contention, Lance dim mismatch).
    if opts.cache_dir.is_none() && store_path_looks_like_test_harness(&store_path) {
        let test_root = store_path
            .parent()
            .expect("test store path should have a parent directory");
        search_index_path = test_root.join("search_index");
        vector_search_index_path = test_root.join("vector_search_index");
    }

    let initialize = !std::path::Path::exists(&store_path) || opts.initialize;
    let repopulate_defaults = opts.repopulate_defaults;

    if opts.https && opts.email.is_none() {
        return Err(
            "The `--email` flag (or ATOMIC_EMAIL env) is required for getting an HTTPS certificate from letsencrypt.org."
                .into(),
        );
    }

    if let Some(url) = opts.server_url.as_deref().map(str::trim) {
        if !url.is_empty() && !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(format!(
                "ATOMIC_SERVER_URL / --server-url must start with http:// or https://, got `{url}`."
            )
            .into());
        }
    }

    for (flag, value) in [
        ("--frame-ancestors", &opts.frame_ancestors),
        ("--frame-sources", &opts.frame_sources),
    ] {
        origin_list(value.as_deref()).map_err(|e| format!("{flag}: {e}"))?;
    }

    let mcp_public_origin = opts
        .mcp_public_origin
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
        .map(McpPublicOrigin::parse)
        .transpose()
        .map_err(|e| format!("--mcp-public-origin: {e}"))?;

    // Resolved before anything binds: Owner mode with an unusable owner must
    // fail here, not after the socket is open. Mirrors the `--https` without
    // `--email` refusal above.
    let host_mode = crate::host_mode::resolve(opts.host_mode, opts.owner_agent.as_deref())?;
    let host_mode = crate::host_mode::with_member_drive(
        host_mode,
        opts.host_mode,
        opts.member_drive.as_deref(),
    )?;

    let base_domain = opts.base_domain.clone();

    let gpu_indexing = opts.gpu_indexing;

    let openrouter_api_key = opts.openrouter_api_key.clone().filter(|s| !s.is_empty());
    let openrouter_embedding_model = opts
        .openrouter_embedding_model
        .clone()
        .filter(|s| !s.is_empty());
    let openrouter_embedding_dimensions = match opts.openrouter_embedding_dimensions.as_deref() {
        None | Some("") => None,
        Some(s) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.parse().map_err(|_| {
                    "OPENROUTER_EMBEDDING_DIMENSIONS must be a non-negative integer if set"
                })?)
            }
        }
    };

    let skip_vector_index = !opts.enable_vector_index
        || opts.skip_vector_index
        || cfg!(test)
        || store_path_looks_like_test_harness(&store_path);

    if opts.auto_compact_min_reclaimable_percent > 100 {
        return Err(format!(
            "ATOMIC_AUTO_COMPACT_MIN_RECLAIMABLE_PERCENT is a percentage (0-100), got {}",
            opts.auto_compact_min_reclaimable_percent
        )
        .into());
    }
    let compaction = atomic_lib::db::compaction::CompactionPolicy {
        enabled: opts.auto_compact,
        min_file_bytes: opts
            .auto_compact_min_mb
            .saturating_mul(atomic_lib::db::compaction::MIB),
        min_reclaimable_fraction: f64::from(opts.auto_compact_min_reclaimable_percent) / 100.0,
    };

    Ok(Config {
        host_mode,
        mcp_public_origin,
        machine: None,
        compaction,
        initialize,
        repopulate_defaults,
        gpu_indexing,
        openrouter_api_key,
        openrouter_embedding_model,
        openrouter_embedding_dimensions,
        skip_vector_index,
        opts,
        cert_path,
        config_dir,
        config_file_path,
        https_path,
        key_path,
        plugin_path,
        static_path,
        store_path,
        search_index_path,
        vector_search_index_path,
        plugin_cache_path,
        uploads_path,
        base_domain,
    })
}

/// The origin a gateway serves this server's MCP endpoint under
/// (`--mcp-public-origin`), parsed once at startup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpPublicOrigin {
    /// The origin in its normal form, such as `https://mcp.example.com`.
    pub origin: String,
    /// Its host as `Host` / `X-Forwarded-Host` carry it: lowercase, with the
    /// port only when it is not the scheme's default.
    pub host: String,
}

impl McpPublicOrigin {
    /// One origin, not a list: a comma is not part of any origin.
    pub fn parse(raw: &str) -> Result<Self, String> {
        let origin = parse_origin(raw.trim())?;
        let url = url::Url::parse(&origin).map_err(|e| e.to_string())?;
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let host = match url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host,
        };
        Ok(Self { origin, host })
    }
}

/// Reads a comma-separated list of origins (`--frame-ancestors`,
/// `--frame-sources`). Each entry has to be exactly an `http` or `https`
/// origin: scheme, host, optional port. The result is each origin in its
/// normal form, without duplicates, so it can stand in a header as is.
pub fn origin_list(raw: Option<&str>) -> Result<Vec<String>, String> {
    let mut origins = Vec::new();
    for entry in raw.unwrap_or_default().split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let origin = parse_origin(entry)?;
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

/// Exactly an `http` or `https` origin (scheme, host, optional port), in its
/// normal form.
fn parse_origin(entry: &str) -> Result<String, String> {
    let not_an_origin = || {
        format!("`{entry}` is not an origin. Use a scheme, a host and an optional port, like https://example.com or http://192.168.1.10:8123.")
    };
    let url = url::Url::parse(entry).map_err(|_| not_an_origin())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(not_an_origin());
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::db::compaction::MIB;

    // Exercise Clap's real environment/CLI precedence in child processes so
    // parallel tests never mutate each other's process-wide environment.
    #[test]
    fn http_workers_environment_and_cli_are_validated_in_isolation() {
        for (case, env) in [
            ("default", None),
            ("env", Some("32")),
            ("cli", Some("16")),
            ("cli", Some("0")),
            ("invalid", None),
            ("invalid-env", Some("0")),
        ] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "config::tests::http_workers_parser_child",
                    "--nocapture",
                ])
                .env("ATOMIC_TEST_HTTP_WORKERS_CASE", case)
                .env_remove("ATOMIC_HTTP_WORKERS");
            if let Some(value) = env {
                child.env("ATOMIC_HTTP_WORKERS", value);
            }
            let output = child.output().unwrap();
            assert!(String::from_utf8_lossy(&output.stdout).contains("running 1 test"));
            assert!(
                output.status.success(),
                "{case}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    #[test]
    fn http_workers_parser_child() {
        let Ok(case) = std::env::var("ATOMIC_TEST_HTTP_WORKERS_CASE") else {
            return;
        };
        match case.as_str() {
            "default" => assert_eq!(
                Opts::try_parse_from(["atomic-server"])
                    .unwrap()
                    .http_workers,
                None
            ),
            "env" => assert_eq!(
                Opts::try_parse_from(["atomic-server"])
                    .unwrap()
                    .http_workers
                    .map(NonZeroUsize::get),
                Some(32)
            ),
            "cli" => assert_eq!(
                Opts::try_parse_from(["atomic-server", "--http-workers", "24"])
                    .unwrap()
                    .http_workers
                    .map(NonZeroUsize::get),
                Some(24)
            ),
            "invalid" => {
                for value in ["0", "-1", "129", "1.5", "true", "", "184467440737095516160"] {
                    assert!(
                        Opts::try_parse_from(["atomic-server", "--http-workers", value]).is_err(),
                        "accepted {value:?}"
                    );
                }
                for value in ["1", "128"] {
                    assert!(
                        Opts::try_parse_from(["atomic-server", "--http-workers", value]).is_ok()
                    );
                }
            }
            "invalid-env" => assert!(Opts::try_parse_from(["atomic-server"]).is_err()),
            _ => panic!("unknown parser case {case}"),
        }
    }

    fn config_from(args: &[&str]) -> AtomicServerResult<Config> {
        let mut argv = vec!["atomic-server", "--data-dir", "./.temp/config-test/db"];
        argv.extend_from_slice(args);
        build_config(Opts::parse_from(argv))
    }

    #[test]
    fn auto_compact_defaults_match_the_library_policy() {
        let config = config_from(&[]).unwrap();
        assert_eq!(
            config.compaction,
            atomic_lib::db::compaction::CompactionPolicy::default()
        );
    }

    /// Only the desktop app sets it: recreating a container or moving the data
    /// folder must not change a server's NodeID.
    #[test]
    fn a_server_keeps_its_node_id_on_every_machine() {
        assert_eq!(build_temp_config("machine").unwrap().machine, None);
    }

    #[test]
    fn auto_compact_flags_build_the_policy() {
        let config = config_from(&[
            "--auto-compact",
            "false",
            "--auto-compact-min-mb",
            "64",
            "--auto-compact-min-reclaimable-percent",
            "50",
        ])
        .unwrap();
        assert!(!config.compaction.enabled);
        assert_eq!(config.compaction.min_file_bytes, 64 * MIB);
        assert!((config.compaction.min_reclaimable_fraction - 0.5).abs() < 1e-9);
    }

    #[test]
    fn the_origin_is_built_from_the_flags_unless_a_server_url_is_given() {
        let plain = config_from(&["--domain", "atomic.example.de", "--port", "80"]).unwrap();
        assert_eq!(plain.get_origin(), "http://atomic.example.de");

        // Behind a TLS-terminating proxy: the public scheme wins, and a
        // trailing slash is not part of an origin.
        let proxied = config_from(&[
            "--domain",
            "atomic.example.de",
            "--port",
            "80",
            "--server-url",
            "https://atomic.example.de/",
        ])
        .unwrap();
        assert_eq!(proxied.get_origin(), "https://atomic.example.de");
    }

    #[test]
    fn a_server_url_without_a_scheme_is_refused() {
        let err = config_from(&["--server-url", "atomic.example.de"])
            .expect_err("a bare host is not a URL");
        assert!(err.to_string().contains("http:// or https://"), "{err}");
    }

    #[test]
    fn auto_compact_percent_over_100_is_refused() {
        let err = config_from(&["--auto-compact-min-reclaimable-percent", "101"])
            .expect_err("101% must not build a config");
        assert!(err.to_string().contains("0-100"), "{err}");
    }
}

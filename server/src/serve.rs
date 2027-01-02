use actix_web::{
    body::MessageBody,
    dev::{ServiceRequest, ServiceResponse},
    middleware, web, Error, HttpServer,
};
use atomic_lib::{db::kv_store::WriteFailure, Storelike};
use tracing_actix_web::RootSpanBuilder;

/// An explicit width bypasses the default eight-thread cap, but every worker
/// still needs descriptors for its runtime before accepting client sockets.
fn http_worker_count(
    available_cpus: usize,
    soft_limit: usize,
    requested: Option<std::num::NonZeroUsize>,
) -> usize {
    requested
        .map_or(available_cpus.min(8), std::num::NonZeroUsize::get)
        .max(1)
        .min((soft_limit / 128).max(1))
}

/// Actix's connection limit is per worker (25,000 by default), while the OS
/// descriptor limit is shared by the whole process. Leave at least a quarter
/// of that limit, or 128 descriptors, for the database, Iroh, Sentry, and
/// listener sockets. A very small process limit cannot provide that reserve;
/// still allow one HTTP connection per worker so startup can report the issue.
fn http_connections_per_worker(soft_limit: usize, workers: usize) -> usize {
    let reserve = (soft_limit / 4).max(128);
    soft_limit
        .saturating_sub(reserve)
        .checked_div(workers.max(1))
        .unwrap_or(0)
        .clamp(1, 1024)
}

#[cfg(unix)]
fn process_fd_soft_limit() -> Option<usize> {
    let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
    // SAFETY: getrlimit writes the initialized rlimit into this valid pointer
    // on success. We only read it after checking the return value.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) } != 0 {
        return None;
    }
    let limit = unsafe { limit.assume_init() };
    usize::try_from(limit.rlim_cur).ok()
}

#[cfg(not(unix))]
fn process_fd_soft_limit() -> Option<usize> {
    None
}

/// Raise this process's file-descriptor soft limit to its hard limit.
///
/// A process may do this for itself without privileges, and the two are
/// usually far apart: a soft limit of 1024 against a hard limit in the
/// hundreds of thousands. The budget below divides the soft limit among HTTP
/// workers, but HTTP is not the only tenant. The database, Iroh's QUIC
/// sockets and every open websocket draw on the same pool, so on a stock 1024
/// the process can exhaust it while the HTTP budget still looks healthy.
/// Staging did exactly that: twenty-three minutes of `error accepting
/// connection: No file descriptors available`, Iroh unable to bind its
/// hairpin probe, and a panic at the tail, all from one `EMFILE`.
///
/// Raising before reading is what makes the reserve generous rather than
/// cramped. Failure is not fatal: the budget is computed from whatever limit
/// is in force afterwards either way.
#[cfg(unix)]
fn raise_fd_soft_limit() {
    let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
    // SAFETY: getrlimit writes the initialized rlimit into this valid pointer
    // on success. We only read it after checking the return value.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) } != 0 {
        tracing::warn!("Could not read the file-descriptor limit to raise it");

        return;
    }
    let current = unsafe { limit.assume_init() };

    if current.rlim_cur >= current.rlim_max {
        return;
    }

    let raised = libc::rlimit {
        rlim_cur: current.rlim_max,
        rlim_max: current.rlim_max,
    };

    // SAFETY: setrlimit reads an rlimit through this valid pointer. Raising the
    // soft limit as far as the hard limit requires no privileges.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } == 0 {
        tracing::info!(
            from = current.rlim_cur,
            to = current.rlim_max,
            "Raised the file-descriptor soft limit to the hard limit"
        );
    } else {
        tracing::warn!(
            soft = current.rlim_cur,
            hard = current.rlim_max,
            "Could not raise the file-descriptor soft limit; continuing on the soft limit"
        );
    }
}

#[cfg(not(unix))]
fn raise_fd_soft_limit() {}

/// The root span of every HTTP request. Built here rather than by
/// `DefaultRootSpanBuilder`, which records the client IP, the user agent, the
/// host and the raw path with its query (`http.target`), and on failure the
/// error text, which often names a resource. All of those can reach an
/// OpenTelemetry collector. This span carries only bounded values: the method,
/// the route label from [`crate::telemetry::http_route_label`] (a pattern,
/// never a path), the status code and a random request id.
struct AtomicRootSpanBuilder;

impl RootSpanBuilder for AtomicRootSpanBuilder {
    fn on_request_start(request: &ServiceRequest) -> tracing::Span {
        let method = crate::metrics::http_method_label(request.method().as_str());
        let route =
            crate::telemetry::http_route_label(request.match_pattern().as_deref(), request.path());
        let request_id = actix_web::HttpMessage::extensions(request)
            .get::<tracing_actix_web::RequestId>()
            .map(|id| id.to_string())
            .unwrap_or_default();
        tracing::info_span!(
            "HTTP request",
            otel.name = %format!("{method} {route}"),
            otel.kind = "server",
            http.method = %method,
            http.route = %route,
            http.target = %route,
            http.status_code = tracing::field::Empty,
            otel.status_code = tracing::field::Empty,
            request_id = %request_id,
        )
    }

    fn on_request_end<B: MessageBody>(
        span: tracing::Span,
        outcome: &Result<ServiceResponse<B>, Error>,
    ) {
        let status = match outcome {
            Ok(response) => response.status(),
            Err(error) => error.as_response_error().status_code(),
        };
        span.record("http.status_code", i64::from(status.as_u16()));
        // As `DefaultRootSpanBuilder`: a client error is not the server's.
        span.record(
            "otel.status_code",
            if status.is_server_error() {
                "ERROR"
            } else {
                "OK"
            },
        );
    }
}

use crate::errors::AtomicServerResult;

/// Clears and rebuilds the Store & Search indexes
async fn rebuild_indexes(
    appstate: &crate::appstate::AppState,
    mode: &crate::config::RebuildIndexMode,
) -> AtomicServerResult<()> {
    if matches!(
        mode,
        crate::config::RebuildIndexMode::All | crate::config::RebuildIndexMode::Atoms
    ) {
        let appstate_clone = appstate.clone();

        actix_web::rt::spawn(async move {
            appstate_clone
                .store
                .clear_index()
                .expect("Failed to clear value index");
            appstate_clone
                .store
                .build_index(true)
                .expect("Failed to build value index");
        });
    }

    if matches!(
        mode,
        crate::config::RebuildIndexMode::All | crate::config::RebuildIndexMode::Search
    ) {
        tracing::info!("Rebuilding full-text search index...");
        atomic_lib::search::build_search_index(&appstate.store)?;
    }

    if matches!(
        mode,
        crate::config::RebuildIndexMode::All | crate::config::RebuildIndexMode::Vector
    ) {
        #[cfg(not(feature = "vector-search"))]
        tracing::warn!(
            "Vector index rebuild requested but this build was compiled without the vector-search feature"
        );
        #[cfg(feature = "vector-search")]
        if appstate.vector_search_state.is_enabled() {
            tracing::info!("Removing existing vector search index...");
            // vector search index was already wiped in VectorSearchState::new if rebuild_indexes was passed

            appstate
                .vector_search_state
                .add_all_resources(&appstate.store)
                .await?;
        } else {
            tracing::warn!(
                "Vector index rebuild requested but vector search is disabled; pass --enable-vector-index too"
            );
        }
    }

    Ok(())
}

/// Removes all remote resources from the store.
async fn clear_remote_cache(appstate: &crate::appstate::AppState) -> AtomicServerResult<()> {
    tracing::info!("Removing remote resources...");
    let mut count = 0;
    let mut subjects_to_remove = Vec::new();
    for resource in appstate.store.all_resources(true) {
        let subject = resource.get_subject();
        if matches!(subject, atomic_lib::Subject::External(_)) {
            subjects_to_remove.push(subject.clone());
        }
    }

    for subject in subjects_to_remove {
        appstate.store.remove_resource(&subject).await?;
        let _ = appstate
            .vector_search_state
            .remove_resource(subject.as_str())
            .await;
        count += 1;
    }

    tracing::info!("Successfully removed {} remote resources.", count);
    Ok(())
}

/// Marker in the description of dev-drives (see
/// `browser/data-browser/src/hooks/useDevDrive.ts` /
/// `server/src/plugins/prunetests.rs`). Skipped during Pkarr announcement to
/// avoid broadcasting throwaway test drives to the DHT.
const DEV_DRIVE_MARKER: &str = "[atomic-data:dev-drive]";

/// How often the pkarr records are published again. A record that is only
/// published once at boot expires from the relay, so a long-running server
/// refreshes it.
const PKARR_REANNOUNCE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(3600);

/// How soon to try again what needs the network and failed. A computer that
/// was just switched on often has no network yet when the server starts.
const NETWORK_RETRY: std::time::Duration = std::time::Duration::from_secs(60);

/// When to announce again. After a failure soon, then each time twice as late,
/// as one drive can keep failing; `retry` holds the next of those delays.
fn next_announcement(failed: usize, retry: &mut std::time::Duration) -> std::time::Duration {
    if failed == 0 {
        *retry = NETWORK_RETRY;
        return PKARR_REANNOUNCE_INTERVAL;
    }
    let delay = *retry;
    *retry = (delay * 2).min(PKARR_REANNOUNCE_INTERVAL);
    delay
}

/// Publish this server's Iroh NodeID and public https origin to the pkarr DHT, one record per drive
/// it hosts. Pkarr keys the record by a keypair derived from the drive's DID
/// (see `atomic_lib::discovery::publish_node_id`), so clients resolving a
/// `?drive=did:ad:...` hint can find the node(s) hosting that specific drive.
///
/// Dev-drives are skipped (they accumulate by the hundreds during
/// development and publishing each is pure noise). Returns how many failed.
async fn announce_drives_pkarr(
    appstate: &crate::appstate::AppState,
    node_id: Option<&str>,
    http_origin: Option<&str>,
) -> usize {
    use atomic_lib::Storelike;

    let mut published = 0;
    let mut failed = 0;
    let mut skipped_dev = 0;
    for resource in appstate.store.all_resources(false) {
        if let Ok(classes_val) = resource.get(atomic_lib::urls::IS_A) {
            if let Ok(classes) = classes_val.to_subjects(None) {
                if !classes.contains(&atomic_lib::urls::DRIVE.to_string()) {
                    continue;
                }
            } else {
                continue;
            }
        } else {
            continue;
        }

        let is_dev = match resource.get(atomic_lib::urls::DESCRIPTION) {
            Ok(v) => v.to_string().contains(DEV_DRIVE_MARKER),
            Err(_) => false,
        };
        if is_dev {
            skipped_dev += 1;
            continue;
        }

        let drive_did = resource.get_subject().as_str();
        // Drives have `atomic:{genesis}` (or legacy `did:ad:{genesis}`)
        // subjects. The publish_node_id derivation assumes exactly that
        // shape — bail early for any other kind of drive resource rather
        // than producing a bad pkarr keypair.
        if !atomic_lib::identifiers::is_resource_id(drive_did) {
            continue;
        }

        match atomic_lib::discovery::publish_drive_record(drive_did, node_id, http_origin).await {
            Ok(_) => published += 1,
            Err(e) => {
                failed += 1;
                tracing::warn!("Pkarr: failed for drive {drive_did}: {e}");
            }
        }
    }
    tracing::info!(
        "Pkarr: announced {} drives ({} dev-drives skipped)",
        published,
        skipped_dev
    );
    failed
}

// Increase the maximum payload size (for POSTing a body, for example) to 50MB
pub(crate) const PAYLOAD_MAX: usize = 50_242_880;
pub(crate) const SERVER_VERSION_HEADER: &str = "X-Atomic-Server-Version";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Start the server
pub async fn serve(config: crate::config::Config) -> AtomicServerResult<()> {
    serve_with_hook(config, |_appstate| {}).await
}

/// Like [`serve`], but invokes `on_ready(&AppState)` once the store, indexes and
/// transports are up but before the HTTP server begins accepting connections.
/// The Iroh relay may still be connecting then.
/// Embedders (e.g. a managed-node wrapper) use this to install a sync policy and
/// spawn background tasks without forking the server. Self-hosted use goes
/// through [`serve`] with a no-op hook.
pub async fn serve_with_hook<F>(
    config: crate::config::Config,
    on_ready: F,
) -> AtomicServerResult<()>
where
    F: FnOnce(&crate::appstate::AppState),
{
    println!(
        "Atomic-server {} \nUse --help for instructions. Visit https://docs.atomicdata.dev and https://github.com/atomicdata-dev/atomic-server for more info.",
        env!("CARGO_PKG_VERSION")
    );

    // rustls 0.23 will not choose a CryptoProvider for itself when more than
    // one is compiled in, and both `ring` and `aws-lc-rs` reach us through the
    // dependency graph regardless of our own features. Without an explicit
    // choice, the first rustls call panics -- and the first rustls call is the
    // ACME path, so a server whose certificates have expired does not fail to
    // renew, it fails to BOOT. Staging died exactly this way (status 101 on
    // every restart until systemd gave up).
    //
    // Installed here rather than in bin.rs because the desktop app and the
    // managed-node wrapper embed this function instead of going through main().
    // Ignoring the error is intentional: it only reports that a provider was
    // already installed, which is the outcome we want anyway.
    #[cfg(feature = "rustls")]
    {
        // rustls 0.23.48 deprecates the ring provider (no post-quantum key exchange); we keep ring on purpose until we choose a replacement.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    // Sentry first, so the tracing layer below has a client to report to.
    // The guard is held until the end of this function; dropping it flushes.
    let _sentry_guard = crate::trace::init_sentry(&config);
    let tracing_chrome_flush_guard = crate::trace::init_tracing(&config);

    // Setup the database and more
    let appstate = crate::appstate::AppState::init(config.clone()).await?;

    // Start async processes
    if let Some(ref mode) = config.opts.rebuild_indexes {
        rebuild_indexes(&appstate, mode).await?;
    }
    if config.opts.clear_remote_cache {
        clear_remote_cache(&appstate).await?;
    }

    // Persist a configured device name so peers see something friendly in
    // their `HELLO` frames. Mirrors what the flutter app sets via its UI —
    // same DB key, same accessor — but driven from CLI/env so server
    // operators don't need a separate tool to brand a node.
    if let Some(name) = config
        .opts
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        atomic_lib::sync::peer::set_device_name(&appstate.store, name);
    }

    // Presence arriving from peers → the local websocket clients.
    //
    // Deliberately its own channel rather than `db_events`: presence must never
    // be written, and every consumer of a DbEvent writes or indexes. Cursor
    // positions merged into the CRDT would persist and sync forever.
    //
    // `EphemeralSource::Peer` marks the update as relayed, which stops the
    // broadcaster sending it straight back out to peers — presence arrives at
    // cursor frequency, so an echo here would saturate the link far faster than
    // resource changes could.
    {
        use crate::actor_messages::{EphemeralSource, EphemeralUpdate};
        use atomic_lib::sync::protocol::ephemeral_kind::{DOC, LORO, PRESENCE};

        let store = appstate.store.clone();
        let broadcaster = appstate.commit_monitor.clone();
        let mut rx = store.subscribe_ephemeral();
        actix_web::rt::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(event) => {
                        let subject = atomic_lib::Subject::from_raw(
                            &event.drive,
                            store.get_base_domain().as_deref(),
                        );
                        broadcaster.do_send(EphemeralUpdate {
                            source: EphemeralSource::Peer,
                            kind: match event.kind {
                                DOC | PRESENCE => event.kind,
                                _ => LORO,
                            },
                            subject,
                            agent: event.agent,
                            update: event.payload,
                        });
                    }
                    // Presence is the first thing worth dropping under load, so
                    // lagging is expected and not an error: skip what was
                    // missed and carry on with the current cursors.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::debug!("[presence] dropped {n} frames under load");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    // The durable-flush tick that makes Durability::None commits survive a
    // crash is owned by `atomic_lib` (`Db::init_redb_file` spawns it), so the
    // desktop and Flutter bindings get it without remembering to.

    // The NodeID to announce through pkarr, set once Iroh is up.
    let mut pkarr_node_id: Option<String> = None;

    // Start Iroh peer-to-peer transport. The relay connects in the background:
    // HTTP does not need it, and the desktop app's window waits for HTTP.
    let _iroh_router = {
        let store = appstate.store.clone();
        match atomic_lib::sync::peer::start_in_background(store.clone(), appstate.config.machine)
            .await
        {
            Ok((node_id, router)) => {
                tracing::info!(
                    "Iroh transport ready as \"{}\". Connect with: {}",
                    atomic_lib::sync::peer::effective_device_name(&store),
                    atomic_lib::identifiers::node_subject(&node_id.to_string())
                );

                pkarr_node_id = Some(node_id.to_string());

                // Apps this node lacks may run on a peer, and peers' calls run
                // here (planning/host-abi.md, step 6).
                #[cfg(feature = "wasm-plugins")]
                {
                    use crate::plugins::host_abi::{IrohForwarder, ServedCalls};
                    appstate
                        .host_abi
                        .set_forwarder(std::sync::Arc::new(IrohForwarder::node()));
                    atomic_lib::sync::call::set_call_handler(std::sync::Arc::new(ServedCalls {
                        registry: appstate.host_abi.clone(),
                    }));
                }

                Some(router)
            }
            Err(e) => {
                tracing::warn!("Failed to start Iroh transport: {e}");
                None
            }
        }
    };

    // Announce this server through the pkarr relay, one record per drive: its
    // NodeID (when Iroh is up) and its public https origin (when it has one),
    // so a browser that only knows the person's secret can find it. Repeated
    // hourly because the record expires.
    {
        let appstate_clone = appstate.clone();
        let http_origin = atomic_lib::discovery::public_https_origin(&appstate.config.get_origin());
        if pkarr_node_id.is_some() || http_origin.is_some() {
            actix_web::rt::spawn(async move {
                let mut retry = NETWORK_RETRY;
                loop {
                    let failed = announce_drives_pkarr(
                        &appstate_clone,
                        pkarr_node_id.as_deref(),
                        http_origin.as_deref(),
                    )
                    .await;
                    actix_web::rt::time::sleep(next_announcement(failed, &mut retry)).await;
                }
            });
        }
    }

    // Catch up any drive the user asked us to replicate elsewhere. A target is
    // standing config, not a one-shot command, so anything committed while the
    // remote was unreachable is pushed now. This only ever contacts servers the
    // user explicitly named — a store with no targets does nothing at all, so it
    // is not a phone-home.
    let replication_store = appstate.store.clone();
    actix_web::rt::spawn(async move {
        use crate::plugins::replicate::reconcile_replication_targets;
        if reconcile_replication_targets(&replication_store).await > 0 {
            actix_web::rt::time::sleep(NETWORK_RETRY).await;
            reconcile_replication_targets(&replication_store).await;
        }
    });

    // Deletes file blobs nothing references any more, in the background.
    crate::blob_storage::spawn_gc(appstate.clone())?;

    // Tells people about what they follow (`atomic_lib::notify`).
    if let Some(path) = &appstate.config.opts.push_fcm_credentials {
        if let Err(e) = crate::push_gateway::init(path) {
            tracing::error!("push gateway: {e}");
        }
    }
    crate::notifier::spawn(appstate.clone());
    crate::wake::spawn(appstate.clone());

    #[cfg(feature = "wasm-plugins")]
    {
        let opts = &appstate.config.opts;
        crate::plugins::js_runtime::configure(crate::plugins::js_runtime::RunSettings {
            disabled: opts.disable_plugin_runs,
            memory_mib: opts.plugin_memory_mb,
            runs_at_once: opts.plugin_runs_at_once.get(),
        });
        // Also when nothing runs it: this says what would start if it did.
        tracing::info!(
            "stored plugin work: {}",
            crate::plugins::scheduler::stored_work(&appstate.store)
        );
        if opts.disable_plugin_runs {
            tracing::info!("running plugins is switched off (--disable-plugin-runs)");
        } else {
            // Runs plugins nobody is watching. Sleeps on a server with no schedules.
            crate::plugins::scheduler::spawn(appstate.clone());
            // Runs plugins because the data moved. Idle on a server with no triggers.
            crate::plugins::triggers::spawn(appstate.clone());
            crate::plugins::sync_worker::spawn(appstate.clone());
            // Runs a view's own module with nobody's tab open, where a person turned
            // that on. Idle otherwise.
            crate::plugins::background::spawn(appstate.clone());
        }
    }

    // Embedder hook: the store, indexes and transports are up, but the HTTP
    // server hasn't started accepting connections yet. A managed-node wrapper
    // (atomic-saas/managed-node) uses this to flip the `managed` flag, install
    // its sync admission policy, and spawn its control-plane tasks. The open
    // server passes a no-op (see `serve`), so it never phones home.
    on_ready(&appstate);

    raise_fd_soft_limit();
    let fd_soft_limit = process_fd_soft_limit().unwrap_or_else(|| {
        tracing::warn!("Could not read the process file-descriptor limit; budgeting HTTP connections against 1024 descriptors");
        1024
    });
    let requested_workers = appstate.config.opts.http_workers;
    let available_cpus =
        std::thread::available_parallelism().map_or(2, std::num::NonZeroUsize::get);
    let workers = http_worker_count(available_cpus, fd_soft_limit, requested_workers);
    let max_connections = http_connections_per_worker(fd_soft_limit, workers);
    tracing::info!(
        fd_soft_limit,
        available_cpus,
        requested_workers = ?requested_workers.map(std::num::NonZeroUsize::get),
        workers,
        max_connections_per_worker = max_connections,
        max_http_connections = workers * max_connections,
        "HTTP connection budget"
    );
    if fd_soft_limit < 256 {
        tracing::warn!(
            fd_soft_limit,
            "Process file-descriptor limit leaves little headroom for HTTP and background services"
        );
    }

    let store = appstate.store.clone();
    let server = HttpServer::new(move || {
        actix_web::App::new()
            .app_data(web::PayloadConfig::new(PAYLOAD_MAX))
            .app_data(web::Data::new(appstate.clone()))
            .wrap(crate::cors::any_origin())
            // Outside the CORS layer, so it sees the headers CORS added:
            // credentials only for origins this server answers for.
            .wrap(middleware::from_fn(crate::cors::credentials_gate))
            // Attaches the request (method, url, headers) to any Sentry event
            // raised while handling it, and reports handler panics and 5xx
            // errors. No-op without a bound Sentry client.
            .wrap(sentry_actix::Sentry::new())
            .wrap(middleware::DefaultHeaders::new().add((SERVER_VERSION_HEADER, SERVER_VERSION)))
            // Request duration by route pattern; a no-op unless OTel export is on.
            .wrap(middleware::from_fn(crate::telemetry::http_metrics))
            .wrap(tracing_actix_web::TracingLogger::<AtomicRootSpanBuilder>::new())
            .wrap(middleware::Compress::default())
            // Outermost: a path with dot segments is refused before any
            // route (dedicated or catch-all) reads it.
            .wrap(middleware::from_fn(crate::path_guard::reject_dot_segments))
            .configure(crate::handlers::website::content_routes)
            // Here are the actual handlers / endpoints
            .configure(crate::routes::config_routes)
            // Anything no route claims: a wrong method on a known path, a
            // typo, a scanner. Normal traffic, so no `error!`.
            .default_service(web::to(|req: actix_web::HttpRequest| async move {
                tracing::debug!("No route for {} {}", req.method(), req.path());
                actix_web::HttpResponse::NotFound().finish()
            }))
            .app_data(
                web::JsonConfig::default()
                    // register error_handler for JSON extractors.
                    .error_handler(crate::jsonerrors::json_error_handler),
            )
    })
    .workers(workers)
    .max_connections(max_connections)
    .on_connect(limit_unsent_bytes);

    let protocol = if config.opts.https { "https" } else { "http" };
    let port = if config.opts.https {
        config.opts.port_https
    } else {
        config.opts.port
    };
    let mut message = format!(
        "{}\n\nVisit {}://{}:{}\n",
        BANNER, protocol, config.opts.domain, port
    );

    if config.opts.ip.is_unspecified() {
        message.push_str("\nAlso available on your local network at:\n");
        if let Ok(network_interfaces) = local_ip_address::list_afinet_netifas() {
            for (name, ip) in network_interfaces.iter() {
                if ip.is_ipv4() && !ip.is_loopback() {
                    message.push_str(&format!("- {}://{}:{} ({})\n", protocol, ip, port, name));
                }
            }
        }
        message.push('\n');
    } else {
        message.push('\n');
    }

    // Whatever the host mode: a node on the default domain takes any Host.
    if let Some(warning) = crate::host_mode::unnamed_host_warning(&config.opts) {
        tracing::warn!("{}", warning);
        message.push_str(&format!("{}\n\n", warning));
    }

    // Always say which it is. A node that silently changed who may write to it
    // would be worse than one that never gated at all.
    match config.host_mode.mode {
        crate::host_mode::HostMode::Owner => {
            message.push_str(&format!(
                "Only its owner{} can create new Drives here ({}).\n\n",
                match &config.host_mode.member_drive {
                    Some(drive) => format!(" and the members of {drive}"),
                    None => String::new(),
                },
                config
                    .host_mode
                    .owner_agent
                    .as_deref()
                    .unwrap_or("no owner set")
            ));
        }
        crate::host_mode::HostMode::Open => {
            let reachability = config.reachability();

            if reachability.looks_exposed() && config.opts.host_mode.is_none() {
                let warning = crate::host_mode::exposure_warning(reachability);
                // Both, deliberately: the banner is what someone watching the
                // terminal sees, and the `warn!` is what survives into
                // journalctl for someone reading back later.
                tracing::warn!("{}", warning);
                message.push_str(&format!("{}\n\n", warning));
            } else {
                message.push_str("Anyone who can reach this node can create a Drive on it.\n\n");
            }
        }
    }

    if config.opts.https {
        if cfg!(feature = "https") {
            #[cfg(feature = "https")]
            {
                // If there is no certificate file, or the certs are too old, start HTTPS initialization
                {
                    if crate::https::should_renew_certs_check(&config)? {
                        crate::https::request_cert(&config).await?;
                    }
                }
                let https_config = crate::https::get_https_config(&config)
                    .expect("HTTPS TLS Configuration with Let's Encrypt failed.");
                spawn_cert_renewal_task(config.clone());
                let endpoint = format!("{}:{}", config.opts.ip, config.opts.port_https);
                tracing::info!("Binding HTTPS server to endpoint {}", endpoint);
                println!("{}", message);
                let server = server
                    .bind_rustls_0_23(&endpoint, https_config)
                    .map_err(|e| format!("Cannot bind to endpoint {}: {}", endpoint, e))?
                    .shutdown_timeout(TIMEOUT)
                    .run();
                run_until_store_fails(server, || store.write_failure()).await?;
            }
        } else {
            return Err("The HTTPS feature has been disabled for this build. Please compile atomic-server with the HTTP feature. `cargo install atomic-server`".into());
        }
    } else {
        let endpoint = format!("{}:{}", config.opts.ip, config.opts.port);
        tracing::info!("Binding HTTP server to endpoint {}", endpoint);
        println!("{}", message);
        let server = server
            .bind(&endpoint)
            .map_err(|e| format!("Cannot bind to endpoint {}: {}", endpoint, e))?
            .shutdown_timeout(TIMEOUT)
            .run();
        run_until_store_fails(server, || store.write_failure()).await?;
    }

    tracing::info!("Cleaning up");
    // Cleanup, runs when server is stopped
    // Note that more cleanup code is in Appstate::exit
    if let Some(guard) = tracing_chrome_flush_guard {
        guard.flush()
    }

    tracing::info!("Server stopped");
    Ok(())
}

/// How often to log again that the disk is full, until someone restarts.
const DISK_FULL_REMINDER: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Serve until the server stops, or until the store refuses all writes. Then
/// return an error, so that whoever runs the server restarts it: opening the
/// file again repairs it, and until then no change is saved and reads can
/// fail. On a full disk a restart would only fail as well, so there it keeps
/// serving what it can still read.
///
/// Not a graceful stop: dropping the server closes the listener and tells the
/// workers to stop without waiting for them.
async fn run_until_store_fails(
    server: actix_web::dev::Server,
    write_failure: impl Fn() -> Option<WriteFailure>,
) -> AtomicServerResult<()> {
    let store_failed = async {
        let failure = loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            if let Some(failure) = write_failure() {
                break failure;
            }
        };
        if failure.disk_full {
            loop {
                tracing::error!(
                    "The disk is full and the database no longer accepts changes ({}). Reading may still work. Free up space, then restart the server.",
                    failure.reason
                );
                tokio::time::sleep(DISK_FULL_REMINDER).await;
            }
        }
        failure.reason
    };
    tokio::select! {
        result = server => Ok(result?),
        reason = store_failed => {
            let message = format!(
                "The server stopped because the database no longer accepts changes ({reason}). Starting it again repairs the database."
            );
            tracing::error!("{message}");
            Err(message.into())
        }
    }
}

/// Unsent bytes a connection's kernel send buffer may hold before the socket
/// stops taking writes.
#[cfg(target_os = "linux")]
const NOTSENT_LOWAT: libc::c_int = 128 * 1024;

/// Keep what a connection has not sent yet in the server rather than in the
/// kernel (`TCP_NOTSENT_LOWAT`). On a fast path the kernel grows a socket's
/// send buffer to megabytes, and everything written after that waits behind
/// it: a WebSocket that paces a drive pull (`PacedFrames`) can only put a
/// `GET` answer ahead of what is still in the server. Bytes in flight are not
/// limited, so throughput stays the same. Plain TCP only; the built-in HTTPS
/// listener keeps the kernel's default.
fn limit_unsent_bytes(connection: &dyn std::any::Any, _: &mut actix_web::dev::Extensions) {
    #[cfg(target_os = "linux")]
    if let Some(stream) = connection.downcast_ref::<actix_web::rt::net::TcpStream>() {
        use std::os::fd::AsRawFd;
        // SAFETY: a valid socket descriptor and a pointer to a c_int that
        // outlives the call, with its size.
        let result = unsafe {
            libc::setsockopt(
                stream.as_raw_fd(),
                libc::IPPROTO_TCP,
                libc::TCP_NOTSENT_LOWAT,
                (&NOTSENT_LOWAT as *const libc::c_int).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if result != 0 {
            tracing::debug!(
                "TCP_NOTSENT_LOWAT not set: {}",
                std::io::Error::last_os_error()
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = connection;
}

/// Amount of seconds before server shuts down connections after SIGTERM signal
const TIMEOUT: u64 = 15;

/// Once a day, checks whether the Let's Encrypt certificate is due for
/// renewal (`should_renew_certs_check`: older than four weeks) and requests a
/// new one. The certificate only lands on disk: the running rustls config
/// keeps serving the old one, so the server has to be restarted to pick it
/// up. Before this, a long-running server never renewed at all.
#[cfg(feature = "https")]
fn spawn_cert_renewal_task(config: crate::config::Config) {
    actix_web::rt::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(24 * 60 * 60));
        // The first tick completes at once; the certificates were checked
        // right before the server started, so skip it.
        interval.tick().await;
        loop {
            interval.tick().await;
            match crate::https::should_renew_certs_check(&config) {
                Ok(false) => {}
                Ok(true) => match crate::https::request_cert(&config).await {
                    Ok(()) => tracing::warn!(
                        "Renewed the HTTPS certificate; it is on disk in {:?}, but the running server still serves the old one. Restart atomic-server to use the new certificate.",
                        config.https_path
                    ),
                    Err(e) => tracing::error!("HTTPS certificate renewal failed: {}", e),
                },
                Err(e) => tracing::error!("Could not check the HTTPS certificate age: {}", e),
            }
        }
    });
}

const BANNER: &str = r#"
         __                  _
  ____ _/ /_____  ____ ___  (_)____      ________  ______   _____  _____
 / __ `/ __/ __ \/ __ `__ \/ / ___/_____/ ___/ _ \/ ___/ | / / _ \/ ___/
/ /_/ / /_/ /_/ / / / / / / / /__/_____(__  )  __/ /   | |/ /  __/ /
\__,_/\__/\____/_/ /_/ /_/_/\___/     /____/\___/_/    |___/\___/_/
"#;

#[cfg(test)]
mod announcement_tests {
    use super::{next_announcement, NETWORK_RETRY, PKARR_REANNOUNCE_INTERVAL};

    #[test]
    fn a_failed_announcement_is_tried_again_soon_and_then_less_often() {
        let mut retry = NETWORK_RETRY;
        assert_eq!(next_announcement(1, &mut retry), NETWORK_RETRY);
        assert_eq!(next_announcement(1, &mut retry), NETWORK_RETRY * 2);
        for _ in 0..10 {
            next_announcement(1, &mut retry);
        }
        assert_eq!(next_announcement(1, &mut retry), PKARR_REANNOUNCE_INTERVAL);

        assert_eq!(next_announcement(0, &mut retry), PKARR_REANNOUNCE_INTERVAL);
        assert_eq!(next_announcement(1, &mut retry), NETWORK_RETRY);
    }
}

#[cfg(test)]
mod connection_budget_tests {
    use super::{http_connections_per_worker, http_worker_count};

    #[test]
    fn explicit_worker_width_retains_descriptor_headroom() {
        let requested = std::num::NonZeroUsize::new(32);
        for (limit, expected_workers, expected_connections) in [
            (1_048_576, 32, 1024),
            (1024, 8, 96),
            (256, 2, 64),
            (64, 1, 1),
        ] {
            let workers = http_worker_count(64, limit, requested);
            assert_eq!(workers, expected_workers);
            assert_eq!(
                http_connections_per_worker(limit, workers),
                expected_connections
            );
        }
        // Explicit values can intentionally oversubscribe a CPU-limited host.
        assert_eq!(http_worker_count(2, usize::MAX, requested), 32);
    }

    #[test]
    fn automatic_workers_preserve_existing_cpu_and_fd_caps() {
        for (cpus, limit, expected) in [(64, usize::MAX, 8), (2, 1024, 2), (64, 256, 2), (0, 0, 1)]
        {
            assert_eq!(http_worker_count(cpus, limit, None), expected);
        }
    }

    #[test]
    fn reserves_descriptors_across_all_workers() {
        for (limit, workers) in [(1024, 2), (1024, 8), (256, 2), (4096, 8)] {
            let per_worker = http_connections_per_worker(limit, workers);
            let reserve = (limit / 4).max(128);
            assert!(workers * per_worker <= limit - reserve);
        }
        assert_eq!(http_connections_per_worker(1024, 2), 384);
        assert_eq!(http_connections_per_worker(1024, 8), 96);
    }

    #[test]
    fn very_small_and_unlimited_limits_stay_nonzero_and_bounded() {
        assert_eq!(http_connections_per_worker(64, 1), 1);
        assert_eq!(http_connections_per_worker(64, 8), 1);
        assert_eq!(http_connections_per_worker(usize::MAX, 8), 1024);
        assert_eq!(http_connections_per_worker(1024, 0), 768);
    }

    /// The budget is only as good as the limit it divides, and a stock soft
    /// limit of 1024 is what let staging run out of descriptors with HTTP
    /// still inside its share. Raising first is the whole point, so assert the
    /// process really is left on its hard limit.
    #[cfg(unix)]
    #[test]
    fn raising_leaves_the_soft_limit_at_the_hard_limit() {
        super::raise_fd_soft_limit();

        let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        // SAFETY: as in `process_fd_soft_limit`; read only after the check.
        assert_eq!(
            unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) },
            0,
            "the descriptor limit should be readable"
        );
        let limit = unsafe { limit.assume_init() };

        assert_eq!(
            limit.rlim_cur, limit.rlim_max,
            "the soft limit should have been raised to the hard limit"
        );
        assert!(
            super::process_fd_soft_limit().is_some_and(|soft| soft >= 1024),
            "the raised limit should be readable and no smaller than the stock default"
        );
    }
}

#[cfg(test)]
mod store_failure_tests {
    use super::{run_until_store_fails, WriteFailure};
    use std::time::Duration;

    /// Serves with a request in progress that never ends, on a store that
    /// refuses writes. `Err` from the timeout means it kept serving.
    async fn serve_with_failure(
        disk_full: bool,
    ) -> (
        std::net::SocketAddr,
        Result<crate::errors::AtomicServerResult<()>, tokio::time::error::Elapsed>,
    ) {
        let server = actix_web::HttpServer::new(|| {
            actix_web::App::new().default_service(actix_web::web::to(|| async {
                std::future::pending::<actix_web::HttpResponse>().await
            }))
        })
        .workers(1)
        .bind("127.0.0.1:0")
        .unwrap();
        let address = server.addrs()[0];
        let mut client = std::net::TcpStream::connect(address).unwrap();
        std::io::Write::write_all(&mut client, b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let running = run_until_store_fails(server.run(), || {
            Some(WriteFailure {
                reason: "injected".into(),
                disk_full,
            })
        });
        (
            address,
            tokio::time::timeout(Duration::from_secs(4), running).await,
        )
    }

    #[actix_rt::test]
    async fn a_failed_store_stops_the_server_with_its_reason() {
        let (address, result) = serve_with_failure(false).await;
        let error = result.expect("the server stops").unwrap_err();
        assert!(error.message.contains("injected"), "{}", error.message);
        std::net::TcpStream::connect(address).expect_err("the listener is closed");
    }

    #[actix_rt::test]
    async fn a_full_disk_does_not_stop_the_server() {
        let (_, result) = serve_with_failure(true).await;
        assert!(result.is_err(), "the server must keep running");
    }
}

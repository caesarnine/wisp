use super::*;

impl Supervisor {
    /// Re-run live health & auth diagnostics on all drivers and broadcast the refreshed descriptors.
    /// Single-flight coalescing ensures concurrent callers reuse a refresh that finishes after they arrive.
    pub async fn refresh_drivers(&self) -> Vec<DriverDescriptor> {
        let entered_at = Instant::now();
        let mut last_finished = self.driver_refresh_lock.lock().await;
        let reused = last_finished.map(|prev| prev >= entered_at).unwrap_or(false);
        let refreshed = if reused {
            self.drivers.descriptors()
        } else {
            let drivers = Arc::clone(&self.drivers);
            let _ = tokio::task::spawn_blocking(move || drivers.refresh_diagnostics()).await;
            self.drivers.discover_catalogs().await;
            let out = self.drivers.descriptors();
            *last_finished = Some(Instant::now());
            out
        };
        drop(last_finished);

        if !reused {
            let msg = WsServerMessage::DriversUpdated {
                drivers: refreshed.clone(),
            };
            let _ = self.bus.send(msg.clone());
            let _ = self.local_origin_bus.send(msg);
            if let Ok(peers) = self.list_peers().await {
                if let Some(local) = peers.into_iter().find(|p| p.is_local) {
                    let _ = self.bus.send(WsServerMessage::PeerUpdated { peer: local });
                }
            }
        }
        refreshed
    }

    pub(crate) async fn discover_models(&self) {
        let _guard = self.driver_refresh_lock.lock().await;
        let drivers = Arc::clone(&self.drivers);
        // Initial descriptor creation may invoke a CLI version check.
        let _ = tokio::task::spawn_blocking(move || drivers.descriptors()).await;
        if self.drivers.discover_catalogs().await {
            self.publish_catalogs(self.drivers.descriptors()).await;
        }
    }

    /// Lightweight (<1ms, zero subprocesses) check of on-disk driver model/effort caches
    /// (e.g. `~/.codex/models_cache.json`). Broadcasts `DriversUpdated` across the mesh if changed.
    pub async fn sync_driver_catalogs_if_changed(&self) {
        let Some(refreshed) = self.drivers.refresh_catalogs_if_changed() else {
            return;
        };
        self.publish_catalogs(refreshed).await;
    }

    pub(super) async fn publish_catalogs(&self, refreshed: Vec<DriverDescriptor>) {
        let msg = WsServerMessage::DriversUpdated { drivers: refreshed };
        let _ = self.bus.send(msg.clone());
        let _ = self.local_origin_bus.send(msg);
        if let Ok(peers) = self.list_peers().await {
            if let Some(local) = peers.into_iter().find(|p| p.is_local) {
                let _ = self.bus.send(WsServerMessage::PeerUpdated { peer: local });
            }
        }
    }

    /// Re-run live driver diagnostics either on this node or on a paired remote peer.
    pub async fn refresh_drivers_on(&self, node: Option<&str>) -> Result<Vec<DriverDescriptor>> {
        let target = node.map(str::trim).filter(|s| !s.is_empty());
        let Some(query) = target else {
            return Ok(self.refresh_drivers().await);
        };
        let Some(mut peer) = self.resolve_peer_query(query).await? else {
            return Ok(self.refresh_drivers().await);
        };
        match self
            .call_remote(&peer.endpoint_id, RpcRequest::RefreshDrivers)
            .await?
        {
            RpcResponse::Drivers { drivers } => {
                peer.drivers = drivers.clone();
                peer.online = true;
                peer.last_seen_ms = Some(now_ms());
                let _ = self.store.upsert_peer(&peer);
                self.online_peers
                    .write()
                    .await
                    .insert(peer.endpoint_id.clone());
                let _ = self.bus.send(WsServerMessage::PeerUpdated { peer });
                Ok(drivers)
            }
            RpcResponse::Error { message } => bail!("remote driver refresh failed: {message}"),
            other => bail!("unexpected RefreshDrivers response: {other:?}"),
        }
    }

    /// Open an allowlisted setup/upgrade/login PTY locally or on a paired remote node over `/wisp/pty/1`.
    /// Returns `(target_node_name, human_label, shell_cmd, pty_tx, pty_rx)`.
    pub async fn open_setup_pty(
        &self,
        node: Option<&str>,
        driver: &str,
        action: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(
        String,
        &'static str,
        &'static str,
        mpsc::Sender<PtyFrame>,
        mpsc::Receiver<PtyFrame>,
    )> {
        let Some((label, shell_cmd)) = wisp_drivers::setup_command_for(driver, action) else {
            bail!("unsupported setup action '{driver}/{action}'");
        };

        let target = node.map(str::trim).filter(|s| !s.is_empty());
        if let Some(query) = target {
            if let Some(peer) = self.resolve_peer_query(query).await? {
                let net = self
                    .net
                    .read()
                    .await
                    .clone()
                    .ok_or_else(|| anyhow!("iroh networking not enabled"))?;
                let (pty_tx, pty_rx) = net
                    .open_remote_setup_pty(
                        &peer.endpoint_id,
                        peer.addr_json.as_deref(),
                        driver,
                        action,
                        cols,
                        rows,
                    )
                    .await?;
                return Ok((peer.label, label, shell_cmd, pty_tx, pty_rx));
            }
        }

        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let (pty_tx, pty_rx) = crate::pty::spawn_command_pty(&cwd, shell_cmd, cols, rows)?;
        Ok((self.node_name.clone(), label, shell_cmd, pty_tx, pty_rx))
    }

    /// Serve an incoming remote allowlisted setup/upgrade PTY request from an authorized peer.
    /// Rejects `Viewer` peers and triggers a local driver refresh when the command finishes.
    pub async fn open_local_setup_pty_for_peer(
        self: &Arc<Self>,
        remote_id: &str,
        driver: &str,
        action: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
        let Some(peer) = self.store.get_peer(remote_id)? else {
            bail!("unauthorized peer '{remote_id}'");
        };
        if peer.role == PeerRole::Viewer {
            bail!("viewer peers cannot run agent setup or upgrades on this node");
        }
        let Some((_label, shell_cmd)) = wisp_drivers::setup_command_for(driver, action) else {
            bail!("unsupported setup action '{driver}/{action}'");
        };

        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let (pty_tx, mut raw_rx) = crate::pty::spawn_command_pty(&cwd, shell_cmd, cols, rows)?;
        let (out_tx, out_rx) = mpsc::channel::<PtyFrame>(64);
        let sup = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(frame) = raw_rx.recv().await {
                let exited = matches!(frame, PtyFrame::Exited { .. });
                let send_ok = out_tx.send(frame).await.is_ok();
                if exited {
                    let sup_refresh = Arc::clone(&sup);
                    tokio::spawn(async move {
                        let _ = sup_refresh.refresh_drivers().await;
                    });
                    break;
                }
                if !send_ok {
                    break;
                }
            }
        });
        Ok((pty_tx, out_rx))
    }

    /// Fetch latest published versions for supported coding agent CLIs (15-minute in-memory cache).
    pub async fn check_driver_updates(&self, force: bool) -> Vec<DriverUpdateInfo> {
        const CACHE_TTL: Duration = Duration::from_secs(15 * 60);
        if !force {
            let guard = self.driver_updates_cache.lock().await;
            if let Some((fetched_at, ref cached)) = *guard {
                if fetched_at.elapsed() < CACHE_TTL {
                    return cached.clone();
                }
            }
        }

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .user_agent(format!("wisp/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let (claude, codex, antigravity, pi, acp) = tokio::join!(
            fetch_claude_latest(&client),
            fetch_npm_latest(&client, "codex", "@openai/codex"),
            fetch_antigravity_latest(&client),
            fetch_npm_latest(&client, "pi", "@earendil-works/pi-coding-agent"),
            fetch_npm_latest(&client, "acp", "@opencode/cli"),
        );

        let results = vec![claude, codex, antigravity, pi, acp];
        if results.iter().any(|r| r.latest_version.is_some()) {
            let mut guard = self.driver_updates_cache.lock().await;
            *guard = Some((Instant::now(), results.clone()));
        }
        results
    }

    /// Store a base64-encoded user upload (e.g., pasted/attached image, max 15 MiB decoded)
    /// into the local BLAKE3 blob store.
    pub async fn upload_blob_on(
        self: &Arc<Self>,
        node: Option<&str>,
        name: String,
        mime: String,
        data_base64: String,
    ) -> Result<BlobAttachment> {
        if let Some(node) = node
            && let Some(peer) = self.resolve_peer_query(node).await?
        {
            let reply = self
                .call_remote(
                    &peer.endpoint_id,
                    RpcRequest::UploadBlob {
                        name,
                        mime,
                        data_base64,
                    },
                )
                .await?;
            let RpcResponse::Blob { attachment } = reply else {
                bail!("Remote host did not accept the file");
            };
            return Ok(attachment);
        }
        self.upload_blob_base64(&name, &mime, &data_base64).await
    }

    pub async fn upload_blob_base64(
        &self,
        name: &str,
        mime: &str,
        data_base64: &str,
    ) -> Result<BlobAttachment> {
        use super::attachments::MAX_UPLOAD_BYTES;
        let trimmed = data_base64.trim();
        // Strip optional data URL prefix (e.g. "data:image/png;base64,...")
        let raw_b64 = trimmed
            .split_once(";base64,")
            .map(|(_, rest)| rest)
            .unwrap_or(trimmed);
        if raw_b64.len() > MAX_UPLOAD_BYTES * 4 / 3 + 16 {
            bail!("upload exceeds 15 MiB limit");
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .or_else(|_| URL_SAFE_NO_PAD.decode(raw_b64))
            .context("invalid base64 payload")?;
        if decoded.len() > MAX_UPLOAD_BYTES {
            bail!("upload exceeds 15 MiB limit");
        }
        let clean_name = name
            .trim()
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("attachment.bin")
            .chars()
            .take(120)
            .collect::<String>();
        let clean_mime = mime.trim();
        let effective_mime = if let Some(safe_mime) = wisp_drivers::image_mime_from_header(&decoded)
        {
            safe_mime.to_string()
        } else if clean_mime.is_empty() || clean_mime.to_ascii_lowercase().starts_with("image/") {
            "application/octet-stream".to_string()
        } else {
            clean_mime.chars().take(128).collect()
        };
        let blobs = Arc::clone(&self.blobs);
        let bytes_len = decoded.len() as u64;
        let meta = tokio::task::spawn_blocking(move || blobs.put_bytes(&decoded)).await??;
        Ok(BlobAttachment {
            name: clean_name,
            blob_hash: meta.hash,
            mime: effective_mime,
            bytes: bytes_len,
        })
    }

    /// Mint a compact `wisp2_...` Iroh pairing link + QR SVG for connecting from the zero-knowledge
    /// static web app (`https://app.wisp.binal.pub/#join=wisp2_...`) or mobile app over Iroh relays.
    pub async fn create_web_pair_link(
        &self,
        role: PeerRole,
        ttl_secs: u64,
        web_app_url: Option<&str>,
    ) -> Result<(String, String, String, String, i64)> {
        let (_full_ticket, ticket) = self.create_pairing_ticket(role, ttl_secs).await?;
        let Some(_relay) = ticket.relay_url() else {
            bail!(
                "this daemon has no reachable Iroh relay URL (restart without `--local-only` so browser Iroh clients can connect over WebSockets)"
            );
        };
        let compact = ticket.encode_compact().map_err(|e| anyhow!(e))?;
        let base = web_app_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("https://app.wisp.binal.pub")
            .trim_end_matches('/');
        let pair_url = format!("{base}/#join={compact}");
        let qr_svg = crate::auth::render_qr_svg(&pair_url);
        Ok((
            compact,
            pair_url,
            qr_svg,
            ticket.node_name,
            ticket.expires_at_ms,
        ))
    }

    /// Detect reachable non-loopback HTTP/HTTPS origins (Public URL, Tailscale, Wi-Fi/LAN) for QR pairing.
    pub async fn detect_reachable_origins(&self) -> Vec<ReachableOrigin> {
        let port = self.http_port();
        let pub_url = self.remote_auth().await.and_then(|a| a.public_url.clone());
        tokio::task::spawn_blocking(move || detect_reachable_origins(port, pub_url.as_deref()))
            .await
            .unwrap_or_default()
    }

    /// Return current Remote & Phone access auth status.
    /// Only runs origin detection / leaks LAN hostnames when `authenticated == true`.
    pub async fn remote_auth_status(&self, authenticated: bool) -> RemoteAuthStatus {
        let origins = if authenticated {
            self.detect_reachable_origins().await
        } else {
            Vec::new()
        };
        if let Some(auth) = self.remote_auth().await {
            let mut status = auth.status_with_origins(authenticated, origins);
            if !authenticated {
                status.paired_clients.clear();
            }
            status
        } else {
            RemoteAuthStatus {
                remote_access_enabled: false,
                require_auth_always: false,
                authenticated: true,
                bind_addr: "127.0.0.1:7420".into(),
                public_url: None,
                lan_listener_active: false,
                detected_origins: origins,
                paired_clients: Vec::new(),
            }
        }
    }

    pub fn emit_client_paired(&self, client: PairedClientInfo) {
        let _ = self.bus.send(WsServerMessage::ClientPaired { client });
    }

    /// Hot-bind authenticated HTTP/WS listeners on non-loopback LAN/Tailscale IPv4 interfaces
    /// without restarting the daemon or interrupting existing localhost WebSockets.
    pub async fn enable_remote_http_listeners(self: &Arc<Self>) -> Result<RemoteAuthStatus> {
        let Some(auth) = self.remote_auth().await else {
            bail!("remote auth not initialized");
        };
        if auth.is_non_loopback_bind() || auth.is_lan_listener_active() {
            return Ok(self.remote_auth_status(true).await);
        }
        let port = self.http_port();
        let ips = tokio::task::spawn_blocking(non_loopback_bind_ips)
            .await
            .unwrap_or_default();
        if ips.is_empty() {
            bail!("no active Wi-Fi/LAN or Tailscale IPv4 interface detected on this machine");
        }

        // Bind listeners outside the mutex so we never hold a lock across `.await` syscalls.
        let mut bound_listeners: Vec<(std::net::SocketAddr, TcpListener)> = Vec::new();
        let mut last_err: Option<anyhow::Error> = None;
        for ip in ips {
            let bind_addr = std::net::SocketAddr::new(ip, port);
            match TcpListener::bind(bind_addr).await {
                Ok(listener) => bound_listeners.push((bind_addr, listener)),
                Err(err) => {
                    warn!(addr = %bind_addr, ?err, "failed hot-binding interface");
                    last_err = Some(err.into());
                }
            }
        }

        if bound_listeners.is_empty() {
            if let Some(err) = last_err {
                return Err(err).context("binding LAN/Tailscale interface for phone access");
            }
            bail!("could not bind any LAN/Tailscale interface on port {port}");
        }

        let mut tasks = self.extra_http_listeners.lock().await;
        if auth.is_lan_listener_active() {
            // Another concurrent caller already bound the interfaces.
            drop(bound_listeners);
            drop(tasks);
            return Ok(self.remote_auth_status(true).await);
        }

        for (bind_addr, listener) in bound_listeners {
            let app = crate::http::build_router(Arc::clone(self));
            let mut shutdown_rx = self.subscribe_shutdown();
            info!(addr = %bind_addr, "hot-bound remote LAN/Tailscale listener for phone access");
            let handle = tokio::spawn(async move {
                let server = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
                )
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.wait_for(|&v| v).await;
                });
                if let Err(err) = server.await {
                    warn!(?err, "hot-bound remote listener stopped");
                }
            });
            tasks.push(handle);
        }
        auth.set_lan_listener_active(true);
        drop(tasks);
        Ok(self.remote_auth_status(true).await)
    }

    pub async fn disable_remote_http_listeners(&self) -> Result<RemoteAuthStatus> {
        let mut tasks = self.extra_http_listeners.lock().await;
        for handle in tasks.drain(..) {
            handle.abort();
        }
        if let Some(auth) = self.remote_auth().await {
            auth.set_lan_listener_active(false);
        }
        Ok(self.remote_auth_status(true).await)
    }
}

async fn fetch_claude_latest(client: &reqwest::Client) -> DriverUpdateInfo {
    const GCS_LATEST: &str =
        "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest";
    if let Ok(resp) = client.get(GCS_LATEST).send().await {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                if let Some(ver) = wisp_drivers::extract_semver_str(text.trim()) {
                    return DriverUpdateInfo {
                        driver: "claude".into(),
                        latest_version: Some(ver),
                        error: None,
                    };
                }
            }
        }
    }
    fetch_npm_latest(client, "claude", "@anthropic-ai/claude-code").await
}

async fn fetch_antigravity_latest(client: &reqwest::Client) -> DriverUpdateInfo {
    const LATEST_URL: &str =
        "https://github.com/google-antigravity/antigravity-cli/releases/latest";
    // Follow redirect or inspect final URL `/releases/tag/vX.Y.Z` without hitting GitHub API rate limits.
    match client.get(LATEST_URL).send().await {
        Ok(resp) => {
            let final_url = resp.url().as_str();
            if let Some(tag) = final_url.rsplit("/tag/").next() {
                if let Some(ver) = wisp_drivers::extract_semver_str(tag) {
                    return DriverUpdateInfo {
                        driver: "antigravity".into(),
                        latest_version: Some(ver),
                        error: None,
                    };
                }
            }
            DriverUpdateInfo {
                driver: "antigravity".into(),
                latest_version: None,
                error: Some(format!("could not parse release tag from {final_url}")),
            }
        }
        Err(e) => DriverUpdateInfo {
            driver: "antigravity".into(),
            latest_version: None,
            error: Some(e.to_string()),
        },
    }
}

async fn fetch_npm_latest(
    client: &reqwest::Client,
    driver: &str,
    package: &str,
) -> DriverUpdateInfo {
    let url = format!("https://registry.npmjs.org/{package}/latest");
    match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(val) => {
                let ver = val
                    .get("version")
                    .and_then(Value::as_str)
                    .and_then(wisp_drivers::extract_semver_str);
                DriverUpdateInfo {
                    driver: driver.into(),
                    latest_version: ver,
                    error: None,
                }
            }
            Err(e) => DriverUpdateInfo {
                driver: driver.into(),
                latest_version: None,
                error: Some(e.to_string()),
            },
        },
        Ok(resp) => DriverUpdateInfo {
            driver: driver.into(),
            latest_version: None,
            error: Some(format!("HTTP {}", resp.status().as_u16())),
        },
        Err(e) => DriverUpdateInfo {
            driver: driver.into(),
            latest_version: None,
            error: Some(e.to_string()),
        },
    }
}

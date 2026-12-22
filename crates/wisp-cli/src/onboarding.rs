use crate::client::DaemonClient;
use anyhow::{Context, Result, anyhow};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::io::{IsTerminal, Write};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_drivers::{DriverRegistry, extract_semver_str, is_newer_version};
use wisp_proto::{DriverHealth, DriverUpdateInfo, PeerInfo};

pub fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

/// A checkout is a suggestion for this browser tab. Other clients and
/// existing sessions keep their own context. Paths stay out of URLs.
pub async fn open_local_ui(client: &DaemonClient, url: &str) {
    let cwd = std::env::current_dir().ok();
    let checkout = cwd
        .as_ref()
        .and_then(|p| p.ancestors().find(|dir| dir.join(".git").exists()));
    if let Some(path) = checkout.and_then(|p| p.to_str()) {
        let request = serde_json::json!({"op":"offer","path":path});
        if let Ok(Ok(reply)) = tokio::time::timeout(
            Duration::from_secs(2),
            client.post_json::<_, serde_json::Value>("/api/launch-context", &request),
        )
        .await
            && let Some(id) = reply["id"].as_str()
            && id.len() == 26
            && id.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            open_in_browser(&format!("{url}#launch={id}"));
            return;
        }
        eprintln!("Couldn’t preselect this checkout. Use Add workspace in Wisp.");
    }
    open_in_browser(&format!("{url}#new"));
}

pub fn open_in_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

pub async fn run_doctor(client: &DaemonClient) -> Result<()> {
    println!("wisp doctor\n");

    match client.probe_info(None).await {
        Some(info) => {
            println!(
                "  ✓ wisp     running as @{} ({}) at {}",
                info.node_name,
                &info.node_id[..info.node_id.len().min(12)],
                client.base
            );
        }
        None => {
            println!(
                "  – wisp     not running at {}  (run `wisp` to start)",
                client.base
            );
        }
    }

    println!("\nCoding Agents:");
    let drivers = tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics())
        .await
        .context("agent diagnostics failed")?;

    let mut action_hints: Vec<String> = Vec::new();
    for d in &drivers {
        if d.name == "mock" {
            continue;
        }
        let (icon, label) = match d.health {
            DriverHealth::Ready => ("✓", "ready"),
            DriverHealth::NeedsAuth => ("!", "sign in needed"),
            DriverHealth::Broken => ("✗", "broken"),
            DriverHealth::NotInstalled => ("–", "not installed"),
        };
        let ver = d.version.as_deref().unwrap_or("-");
        println!("  {icon} {:<12} {:<15} {:<16}", d.name, label, ver);
        if let Some(detail) = &d.status_detail {
            println!("             {detail}");
        }
        if let Some(path) = &d.binary_path {
            println!("             bin: {path}");
        }
        match d.health {
            DriverHealth::NotInstalled | DriverHealth::Broken => {
                if d.install_command.is_some() {
                    action_hints.push(format!("wisp setup {}", d.name));
                }
            }
            DriverHealth::NeedsAuth => {
                if d.login_command.is_some() {
                    action_hints.push(format!("wisp setup {}", d.name));
                }
            }
            DriverHealth::Ready => {}
        }
    }

    let port = client
        .base
        .rsplit(':')
        .next()
        .and_then(|p| p.split('/').next())
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(7420);
    let origins = tokio::task::spawn_blocking(move || {
        wisp_daemon::network::detect_reachable_origins(port, None)
    })
    .await
    .unwrap_or_default();
    println!("\nPhone / LAN Reachability:");
    let non_loopback: Vec<_> = origins.iter().filter(|o| o.kind != "loopback").collect();
    if non_loopback.is_empty() {
        println!("  – No LAN or Tailscale IPv4 address detected.");
    } else {
        for o in non_loopback {
            let star = if o.recommended { " (recommended)" } else { "" };
            println!("  ✓ {:<18} {}{}", o.label, o.url, star);
        }
    }

    if !action_hints.is_empty() {
        println!("\nQuick fixes:");
        for h in action_hints {
            println!("  {h}");
        }
    }
    Ok(())
}

fn run_shell_interactive(label: &str, shell_cmd: &str) -> Result<bool> {
    println!("\n==> {label}");
    println!("    $ {shell_cmd}\n");
    let status = std::process::Command::new("sh")
        .args(["-c", shell_cmd])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .with_context(|| format!("failed launching `{shell_cmd}`"))?;
    Ok(status.success())
}

fn url_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Stream an allowlisted setup/upgrade/login PTY through the daemon's `/ws/setup-shell`
/// endpoint (locally or over Iroh P2P to a paired remote node). Returns the child exit code.
pub async fn run_setup_ws(
    client: &DaemonClient,
    node: Option<&str>,
    driver: &str,
    action: &str,
) -> Result<i32> {
    let mut path = format!(
        "/ws/setup-shell?driver={}&action={}&cols=120&rows=36",
        url_encode_query(driver),
        url_encode_query(action)
    );
    if let Some(n) = node.map(str::trim).filter(|s| !s.is_empty()) {
        path.push_str("&node=");
        path.push_str(&url_encode_query(n));
    }

    let ws = client.connect_ws(&path).await?;
    let (mut ws_tx, mut ws_rx) = ws.split();

    // Forward interactive stdin when running from a terminal (useful for `login` prompts).
    let stdin_task = if std::io::stdin().is_terminal() {
        let (in_tx, mut in_rx) = tokio::sync::mpsc::channel::<String>(32);
        let reader = tokio::spawn(async move {
            let mut stdin = tokio::io::stdin();
            let mut buf = [0u8; 1024];
            while let Ok(n) = stdin.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                if in_tx.send(text).await.is_err() {
                    break;
                }
            }
        });
        let writer = tokio::spawn(async move {
            while let Some(data) = in_rx.recv().await {
                let frame = serde_json::json!({ "type": "input", "data": data }).to_string();
                if ws_tx.send(WsMessage::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });
        Some((reader, writer))
    } else {
        None
    };

    let mut exit_code: Option<i32> = None;
    let mut stream_err: Option<String> = None;

    while let Some(frame) = ws_rx.next().await {
        match frame {
            Ok(WsMessage::Text(txt)) => {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
                    match v.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "output" => {
                            if let Some(data) = v.get("data").and_then(|d| d.as_str()) {
                                let _ = std::io::stdout().write_all(data.as_bytes());
                                let _ = std::io::stdout().flush();
                            }
                        }
                        "exited" => {
                            exit_code = Some(
                                v.get("code")
                                    .and_then(|c| c.as_i64())
                                    .unwrap_or(0) as i32,
                            );
                            break;
                        }
                        "error" => {
                            stream_err = Some(
                                v.get("message")
                                    .and_then(|m| m.as_str())
                                    .unwrap_or("remote setup failed")
                                    .to_string(),
                            );
                            break;
                        }
                        _ => {}
                    }
                }
            }
            Ok(WsMessage::Close(_)) => break,
            Err(e) => {
                stream_err = Some(e.to_string());
                break;
            }
            _ => {}
        }
    }

    if let Some((r, w)) = stdin_task {
        r.abort();
        w.abort();
    }

    if let Some(msg) = stream_err {
        return Err(anyhow!("{msg}"));
    }
    Ok(exit_code.unwrap_or(0))
}

pub async fn run_agents(client: &DaemonClient, check_updates: bool, refresh: bool) -> Result<()> {
    let mut peers: Vec<PeerInfo> = client.get_json("/api/peers").await?;

    if refresh {
        for p in &peers {
            if p.is_local || p.online {
                let _ = client
                    .post_json::<_, serde_json::Value>(
                        "/api/drivers/refresh",
                        &serde_json::json!({ "node_id": p.endpoint_id }),
                    )
                    .await;
            }
        }
        peers = client.get_json("/api/peers").await?;
    }

    let updates_map: HashMap<String, String> = if check_updates {
        let updates: Vec<DriverUpdateInfo> = client
            .post_empty_json("/api/drivers/updates")
            .await
            .unwrap_or_default();
        updates
            .into_iter()
            .filter_map(|u| u.latest_version.map(|v| (u.driver, v)))
            .collect()
    } else {
        HashMap::new()
    };

    if check_updates {
        println!(
            "{:<18} {:<12} {:<15} {:<20} {:<24} {}",
            "MACHINE", "AGENT", "STATUS", "VERSION", "UPDATE", "MODELS"
        );
    } else {
        println!(
            "{:<18} {:<12} {:<15} {:<22} {}",
            "MACHINE", "AGENT", "STATUS", "VERSION", "MODELS"
        );
    }

    let mut updates_available = 0usize;
    let mut attention_needed = 0usize;

    for peer in &peers {
        let machine_tag = if peer.is_local {
            format!("@{} (local)", peer.label)
        } else if peer.online {
            format!("@{}", peer.label)
        } else {
            format!("@{} (offline)", peer.label)
        };

        let real_drivers: Vec<_> = peer.drivers.iter().filter(|d| d.name != "mock").collect();
        if real_drivers.is_empty() {
            println!("{:<18} -", machine_tag);
            continue;
        }

        for (idx, d) in real_drivers.iter().enumerate() {
            let machine_col = if idx == 0 { machine_tag.as_str() } else { "" };
            let status = match d.health {
                DriverHealth::Ready => "✓ ready",
                DriverHealth::NeedsAuth => {
                    attention_needed += 1;
                    "! needs login"
                }
                DriverHealth::Broken => {
                    attention_needed += 1;
                    "✗ broken"
                }
                DriverHealth::NotInstalled => "– not installed",
            };
            let ver = d
                .version
                .as_deref()
                .map(|v| extract_semver_str(v).unwrap_or_else(|| v.to_string()))
                .unwrap_or_else(|| "-".into());
            let models = if d.models.is_empty() {
                if d.supports_custom_model {
                    "custom".into()
                } else {
                    "-".into()
                }
            } else {
                format!("{}", d.models.len())
            };

            if check_updates {
                let update_col = match (d.version.as_deref(), updates_map.get(&d.name)) {
                    (Some(cur), Some(latest)) if is_newer_version(cur, latest) => {
                        updates_available += 1;
                        format!("↑ {latest} (available)")
                    }
                    (Some(_), Some(_)) => "✓ up to date".into(),
                    (None, Some(latest)) => format!("latest {latest}"),
                    _ => "-".into(),
                };
                println!(
                    "{:<18} {:<12} {:<15} {:<20} {:<24} {}",
                    machine_col, d.name, status, ver, update_col, models
                );
            } else {
                println!(
                    "{:<18} {:<12} {:<15} {:<22} {}",
                    machine_col, d.name, status, ver, models
                );
            }
        }
    }

    println!();
    if check_updates {
        if updates_available > 0 {
            println!(
                "{updates_available} update(s) available. Run `wisp upgrade all --node all` to update across all online machines."
            );
        } else {
            println!("All installed coding agents are up to date.");
        }
    } else {
        println!(
            "Tip: run `wisp agents --check-updates` to check latest versions, or `wisp upgrade all --node all`."
        );
    }
    if attention_needed > 0 {
        println!("Run `wisp setup <agent> [--node <machine>]` to fix agents that need sign-in or repair.");
    }
    Ok(())
}

pub async fn run_upgrade(
    client: &DaemonClient,
    driver: &str,
    node: Option<&str>,
) -> Result<()> {
    let target_driver = driver.trim().to_lowercase();
    let Some((label, shell_cmd)) = wisp_drivers::setup_command_for(&target_driver, "upgrade")
    else {
        return Err(anyhow!(
            "unknown agent '{target_driver}' (try: claude, codex, pi, acp, or all)"
        ));
    };

    let node_arg = node.map(str::trim).filter(|s| !s.is_empty());

    // Fleet-wide upgrade across every online paired machine
    if node_arg.map(|n| n.eq_ignore_ascii_case("all")).unwrap_or(false) {
        let peers: Vec<PeerInfo> = client.get_json("/api/peers").await?;
        let mut failed: Vec<String> = Vec::new();
        for peer in &peers {
            if !peer.is_local && !peer.online {
                println!("\n==> Skipping @{} (offline)", peer.label);
                continue;
            }
            println!("\n==> {} on @{}", label, peer.label);
            let target_id = if peer.is_local {
                None
            } else {
                Some(peer.endpoint_id.as_str())
            };
            match run_setup_ws(client, target_id, &target_driver, "upgrade").await {
                Ok(0) => println!("✓ @{} upgraded cleanly.", peer.label),
                Ok(code) => {
                    eprintln!("✗ @{} exited with code {code}", peer.label);
                    failed.push(peer.label.clone());
                }
                Err(err) => {
                    eprintln!("✗ @{} failed: {err}", peer.label);
                    failed.push(peer.label.clone());
                }
            }
        }
        if !failed.is_empty() {
            return Err(anyhow!(
                "upgrade failed on: {}",
                failed.join(", ")
            ));
        }
        return Ok(());
    }

    // Specific remote node or local running daemon -> stream through `/ws/setup-shell`
    let daemon_running = client.probe_info(None).await.is_some();
    if node_arg.is_some() || daemon_running {
        let code = run_setup_ws(client, node_arg, &target_driver, "upgrade").await?;
        if code != 0 {
            return Err(anyhow!("{label} exited with status {code}"));
        }
        return Ok(());
    }

    // Offline local fallback when daemon isn't running
    let ok = run_shell_interactive(label, shell_cmd)?;
    if !ok {
        return Err(anyhow!("{label} exited with a non-zero status"));
    }
    Ok(())
}

pub async fn run_setup(
    client: &DaemonClient,
    driver: Option<String>,
    action: Option<String>,
    node: Option<&str>,
) -> Result<()> {
    let node_arg = node.map(str::trim).filter(|s| !s.is_empty());
    if let Some(remote_node) = node_arg {
        let target_driver = driver
            .map(|d| d.trim().to_lowercase())
            .filter(|d| !d.is_empty())
            .ok_or_else(|| {
                anyhow!("specify an agent when using `--node`, e.g.: `wisp setup claude --node {remote_node}`")
            })?;

        let resolved_action = if let Some(a) = action {
            a.trim().to_lowercase()
        } else {
            let peers: Vec<PeerInfo> = client.get_json("/api/peers").await?;
            let peer = peers
                .iter()
                .find(|p| {
                    p.label.eq_ignore_ascii_case(remote_node)
                        || p.endpoint_id == remote_node
                        || p.endpoint_id.starts_with(remote_node)
                })
                .ok_or_else(|| anyhow!("unknown machine '{remote_node}'"))?;
            let diag = peer
                .drivers
                .iter()
                .find(|d| d.name == target_driver)
                .ok_or_else(|| anyhow!("unknown agent '{target_driver}' on @{}", peer.label))?;
            match diag.health {
                DriverHealth::Ready => {
                    println!(
                        "✓ {} is already ready on @{} ({}).",
                        diag.name,
                        peer.label,
                        diag.version.as_deref().unwrap_or("ok")
                    );
                    println!(
                        "  Pass `--action upgrade` to update or `--action login` to re-authenticate."
                    );
                    return Ok(());
                }
                DriverHealth::NeedsAuth => "login".into(),
                DriverHealth::NotInstalled | DriverHealth::Broken => "install".into(),
            }
        };

        if wisp_drivers::setup_command_for(&target_driver, &resolved_action).is_none() {
            return Err(anyhow!(
                "unsupported setup action '{target_driver}/{resolved_action}' (use --action install, upgrade, or login)"
            ));
        }

        let code = run_setup_ws(client, Some(remote_node), &target_driver, &resolved_action).await?;
        if code != 0 {
            return Err(anyhow!(
                "remote setup '{target_driver}/{resolved_action}' on {remote_node} exited with status {code}"
            ));
        }
        return Ok(());
    }

    let drivers = tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics())
        .await
        .context("agent diagnostics failed")?;

    let target_driver = match driver {
        Some(d) => d.trim().to_lowercase(),
        None => {
            println!("Select a coding agent to install, upgrade, repair, or sign in to:\n");
            let choices: Vec<_> = drivers.iter().filter(|d| d.name != "mock").collect();
            for (idx, d) in choices.iter().enumerate() {
                let status = match d.health {
                    DriverHealth::Ready => "ready",
                    DriverHealth::NeedsAuth => "sign in needed",
                    DriverHealth::Broken => "broken",
                    DriverHealth::NotInstalled => "not installed",
                };
                println!(
                    "  [{}] {:<8} ({}) — {}",
                    idx + 1,
                    d.name,
                    status,
                    d.status_detail.as_deref().unwrap_or(&d.description)
                );
            }
            if !std::io::stdin().is_terminal() {
                println!(
                    "\nPass an agent name directly, e.g.: `wisp setup claude` or `wisp setup codex`"
                );
                return Ok(());
            }
            print!("\nEnter number or name (q to cancel): ");
            let _ = std::io::stdout().flush();
            let mut line = String::new();
            std::io::stdin().read_line(&mut line)?;
            let trimmed = line.trim().to_lowercase();
            if trimmed.is_empty() || trimmed == "q" || trimmed == "quit" {
                return Ok(());
            }
            if let Ok(n) = trimmed.parse::<usize>() {
                if n >= 1 && n <= choices.len() {
                    choices[n - 1].name.clone()
                } else {
                    return Err(anyhow!("invalid choice '{trimmed}'"));
                }
            } else {
                trimmed
            }
        }
    };

    if let Some(explicit_action) = action {
        let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, &explicit_action)
            .ok_or_else(|| {
                anyhow!("unsupported setup action '{target_driver}/{explicit_action}' (use --action install, upgrade, or login)")
            })?;
        let ok = run_shell_interactive(label, cmd)?;
        if !ok {
            return Err(anyhow!("{label} exited with a non-zero status"));
        }
    } else {
        let diag = drivers
            .iter()
            .find(|d| d.name == target_driver)
            .ok_or_else(|| {
                anyhow!("unknown agent '{target_driver}' (try: claude, codex, pi, acp)")
            })?;

        match diag.health {
            DriverHealth::Ready => {
                println!(
                    "✓ {} is already installed and ready ({}).",
                    diag.name,
                    diag.version.as_deref().unwrap_or("ok")
                );
                println!(
                    "  Pass `--action upgrade` to update, `--action install` to reinstall, or `--action login` to re-authenticate."
                );
                return Ok(());
            }
            DriverHealth::NotInstalled | DriverHealth::Broken => {
                let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, "install")
                    .ok_or_else(|| {
                        anyhow!("no automatic installer registered for '{target_driver}'")
                    })?;
                let ok = run_shell_interactive(label, cmd)?;
                if !ok {
                    return Err(anyhow!("{label} failed"));
                }
                let fresh = tokio::task::spawn_blocking(|| {
                    DriverRegistry::default().refresh_diagnostics()
                })
                .await?;
                if let Some(updated) = fresh.iter().find(|d| d.name == target_driver) {
                    if updated.health == DriverHealth::NeedsAuth {
                        if let Some((login_label, login_cmd)) =
                            wisp_drivers::setup_command_for(&target_driver, "login")
                        {
                            let _ = run_shell_interactive(login_label, login_cmd)?;
                        }
                    }
                }
            }
            DriverHealth::NeedsAuth => {
                let (label, cmd) = wisp_drivers::setup_command_for(&target_driver, "login")
                    .ok_or_else(|| anyhow!("no login command registered for '{target_driver}'"))?;
                let ok = run_shell_interactive(label, cmd)?;
                if !ok {
                    return Err(anyhow!("{label} failed"));
                }
            }
        }
    }

    let verified =
        tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics()).await?;
    if let Some(d) = verified.iter().find(|d| d.name == target_driver) {
        let status = match d.health {
            DriverHealth::Ready => "✓ ready",
            DriverHealth::NeedsAuth => "! sign in still needed",
            DriverHealth::Broken => "✗ still broken",
            DriverHealth::NotInstalled => {
                "– not found on PATH yet (open a new shell or update PATH)"
            }
        };
        println!("\nStatus for {}: {status}", d.name);
        if let Some(detail) = &d.status_detail {
            println!("  {detail}");
        }
    }
    // Notify local daemon (if running) so Web UI and paired peers refresh immediately.
    if client.probe_info(None).await.is_some() {
        let _ = client
            .post_empty_json::<serde_json::Value>("/api/drivers/refresh")
            .await;
    }
    Ok(())
}

pub fn ssh_add_node_args(target: &str) -> Vec<&str> {
    vec!["--", target, "sh", "-s"]
}

pub async fn run_add_node(
    client: &DaemonClient,
    target: &str,
    node_name: Option<&str>,
    port: u16,
) -> Result<()> {
    let target = target.trim();
    if target.is_empty() {
        return Err(anyhow!("SSH target cannot be empty"));
    }

    println!("Creating pairing invite from local wisp ({})…", client.base);
    let resp: serde_json::Value = client
        .post_json("/api/pair", &serde_json::json!({ "ttl_secs": 300 }))
        .await?;
    let ticket = resp["ticket"]
        .as_str()
        .ok_or_else(|| anyhow!("wisp did not return a pairing ticket"))?;

    let before_peers: Vec<PeerInfo> = client.get_json("/api/peers").await.unwrap_or_default();
    let before_ids: std::collections::HashSet<String> =
        before_peers.into_iter().map(|p| p.endpoint_id).collect();

    let node_flag = node_name
        .map(|n| format!(" --node-name {}", shell_single_quote(n)))
        .unwrap_or_default();
    let quoted_ticket = shell_single_quote(ticket);

    let remote_script = format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
if ! command -v wisp >/dev/null 2>&1; then
  echo "[remote] Installing wisp..."
  curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh
fi
WISP_BIN="$(command -v wisp)"
mkdir -p "$HOME/.wisp"
if ! curl -fsS "http://127.0.0.1:{port}/api/info" >/dev/null 2>&1; then
  echo "[remote] Starting wisp on 127.0.0.1:{port}..."
  nohup "$WISP_BIN" daemon --bind "127.0.0.1:{port}"{node_flag} >"$HOME/.wisp/daemon.log" 2>&1 </dev/null &
  i=0
  while [ "$i" -lt 30 ]; do
    if curl -fsS "http://127.0.0.1:{port}/api/info" >/dev/null 2>&1; then
      break
    fi
    i=$((i + 1))
    sleep 0.5
  done
fi
echo "[remote] Pairing with local machine..."
"$WISP_BIN" --daemon "http://127.0.0.1:{port}" join {quoted_ticket}
"#
    );

    println!("Connecting to {target} over SSH…");
    let mut child = std::process::Command::new("ssh")
        .args(ssh_add_node_args(target))
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .with_context(|| format!("failed to launch `ssh -- {target}`"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(remote_script.as_bytes())?;
    }
    let status = child.wait()?;
    if !status.success() {
        return Err(anyhow!(
            "SSH setup failed on {target} (exit code {:?})",
            status.code()
        ));
    }

    for _ in 0..10 {
        if let Ok(peers) = client.get_json::<Vec<PeerInfo>>("/api/peers").await {
            if let Some(added) = peers
                .iter()
                .find(|p| !p.is_local && !before_ids.contains(&p.endpoint_id))
            {
                println!(
                    "\n✓ Connected @{} ({}) — ready to start or move sessions!",
                    added.label,
                    &added.endpoint_id[..added.endpoint_id.len().min(12)]
                );
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    println!("\n✓ Remote machine paired! Run `wisp peers` to verify.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_add_node_args_includes_end_of_options_separator() {
        let args = ssh_add_node_args("-oProxyCommand=evil");
        assert_eq!(args, vec!["--", "-oProxyCommand=evil", "sh", "-s"]);
    }
}

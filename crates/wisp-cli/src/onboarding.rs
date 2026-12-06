use crate::client::DaemonClient;
use anyhow::{Context, Result, anyhow};
use std::io::{IsTerminal, Write};
use std::process::Stdio;
use std::time::Duration;
use wisp_drivers::DriverRegistry;
use wisp_proto::{DriverHealth, PeerInfo};

pub fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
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
        println!("  {icon} {:<8} {:<15} {:<16}", d.name, label, ver);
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

pub async fn run_setup(driver: Option<String>, action: Option<String>) -> Result<()> {
    let drivers = tokio::task::spawn_blocking(|| DriverRegistry::default().refresh_diagnostics())
        .await
        .context("agent diagnostics failed")?;

    let target_driver = match driver {
        Some(d) => d.trim().to_lowercase(),
        None => {
            println!("Select a coding agent to install, repair, or sign in to:\n");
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
                anyhow!("unsupported setup action '{target_driver}/{explicit_action}' (use --action install or --action login)")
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
                    "  Pass `--action install` to reinstall or `--action login` to re-authenticate."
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

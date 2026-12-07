use crate::client::DaemonClient;
use anyhow::{Context, Result, anyhow};
use clap::Subcommand;
use std::net::SocketAddr;
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::process::Stdio;

#[derive(Subcommand)]
pub enum ServiceAction {
    /// Install & start wisp as a background user service (macOS LaunchAgent / Linux systemd).
    Install {
        #[arg(long, default_value = "127.0.0.1:7420")]
        bind: SocketAddr,
        /// Bind 0.0.0.0 so phones/tablets on Wi-Fi or Tailscale can connect immediately.
        #[arg(long)]
        remote: bool,
        #[arg(long)]
        node_name: Option<String>,
        #[arg(long)]
        local_only: bool,
    },
    /// Stop and remove the background user service.
    Uninstall,
    /// Show whether the background user service is running.
    Status,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn systemd_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

pub async fn run_service_cmd(client: &DaemonClient, action: ServiceAction) -> Result<()> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("HOME environment variable is not set"))?;

    #[cfg(target_os = "macos")]
    {
        let plist_dir = home.join("Library/LaunchAgents");
        let plist_path = plist_dir.join("dev.wisp.daemon.plist");
        let log_dir = home.join(".wisp");
        let log_path = log_dir.join("daemon.log");

        match action {
            ServiceAction::Install {
                mut bind,
                remote,
                node_name,
                local_only,
            } => {
                if remote && bind.ip().is_loopback() {
                    bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
                }
                let exe = std::env::current_exe().context("failed resolving wisp binary path")?;
                std::fs::create_dir_all(&plist_dir)?;
                std::fs::create_dir_all(&log_dir)?;

                let mut args = vec![
                    exe.display().to_string(),
                    "daemon".to_string(),
                    "--bind".to_string(),
                    bind.to_string(),
                ];
                if let Some(name) = node_name {
                    args.push("--node-name".to_string());
                    args.push(name);
                }
                if local_only {
                    args.push("--local-only".to_string());
                }
                let args_xml: String = args
                    .iter()
                    .map(|a| format!("    <string>{}</string>\n", xml_escape(a)))
                    .collect();
                let env_path = format!(
                    "{}/.local/bin:{}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                    home.display(),
                    home.display()
                );

                let plist = format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.wisp.daemon</string>
  <key>ProgramArguments</key>
  <array>
{args_xml}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>{}</string>
  <key>StandardErrorPath</key>
  <string>{}</string>
</dict>
</plist>
"#,
                    xml_escape(&env_path),
                    xml_escape(&log_path.display().to_string()),
                    xml_escape(&log_path.display().to_string()),
                );
                std::fs::write(&plist_path, plist)?;
                let _ = std::process::Command::new("launchctl")
                    .args(["unload", "-w", &plist_path.display().to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let st = std::process::Command::new("launchctl")
                    .args(["load", "-w", &plist_path.display().to_string()])
                    .status()
                    .context("failed running launchctl load")?;
                if !st.success() {
                    return Err(anyhow!("launchctl load failed (exit {:?})", st.code()));
                }
                println!("✓ Installed & started LaunchAgent: {}", plist_path.display());
                println!("  Web UI: http://127.0.0.1:{}/", bind.port());
                println!("  Logs:   {}", log_path.display());
            }
            ServiceAction::Uninstall => {
                if plist_path.exists() {
                    let _ = std::process::Command::new("launchctl")
                        .args(["unload", "-w", &plist_path.display().to_string()])
                        .status();
                    std::fs::remove_file(&plist_path)?;
                    println!("✓ Removed LaunchAgent: {}", plist_path.display());
                } else {
                    println!("No LaunchAgent installed at {}", plist_path.display());
                }
            }
            ServiceAction::Status => {
                println!(
                    "LaunchAgent plist: {} ({})",
                    plist_path.display(),
                    if plist_path.exists() {
                        "installed"
                    } else {
                        "not installed"
                    }
                );
                let out = std::process::Command::new("launchctl")
                    .args(["list", "dev.wisp.daemon"])
                    .output();
                match out {
                    Ok(o) if o.status.success() => println!("launchctl:         loaded"),
                    _ => println!("launchctl:         not loaded"),
                }
                check_daemon_http_status(client).await;
            }
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let unit_dir = home.join(".config/systemd/user");
        let unit_path = unit_dir.join("wisp.service");
        match action {
            ServiceAction::Install {
                mut bind,
                remote,
                node_name,
                local_only,
            } => {
                if remote && bind.ip().is_loopback() {
                    bind = SocketAddr::from(([0, 0, 0, 0], bind.port()));
                }
                let exe = std::env::current_exe().context("failed resolving wisp binary path")?;
                std::fs::create_dir_all(&unit_dir)?;

                let mut exec = format!(
                    "{} daemon --bind {}",
                    systemd_quote(&exe.display().to_string()),
                    bind
                );
                if let Some(name) = node_name {
                    exec.push_str(&format!(" --node-name {}", systemd_quote(&name)));
                }
                if local_only {
                    exec.push_str(" --local-only");
                }
                let unit = format!(
                    r#"[Unit]
Description=wisp Coding Agent Service
After=network-online.target

[Service]
ExecStart={exec}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"#
                );
                std::fs::write(&unit_path, unit)?;
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "daemon-reload"])
                    .status();
                let st = std::process::Command::new("systemctl")
                    .args(["--user", "enable", "--now", "wisp.service"])
                    .status()
                    .context("failed running systemctl --user enable --now wisp.service")?;
                if !st.success() {
                    return Err(anyhow!("systemctl enable failed (exit {:?})", st.code()));
                }
                println!(
                    "✓ Installed & started systemd user service: {}",
                    unit_path.display()
                );
                println!("  Web UI: http://127.0.0.1:{}/", bind.port());
            }
            ServiceAction::Uninstall => {
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "disable", "--now", "wisp.service"])
                    .status();
                if unit_path.exists() {
                    std::fs::remove_file(&unit_path)?;
                }
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "daemon-reload"])
                    .status();
                println!("✓ Removed systemd user service: {}", unit_path.display());
            }
            ServiceAction::Status => {
                println!(
                    "systemd unit: {} ({})",
                    unit_path.display(),
                    if unit_path.exists() {
                        "installed"
                    } else {
                        "not installed"
                    }
                );
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "status", "wisp.service", "--no-pager"])
                    .status();
                check_daemon_http_status(client).await;
            }
        }
        return Ok(());
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (client, action, home);
        Err(anyhow!(
            "`wisp service` is supported on macOS (LaunchAgent) and Linux (systemd user unit)."
        ))
    }
}

async fn check_daemon_http_status(client: &DaemonClient) {
    match client.probe_info(None).await {
        Some(info) => {
            println!(
                "HTTP API:          online (@{} at {})",
                info.node_name, client.base
            );
        }
        None => println!("HTTP API:          offline ({})", client.base),
    }
}

#[cfg(target_os = "macos")]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_quote_escapes_quotes_and_spaces() {
        assert_eq!(
            systemd_quote("/opt/my dir/wisp \"v1\""),
            "\"/opt/my dir/wisp \\\"v1\\\"\""
        );
    }
}

use crate::acp::{AcpLaunchConfig, start_acp_session};
use crate::teleport::home_dir;
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, extract_semver_str, is_newer_version,
    resolve_binary_path, run_probe_cmd_env,
};
use anyhow::{Result, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use tokio::sync::mpsc;
use wisp_proto::{DriverHealth, ModelOption};

const MIN_ACP_VERSION: &str = "1.5.0";
const RECOMMENDED_ACP_VERSION: &str = "1.5.26";

/// Official Google Antigravity CLI (`agy`) driver backed by built-in `agy acp` (ACP v1 JSON-RPC 2.0).
///
/// Runs the unmodified `agy acp` binary directly on each machine with the user's own login
/// (Google AI Free/Plus/Pro/Ultra, Gemini Enterprise, `GEMINI_API_KEY`, or GCP ADC). Never reads
/// or proxies OAuth tokens and never strips Antigravity's built-in system prompt or tools.
pub struct AntigravityDriver {
    pub binary: String,
    /// Optional override for Antigravity CLI config dir (defaults to `~/.gemini/antigravity-cli`).
    pub config_dir: Option<PathBuf>,
}

impl Default for AntigravityDriver {
    fn default() -> Self {
        let binary = if let Ok(explicit) = std::env::var("WISP_ANTIGRAVITY_BIN") {
            explicit
        } else if binary_in_path("agy") {
            "agy".into()
        } else {
            let local_bin = home_dir().join(".local/bin/agy");
            if local_bin.is_file() {
                local_bin.display().to_string()
            } else {
                "agy".into()
            }
        };
        Self {
            binary,
            config_dir: None,
        }
    }
}

impl AntigravityDriver {
    fn effective_config_dir(&self) -> PathBuf {
        if let Some(ref dir) = self.config_dir {
            return dir.clone();
        }
        home_dir().join(".gemini").join("antigravity-cli")
    }

    fn resolved_binary(&self) -> String {
        if binary_in_path(&self.binary) {
            return self.binary.clone();
        }
        if self.binary == "agy" {
            let local_bin = home_dir().join(".local/bin/agy");
            if local_bin.is_file() {
                return local_bin.display().to_string();
            }
        }
        self.binary.clone()
    }

    fn base_env(&self) -> Vec<(String, String)> {
        let mut env = vec![("AGY_CLI_DISABLE_AUTO_UPDATE".to_string(), "true".to_string())];
        if should_force_file_token_storage() {
            env.push(("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_string(), "1".to_string()));
        }
        env
    }

    fn read_settings_defaults(&self) -> (Option<String>, Option<String>, Option<String>) {
        let settings_path = self.effective_config_dir().join("settings.json");
        let val: Option<Value> = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());
        let model = val
            .as_ref()
            .and_then(|v| v.get("model").or_else(|| v.get("defaultModel")))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let effort = val
            .as_ref()
            .and_then(|v| {
                v.get("thoughtLevel")
                    .or_else(|| v.get("thought_level"))
                    .or_else(|| v.get("reasoningEffort"))
            })
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let provider = val
            .as_ref()
            .and_then(|v| v.get("modelProvider"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        (model, effort, provider)
    }

    fn catalog_cache_path() -> PathBuf {
        home_dir()
            .join(".wisp")
            .join("cache")
            .join("antigravity-models.json")
    }

    fn build_catalog(&self, live_slugs: Option<&[String]>) -> DriverModelCatalog {
        let (cfg_model, cfg_effort, _) = self.read_settings_defaults();

        if let Some(slugs) = live_slugs {
            if !slugs.is_empty() {
                let cache_path = Self::catalog_cache_path();
                if let Some(parent) = cache_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Ok(raw) = serde_json::to_string_pretty(&slugs) {
                    let _ = std::fs::write(&cache_path, raw);
                }
                return catalog_from_slugs(slugs, cfg_model.as_deref(), cfg_effort.as_deref());
            }
        }

        if let Ok(raw) = std::fs::read_to_string(Self::catalog_cache_path()) {
            if let Ok(cached) = serde_json::from_str::<Vec<String>>(&raw) {
                if !cached.is_empty() {
                    return catalog_from_slugs(&cached, cfg_model.as_deref(), cfg_effort.as_deref());
                }
            }
        }

        default_antigravity_catalog(cfg_model.as_deref(), cfg_effort.as_deref())
    }
}

/// Use file token storage on headless Linux (no D-Bus session keyring) while preserving default
/// Keychain/keyring logins on macOS and desktop Linux.
fn should_force_file_token_storage() -> bool {
    if let Ok(v) = std::env::var("WISP_ANTIGRAVITY_FORCE_FILE_TOKEN") {
        let clean = v.trim().to_ascii_lowercase();
        if matches!(clean.as_str(), "1" | "true" | "yes") {
            return true;
        }
        if matches!(clean.as_str(), "0" | "false" | "no") {
            return false;
        }
    }
    #[cfg(target_os = "linux")]
    {
        std::env::var("DBUS_SESSION_BUS_ADDRESS")
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

pub(crate) fn map_antigravity_permission_mode(mode: &str) -> Option<&'static str> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "ask" | "manual" | "default" => Some("default"),
        "accept_edits" | "acceptedits" | "accept-edits" => Some("accept-edits"),
        "auto" => Some("auto"),
        "plan" => Some("plan"),
        // `bypass` is handled via `--dangerously-skip-permissions` on process spawn.
        "bypass" | "full_access" | "bypasspermissions" => None,
        _ => None,
    }
}

fn antigravity_permission_modes() -> Vec<String> {
    vec![
        "auto".into(),
        "accept_edits".into(),
        "ask".into(),
        "plan".into(),
        "bypass".into(),
    ]
}

fn is_orchestrator_model(id: &str) -> bool {
    id.to_ascii_lowercase().contains("orchestrator")
}

/// Split a combined Antigravity model slug (e.g. `gemini-4-neon-xhigh`) into `(base_id, Some(effort))`.
/// Leaves Orchestrator models and bare model slugs untouched.
fn split_combined_model_slug(raw: &str) -> (String, Option<String>) {
    let clean = raw.trim();
    if is_orchestrator_model(clean) {
        return (clean.to_string(), None);
    }
    for suffix in ["-minimal", "-low", "-medium", "-high", "-xhigh", "-max"] {
        if let Some(base) = clean.strip_suffix(suffix) {
            if !base.is_empty() {
                return (base.to_string(), Some(suffix[1..].to_string()));
            }
        }
    }
    (clean.to_string(), None)
}

fn humanize_antigravity_slug(id: &str) -> String {
    match id {
        "gemini-4-neon" => "Gemini 4 Neon".into(),
        "gemini-4-carbon" => "Gemini 4 Carbon".into(),
        "gemini-4-hydrogen" => "Gemini 4 Hydrogen".into(),
        "gemini-4-argon" => "Gemini 4 Argon".into(),
        "gemini-pro-orchestrator-neon" => "Orchestrator (Neon)".into(),
        "gemini-pro-orchestrator" => "Orchestrator (Carbon)".into(),
        "gemini-pro-orchestrator-argon" => "Orchestrator (Argon)".into(),
        "claude-opus-5-5" => "Claude Opus 5.5".into(),
        "claude-sonnet-5-5" => "Claude Sonnet 5.5".into(),
        "gemini-3.8-flash" => "Gemini 3.8 Flash".into(),
        "gemini-3.7-flash" => "Gemini 3.7 Flash".into(),
        "gemini-3.1-pro" => "Gemini 3.1 Pro".into(),
        other => other
            .split('-')
            .filter(|p| !p.is_empty())
            .map(|p| {
                let mut ch = p.chars();
                match ch.next() {
                    Some(first) => format!("{}{}", first.to_ascii_uppercase(), ch.as_str()),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn effort_rank(level: &str) -> usize {
    match level {
        "minimal" => 0,
        "low" => 1,
        "medium" => 2,
        "high" => 3,
        "xhigh" => 4,
        "max" => 5,
        _ => 10,
    }
}

/// Group raw slugs from `agy models` into de-combined `ModelOption` entries with separate effort levels.
pub(crate) fn catalog_from_slugs(
    slugs: &[String],
    cfg_model: Option<&str>,
    cfg_effort: Option<&str>,
) -> DriverModelCatalog {
    let default_base = cfg_model.map(|m| split_combined_model_slug(m).0);
    let mut order: Vec<String> = Vec::new();
    let mut efforts_by_base: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut all_efforts: Vec<String> = Vec::new();

    for raw in slugs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (base, effort) = split_combined_model_slug(trimmed);
        if !efforts_by_base.contains_key(&base) {
            order.push(base.clone());
            efforts_by_base.insert(base.clone(), Vec::new());
        }
        if let Some(eff) = effort {
            if let Some(list) = efforts_by_base.get_mut(&base) {
                if !list.iter().any(|e| e == &eff) {
                    list.push(eff.clone());
                }
            }
            if !all_efforts.iter().any(|e| e == &eff) {
                all_efforts.push(eff);
            }
        }
    }

    all_efforts.sort_by_key(|e| effort_rank(e));
    let fallback_efforts = vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ];

    let models: Vec<ModelOption> = order
        .into_iter()
        .enumerate()
        .map(|(idx, id)| {
            let mut effs = efforts_by_base.remove(&id).unwrap_or_default();
            effs.sort_by_key(|e| effort_rank(e));
            let is_orch = is_orchestrator_model(&id);
            let effort_levels = if is_orch {
                Vec::new()
            } else if effs.is_empty() {
                fallback_efforts.clone()
            } else {
                effs
            };
            let default_effort = if is_orch {
                None
            } else {
                cfg_effort
                    .map(String::from)
                    .or_else(|| {
                        if effort_levels.iter().any(|e| e == "medium") {
                            Some("medium".into())
                        } else {
                            effort_levels.first().cloned()
                        }
                    })
            };
            let is_default = default_base
                .as_deref()
                .map(|b| b == id)
                .unwrap_or(idx == 0);
            ModelOption {
                label: humanize_antigravity_slug(&id),
                description: if is_orch {
                    Some("Dual planner + executor orchestrator".into())
                } else {
                    None
                },
                id,
                effort_levels,
                default_effort,
                is_default,
            }
        })
        .collect();

    DriverModelCatalog {
        models,
        effort_levels: if all_efforts.is_empty() {
            fallback_efforts
        } else {
            all_efforts
        },
        permission_modes: antigravity_permission_modes(),
        supports_custom_model: true,
    }
}

fn default_antigravity_catalog(
    cfg_model: Option<&str>,
    cfg_effort: Option<&str>,
) -> DriverModelCatalog {
    let efforts = vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ];
    let default_base = cfg_model.map(|m| split_combined_model_slug(m).0);
    let models = vec![
        ModelOption {
            id: "gemini-4-neon".into(),
            label: "Gemini 4 Neon".into(),
            description: Some("Frontier reasoning & agentic coding".into()),
            effort_levels: efforts.clone(),
            default_effort: cfg_effort.map(String::from).or_else(|| Some("medium".into())),
            is_default: default_base.as_deref().map(|m| m == "gemini-4-neon").unwrap_or(true),
        },
        ModelOption {
            id: "gemini-4-carbon".into(),
            label: "Gemini 4 Carbon".into(),
            description: Some("Fast everyday coding & iteration".into()),
            effort_levels: efforts.clone(),
            default_effort: cfg_effort.map(String::from).or_else(|| Some("medium".into())),
            is_default: default_base.as_deref() == Some("gemini-4-carbon"),
        },
        ModelOption {
            id: "gemini-4-hydrogen".into(),
            label: "Gemini 4 Hydrogen".into(),
            description: Some("Lightweight rapid edits".into()),
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            default_effort: Some("low".into()),
            is_default: default_base.as_deref() == Some("gemini-4-hydrogen"),
        },
        ModelOption {
            id: "gemini-pro-orchestrator-neon".into(),
            label: "Orchestrator (Neon)".into(),
            description: Some("Dual planner + executor orchestrator".into()),
            effort_levels: Vec::new(),
            default_effort: None,
            is_default: default_base.as_deref() == Some("gemini-pro-orchestrator-neon"),
        },
        ModelOption {
            id: "gemini-pro-orchestrator".into(),
            label: "Orchestrator (Carbon)".into(),
            description: Some("Balanced dual planner + executor".into()),
            effort_levels: Vec::new(),
            default_effort: None,
            is_default: default_base.as_deref() == Some("gemini-pro-orchestrator"),
        },
        ModelOption {
            id: "gemini-3.8-flash".into(),
            label: "Gemini 3.8 Flash".into(),
            description: Some("Fast Gemini Flash model".into()),
            effort_levels: vec!["low".into(), "medium".into(), "high".into()],
            default_effort: Some("medium".into()),
            is_default: default_base.as_deref() == Some("gemini-3.8-flash"),
        },
    ];
    DriverModelCatalog {
        models,
        effort_levels: efforts,
        permission_modes: antigravity_permission_modes(),
        supports_custom_model: true,
    }
}

/// Extract model slugs from `agy models` stdout (supports both JSON output and plain line/table output).
fn parse_agy_models_output(stdout: &str) -> Vec<String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        let arr = val
            .as_array()
            .or_else(|| val.get("models").and_then(Value::as_array))
            .or_else(|| val.get("availableModels").and_then(Value::as_array));
        if let Some(items) = arr {
            let mut slugs = Vec::new();
            for item in items {
                let slug = item
                    .as_str()
                    .or_else(|| item.get("id").and_then(Value::as_str))
                    .or_else(|| item.get("modelId").and_then(Value::as_str))
                    .or_else(|| item.get("slug").and_then(Value::as_str));
                if let Some(s) = slug.map(str::trim).filter(|s| !s.is_empty()) {
                    slugs.push(s.to_string());
                }
            }
            if !slugs.is_empty() {
                return slugs;
            }
        }
    }

    let mut slugs = Vec::new();
    for line in trimmed.lines() {
        let l = line.trim().trim_start_matches(['*', '-', '•', ' ']);
        if l.is_empty()
            || l.starts_with("MODEL")
            || l.starts_with("Available")
            || l.starts_with("---")
        {
            continue;
        }
        if let Some(token) = l.split_whitespace().next() {
            let clean = token.trim_matches(|c: char| matches!(c, '`' | '"' | '\'' | ',' | ':'));
            if clean.contains('-')
                && clean
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
            {
                slugs.push(clean.to_string());
            }
        }
    }
    slugs
}

#[async_trait]
impl AgentDriver for AntigravityDriver {
    fn name(&self) -> &'static str {
        "antigravity"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "Google Antigravity CLI via built-in `agy acp` (BYOS Google AI Pro/Ultra, Enterprise, or API key)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: false,
            native_teleport: false,
            supports_compaction: true,
            supports_images: true,
        }
    }

    fn is_available(&self) -> bool {
        binary_in_path(&self.resolved_binary())
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.build_catalog(None))
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd =
            Some("curl -fsSL https://antigravity.google/cli/install.sh | bash".to_string());
        let upgrade_cmd = Some("agy update".to_string());
        let login_cmd = Some("agy acp --login".to_string());
        let bin = self.resolved_binary();
        let Some(path) = resolve_binary_path(&bin) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some(
                    "Antigravity CLI (`agy`) not found on PATH — install from antigravity.google"
                        .into(),
                ),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog: self.build_catalog(None),
            };
        };
        let path_str = path.display().to_string();
        let env_pairs = self.base_env();
        let env_refs: Vec<(&str, &str)> = env_pairs
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        let ver_out = run_probe_cmd_env(&path_str, &["--version"], &env_refs, 2500);
        let ok = ver_out.as_ref().map(|o| o.status.success()).unwrap_or(false);
        if !ok {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some("`agy --version` failed".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog: self.build_catalog(None),
            };
        }
        let version = ver_out
            .as_ref()
            .and_then(crate::extract_probe_version)
            .and_then(|raw| extract_semver_str(&raw).or(Some(raw)));

        if let Some(ref ver) = version {
            if is_newer_version(ver, MIN_ACP_VERSION) {
                return DriverDiagnostic {
                    available: false,
                    health: DriverHealth::Broken,
                    version: Some(ver.clone()),
                    binary_path: Some(path_str),
                    status_detail: Some(format!(
                        "Antigravity CLI {ver} does not include built-in ACP (requires >= {MIN_ACP_VERSION}) — run `wisp upgrade antigravity`"
                    )),
                    install_command: install_cmd,
                    upgrade_command: upgrade_cmd,
                    login_command: login_cmd,
                    catalog: self.build_catalog(None),
                };
            }
        }

        // ToS-safe auth check (never reads token contents or keyring secrets).
        let (_, _, model_provider) = self.read_settings_defaults();
        let has_api_env = (std::env::var("GEMINI_API_KEY")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
            && model_provider
                .as_deref()
                .map(|p| p.eq_ignore_ascii_case("gemini"))
                .unwrap_or(true))
            || std::env::var("GOOGLE_CLOUD_PROJECT")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
        let token_file_exists = std::fs::metadata(
            self.effective_config_dir()
                .join("antigravity-oauth-token"),
        )
        .map(|m| m.is_file() && m.len() > 2)
        .unwrap_or(false);

        let models_probe = run_probe_cmd_env(&path_str, &["models"], &env_refs, 6000);
        let (probe_authed, live_slugs) = match models_probe {
            Some(ref out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let slugs = parse_agy_models_output(&stdout);
                (true, if slugs.is_empty() { None } else { Some(slugs) })
            }
            Some(ref out) => {
                let combined = format!(
                    "{} {}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .to_ascii_lowercase();
                let auth_err = combined.contains("login")
                    || combined.contains("auth")
                    || combined.contains("sign in")
                    || combined.contains("credential")
                    || combined.contains("unauthorized");
                (!auth_err && (has_api_env || token_file_exists), None)
            }
            None => (has_api_env || token_file_exists, None),
        };

        let authed = probe_authed || has_api_env || token_file_exists;
        let catalog = self.build_catalog(live_slugs.as_deref());
        let upgrade_note = version
            .as_deref()
            .filter(|v| is_newer_version(v, RECOMMENDED_ACP_VERSION))
            .map(|v| format!(" (upgrade {v} → >= {RECOMMENDED_ACP_VERSION} recommended)"));

        DriverDiagnostic {
            available: true,
            health: if authed {
                DriverHealth::Ready
            } else {
                DriverHealth::NeedsAuth
            },
            version,
            binary_path: Some(path_str),
            status_detail: Some(if authed {
                format!("Ready{}", upgrade_note.unwrap_or_default())
            } else {
                "Installed — sign in with `agy acp --login`".into()
            }),
            install_command: install_cmd,
            upgrade_command: upgrade_cmd,
            login_command: login_cmd,
            catalog,
        }
    }

    async fn start(
        &self,
        mut ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let bin = self.resolved_binary();
        if !binary_in_path(&bin) {
            bail!(
                "Antigravity CLI (`agy`) not found on PATH — install via `wisp setup antigravity`"
            );
        }

        let mut args = vec!["acp".to_string()];
        let is_bypass = ctx
            .permission_mode
            .as_deref()
            .map(|m| {
                let clean = m.trim().to_ascii_lowercase();
                matches!(
                    clean.as_str(),
                    "bypass" | "full_access" | "bypasspermissions"
                )
            })
            .unwrap_or(false);
        if is_bypass {
            args.push("--dangerously-skip-permissions".to_string());
        }

        // Orchestrator models reject `thought_level` overrides.
        if ctx
            .model
            .as_deref()
            .map(is_orchestrator_model)
            .unwrap_or(false)
        {
            ctx.effort = None;
        }

        let session_meta = ctx.mcp.as_ref().map(|_| {
            json!({
                "antigravity": {
                    "eagerMcpServers": ["wisp"]
                }
            })
        });

        start_acp_session(
            AcpLaunchConfig {
                driver_label: "antigravity".into(),
                binary: bin,
                args,
                env: self.base_env(),
                session_meta,
                mode_mapper: map_antigravity_permission_mode,
                bypass_requires_recycle: true,
            },
            ctx,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_decombines_model_and_effort_slugs_and_guards_orchestrator() {
        let slugs: Vec<String> = vec![
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-pro-orchestrator-neon",
            "gemini-4-carbon-high",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        let cat = catalog_from_slugs(&slugs, Some("gemini-4-neon-high"), Some("high"));
        assert_eq!(cat.models.len(), 3);
        assert_eq!(cat.models[0].id, "gemini-4-neon");
        assert_eq!(cat.models[0].label, "Gemini 4 Neon");
        assert!(cat.models[0].is_default);
        assert_eq!(
            cat.models[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );

        assert_eq!(cat.models[1].id, "gemini-pro-orchestrator-neon");
        assert!(cat.models[1].effort_levels.is_empty());
        assert_eq!(cat.models[1].default_effort, None);

        assert_eq!(cat.models[2].id, "gemini-4-carbon");
        assert_eq!(cat.models[2].effort_levels, vec!["high"]);
    }

    #[test]
    fn antigravity_permission_mode_mapping() {
        assert_eq!(map_antigravity_permission_mode("ask"), Some("default"));
        assert_eq!(
            map_antigravity_permission_mode("accept_edits"),
            Some("accept-edits")
        );
        assert_eq!(map_antigravity_permission_mode("auto"), Some("auto"));
        assert_eq!(map_antigravity_permission_mode("plan"), Some("plan"));
        assert_eq!(map_antigravity_permission_mode("bypass"), None);
    }
}

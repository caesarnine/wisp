use crate::teleport::{
    Tier1StateEnvelope, find_file_recursive, home_dir, normalize_path_str,
    remap_workspace_in_jsonl,
};
use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext, binary_in_path, normalize_tool_kind,
    resolve_binary_path, run_probe_cmd,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, mpsc, oneshot};
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverHealth, InteractivePromptKind,
    InteractiveQuestion, InteractiveQuestionOption, ModelOption, PlanItem, PlanItemStatus,
    PromptMode, TokenUsage, ToolDeltaStream, new_turn_id,
};

/// Subprocess adapter driving OpenAI Codex via `codex app-server --listen stdio://` JSON-RPC 2.0.
pub struct CodexDriver {
    pub binary: String,
    /// Optional override for `CODEX_HOME` (defaults to env `CODEX_HOME` or `~/.codex`).
    pub config_dir: Option<PathBuf>,
}

impl Default for CodexDriver {
    fn default() -> Self {
        Self {
            binary: "codex".into(),
            config_dir: None,
        }
    }
}

struct CodexBinaries {
    candidates: Vec<(PathBuf, Option<SystemTime>, u64)>,
    selected: String,
    checked: Instant,
}

fn codex_override() -> Option<String> {
    std::env::var("WISP_CODEX_BIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
}

fn codex_candidates() -> [String; 5] {
    [
        "codex".into(),
        home_dir().join(".local/bin/codex").display().to_string(),
        "/Applications/Codex.app/Contents/Resources/codex".into(),
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
            .into(),
        "/Applications/ChatGPT.app/Contents/Resources/codex".into(),
    ]
}

fn resolve_default_codex_binary() -> String {
    if let Some(explicit) = codex_override() {
        return explicit;
    }
    // A desktop installation and a shell installation often share CODEX_HOME.
    // Pick the newest working CLI for both discovery and execution. An explicit
    // override above always wins, including a pinned toolchain.
    let names = codex_candidates();
    let candidates = names.each_ref().map(String::as_str);
    // The daemon resolves the CLI for health checks, discovery and every
    // session start. Avoid spawning all installations again for each call.
    static CACHE: OnceLock<std::sync::Mutex<Option<CodexBinaries>>> = OnceLock::new();
    let mut binaries = Vec::new();
    for path in candidates {
        let Some(binary) = resolve_binary_path(path) else {
            continue;
        };
        let Ok(meta) = binary.metadata() else {
            continue;
        };
        let signature = (binary, meta.modified().ok(), meta.len());
        if !binaries.contains(&signature) {
            binaries.push(signature);
        }
    }
    if binaries.len() < 2 {
        return candidates
            .into_iter()
            .find(|p| binary_in_path(p))
            .unwrap_or("codex")
            .to_owned();
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Ok(guard) = cache.lock()
        && let Some(found) = guard.as_ref()
        && found.candidates == binaries
        && found.checked.elapsed() < Duration::from_secs(60)
    {
        return found.selected.clone();
    }
    let mut best: Option<(&str, String)> = None;
    for path in candidates {
        if !binary_in_path(path) {
            continue;
        }
        let Some(out) = run_probe_cmd(path, &["--version"], 2500).filter(|o| o.status.success())
        else {
            continue;
        };
        let version = crate::extract_probe_version(&out).unwrap_or_default();
        if best.as_ref().is_none_or(|(_, current)| {
            current.is_empty() || crate::is_newer_version(current, &version)
        }) {
            best = Some((path, version));
        }
    }
    let selected = best
        .map(|(p, _)| p.to_owned())
        .unwrap_or_else(|| "codex".into());
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(CodexBinaries {
            candidates: binaries,
            selected: selected.clone(),
            checked: Instant::now(),
        });
    }
    selected
}

impl CodexDriver {
    fn effective_codex_home(&self) -> PathBuf {
        if let Some(ref dir) = self.config_dir {
            return dir.clone();
        }
        std::env::var("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home_dir().join(".codex"))
    }

    fn resolved_binary(&self) -> String {
        if self.binary == "codex" {
            resolve_default_codex_binary()
        } else {
            self.binary.clone()
        }
    }

    fn build_catalog(&self) -> DriverModelCatalog {
        let codex_home = self.effective_codex_home();
        let (cfg_model, cfg_effort, custom_provider) =
            read_codex_config_defaults(&codex_home.join("config.toml"));
        // A different provider may have its own names and authentication.
        if custom_provider {
            return default_codex_catalog(cfg_model.as_deref(), cfg_effort.as_deref());
        }
        if let Some(cat) = parse_codex_models_cache(
            &codex_home.join("models_cache.json"),
            cfg_model.as_deref(),
            cfg_effort.as_deref(),
        ) {
            return cat;
        }
        if cfg_model.is_some() {
            return default_codex_catalog(cfg_model.as_deref(), cfg_effort.as_deref());
        }
        if !self.is_available() {
            // An unpublished catalog and a missing CLI are different cases.
            // A cold fork can still retain an explicit model for later.
            return DriverModelCatalog {
                permission_modes: codex_permission_modes(),
                supports_custom_model: true,
                ..Default::default()
            };
        }
        fallback_openai_catalog()
    }
}

fn read_codex_config_defaults(path: &Path) -> (Option<String>, Option<String>, bool) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return (None, None, false);
    };
    let mut model = None;
    let mut effort = None;
    let mut custom_provider = false;
    // Only scan top-level keys before the first `[section]` header.
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            break;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            let val = v
                .split('#')
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim();
            if val.is_empty() {
                continue;
            }
            if key == "model" {
                model = Some(val.to_string());
            } else if key == "model_provider" {
                custom_provider = val != "openai";
            } else if key == "model_reasoning_effort" {
                effort = Some(val.to_string());
            }
        }
    }
    (model, effort, custom_provider)
}

fn parse_codex_models_cache(
    path: &Path,
    cfg_model: Option<&str>,
    cfg_effort: Option<&str>,
) -> Option<DriverModelCatalog> {
    let raw = std::fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    parse_codex_models(&val, cfg_model, cfg_effort)
}

fn parse_codex_models(
    val: &Value,
    cfg_model: Option<&str>,
    cfg_effort: Option<&str>,
) -> Option<DriverModelCatalog> {
    let arr = val
        .get("models")
        .or_else(|| val.get("data"))
        .and_then(Value::as_array)?;

    let mut ranked: Vec<(i64, usize, ModelOption)> = Vec::new();
    let mut all_efforts: Vec<String> = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let hidden = item.get("hidden").and_then(Value::as_bool).unwrap_or(false)
            || item.get("visibility").and_then(Value::as_str) == Some("hide")
            || item.get("supported_in_api").and_then(Value::as_bool) == Some(false);
        if hidden {
            continue;
        }
        let Some(id) = item
            .get("slug")
            .or_else(|| item.get("model"))
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if ranked.iter().any(|(_, _, row)| row.id == id) {
            continue;
        }
        let label = item
            .get("display_name")
            .or_else(|| item.get("displayName"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let mut effort_levels = Vec::new();
        if let Some(levels) = item
            .get("supported_reasoning_levels")
            .or_else(|| item.get("supportedReasoningEfforts"))
            .and_then(Value::as_array)
        {
            for lv in levels {
                let eff = lv
                    .as_str()
                    .or_else(|| lv.get("effort").and_then(Value::as_str))
                    .or_else(|| lv.get("reasoningEffort").and_then(Value::as_str));
                if let Some(e) = eff.map(str::trim).filter(|s| !s.is_empty()) {
                    if !effort_levels.iter().any(|x| x == e) {
                        effort_levels.push(e.to_string());
                    }
                    if !all_efforts.iter().any(|x| x == e) {
                        all_efforts.push(e.to_string());
                    }
                }
            }
        }
        let supported = |value: &&str| effort_levels.iter().any(|e| e == *value);
        let default_effort = cfg_effort
            .filter(supported)
            .or_else(|| {
                item.get("default_reasoning_level")
                    .or_else(|| item.get("defaultReasoningEffort"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(supported)
            })
            .map(String::from);

        let is_default = item
            .get("is_default")
            .or_else(|| item.get("isDefault"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let priority = item
            .get("priority")
            .and_then(Value::as_i64)
            .unwrap_or(i64::MAX);
        ranked.push((
            priority,
            idx,
            ModelOption {
                id: id.to_string(),
                label,
                description,
                effort_levels,
                default_effort,
                is_default,
            },
        ));
    }

    ranked.sort_by_key(|(prio, idx, _)| (*prio, *idx));
    let mut models: Vec<ModelOption> = ranked.into_iter().map(|(_, _, m)| m).collect();

    // A well-formed but empty list is authoritative too. Do not offer
    // suggestions for an account that returned no visible choices.
    // Config can survive a login/account change. Only honor a configured default
    // still offered by this account. Priority sorts the menu. It must never
    // select a paid model on behalf of an older CLI with no default flag.
    let preferred = models
        .iter()
        .position(|m| Some(m.id.as_str()) == cfg_model)
        .or_else(|| {
            let mut flags = models.iter().enumerate().filter(|(_, m)| m.is_default);
            let (index, _) = flags.next()?;
            flags.next().is_none().then_some(index)
        });
    for (i, model) in models.iter_mut().enumerate() {
        model.is_default = Some(i) == preferred;
    }
    Some(DriverModelCatalog {
        models,
        effort_levels: all_efforts,
        permission_modes: codex_permission_modes(),
        supports_custom_model: true,
        source: "cached",
        checked_at_ms: None,
    })
}

// Only used when there is no host configuration, cache or live list. These
// suggestions never imply access, override Automatic or invent effort levels.
fn fallback_openai_catalog() -> DriverModelCatalog {
    let models = [
        ("gpt-6.3-astra", "GPT-6.3 Astra"),
        ("gpt-6.2-sol", "GPT-6.2 Sol"),
        ("gpt-6.1-terra", "GPT-6.1 Terra"),
    ]
    .into_iter()
    .map(|(id, label)| ModelOption {
        id: id.into(),
        label: label.into(),
        description: Some("Unconfirmed on this machine".into()),
        effort_levels: Vec::new(),
        default_effort: None,
        is_default: false,
    })
    .collect();
    DriverModelCatalog {
        models,
        effort_levels: Vec::new(),
        permission_modes: codex_permission_modes(),
        supports_custom_model: true,
        source: "fallback",
        checked_at_ms: None,
    }
}

fn default_codex_catalog(cfg_model: Option<&str>, _cfg_effort: Option<&str>) -> DriverModelCatalog {
    // Keep the legacy provider-wide hints for older clients. A selection
    // always checks the specific model's advertised levels.
    let full_efforts = vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ];
    // No trustworthy catalog yet. Let the CLI choose instead of guessing a model ID.
    let models = cfg_model
        .into_iter()
        .map(|id| ModelOption {
            id: id.to_owned(),
            label: id.to_owned(),
            description: Some("Configured in Codex".into()),
            // A config file states a preference, not the model's supported
            // efforts. In particular, private providers may have none.
            effort_levels: Vec::new(),
            default_effort: None,
            is_default: true,
        })
        .collect();
    DriverModelCatalog {
        models,
        effort_levels: full_efforts,
        permission_modes: codex_permission_modes(),
        supports_custom_model: true,
        source: "configured",
        checked_at_ms: None,
    }
}

fn codex_permission_modes() -> Vec<String> {
    vec![
        "ask".to_string(),
        "auto".to_string(),
        "bypass".to_string(),
        "plan".to_string(),
    ]
}

/// Map a unified Wisp `permission_mode` to Codex `(approvalPolicy, approvalsReviewer, threadSandbox, turnSandboxPolicy)`.
fn map_codex_permission_mode(
    mode: &str,
) -> Option<(&'static str, &'static str, &'static str, Value)> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "ask" | "manual" | "accept_edits" | "acceptedits" => Some((
            "on-request",
            "user",
            "workspace-write",
            json!({ "type": "workspaceWrite" }),
        )),
        "auto" => Some((
            "on-request",
            "auto_review",
            "workspace-write",
            json!({ "type": "workspaceWrite" }),
        )),
        "bypass" | "full_access" | "bypasspermissions" | "no_restrictions" | "never" => Some((
            "never",
            "user",
            "danger-full-access",
            json!({ "type": "dangerFullAccess" }),
        )),
        "plan" | "read_only" | "readonly" => Some((
            "on-request",
            "user",
            "read-only",
            json!({ "type": "readOnly" }),
        )),
        _ => None,
    }
}

fn report_codex_model(tx: &mpsc::Sender<DriverEvent>, res: &Value) {
    if let Some(model) = res["model"].as_str() {
        let effort = res["reasoningEffort"]
            .as_str()
            .or_else(|| res["effort"].as_str());
        let _ = tx.try_send(DriverEvent::SystemNotice {
            category: "model".into(),
            title: Some("Codex reported".into()),
            body: effort
                .map(|e| format!("{model} · {e}"))
                .unwrap_or_else(|| model.into()),
        });
    }
}

struct PendingCodexApproval {
    rpc_id: Value,
    method: String,
    params: Value,
}

type RpcWaiter = oneshot::Sender<std::result::Result<Value, String>>;

struct CodexHandle {
    additional: Vec<PathBuf>,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    thread_id: Arc<Mutex<Option<String>>>,
    active_turn_id: Arc<Mutex<Option<String>>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
    active_permission_mode: Arc<Mutex<Option<String>>>,
    pending_rpc: Arc<Mutex<HashMap<u64, RpcWaiter>>>,
    pending_approvals: Arc<Mutex<HashMap<String, PendingCodexApproval>>>,
    pending_manual_compact: Arc<AtomicBool>,
    intentional_shutdown: Arc<AtomicBool>,
    next_id: AtomicU64,
}

impl CodexHandle {
    async fn send_rpc_only(&self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.write_json(&msg).await?;
        Ok(id)
    }

    async fn call_rpc(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_rpc.lock().await.insert(id, tx);

        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_json(&msg).await {
            self.pending_rpc.lock().await.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(rpc_err))) => Err(anyhow!("codex `{method}` failed: {rpc_err}")),
            Ok(Err(_)) => Err(anyhow!(
                "codex app-server closed before responding to `{method}`"
            )),
            Err(_) => {
                self.pending_rpc.lock().await.remove(&id);
                Err(anyhow!("timed out waiting for codex `{method}` response"))
            }
        }
    }

    async fn send_notification(&self, method: &str) -> Result<()> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        self.write_json(&msg).await
    }

    async fn write_json(&self, val: &Value) -> Result<()> {
        let mut line = serde_json::to_string(val)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }
}

#[async_trait]
impl DriverHandle for CodexHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()> {
        let thread_id = self
            .thread_id
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("codex thread is not initialized"))?;

        let mut input_items = vec![json!({ "type": "text", "text": prompt })];
        for path in attachments {
            input_items.push(json!({
                "type": "localImage",
                "path": path.display().to_string(),
            }));
        }
        let input = Value::Array(input_items);

        if mode == PromptMode::Steer {
            // A turn/started notification can follow the turn/start reply.
            // The reader needs this lock to consume it before it can dispatch
            // the steer reply. Never hold the guard while awaiting that RPC.
            let expected = self.active_turn_id.lock().await.clone();
            if let Some(expected_turn_id) = expected {
                let steer_params = json!({
                    "threadId": thread_id,
                    "expectedTurnId": expected_turn_id,
                    "input": input,
                });
                // The RPC may have reached the agent even if the response was
                // lost. A second turn/start would run the instruction twice.
                self.call_rpc("turn/steer", steer_params, Duration::from_secs(15))
                    .await?;
                return Ok(());
            }
            anyhow::bail!(
                "Turn ended before steering. Check the conversation before sending again."
            );
        }

        let mut start_params = json!({
            "threadId": thread_id,
            "input": input,
        });
        let cur_model = self.active_model.lock().await.clone();
        let cur_effort = self.active_effort.lock().await.clone();
        if let Some(ref model) = cur_model {
            start_params["model"] = Value::String(model.clone());
        }
        if let Some(ref effort) = cur_effort {
            start_params["effort"] = Value::String(effort.clone());
        }
        if let Some(perm_mode) = self.active_permission_mode.lock().await.clone() {
            if let Some((approval_policy, reviewer, _thread_sandbox, mut sandbox_policy)) =
                map_codex_permission_mode(&perm_mode)
            {
                start_params["approvalPolicy"] = Value::String(approval_policy.to_string());
                start_params["approvalsReviewer"] = Value::String(reviewer.to_string());
                // Preserve the selected permission mode, reviewer and
                // network policy. Never broaden a plan/read-only turn.
                if !self.additional.is_empty() && sandbox_policy["type"] == "workspaceWrite" {
                    sandbox_policy["writableRoots"] = json!(self.additional);
                }
                start_params["sandboxPolicy"] = sandbox_policy;
            }
            if perm_mode.trim().eq_ignore_ascii_case("plan") {
                let mut settings = json!({});
                if let Some(ref model) = cur_model {
                    settings["model"] = Value::String(model.clone());
                }
                if let Some(ref effort) = cur_effort {
                    settings["reasoning_effort"] = Value::String(effort.clone());
                }
                start_params["collaborationMode"] = json!({
                    "mode": "plan",
                    "settings": settings,
                });
            }
        }
        let result = self
            .call_rpc("turn/start", start_params, Duration::from_secs(15))
            .await?;
        if let Some(turn_id) = result.pointer("/turn/id").and_then(Value::as_str) {
            *self.active_turn_id.lock().await = Some(turn_id.to_string());
        }
        Ok(())
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let pending = self
            .pending_approvals
            .lock()
            .await
            .remove(vendor_request_id);

        let (rpc_id, method, orig_params) = match pending {
            Some(p) => (p.rpc_id, p.method, p.params),
            None => (
                vendor_request_id
                    .parse::<u64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| Value::String(vendor_request_id.to_string())),
                String::new(),
                Value::Null,
            ),
        };

        let result = match method.as_str() {
            "execCommandApproval" | "applyPatchApproval" => {
                let decision_str = match decision {
                    ApprovalDecision::AllowOnce => "approved",
                    ApprovalDecision::AllowSession => "approved_for_session",
                    ApprovalDecision::Submit {
                        persist_session, ..
                    } => {
                        if persist_session {
                            "approved_for_session"
                        } else {
                            "approved"
                        }
                    }
                    ApprovalDecision::Deny { .. } => "denied",
                };
                json!({ "decision": decision_str })
            }
            "item/permissions/requestApproval" => match decision {
                ApprovalDecision::AllowOnce => json!({
                    "permissions": orig_params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                    "scope": "turn",
                }),
                ApprovalDecision::AllowSession => json!({
                    "permissions": orig_params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                    "scope": "session",
                }),
                ApprovalDecision::Submit {
                    persist_session, ..
                } => json!({
                    "permissions": orig_params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                    "scope": if persist_session { "session" } else { "turn" },
                }),
                ApprovalDecision::Deny { .. } => json!({
                    "permissions": {},
                    "scope": "turn",
                }),
            },
            "mcpServer/elicitation/request" => {
                let is_url_mode = orig_params
                    .get("mode")
                    .and_then(Value::as_str)
                    .map(|m| m.eq_ignore_ascii_case("url"))
                    .unwrap_or(false);
                let default_content = || {
                    if is_url_mode {
                        Value::Null
                    } else {
                        let mut obj = serde_json::Map::new();
                        if let Some(props) = orig_params
                            .pointer("/requestedSchema/properties")
                            .and_then(Value::as_object)
                        {
                            for (k, spec) in props {
                                if let Some(def) = spec.get("default") {
                                    obj.insert(k.clone(), def.clone());
                                }
                            }
                        }
                        Value::Object(obj)
                    }
                };
                match decision {
                    ApprovalDecision::AllowOnce => json!({
                        "action": "accept",
                        "content": default_content(),
                    }),
                    ApprovalDecision::AllowSession => json!({
                        "action": "accept",
                        "content": default_content(),
                        "_meta": { "persist": "session" },
                    }),
                    ApprovalDecision::Submit {
                        answers,
                        persist_session,
                    } => {
                        let content = if is_url_mode { Value::Null } else { answers };
                        let mut body = json!({
                            "action": "accept",
                            "content": content,
                        });
                        if persist_session {
                            body["_meta"] = json!({ "persist": "session" });
                        }
                        body
                    }
                    ApprovalDecision::Deny { .. } => json!({
                        "action": "decline",
                        "content": Value::Null,
                    }),
                }
            }
            "item/tool/requestUserInput" | "tool/requestUserInput" => {
                build_codex_user_input_response(&orig_params, &decision)
            }
            _ => {
                let decision_str = match decision {
                    ApprovalDecision::AllowOnce => "accept",
                    ApprovalDecision::AllowSession => "acceptForSession",
                    ApprovalDecision::Submit {
                        persist_session, ..
                    } => {
                        if persist_session {
                            "acceptForSession"
                        } else {
                            "accept"
                        }
                    }
                    ApprovalDecision::Deny { .. } => "decline",
                };
                json!({ "decision": decision_str })
            }
        };

        let resp = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": result,
        });
        self.write_json(&resp).await
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
    ) -> Result<bool> {
        let new_model = model.map(String::from);
        let new_effort = effort.map(String::from);
        let new_perm = permission_mode.map(String::from);

        let cleared_model = {
            let mut m = self.active_model.lock().await;
            let cleared = m.is_some() && new_model.is_none();
            *m = new_model;
            cleared
        };
        let cleared_effort = {
            let mut e = self.active_effort.lock().await;
            let cleared = e.is_some() && new_effort.is_none();
            *e = new_effort;
            cleared
        };
        let cleared_perm = {
            let mut p = self.active_permission_mode.lock().await;
            let cleared = p.is_some() && new_perm.is_none();
            *p = new_perm;
            cleared
        };

        // Explicit model/effort/review-mode overrides apply live on the very next `turn/start`.
        // Clearing an override back to harness default recycles an idle process so Codex's
        // thread-level sticky override doesn't keep the previous value.
        Ok(!(cleared_model || cleared_effort || cleared_perm))
    }

    async fn compact(&self, _instructions: Option<&str>) -> Result<()> {
        let thread_id = self
            .thread_id
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("codex thread is not initialized"))?;
        self.pending_manual_compact.store(true, Ordering::Relaxed);
        if let Err(err) = self
            .call_rpc(
                "thread/compact/start",
                json!({ "threadId": thread_id }),
                Duration::from_secs(30),
            )
            .await
        {
            self.pending_manual_compact.store(false, Ordering::Relaxed);
            return Err(err);
        }
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        let thread_id = self.thread_id.lock().await.clone();
        let turn_id = self.active_turn_id.lock().await.clone();
        if let (Some(tid), Some(turn_id)) = (thread_id, turn_id) {
            self.send_rpc_only(
                "turn/interrupt",
                json!({ "threadId": tid, "turnId": turn_id }),
            )
            .await?;
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        self.intentional_shutdown.store(true, Ordering::Relaxed);
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for CodexDriver {
    fn supports_agent_steer(&self) -> bool {
        true
    }

    fn name(&self) -> &'static str {
        "codex"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "OpenAI Codex CLI via `codex app-server` JSON-RPC 2.0 (thread/resume + Tier-1 teleport)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            supports_compaction: true,
            supports_images: true,
        }
    }

    fn is_available(&self) -> bool {
        // The fast catalog refresh runs after turns. Only compare versions
        // when resolving a concrete process to start or diagnose.
        if self.binary != "codex" {
            return binary_in_path(&self.binary);
        }
        if let Some(bin) = codex_override() {
            return binary_in_path(&bin);
        }
        codex_candidates().iter().any(|bin| binary_in_path(bin))
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.build_catalog())
    }

    async fn discover_catalog(&self) -> Option<DriverModelCatalog> {
        let home = self.effective_codex_home();
        let (model, effort, custom) = read_codex_config_defaults(&home.join("config.toml"));
        if custom {
            return None;
        }
        let mut cmd = Command::new(self.resolved_binary());
        cmd.args(["app-server", "--listen", "stdio://"])
            .env("CODEX_HOME", home);
        let data = crate::catalog::query(cmd, crate::catalog::Request::Codex).await?;
        parse_codex_models(&data, model.as_deref(), effort.as_deref())
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let install_cmd = Some("curl -fsSL https://chatgpt.com/codex/install.sh | sh".to_string());
        let upgrade_cmd = Some("codex update".to_string());
        let login_cmd = Some("codex login".to_string());
        let catalog = self.build_catalog();
        let bin = self.resolved_binary();
        let Some(path) = resolve_binary_path(&bin) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::NotInstalled,
                version: None,
                binary_path: None,
                status_detail: Some("Codex CLI not found on PATH".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        };
        let path_str = path.display().to_string();
        let Some(ver_out) = run_probe_cmd(&path_str, &["--version"], 2000) else {
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some("`codex --version` timed out or could not execute".into()),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        };
        if !ver_out.status.success() {
            let err = String::from_utf8_lossy(&ver_out.stderr).trim().to_string();
            return DriverDiagnostic {
                available: false,
                health: DriverHealth::Broken,
                version: None,
                binary_path: Some(path_str),
                status_detail: Some(if err.is_empty() {
                    "`codex --version` failed — reinstall via npm".into()
                } else {
                    err.lines().next().unwrap_or(&err).to_string()
                }),
                install_command: install_cmd,
                upgrade_command: upgrade_cmd,
                login_command: login_cmd,
                catalog,
            };
        }
        let version = crate::extract_probe_version(&ver_out);

        let has_auth = std::env::var("OPENAI_API_KEY")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
            || self
                .effective_codex_home()
                .join("auth.json")
                .metadata()
                .map(|m| m.len() > 2)
                .unwrap_or(false);

        let bundled = path_str.contains("/Applications/");
        let detail = match (has_auth, bundled) {
            (true, true) => "Authenticated · Using the bundled macOS Codex CLI".into(),
            (true, false) => "Authenticated".into(),
            (false, _) => "Installed — sign in with `codex login` or set OPENAI_API_KEY".into(),
        };

        DriverDiagnostic {
            available: true,
            health: if has_auth {
                DriverHealth::Ready
            } else {
                DriverHealth::NeedsAuth
            },
            version,
            binary_path: Some(path_str),
            status_detail: Some(detail),
            install_command: install_cmd,
            upgrade_command: upgrade_cmd,
            login_command: login_cmd,
            catalog,
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        self.start_with_workspaces(ctx, Vec::new()).await
    }

    async fn start_with_workspaces(
        &self,
        ctx: DriverStartContext,
        additional: Vec<PathBuf>,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let bin = self.resolved_binary();
        let mut cmd = Command::new(&bin);
        cmd.envs(&ctx.variables);
        cmd.current_dir(&ctx.workspace_path)
            .args(["app-server", "--listen", "stdio://"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(ref cfg_dir) = self.config_dir {
            let _ = std::fs::create_dir_all(cfg_dir);
            cmd.env("CODEX_HOME", cfg_dir);
        }
        if let Some(mcp) = &ctx.mcp {
            let cmd_toml = serde_json::to_string(&mcp.wisp_binary)?;
            let args_toml = serde_json::to_string(&vec![
                "mcp-bridge",
                "--daemon",
                &mcp.daemon_url,
                "--session",
                &mcp.session_id,
            ])?;
            let token_toml = serde_json::to_string(&mcp.token)?;
            cmd.args([
                "-c",
                &format!("mcp_servers.wisp.command={cmd_toml}"),
                "-c",
                &format!("mcp_servers.wisp.args={args_toml}"),
                "-c",
                &format!("mcp_servers.wisp.env.WISP_MCP_TOKEN={token_toml}"),
            ]);
            cmd.env("WISP_SESSION_ID", &mcp.session_id)
                .env("WISP_DAEMON_URL", &mcp.daemon_url)
                .env("WISP_MCP_TOKEN", &mcp.token);
        }

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "spawning Codex app-server '{}' (is `codex` installed on PATH?)",
                self.binary
            )
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to open codex stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to open codex stdout"))?;
        let stderr = child.stderr.take();

        let (event_tx, event_rx) = mpsc::channel(256);
        let child = Arc::new(Mutex::new(child));
        let thread_id = Arc::new(Mutex::new(ctx.native_session_id.clone()));
        let active_turn_id = Arc::new(Mutex::new(None::<String>));
        let pending_rpc: Arc<Mutex<HashMap<u64, RpcWaiter>>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_approvals: Arc<Mutex<HashMap<String, PendingCodexApproval>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_error = Arc::new(AtomicBool::new(false));

        if let Some(stderr) = stderr {
            let tail_ref = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    {
                        let mut tail = tail_ref.lock().await;
                        if tail.len() >= 25 {
                            tail.remove(0);
                        }
                        tail.push(trimmed.to_string());
                    }
                    tracing::debug!(driver = "codex", stderr = trimmed, "codex stderr");
                }
            });
        }

        let stdin = Arc::new(Mutex::new(stdin));
        let active_model = Arc::new(Mutex::new(
            ctx.model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        ));
        let active_effort = Arc::new(Mutex::new(
            ctx.effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        ));
        let active_permission_mode = Arc::new(Mutex::new(
            ctx.permission_mode
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        ));
        let pending_manual_compact = Arc::new(AtomicBool::new(false));
        let intentional_shutdown = Arc::new(AtomicBool::new(false));
        let handle = CodexHandle {
            additional,
            stdin: Arc::clone(&stdin),
            child: Arc::clone(&child),
            thread_id: Arc::clone(&thread_id),
            active_turn_id: Arc::clone(&active_turn_id),
            active_model: Arc::clone(&active_model),
            active_effort: Arc::clone(&active_effort),
            active_permission_mode: Arc::clone(&active_permission_mode),
            pending_rpc: Arc::clone(&pending_rpc),
            pending_approvals: Arc::clone(&pending_approvals),
            pending_manual_compact: Arc::clone(&pending_manual_compact),
            intentional_shutdown: Arc::clone(&intentional_shutdown),
            next_id: AtomicU64::new(1),
        };

        let mut reader = BufReader::new(stdout).lines();

        // Step 1: Complete `initialize` -> `initialized` handshake synchronously before starting thread.
        let init_id = handle
            .send_rpc_only(
                "initialize",
                json!({
                    "clientInfo": { "name": "wisp", "version": env!("CARGO_PKG_VERSION") },
                    "capabilities": { "experimentalApi": true }
                }),
            )
            .await?;
        wait_handshake_response(
            &mut reader,
            init_id,
            "initialize",
            &child,
            &stderr_tail,
            Duration::from_secs(15),
        )
        .await?;
        handle.send_notification("initialized").await?;

        // A desktop app and the CLI can share CODEX_HOME but offer different
        // models. Validate automatic choices against this very process before
        // opening a thread. Never probe by sending a prompt or replaying a turn.
        if active_model.lock().await.is_none() {
            let home = self.effective_codex_home();
            let (model, effort, custom) = read_codex_config_defaults(&home.join("config.toml"));
            if !custom {
                let list = async {
                    let mut cursor = Value::Null;
                    let mut rows = Vec::new();
                    for _ in 0..20 {
                        let request = handle
                            .send_rpc_only(
                                "model/list",
                                json!({
                                    "limit": 100, "includeHidden": false, "cursor": cursor
                                }),
                            )
                            .await
                            .ok()?;
                        let result = wait_handshake_response(
                            &mut reader,
                            request,
                            "model/list",
                            &child,
                            &stderr_tail,
                            Duration::from_secs(3),
                        )
                        .await
                        .ok()?;
                        rows.extend(result["data"].as_array()?.iter().cloned());
                        cursor = result["nextCursor"].clone();
                        if cursor.as_str().is_none_or(str::is_empty) {
                            return parse_codex_models(
                                &json!({"data":rows}),
                                model.as_deref(),
                                effort.as_deref(),
                            );
                        }
                    }
                    None
                };
                // Never replace a full host list with the first page. On
                // failure, leave Automatic unset and defer to this process.
                if let Ok(Some(live)) = tokio::time::timeout(Duration::from_secs(3), list).await {
                    *active_model.lock().await = live
                        .models
                        .iter()
                        .find(|m| m.is_default)
                        .map(|m| m.id.clone());
                    let _ = event_tx.send(DriverEvent::ProviderCatalog(live)).await;
                }
            }
        }

        // Step 2: Open or resume the Codex thread synchronously so `threadId` is guaranteed ready
        // before `send_turn` sends `turn/start`.
        let clean_cwd = std::fs::canonicalize(&ctx.workspace_path)
            .unwrap_or_else(|_| ctx.workspace_path.clone());
        let cwd_str = normalize_path_str(&clean_cwd);
        let init_model = active_model.lock().await.clone();
        let init_effort = active_effort.lock().await.clone();
        let init_perm = active_permission_mode.lock().await.clone();

        let build_thread_params = |native_id: Option<&str>| {
            let mut p = json!({ "cwd": cwd_str });
            if let Some(nid) = native_id {
                p["threadId"] = Value::String(nid.to_string());
            }
            if let Some(ref m) = init_model {
                p["model"] = Value::String(m.clone());
            }
            if let Some(ref e) = init_effort {
                p["config"] = json!({ "model_reasoning_effort": e });
            }
            if let Some(ref pm) = init_perm {
                if let Some((approval_policy, reviewer, thread_sandbox, _)) =
                    map_codex_permission_mode(pm)
                {
                    p["approvalPolicy"] = Value::String(approval_policy.to_string());
                    p["approvalsReviewer"] = Value::String(reviewer.to_string());
                    p["sandbox"] = Value::String(thread_sandbox.to_string());
                }
            }
            p
        };

        let bound_tid = if let Some(native_id) = &ctx.native_session_id {
            let resume_id = handle
                .send_rpc_only("thread/resume", build_thread_params(Some(native_id)))
                .await?;
            match wait_handshake_response(
                &mut reader,
                resume_id,
                "thread/resume",
                &child,
                &stderr_tail,
                Duration::from_secs(15),
            )
            .await
            {
                Ok(res) => {
                    report_codex_model(&event_tx, &res);
                    res.pointer("/thread/id")
                        .and_then(Value::as_str)
                        .unwrap_or(native_id.as_str())
                        .to_string()
                }
                Err(resume_err) => {
                    // If the server is still alive (e.g. stale rollout missing), fall back cleanly to thread/start.
                    let exited = child.lock().await.try_wait().ok().flatten().is_some();
                    if exited {
                        return Err(resume_err);
                    }
                    tracing::warn!(
                        ?resume_err,
                        native_id,
                        "codex thread/resume failed; falling back to thread/start"
                    );
                    let start_id = handle
                        .send_rpc_only("thread/start", build_thread_params(None))
                        .await?;
                    let res = wait_handshake_response(
                        &mut reader,
                        start_id,
                        "thread/start",
                        &child,
                        &stderr_tail,
                        Duration::from_secs(15),
                    )
                    .await?;
                    report_codex_model(&event_tx, &res);
                    res.pointer("/thread/id")
                        .and_then(Value::as_str)
                        .map(String::from)
                        .ok_or_else(|| {
                            anyhow!("codex thread/start response missing `result.thread.id`: {res}")
                        })?
                }
            }
        } else {
            let start_id = handle
                .send_rpc_only("thread/start", build_thread_params(None))
                .await?;
            let res = wait_handshake_response(
                &mut reader,
                start_id,
                "thread/start",
                &child,
                &stderr_tail,
                Duration::from_secs(15),
            )
            .await?;
            report_codex_model(&event_tx, &res);
            res.pointer("/thread/id")
                .and_then(Value::as_str)
                .map(String::from)
                .ok_or_else(|| {
                    anyhow!("codex thread/start response missing `result.thread.id`: {res}")
                })?
        };

        *thread_id.lock().await = Some(bound_tid.clone());
        let _ = event_tx
            .send(DriverEvent::NativeSessionBound {
                native_id: bound_tid,
            })
            .await;

        let tx_out = event_tx.clone();
        let tid_ref = Arc::clone(&thread_id);
        let turn_ref = Arc::clone(&active_turn_id);
        let rpc_ref = Arc::clone(&pending_rpc);
        let apr_ref = Arc::clone(&pending_approvals);
        let stdin_out = Arc::clone(&stdin);
        let child_out = Arc::clone(&child);
        let tail_out = Arc::clone(&stderr_tail);
        let emitted_out = Arc::clone(&emitted_error);
        let compact_flag_out = Arc::clone(&pending_manual_compact);
        let shutdown_out = Arc::clone(&intentional_shutdown);

        tokio::spawn(async move {
            let mut active_turn = new_turn_id();
            let mut streamed_agent_items: HashSet<String> = HashSet::new();
            let mut last_usage: Option<TokenUsage> = None;
            let mut compacted_via_item = false;
            let mut turn_error: Option<String> = None;
            let mut file_changes = HashMap::<String, Value>::new();
            let mut last_rate_limit_sig: Option<(String, i64, Option<i64>)> = None;

            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                let method = val.get("method").and_then(Value::as_str);
                let has_id = val.get("id").is_some();

                // 1. JSON-RPC Response (has `id`, no `method`)
                if has_id && method.is_none() {
                    if let Some(id_num) = val.get("id").and_then(Value::as_u64) {
                        if let Some(waiter) = rpc_ref.lock().await.remove(&id_num) {
                            if let Some(err) = val.get("error") {
                                let _ = waiter.send(Err(format_rpc_error(err)));
                            } else {
                                let res = val.get("result").cloned().unwrap_or(Value::Null);
                                if let Some(tid) =
                                    res.pointer("/thread/id").and_then(Value::as_str)
                                {
                                    *tid_ref.lock().await = Some(tid.to_string());
                                }
                                if let Some(turn) = res.get("turn") {
                                    // Some app servers report it on the turn, others on the response.
                                    report_codex_model(
                                        &tx_out,
                                        if turn["model"].is_string() {
                                            turn
                                        } else {
                                            &res
                                        },
                                    );
                                }
                                let _ = waiter.send(Ok(res));
                            }
                            continue;
                        }
                    }

                    if let Some(err) = val.get("error") {
                        emitted_out.store(true, Ordering::Relaxed);
                        let _ = tx_out
                            .send(DriverEvent::Error {
                                message: format!("codex rpc error: {}", format_rpc_error(err)),
                            })
                            .await;
                        continue;
                    }

                    if let Some(tid) = val
                        .pointer("/result/thread/id")
                        .and_then(Value::as_str)
                    {
                        let mut cur = tid_ref.lock().await;
                        if cur.as_deref() != Some(tid) {
                            *cur = Some(tid.to_string());
                            drop(cur);
                            let _ = tx_out
                                .send(DriverEvent::NativeSessionBound {
                                    native_id: tid.to_string(),
                                })
                                .await;
                        }
                    }
                    continue;
                }

                let method_str = method.unwrap_or("");
                let params = val.get("params").cloned().unwrap_or(Value::Null);

                // 2. Server-initiated JSON-RPC Request (has both `id` and `method`)
                if let Some(req_id) = val.get("id") {
                    let is_interactive_approval = method_str.contains("Approval")
                        || method_str.contains("approval")
                        || method_str == "mcpServer/elicitation/request"
                        || method_str == "item/tool/requestUserInput"
                        || method_str == "tool/requestUserInput";
                    if is_interactive_approval {
                        let req_key = match req_id {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        let (tool, summary, prompt_kind) =
                            describe_codex_approval(method_str, &params);
                        // Recent app-server versions send the diff on item/started,
                        // then ask for approval with only the corresponding itemId.
                        let mut args = params.clone();
                        if method_str == "item/fileChange/requestApproval"
                            && args.get("changes").is_none()
                            && let Some(changes) = params
                                .get("itemId")
                                .and_then(Value::as_str)
                                .and_then(|id| file_changes.get(id))
                        {
                            args["changes"] = changes.clone();
                        }
                        apr_ref.lock().await.insert(
                            req_key.clone(),
                            PendingCodexApproval {
                                rpc_id: req_id.clone(),
                                method: method_str.to_string(),
                                params: params.clone(),
                            },
                        );
                        let _ = tx_out
                            .send(DriverEvent::ApprovalRequested {
                                vendor_request_id: req_key,
                                tool,
                                summary,
                                args,
                                prompt_kind: Some(prompt_kind),
                            })
                            .await;
                    } else {
                        // Reply cleanly with method-not-supported so Codex doesn't hang awaiting a response.
                        let err_resp = json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {
                                "code": -32601,
                                "message": format!("unsupported server request '{method_str}'")
                            }
                        });
                        if let Ok(mut out) = serde_json::to_string(&err_resp) {
                            out.push('\n');
                            let mut s = stdin_out.lock().await;
                            let _ = s.write_all(out.as_bytes()).await;
                            let _ = s.flush().await;
                        }
                    }
                    continue;
                }

                // 3. Server-initiated Notifications (`method` only)
                match method_str {
                    "turn/started" => {
                        turn_error = None;
                        file_changes.clear();
                        emitted_out.store(false, Ordering::Relaxed);
                        if let Some(tid) = params.pointer("/turn/id").and_then(Value::as_str) {
                            *turn_ref.lock().await = Some(tid.to_string());
                        }
                        streamed_agent_items.clear();
                        last_usage = None;
                        compacted_via_item = false;
                    }
                    "item/agentMessage/delta" | "item/plan/delta" => {
                        if let Some(item_id) = params.get("itemId").and_then(Value::as_str) {
                            streamed_agent_items.insert(item_id.to_string());
                        }
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                            let _ = tx_out
                                .send(DriverEvent::MessageDelta {
                                    turn_id: active_turn.clone(),
                                    channel: DeltaChannel::Assistant,
                                    text: delta.to_string(),
                                    parent_call_id: None,
                                    raw: None,
                                })
                                .await;
                        }
                    }
                    "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                            let _ = tx_out
                                .send(DriverEvent::MessageDelta {
                                    turn_id: active_turn.clone(),
                                    channel: DeltaChannel::Reasoning,
                                    text: delta.to_string(),
                                    parent_call_id: None,
                                    raw: None,
                                })
                                .await;
                        }
                    }
                    "item/reasoning/summaryPartAdded" => {
                        let _ = tx_out
                            .send(DriverEvent::MessageDelta {
                                turn_id: active_turn.clone(),
                                channel: DeltaChannel::Reasoning,
                                text: "\n\n".into(),
                                parent_call_id: None,
                                raw: None,
                            })
                            .await;
                    }
                    "item/commandExecution/outputDelta" | "item/fileChange/outputDelta" => {
                        let call_id = params
                            .get("itemId")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        if let Some(delta) = params
                            .get("delta")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            let _ = tx_out
                                .send(DriverEvent::ToolCallDelta {
                                    call_id,
                                    stream: ToolDeltaStream::Output,
                                    chunk: delta.to_string(),
                                    replace: false,
                                })
                                .await;
                        }
                    }
                    "item/mcpToolCall/progress" => {
                        let call_id = params
                            .get("itemId")
                            .and_then(Value::as_str)
                            .unwrap_or("call")
                            .to_string();
                        if let Some(msg) = params
                            .get("message")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            let _ = tx_out
                                .send(DriverEvent::ToolCallDelta {
                                    call_id,
                                    stream: ToolDeltaStream::Progress,
                                    chunk: msg.to_string(),
                                    replace: false,
                                })
                                .await;
                        }
                    }
                    "turn/plan/updated" => {
                        let explanation = params
                            .get("explanation")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from);
                        let items: Vec<PlanItem> = params
                            .get("plan")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .enumerate()
                                    .filter_map(|(i, p)| {
                                        let content = p
                                            .get("step")
                                            .or_else(|| p.get("content"))
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())?
                                            .to_string();
                                        let status = match p
                                            .get("status")
                                            .and_then(Value::as_str)
                                            .unwrap_or("pending")
                                            .to_ascii_lowercase()
                                            .as_str()
                                        {
                                            "completed" | "done" => PlanItemStatus::Completed,
                                            "inprogress" | "in_progress" => {
                                                PlanItemStatus::InProgress
                                            }
                                            "cancelled" | "canceled" => PlanItemStatus::Cancelled,
                                            _ => PlanItemStatus::Pending,
                                        };
                                        Some(PlanItem {
                                            id: Some(format!("step_{}", i + 1)),
                                            content,
                                            active_form: None,
                                            status,
                                            priority: None,
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let _ = tx_out
                            .send(DriverEvent::PlanUpdated { explanation, items })
                            .await;
                    }
                    "item/started" => {
                        if let Some(item) = params.get("item") {
                            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                            let call_id = item
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("call")
                                .to_string();
                            match kind {
                                "commandExecution" => {
                                    let input = json!({
                                        "command": item.get("command").cloned().unwrap_or(Value::Null),
                                        "cwd": item.get("cwd").cloned().unwrap_or(Value::Null),
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name: "commandExecution".into(),
                                            input,
                                            parent_call_id: None,
                                            tool_kind: Some("bash".into()),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "mcpToolCall" => {
                                    let name = match (
                                        item.get("server").and_then(Value::as_str),
                                        item.get("tool").and_then(Value::as_str),
                                    ) {
                                        (Some(s), Some(t)) => format!("{s}/{t}"),
                                        (_, Some(t)) => t.to_string(),
                                        _ => "mcpToolCall".into(),
                                    };
                                    let input = item
                                        .get("arguments")
                                        .cloned()
                                        .unwrap_or_else(|| item.clone());
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name,
                                            input,
                                            parent_call_id: None,
                                            tool_kind: Some("mcp".into()),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "fileChange" => {
                                    let changes =
                                        item.get("changes").cloned().unwrap_or(Value::Null);
                                    if changes.is_array() && item.get("id").is_some() {
                                        file_changes.insert(call_id.clone(), changes.clone());
                                    }
                                    let first_path = changes
                                        .as_array()
                                        .and_then(|arr| arr.first())
                                        .and_then(|c| c.get("path").and_then(Value::as_str))
                                        .map(String::from);
                                    let input = json!({
                                        "path": first_path,
                                        "changes": changes,
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name: "fileChange".into(),
                                            input,
                                            parent_call_id: None,
                                            tool_kind: Some("edit".into()),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "webSearch" => {
                                    let input = json!({
                                        "query": item.get("query").cloned().unwrap_or(Value::Null),
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name: "webSearch".into(),
                                            input,
                                            parent_call_id: None,
                                            tool_kind: Some("search".into()),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "dynamicToolCall" => {
                                    let name = item
                                        .get("tool")
                                        .and_then(Value::as_str)
                                        .unwrap_or("dynamicToolCall")
                                        .to_string();
                                    let input = item
                                        .get("arguments")
                                        .cloned()
                                        .unwrap_or_else(|| item.clone());
                                    let tool_kind = normalize_tool_kind(&name).map(String::from);
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name,
                                            input,
                                            parent_call_id: None,
                                            tool_kind,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "subAgentActivity" => {
                                    if item.get("agentThreadId").and_then(Value::as_str).is_some() {
                                        let _ = tx_out
                                            .send(DriverEvent::ToolCallStarted {
                                                call_id,
                                                name: "subAgentActivity".into(),
                                                input: item.clone(),
                                                parent_call_id: None,
                                                tool_kind: Some("subagent".into()),
                                                raw: Some(val.clone()),
                                            })
                                            .await;
                                    }
                                }
                                "collabAgentToolCall" => {
                                    let tool_name = item
                                        .get("tool")
                                        .and_then(Value::as_str)
                                        .unwrap_or("subagent")
                                        .to_string();
                                    let input = json!({
                                        "tool": tool_name,
                                        "model": item.get("model"),
                                        "prompt": item.get("prompt").cloned().unwrap_or(Value::Null),
                                        "receiverThreadIds": item.get("receiverThreadIds").cloned().unwrap_or(Value::Null),
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallStarted {
                                            call_id,
                                            name: tool_name,
                                            input,
                                            parent_call_id: None,
                                            tool_kind: Some("subagent".into()),
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "contextCompaction" => {
                                    compacted_via_item = true;
                                    let trigger = if compact_flag_out.load(Ordering::Relaxed) {
                                        "manual"
                                    } else {
                                        "auto"
                                    };
                                    let _ = tx_out
                                        .send(DriverEvent::CompactionEvent {
                                            phase: CompactionPhase::Started,
                                            trigger: Some(trigger.into()),
                                            tokens_before: last_usage
                                                .as_ref()
                                                .and_then(|u| u.context_tokens),
                                            tokens_after: None,
                                            summary: None,
                                        })
                                        .await;
                                }
                                _ => {}
                            }
                        }
                    }
                    "item/completed" => {
                        if let Some(item) = params.get("item") {
                            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                            let call_id = item
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("call")
                                .to_string();
                            file_changes.remove(&call_id);
                            match kind {
                                "agentMessage" | "plan" => {
                                    if !streamed_agent_items.contains(&call_id) {
                                        if let Some(text) =
                                            item.get("text").and_then(Value::as_str)
                                        {
                                            if !text.is_empty() {
                                                let _ = tx_out
                                                    .send(DriverEvent::MessageDelta {
                                                        turn_id: active_turn.clone(),
                                                        channel: DeltaChannel::Assistant,
                                                        text: text.to_string(),
                                                        parent_call_id: None,
                                                        raw: Some(val.clone()),
                                                    })
                                                    .await;
                                            }
                                        }
                                    }
                                }
                                "commandExecution" => {
                                    let status =
                                        item.get("status").and_then(Value::as_str).unwrap_or("");
                                    let exit_code = item.get("exitCode").and_then(Value::as_i64);
                                    let is_error =
                                        status == "failed" || exit_code.map(|c| c != 0).unwrap_or(false);
                                    let output = json!({
                                        "stdout": item.get("aggregatedOutput").and_then(Value::as_str).unwrap_or(""),
                                        "exit_code": exit_code,
                                        "status": status,
                                        "duration_ms": item.get("durationMs").cloned().unwrap_or(Value::Null),
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output,
                                            is_error,
                                            parent_call_id: None,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "mcpToolCall" => {
                                    let status =
                                        item.get("status").and_then(Value::as_str).unwrap_or("");
                                    let has_err =
                                        item.get("error").map(|v| !v.is_null()).unwrap_or(false);
                                    let output = if has_err {
                                        item.get("error").cloned().unwrap_or(Value::Null)
                                    } else {
                                        item.get("result")
                                            .cloned()
                                            .unwrap_or_else(|| item.clone())
                                    };
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output,
                                            is_error: status == "failed" || has_err,
                                            parent_call_id: None,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "fileChange" => {
                                    let status =
                                        item.get("status").and_then(Value::as_str).unwrap_or("");
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output: item
                                                .get("changes")
                                                .cloned()
                                                .unwrap_or_else(|| item.clone()),
                                            is_error: status == "failed",
                                            parent_call_id: None,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "webSearch" | "dynamicToolCall" => {
                                    let status =
                                        item.get("status").and_then(Value::as_str).unwrap_or("");
                                    let output = item
                                        .get("results")
                                        .or_else(|| item.get("contentItems"))
                                        .cloned()
                                        .unwrap_or_else(|| item.clone());
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output,
                                            is_error: status == "failed"
                                                || item.get("success").and_then(Value::as_bool)
                                                    == Some(false),
                                            parent_call_id: None,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "subAgentActivity" => {
                                    if item.get("agentThreadId").and_then(Value::as_str).is_some() {
                                        let _ = tx_out
                                            .send(DriverEvent::ToolCallOutput {
                                                call_id,
                                                output: item.clone(),
                                                is_error: item["kind"] == "failed",
                                                parent_call_id: None,
                                                raw: Some(val.clone()),
                                            })
                                            .await;
                                    }
                                }
                                "collabAgentToolCall" => {
                                    let status =
                                        item.get("status").and_then(Value::as_str).unwrap_or("");
                                    // Keep receiver IDs even when the call starts before
                                    // its thread exists or the result contains no state yet.
                                    let output = json!({
                                        "receiverThreadIds": item.get("receiverThreadIds"),
                                        "agentsStates": item.get("agentsStates"),
                                        "result": item.get("result"),
                                        "status": status,
                                    });
                                    let _ = tx_out
                                        .send(DriverEvent::ToolCallOutput {
                                            call_id,
                                            output,
                                            is_error: status == "failed",
                                            parent_call_id: None,
                                            raw: Some(val.clone()),
                                        })
                                        .await;
                                }
                                "contextCompaction" => {
                                    compacted_via_item = true;
                                    let was_manual =
                                        compact_flag_out.swap(false, Ordering::Relaxed);
                                    let _ = tx_out
                                        .send(DriverEvent::CompactionEvent {
                                            phase: CompactionPhase::Completed,
                                            trigger: Some(
                                                if was_manual { "manual" } else { "auto" }.into(),
                                            ),
                                            tokens_before: item
                                                .get("preTokens")
                                                .and_then(Value::as_u64),
                                            tokens_after: item
                                                .get("postTokens")
                                                .and_then(Value::as_u64),
                                            summary: item
                                                .get("summary")
                                                .and_then(Value::as_str)
                                                .map(String::from),
                                        })
                                        .await;
                                }
                                _ => {}
                            }
                        }
                    }
                    "thread/compacted" => {
                        if !compacted_via_item {
                            let _ = tx_out
                                .send(DriverEvent::CompactionEvent {
                                    phase: CompactionPhase::Completed,
                                    trigger: Some("manual".into()),
                                    tokens_before: params
                                        .get("preTokens")
                                        .and_then(Value::as_u64),
                                    tokens_after: params
                                        .get("postTokens")
                                        .and_then(Value::as_u64),
                                    summary: params
                                        .get("summary")
                                        .and_then(Value::as_str)
                                        .map(String::from),
                                })
                                .await;
                        }
                        compacted_via_item = false;
                    }
                    "thread/tokenUsage/updated" => {
                        let context_window = params
                            .pointer("/tokenUsage/modelContextWindow")
                            .and_then(Value::as_u64);
                        let breakdown = params
                            .pointer("/tokenUsage/last")
                            .or_else(|| params.pointer("/tokenUsage/total"));
                        if let Some(u) = breakdown {
                            let input_tokens = u
                                .get("inputTokens")
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            let output_tokens = u
                                .get("outputTokens")
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            let cache_read_tokens = u
                                .get("cachedInputTokens")
                                .and_then(Value::as_u64)
                                .filter(|&v| v > 0);
                            let reasoning_tokens = u
                                .get("reasoningOutputTokens")
                                .and_then(Value::as_u64)
                                .filter(|&v| v > 0);
                            let context_tokens = u
                                .get("totalTokens")
                                .and_then(Value::as_u64)
                                .or_else(|| {
                                    let sum = input_tokens + cache_read_tokens.unwrap_or(0);
                                    (sum > 0).then_some(sum)
                                });
                            let usage = TokenUsage {
                                input_tokens,
                                output_tokens,
                                cache_read_tokens,
                                cache_creation_tokens: None,
                                reasoning_tokens,
                                context_tokens,
                                context_window,
                                cost_usd: None,
                            };
                            last_usage = Some(usage.clone());
                            let _ = tx_out
                                .send(DriverEvent::ContextUsageUpdated { usage })
                                .await;
                        }
                    }
                    "account/rateLimits/updated" => {
                        if let Some(rl) = params.get("rateLimits") {
                            let primary_pct = rl
                                .pointer("/primary/usedPercent")
                                .and_then(Value::as_f64)
                                .unwrap_or(0.0);
                            let secondary_pct = rl
                                .pointer("/secondary/usedPercent")
                                .and_then(Value::as_f64)
                                .unwrap_or(0.0);
                            let no_credits = rl
                                .pointer("/credits/hasCredits")
                                .and_then(Value::as_bool)
                                == Some(false)
                                && (primary_pct >= 100.0
                                    || secondary_pct >= 100.0
                                    || (rl.get("primary").is_none()
                                        && rl.get("secondary").is_none()));
                            if primary_pct >= 90.0 || secondary_pct >= 90.0 || no_credits {
                                let (status, pct, resets_at_s) = if no_credits {
                                    ("rejected".to_string(), 100.0, None)
                                } else if primary_pct >= secondary_pct {
                                    (
                                        if primary_pct >= 100.0 {
                                            "rejected"
                                        } else {
                                            "warning"
                                        }
                                        .to_string(),
                                        primary_pct,
                                        rl.pointer("/primary/resetsAt")
                                            .and_then(Value::as_i64),
                                    )
                                } else {
                                    (
                                        if secondary_pct >= 100.0 {
                                            "rejected"
                                        } else {
                                            "warning"
                                        }
                                        .to_string(),
                                        secondary_pct,
                                        rl.pointer("/secondary/resetsAt")
                                            .and_then(Value::as_i64),
                                    )
                                };
                                let resets_at_ms = resets_at_s.map(|s| {
                                    if s > 1_000_000_000_000 { s } else { s * 1000 }
                                });
                                let sig = (status.clone(), pct.round() as i64, resets_at_ms);
                                if last_rate_limit_sig.as_ref() != Some(&sig) {
                                    last_rate_limit_sig = Some(sig);
                                    let message = if no_credits {
                                        "Codex account has no remaining credits".to_string()
                                    } else {
                                        format!("Codex rate limit at {pct:.0}% utilization")
                                    };
                                    let _ = tx_out
                                        .send(DriverEvent::RateLimitNotice {
                                            status,
                                            message: Some(message),
                                            resets_at_ms,
                                            utilization: Some(pct / 100.0),
                                        })
                                        .await;
                                }
                            } else {
                                last_rate_limit_sig = None;
                            }
                        }
                    }
                    "error" => {
                        let will_retry = params
                            .get("willRetry")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        if !will_retry {
                            let msg = format_codex_turn_error(params.get("error"));
                            if turn_error.as_ref() != Some(&msg) {
                                turn_error = Some(msg.clone());
                                emitted_out.store(true, Ordering::Relaxed);
                                let _ = tx_out.send(DriverEvent::Error { message: msg }).await;
                            }
                        }
                    }
                    "turn/completed" => {
                        *turn_ref.lock().await = None;
                        let status = params.pointer("/turn/status").and_then(Value::as_str);
                        let error = params.pointer("/turn/error").filter(|v| !v.is_null());
                        // Codex normally repeats the terminal error in both notifications.
                        let failed =
                            error.is_some() || status == Some("failed") || turn_error.is_some();
                        if failed && turn_error.take().is_none() {
                            let msg = format_codex_turn_error(error);
                            emitted_out.store(true, Ordering::Relaxed);
                            let _ = tx_out.send(DriverEvent::Error { message: msg }).await;
                        }
                        let stop_reason = match status {
                            _ if failed => "failed",
                            Some("completed") | None => "end_turn",
                            Some(status) => status,
                        }
                        .to_string();
                        let _ = tx_out
                            .send(DriverEvent::TurnCompleted {
                                turn_id: active_turn.clone(),
                                usage: last_usage.take(),
                                stop_reason,
                                raw: Some(val.clone()),
                            })
                            .await;
                        active_turn = new_turn_id();
                        streamed_agent_items.clear();
                    }
                    _ => {}
                }
            }

            // Fail any in-flight RPC callers immediately on EOF.
            {
                let mut waiters = rpc_ref.lock().await;
                for (_, tx) in waiters.drain() {
                    let _ = tx.send(Err("codex app-server closed stdout".into()));
                }
            }

            let exit_status = tokio::time::timeout(Duration::from_millis(300), async {
                let mut c = child_out.lock().await;
                c.wait().await.ok()
            })
            .await
            .ok()
            .flatten();

            let reason = match exit_status {
                Some(status) if !status.success() => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let code_desc = status
                        .code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| format!("status {status}"));
                    if !emitted_out.load(Ordering::Relaxed)
                        && !shutdown_out.load(Ordering::Relaxed)
                    {
                        let tail = tail_out.lock().await;
                        let msg = if tail.is_empty() {
                            format!("codex app-server exited unexpectedly ({code_desc})")
                        } else {
                            format!(
                                "codex app-server exited ({code_desc}): {}",
                                tail.join(" | ")
                            )
                        };
                        let _ = tx_out.send(DriverEvent::Error { message: msg }).await;
                    }
                    format!("stdout_closed ({code_desc})")
                }
                _ => "stdout_closed".into(),
            };

            let _ = tx_out.send(DriverEvent::Exited { reason }).await;
        });

        Ok((Box::new(handle), event_rx))
    }

    async fn export_native_state(
        &self,
        native_id: &str,
        workspace_path: &Path,
    ) -> Result<Option<Vec<u8>>> {
        let sessions_dir = self.effective_codex_home().join("sessions");
        let suffix = format!("{native_id}.jsonl");
        let Some(path) = find_file_recursive(&sessions_dir, &|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(&suffix))
                .unwrap_or(false)
        }) else {
            return Ok(None);
        };
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&suffix)
            .to_string();
        let jsonl = std::fs::read_to_string(&path)
            .with_context(|| format!("reading Codex rollout {}", path.display()))?;
        let env = Tier1StateEnvelope {
            version: 1,
            driver: "codex".into(),
            native_id: native_id.to_string(),
            filename,
            old_workspace: normalize_path_str(workspace_path),
            jsonl,
        };
        Ok(Some(env.encode()?))
    }

    async fn import_native_state(
        &self,
        data: &[u8],
        old_workspace: &Path,
        new_workspace: &Path,
    ) -> Result<String> {
        let env = Tier1StateEnvelope::decode(data)?;
        if env.driver != "codex" {
            bail!("expected codex Tier-1 state envelope, got '{}'", env.driver);
        }
        let safe_name = crate::process::validate_safe_filename(&env.filename)?;
        let remapped = remap_workspace_in_jsonl(&env.jsonl, old_workspace, new_workspace);
        let target_dir = self
            .effective_codex_home()
            .join("sessions")
            .join("teleported");
        std::fs::create_dir_all(&target_dir)?;
        let target_file = target_dir.join(safe_name);
        std::fs::write(&target_file, remapped)
            .with_context(|| format!("writing remapped Codex rollout {}", target_file.display()))?;
        Ok(env.native_id)
    }
}

async fn wait_handshake_response(
    reader: &mut Lines<BufReader<ChildStdout>>,
    expected_id: u64,
    method: &str,
    child: &Arc<Mutex<Child>>,
    stderr_tail: &Arc<Mutex<Vec<String>>>,
    timeout: Duration,
) -> Result<Value> {
    let wait_fut = async {
        while let Ok(Some(line)) = reader.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if val.get("id").and_then(Value::as_u64) == Some(expected_id)
                && val.get("method").is_none()
            {
                if let Some(err) = val.get("error") {
                    bail!("codex `{method}` error: {}", format_rpc_error(err));
                }
                return Ok(val.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        // EOF before handshake response
        tokio::time::sleep(Duration::from_millis(80)).await;
        let status_desc = match child.lock().await.try_wait() {
            Ok(Some(s)) => format!(" ({s})"),
            _ => String::new(),
        };
        let tail = stderr_tail.lock().await;
        if tail.is_empty() {
            bail!("codex app-server exited before responding to `{method}`{status_desc}");
        } else {
            bail!(
                "codex app-server exited during `{method}`{status_desc}: {}",
                tail.join(" | ")
            );
        }
    };

    match tokio::time::timeout(timeout, wait_fut).await {
        Ok(res) => res,
        Err(_) => {
            // Listing models is optional on older CLIs. Keep the stream alive
            // for thread/start, which matches replies by their own request IDs.
            if method != "model/list" {
                let _ = child.lock().await.kill().await;
            }
            let tail = stderr_tail.lock().await;
            if tail.is_empty() {
                bail!("timed out waiting for codex app-server `{method}` response");
            } else {
                bail!(
                    "timed out waiting for codex app-server `{method}` response (stderr: {})",
                    tail.join(" | ")
                );
            }
        }
    }
}

fn format_rpc_error(err: &Value) -> String {
    let msg = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("unknown error");
    if let Some(code) = err.get("code").and_then(Value::as_i64) {
        format!("{msg} (code {code})")
    } else {
        msg.to_string()
    }
}

fn format_codex_turn_error(err: Option<&Value>) -> String {
    let Some(err) = err else {
        return "Codex turn failed".into();
    };
    let msg = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("Codex turn failed");
    if let Some(details) = err
        .get("additionalDetails")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        format!("{msg}: {details}")
    } else {
        msg.to_string()
    }
}

fn describe_codex_approval(
    method: &str,
    params: &Value,
) -> (String, String, InteractivePromptKind) {
    let reason = params
        .get("reason")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    match method {
        "item/commandExecution/requestApproval" | "execCommandApproval" => {
            let summary = reason
                .map(String::from)
                .or_else(|| {
                    params
                        .get("command")
                        .and_then(Value::as_str)
                        .map(|c| format!("Codex requests permission to run `{c}`"))
                })
                .unwrap_or_else(|| "Codex requests command execution approval".into());
            (
                "commandExecution".into(),
                summary,
                InteractivePromptKind::ToolPermission,
            )
        }
        "item/fileChange/requestApproval" | "applyPatchApproval" => {
            let summary = reason
                .map(String::from)
                .or_else(|| {
                    params
                        .get("grantRoot")
                        .and_then(Value::as_str)
                        .map(|r| format!("Codex requests file write approval under `{r}`"))
                })
                .unwrap_or_else(|| "Codex requests file change approval".into());
            (
                "fileChange".into(),
                summary,
                InteractivePromptKind::ToolPermission,
            )
        }
        "item/permissions/requestApproval" => {
            let summary = reason
                .map(String::from)
                .unwrap_or_else(|| "Codex requests additional workspace/network permissions".into());
            (
                "permissions".into(),
                summary,
                InteractivePromptKind::ToolPermission,
            )
        }
        "mcpServer/elicitation/request" => {
            let server = params
                .get("serverName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tool_name = params
                .pointer("/_meta/tool_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tool = match (server, tool_name) {
                (Some(s), Some(t)) => format!("{s}/{t}"),
                (Some(s), None) => format!("mcp:{s}"),
                (None, Some(t)) => t.to_string(),
                (None, None) => "mcpElicitation".into(),
            };
            let msg = params
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let url = params
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let summary = match (msg, url) {
                (Some(m), Some(u)) => format!("{m} ({u})"),
                (Some(m), None) => m.to_string(),
                (None, Some(u)) => format!("Codex requests confirmation for `{tool}` ({u})"),
                (None, None) => format!("Codex requests permission to run MCP tool `{tool}`"),
            };
            let has_form_fields = params
                .pointer("/requestedSchema/properties")
                .and_then(Value::as_object)
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            let prompt_kind = if has_form_fields {
                InteractivePromptKind::Form {
                    title: Some(summary.clone()),
                    schema: params
                        .get("requestedSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                }
            } else {
                InteractivePromptKind::ToolPermission
            };
            (tool, summary, prompt_kind)
        }
        "item/tool/requestUserInput" | "tool/requestUserInput" => {
            let raw_questions = params.get("questions").and_then(Value::as_array);
            let tool = raw_questions
                .and_then(|qs| qs.first())
                .and_then(|q| q.get("header"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("requestUserInput")
                .to_string();
            let mut parts: Vec<String> = Vec::new();
            let mut structured_questions: Vec<InteractiveQuestion> = Vec::new();
            if let Some(qs) = raw_questions {
                for (idx, q) in qs.iter().enumerate() {
                    let qid = q
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| format!("q_{idx}"));
                    let header = q
                        .get("header")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let text = q
                        .get("question")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("")
                        .to_string();
                    let options: Vec<InteractiveQuestionOption> = q
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|o| {
                                    let label = o
                                        .get("label")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())?
                                        .to_string();
                                    let description = o
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(String::from);
                                    Some(InteractiveQuestionOption { label, description })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !text.is_empty() {
                        let opt_labels: Vec<&str> =
                            options.iter().map(|o| o.label.as_str()).collect();
                        if opt_labels.is_empty() {
                            parts.push(text.clone());
                        } else {
                            parts.push(format!("{text} [{}]", opt_labels.join(" / ")));
                        }
                    }
                    let multi_select = q
                        .get("multiSelect")
                        .or_else(|| q.get("multi_select"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let allow_other = q
                        .get("isOther")
                        .or_else(|| q.get("allowOther"))
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    structured_questions.push(InteractiveQuestion {
                        id: qid,
                        header,
                        prompt: if text.is_empty() {
                            "Select an option".into()
                        } else {
                            text
                        },
                        options,
                        multi_select,
                        allow_other,
                    });
                }
            }
            let summary = if parts.is_empty() {
                "Codex requests confirmation".into()
            } else {
                parts.join(" · ")
            };
            let prompt_kind = if structured_questions.is_empty() {
                InteractivePromptKind::ToolPermission
            } else {
                InteractivePromptKind::Questions {
                    questions: structured_questions,
                }
            };
            (tool, summary, prompt_kind)
        }
        other => (
            other.to_string(),
            reason
                .map(String::from)
                .unwrap_or_else(|| "Codex requests approval".into()),
            InteractivePromptKind::ToolPermission,
        ),
    }
}

fn extract_answer_list(val: &Value) -> Vec<String> {
    if let Some(s) = val.as_str() {
        return vec![s.to_string()];
    }
    if let Some(arr) = val.as_array() {
        return arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    if let Some(inner) = val.get("answers").and_then(Value::as_array) {
        return inner
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    Vec::new()
}

fn build_codex_user_input_response(orig_params: &Value, decision: &ApprovalDecision) -> Value {
    if let ApprovalDecision::Submit { answers, .. } = decision {
        let mut out = serde_json::Map::new();
        let src_map = answers.as_object();
        if let Some(questions) = orig_params.get("questions").and_then(Value::as_array) {
            for (idx, q) in questions.iter().enumerate() {
                let qid = q
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| format!("q_{idx}"));
                let header = q.get("header").and_then(Value::as_str);
                let question_text = q.get("question").and_then(Value::as_str);
                let picked = src_map
                    .and_then(|m| {
                        m.get(&qid)
                            .or_else(|| question_text.and_then(|qt| m.get(qt)))
                            .or_else(|| header.and_then(|h| m.get(h)))
                    })
                    .map(extract_answer_list)
                    .filter(|v| !v.is_empty());
                if let Some(vals) = picked {
                    out.insert(qid, json!({ "answers": vals }));
                }
            }
        }
        // Pass through any extra keys directly if questions array wasn't present
        if out.is_empty() {
            if let Some(m) = src_map {
                for (k, v) in m {
                    let vals = extract_answer_list(v);
                    if !vals.is_empty() {
                        out.insert(k.clone(), json!({ "answers": vals }));
                    }
                }
            }
        }
        return json!({ "answers": out });
    }

    let mut answers = serde_json::Map::new();
    if let Some(questions) = orig_params.get("questions").and_then(Value::as_array) {
        for q in questions {
            let Some(qid) = q.get("id").and_then(Value::as_str) else {
                continue;
            };
            let labels: Vec<&str> = q
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| o.get("label").and_then(Value::as_str))
                        .collect()
                })
                .unwrap_or_default();

            let picked = match decision {
                ApprovalDecision::AllowOnce => labels
                    .iter()
                    .find(|l| {
                        let lo = l.to_ascii_lowercase();
                        (lo.contains("allow")
                            || lo.contains("yes")
                            || lo.contains("approve")
                            || lo.contains("once"))
                            && !lo.contains("always")
                            && !lo.contains("session")
                    })
                    .or_else(|| {
                        labels.iter().find(|l| {
                            let lo = l.to_ascii_lowercase();
                            lo.contains("allow") || lo.contains("yes") || lo.contains("approve")
                        })
                    })
                    .or_else(|| labels.first())
                    .copied()
                    .unwrap_or("Yes")
                    .to_string(),
                ApprovalDecision::AllowSession => labels
                    .iter()
                    .find(|l| {
                        let lo = l.to_ascii_lowercase();
                        lo.contains("always") || lo.contains("session")
                    })
                    .or_else(|| {
                        labels.iter().find(|l| {
                            let lo = l.to_ascii_lowercase();
                            lo.contains("allow") || lo.contains("yes") || lo.contains("approve")
                        })
                    })
                    .or_else(|| labels.first())
                    .copied()
                    .unwrap_or("Always allow")
                    .to_string(),
                ApprovalDecision::Deny { reason } => labels
                    .iter()
                    .find(|l| {
                        let lo = l.to_ascii_lowercase();
                        lo.contains("deny")
                            || lo.contains("decline")
                            || lo.contains("cancel")
                            || lo.contains("reject")
                            || lo == "no"
                            || lo.starts_with("no ")
                    })
                    .copied()
                    .map(String::from)
                    .or_else(|| {
                        reason
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                    })
                    .or_else(|| {
                        if labels.len() > 1 {
                            labels.last().copied().map(String::from)
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| "Decline".to_string()),
                ApprovalDecision::Submit { .. } => unreachable!(),
            };

            answers.insert(qid.to_string(), json!({ "answers": [picked] }));
        }
    }
    json!({ "answers": answers })
}

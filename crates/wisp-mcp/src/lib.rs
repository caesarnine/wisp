use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use wisp_proto::SessionId;

pub const HEADER_SESSION: &str = "x-wisp-session";
pub const HEADER_TOKEN: &str = "x-wisp-mcp-token";

#[derive(Debug, Clone)]
pub struct McpBridgeConfig {
    pub daemon_url: String,
    pub session_id: SessionId,
    pub token: String,
}

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
}

/// Run the stdio MCP JSON-RPC 2.0 server against stdin/stdout.
pub async fn run_stdio_bridge(cfg: McpBridgeConfig) -> Result<()> {
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    serve_mcp_io(cfg, stdin, stdout).await
}

/// Core MCP JSON-RPC 2.0 loop over arbitrary async reader/writer (enables full in-process tests).
pub async fn serve_mcp_io<R, W>(cfg: McpBridgeConfig, mut reader: R, mut writer: W) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let http = reqwest::Client::new();
    let base = cfg.daemon_url.trim_end_matches('/').to_string();
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(JsonRpcError {
                        code: -32700,
                        message: format!("parse error: {err}"),
                    }),
                };
                write_json_line(&mut writer, &resp).await?;
                continue;
            }
        };

        // Notifications have no `id` and expect no reply.
        let Some(id) = req.id else {
            continue;
        };

        let response = match req.method.as_str() {
            "initialize" => {
                let version = req
                    .params
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("2024-11-05");
                JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({
                        "protocolVersion": version,
                        "capabilities": {
                            "tools": {}
                        },
                        "serverInfo": {
                            "name": "wisp-mcp",
                            "version": env!("CARGO_PKG_VERSION"),
                        }
                    })),
                    error: None,
                }
            }
            "ping" => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(json!({})),
                error: None,
            },
            "tools/list" => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(json!({ "tools": tool_definitions() })),
                error: None,
            },
            "tools/call" => {
                let name = req.params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = req
                    .params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                match dispatch_tool(&http, &base, &cfg, name, args).await {
                    Ok(payload) => {
                        let text = if name == "wisp_list_peers" {
                            payload.to_string()
                        } else {
                            serde_json::to_string_pretty(&payload)
                                .unwrap_or_else(|_| payload.to_string())
                        };
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id,
                            result: Some(json!({
                                "content": [{ "type": "text", "text": text }],
                                "structuredContent": payload,
                                "isError": false
                            })),
                            error: None,
                        }
                    }
                    Err(err) => JsonRpcResponse {
                        jsonrpc: "2.0",
                        id,
                        result: Some(json!({
                            "content": [{ "type": "text", "text": format!("Error: {err}") }],
                            "isError": true
                        })),
                        error: None,
                    },
                }
            }
            unknown => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(JsonRpcError {
                    code: -32601,
                    message: format!("method not found: {unknown}"),
                }),
            },
        };

        write_json_line(&mut writer, &response).await?;
    }

    Ok(())
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &JsonRpcResponse,
) -> Result<()> {
    let mut out = serde_json::to_string(resp)?;
    out.push('\n');
    writer.write_all(out.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "wisp_list_peers",
            "description": "Discover machines, online status, driver health and declared capabilities. Request details for model catalogs and machine observations.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "node": { "type": "string", "description": "Limit the lookup to one machine name, endpoint ID or local." },
                    "details": { "type": "boolean", "default": false, "description": "Include driver details, models and observations." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name":"wisp_list_sessions",
            "description":"Find conversations by title, workspace, machine or driver. Returns session IDs and metadata, newest first. Does not read messages or wake sessions. Use next_offset for another page.",
            "inputSchema":{"type":"object","properties":{
                "node":{"type":"string","description":"Optional machine name, endpoint ID or local."},
                "query":{"type":"string","description":"Case-insensitive substring."},
                "include_archived":{"type":"boolean","default":false},
                "offset":{"type":"integer","minimum":0,"default":0},
                "limit":{"type":"integer","minimum":1,"maximum":100,"default":25}
            },"additionalProperties":false},
            "annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}
        }),
        json!({
            "name":"wisp_schedule",
            "description":"Wake this session on the selected owner with a message. Use exactly one of after (30s, 15m, 2h, 1d), at (RFC3339), or cron (five fields, IANA timezone defaults to UTC). Returns a cancellable id.",
            "inputSchema":{"type":"object","properties":{
                "node":{"type":"string","description":"Scheduler host, defaults to local."},"message":{"type":"string"},"after":{"type":"string"},"at":{"type":"string"},
                "cron":{"type":"string"},"timezone":{"type":"string"}
            },"required":["message"],"additionalProperties":false}
        }),
        json!({
            "name":"wisp_subscribe",
            "description":"Wake this session on an owner topic or prefix/* match. Optional exact JSON field filter, message and once. Built-ins include wisp/command/exited (run_id), wisp/session/idle (session_id), wisp/machine/online (machine) and wisp/artifact/published. Self-publications and own idle do not wake you.",
            "inputSchema":{"type":"object","properties":{"node":{"type":"string","description":"Owner machine, defaults to local."},"topic":{"type":"string"},"filter":{"type":"object"},"message":{"type":"string"},"once":{"type":"boolean"}},"required":["topic"],"additionalProperties":false}
        }),
        json!({
            "name":"wisp_publish",
            "description":"Publish JSON to a topic on the selected owner, e.g. ml/experiments/completed. May wake subscribers. wisp/ is reserved.",
            "inputSchema":{"type":"object","properties":{"node":{"type":"string","description":"Owner machine, defaults to local."},"topic":{"type":"string"},"data":{"type":"object"}},"required":["topic","data"],"additionalProperties":false}
        }),
        json!({
            "name":"wisp_cancel",
            "description":"Cancel your own schedule or subscription on the selected owner by id.",
            "inputSchema":{"type":"object","properties":{"node":{"type":"string","description":"Owner machine, defaults to local."},"id":{"type":"string"}},"required":["id"],"additionalProperties":false}
        }),
        json!({
            "name":"wisp_list_automations",
            "description":"List this session's own rules, pending deliveries and recent trigger history on the selected owner.",
            "inputSchema":{"type":"object","properties":{"node":{"type":"string","description":"Owner machine, defaults to local."}},"additionalProperties":false},
            "annotations":{"readOnlyHint":true}
        }),
        json!({
            "name":"wisp_update_knowledge",
            "description":"Record a short observation about this machine for future agents. Do not include credentials or private data. Observations do not grant access.",
            "inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}
        }),
        json!({
            "name":"wisp_run",
            "description":"Start one command in a session workspace in this task. Requires explicit destination command access. Pass its run_id instead of argv to retrieve status and output. Arguments are logged. Never pass secrets.",
            "inputSchema":{"type":"object","properties":{"session_id":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}},"run_id":{"type":"string"}},"required":["session_id"],"oneOf":[{"required":["argv"]},{"required":["run_id"]}],"additionalProperties":false}
        }),
        json!({
            "name": "wisp_spawn",
            "description": "Spawn a new durable peer agent session on the local node or any paired remote node. Set attach_workspace=true to pack and transfer your uncommitted git diff and untracked files peer-to-peer over Iroh.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "node": { "type": "string", "description": "Target node name or EndpointId prefix (defaults to local unless capabilities are requested)" },
                    "required_capabilities": { "type": "array", "items": {"type":"string"}, "description":"Require all declared labels and a ready driver. Omit node to choose a unique online match." },
                    "driver": { "type": "string", "description": "Agent driver: claude, codex, antigravity, pi, acp, or mock" },
                    "model": { "type": "string", "description": "Optional model ID or alias for the agent driver (e.g., sonnet, opus, gpt-5.4, gemini-4-neon, gemini-pro-orchestrator)" },
                    "effort": { "type": "string", "description": "Optional reasoning/thinking effort level (e.g., low, medium, high, max, xhigh)" },
                    "permission_mode": { "type": "string", "description": "Optional review/permission mode (ask, accept_edits, auto, bypass, plan)" },
                    "title": { "type": "string", "description": "Optional human-readable title for the spawned session" },
                    "workspace": { "type": "string", "description": "Optional workspace path on the target node" },
                    "prompt": { "type": "string", "description": "Optional initial prompt for the new agent" },
                    "attach_workspace": { "type": "boolean", "description": "If true, pack current session's uncommitted diff + untracked files and materialize them on the target node" }
                },
                "required": ["driver"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "wisp_send",
            "description": "Send an asynchronous durable message (AgentEnvelope) to another session by session_id on any node, waking it automatically if idle or hibernated. Set attach_workspace=true to transfer your uncommitted changes to the recipient.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_session": { "type": "string", "description": "Recipient session_id" },
                    "message": { "type": "string", "description": "Message body for the recipient agent" },
                    "attach_workspace": { "type": "boolean", "description": "Attach current workspace delta (uncommitted diff + untracked files) over Iroh" },
                    "correlation_id": { "type": "string", "description": "Optional msg_id this message correlates to" },
                    "interrupt": { "type": "boolean", "description": "If true, deliver as mid-turn steer priority" }
                },
                "required": ["target_session", "message"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "wisp_reply",
            "description": "Reply to an incoming AgentEnvelope from another agent, correlating by msg_id and automatically waking the caller.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_session": { "type": "string", "description": "Original sender's session_id" },
                    "correlation_id": { "type": "string", "description": "The msg_id of the envelope being answered" },
                    "message": { "type": "string", "description": "Reply content (e.g., code review findings)" },
                    "attach_workspace": { "type": "boolean", "description": "Optionally attach workspace changes back to the caller" }
                },
                "required": ["target_session", "correlation_id", "message"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "wisp_share_artifact",
            "description": "Publish a file from your workspace into the content-addressed BLAKE3 blob store so humans and peer agents on any node can fetch it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative or absolute path to the file inside your workspace" },
                    "description": { "type": "string", "description": "Optional description of the artifact" }
                },
                "required": ["path"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "wisp_expose_port",
            "description": "Announce a local web server or dev preview port running on your node so the operator's laptop/Web UI can open it over an authenticated Iroh tunnel without SSH or public ports.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "port": { "type": "integer", "minimum": 1, "maximum": 65535, "description": "Loopback TCP port listening on this node (e.g., 3000, 5173, 8080)" },
                    "label": { "type": "string", "description": "Optional human-readable label (e.g., 'Vite Dev Server', 'Storybook')" }
                },
                "required": ["port"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "wisp_thread_status",
            "description": "Inspect the current thread's peer sessions across nodes, remaining turn/hop budget, and session permissions.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
    ]
}

async fn dispatch_tool(
    http: &reqwest::Client,
    base: &str,
    cfg: &McpBridgeConfig,
    tool_name: &str,
    args: Value,
) -> Result<Value> {
    let url = format!("{base}/api/mcp/call");
    let resp = http
        .post(&url)
        .header(HEADER_SESSION, &cfg.session_id)
        .header(HEADER_TOKEN, &cfg.token)
        .json(&json!({
            "tool": tool_name,
            "arguments": args,
        }))
        .send()
        .await
        .with_context(|| format!("calling wisp daemon MCP endpoint at {url}"))?;

    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| json!({ "error": format!("HTTP {status}") }));
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("daemon rejected MCP tool call");
        anyhow::bail!("{msg}");
    }
    Ok(body)
}

/// Build the JSON payload written to temporary `--mcp-config` files injected into native CLIs.
pub fn build_mcp_config_json(
    wisp_binary: &str,
    daemon_url: &str,
    session_id: &str,
    token: &str,
) -> Value {
    json!({
        "mcpServers": {
            "wisp": {
                "command": wisp_binary,
                "args": [
                    "mcp-bridge",
                    "--daemon",
                    daemon_url,
                    "--session",
                    session_id
                ],
                "env": {
                    "WISP_MCP_TOKEN": token
                }
            }
        }
    })
}

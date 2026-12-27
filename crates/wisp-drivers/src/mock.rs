use crate::{
    AgentDriver, DriverCapabilities, DriverDiagnostic, DriverEvent, DriverHandle,
    DriverModelCatalog, DriverStartContext,
};
use anyhow::Result;
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, mpsc, oneshot};
use wisp_proto::{
    ApprovalDecision, CompactionPhase, DeltaChannel, DriverHealth, InteractivePromptKind,
    InteractiveQuestion, InteractiveQuestionOption, ModelOption, PlanItem, PlanItemStatus,
    PromptMode, TokenUsage, ToolDeltaStream, new_turn_id,
};

/// Deterministic, zero-cost interactive driver that exercises every wisp actor primitive:
/// streaming reasoning/assistant tokens, tool calls, blocking approval pauses, mid-turn steering,
/// cold-wake resume, plans, interactive questions, compaction, and inter-agent messaging
/// (`wisp:send <session_id> <message>`).
pub struct MockDriver;

enum MockCommand {
    Prompt {
        prompt: String,
        mode: PromptMode,
        attachments: Vec<PathBuf>,
    },
    Compact {
        instructions: Option<String>,
    },
    Interrupt,
    Shutdown,
}

struct MockHandle {
    cmd_tx: mpsc::Sender<MockCommand>,
    steer_notes: Arc<Mutex<Vec<String>>>,
    pending_approvals: Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>>,
    interrupted: Arc<Mutex<bool>>,
    active_model: Arc<Mutex<Option<String>>>,
    active_effort: Arc<Mutex<Option<String>>>,
    active_permission_mode: Arc<Mutex<Option<String>>>,
}

#[async_trait]
impl DriverHandle for MockHandle {
    async fn send_turn(
        &self,
        prompt: &str,
        mode: PromptMode,
        attachments: &[PathBuf],
    ) -> Result<()> {
        if mode == PromptMode::Steer {
            self.steer_notes.lock().await.push(prompt.to_string());
        } else {
            *self.interrupted.lock().await = false;
        }
        self.cmd_tx
            .send(MockCommand::Prompt {
                prompt: prompt.to_string(),
                mode,
                attachments: attachments.to_vec(),
            })
            .await
            .map_err(|_| anyhow::anyhow!("mock actor loop stopped"))
    }

    async fn resolve_approval(
        &self,
        vendor_request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        if let Some(tx) = self.pending_approvals.lock().await.remove(vendor_request_id) {
            let _ = tx.send(decision);
        }
        Ok(())
    }

    async fn update_config(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
    ) -> Result<bool> {
        *self.active_model.lock().await = model.map(String::from);
        *self.active_effort.lock().await = effort.map(String::from);
        *self.active_permission_mode.lock().await = permission_mode.map(String::from);
        Ok(true)
    }

    async fn compact(&self, instructions: Option<&str>) -> Result<()> {
        self.cmd_tx
            .send(MockCommand::Compact {
                instructions: instructions.map(String::from),
            })
            .await
            .map_err(|_| anyhow::anyhow!("mock actor loop stopped"))
    }

    async fn interrupt(&self) -> Result<()> {
        *self.interrupted.lock().await = true;
        let _ = self.cmd_tx.try_send(MockCommand::Interrupt);
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        let _ = self.cmd_tx.send(MockCommand::Shutdown).await;
        Ok(())
    }
}

#[async_trait]
impl AgentDriver for MockDriver {
    fn supports_agent_steer(&self) -> bool {
        true
    }

    fn name(&self) -> &'static str {
        "mock"
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            description: "Built-in interactive simulator (streaming, tools, approvals, steer, plans, compaction, messaging)",
            structured_events: true,
            approvals: true,
            mid_turn_steer: true,
            native_teleport: true,
            supports_compaction: true,
            supports_images: true,
        }
    }

    fn is_available(&self) -> bool {
        true
    }

    fn refresh_catalog(&self) -> Option<DriverModelCatalog> {
        Some(self.diagnose().catalog)
    }

    fn diagnose(&self) -> DriverDiagnostic {
        let efforts = vec!["low".into(), "medium".into(), "high".into()];
        DriverDiagnostic {
            available: true,
            health: DriverHealth::Ready,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            binary_path: Some("built-in".into()),
            status_detail: Some("Always ready (zero-cost simulator)".into()),
            install_command: None,
            upgrade_command: None,
            login_command: None,
            catalog: DriverModelCatalog {
                models: vec![
                    ModelOption {
                        id: "mock-balanced".into(),
                        label: "Mock Balanced".into(),
                        description: Some("Default demo model".into()),
                        effort_levels: efforts.clone(),
                        default_effort: Some("medium".into()),
                        is_default: true,
                    },
                    ModelOption {
                        id: "mock-fast".into(),
                        label: "Mock Fast".into(),
                        description: Some("Lightweight simulator".into()),
                        effort_levels: vec!["low".into(), "medium".into()],
                        default_effort: Some("low".into()),
                        is_default: false,
                    },
                    ModelOption {
                        id: "mock-deep".into(),
                        label: "Mock Deep".into(),
                        description: Some("Thorough reasoning simulator".into()),
                        effort_levels: efforts.clone(),
                        default_effort: Some("high".into()),
                        is_default: false,
                    },
                ],
                effort_levels: efforts,
                permission_modes: vec!["ask".into(), "auto".into(), "bypass".into()],
                supports_custom_model: true,
                source: "driver",
                checked_at_ms: None,
            },
        }
    }

    async fn start(
        &self,
        ctx: DriverStartContext,
    ) -> Result<(Box<dyn DriverHandle>, mpsc::Receiver<DriverEvent>)> {
        let (event_tx, event_rx) = mpsc::channel(256);
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<MockCommand>(64);
        let steer_notes: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let pending_approvals: Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let interrupted = Arc::new(Mutex::new(false));
        let active_model = Arc::new(Mutex::new(ctx.model.clone()));
        let active_effort = Arc::new(Mutex::new(ctx.effort.clone()));
        let active_permission_mode = Arc::new(Mutex::new(ctx.permission_mode.clone()));

        let steer_clone = steer_notes.clone();
        let approvals_clone = pending_approvals.clone();
        let interrupted_clone = interrupted.clone();
        let model_clone = active_model.clone();
        let effort_clone = active_effort.clone();
        let perm_clone = active_permission_mode.clone();

        tokio::spawn(async move {
            let resumed = ctx.native_session_id.is_some();
            let native_id = ctx
                .native_session_id
                .unwrap_or_else(|| format!("mock_{}", ulid::Ulid::new().to_string().to_lowercase()));
            let _ = event_tx
                .send(DriverEvent::NativeSessionBound {
                    native_id: native_id.clone(),
                })
                .await;

            let mut allow_session_tools = false;
            let mut turn_counter: u32 = 0;
            let mut simulated_context: u64 = 4_200;
            const MOCK_CONTEXT_WINDOW: u64 = 200_000;

            while let Some(cmd) = cmd_rx.recv().await {
                match cmd {
                    MockCommand::Shutdown => break,
                    MockCommand::Interrupt => {
                        *interrupted_clone.lock().await = false;
                        continue;
                    }
                    MockCommand::Compact { instructions } => {
                        let pre = simulated_context;
                        let _ = event_tx
                            .send(DriverEvent::CompactionEvent {
                                phase: CompactionPhase::Started,
                                trigger: Some("manual".into()),
                                tokens_before: Some(pre),
                                tokens_after: None,
                                summary: instructions.clone(),
                            })
                            .await;
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        let post = (pre / 4).max(1_200);
                        simulated_context = post;
                        let summary = match instructions {
                            Some(inst) if !inst.trim().is_empty() => {
                                format!("Compacted conversation focusing on: {}", inst.trim())
                            }
                            _ => "Summarized earlier turns and tool outputs.".into(),
                        };
                        let _ = event_tx
                            .send(DriverEvent::CompactionEvent {
                                phase: CompactionPhase::Completed,
                                trigger: Some("manual".into()),
                                tokens_before: Some(pre),
                                tokens_after: Some(post),
                                summary: Some(summary),
                            })
                            .await;
                        let _ = event_tx
                            .send(DriverEvent::ContextUsageUpdated {
                                usage: TokenUsage {
                                    input_tokens: post,
                                    output_tokens: 0,
                                    cache_read_tokens: None,
                                    cache_creation_tokens: None,
                                    reasoning_tokens: None,
                                    context_tokens: Some(post),
                                    context_window: Some(MOCK_CONTEXT_WINDOW),
                                    cost_usd: Some(0.0),
                                },
                            })
                            .await;
                        continue;
                    }
                    MockCommand::Prompt {
                        prompt,
                        mode,
                        attachments,
                    } => {
                        if mode == PromptMode::Steer {
                            // Dispose of late notes. A live steer is never a new job.
                            let mut notes = steer_clone.lock().await;
                            if let Some(i) = notes.iter().position(|n| n == &prompt) {
                                notes.remove(i);
                            }
                            continue;
                        }
                        turn_counter += 1;
                        let turn_id = new_turn_id();

                        let user_prompt = prompt
                            .rsplit_once("[User prompt]\n")
                            .map(|(_, tail)| tail)
                            .unwrap_or(&prompt);
                        // Returned excerpts can include the simulator's own
                        // example commands. Quoted examples are not instructions.
                        let lower = user_prompt
                            .split('`')
                            .step_by(2)
                            .collect::<Vec<_>>()
                            .join(" ")
                            .to_lowercase();

                        // 1. Stream reasoning delta
                        let cur_model = model_clone.lock().await.clone();
                        let cur_effort = effort_clone.lock().await.clone();
                        let cur_perm = perm_clone.lock().await.clone();
                        let mut tag_parts: Vec<String> = Vec::new();
                        if let Some(m) = cur_model.as_deref() {
                            tag_parts.push(m.to_string());
                        }
                        if let Some(e) = cur_effort.as_deref() {
                            tag_parts.push(format!("{e} effort"));
                        }
                        if let Some(pm) = cur_perm.as_deref() {
                            tag_parts.push(format!("mode:{pm}"));
                        }
                        let cfg_tag = if tag_parts.is_empty() {
                            String::new()
                        } else {
                            format!(" [{}]", tag_parts.join(" · "))
                        };
                        let reasoning = if resumed && turn_counter == 1 {
                            format!(
                                "Cold-resumed native session {} in {}{}. Reviewing request: \"{}\"",
                                native_id,
                                ctx.workspace_path.display(),
                                cfg_tag,
                                truncate(user_prompt, 80)
                            )
                        } else {
                            format!(
                                "Analyzing workspace {}{} for request: \"{}\"",
                                ctx.workspace_path.display(),
                                cfg_tag,
                                truncate(user_prompt, 80)
                            )
                        };
                        for chunk in chunk_words(&reasoning, 4) {
                            if *interrupted_clone.lock().await {
                                break;
                            }
                            let _ = event_tx
                                .send(DriverEvent::MessageDelta {
                                    turn_id: turn_id.clone(),
                                    channel: DeltaChannel::Reasoning,
                                    text: chunk,
                                    parent_call_id: None,
                                    raw: None,
                                })
                                .await;
                            tokio::time::sleep(Duration::from_millis(28)).await;
                        }

                        if *interrupted_clone.lock().await {
                            let _ = event_tx
                                .send(DriverEvent::TurnCompleted {
                                    turn_id,
                                    usage: None,
                                    stop_reason: "interrupted".into(),
                                    raw: None,
                                })
                                .await;
                            continue;
                        }

                        // 2. Support `wisp:send <session_id> <message>` for quick inter-agent testing
                        if let Some(rest) = user_prompt.trim().strip_prefix("wisp:send ") {
                            let mut parts = rest.splitn(2, ' ');
                            if let (Some(target), Some(body)) = (parts.next(), parts.next()) {
                                let call_id = format!("call_{}", ulid::Ulid::new());
                                let _ = event_tx
                                    .send(DriverEvent::ToolCallStarted {
                                        call_id: call_id.clone(),
                                        name: "wisp_send".into(),
                                        input: serde_json::json!({
                                            "target_session": target,
                                            "body": body,
                                        }),
                                        parent_call_id: None,
                                        tool_kind: Some("mcp".into()),
                                        raw: None,
                                    })
                                    .await;
                                let _ = event_tx
                                    .send(DriverEvent::OutboundAgentMessage {
                                        target_session: target.to_string(),
                                        body: body.to_string(),
                                    })
                                    .await;
                                let _ = event_tx
                                    .send(DriverEvent::ToolCallOutput {
                                        call_id,
                                        output: serde_json::json!({
                                            "status": "dispatched",
                                            "target_session": target,
                                        }),
                                        is_error: false,
                                        parent_call_id: None,
                                        raw: None,
                                    })
                                    .await;
                                stream_assistant(
                                    &event_tx,
                                    &turn_id,
                                    &interrupted_clone,
                                    &format!(
                                        "Dispatched async message to `{}` via `wisp_send`. I'll go idle now and wake up automatically if a reply hits my inbox.",
                                        target
                                    ),
                                )
                                .await;
                                simulated_context += 1_200;
                                finish_turn(
                                    &event_tx,
                                    turn_id,
                                    &prompt,
                                    simulated_context,
                                    MOCK_CONTEXT_WINDOW,
                                )
                                .await;
                                continue;
                            }
                        }

                        // 2b. Optional demo triggers: `wisp:plan` and `wisp:ask`
                        if lower.contains("wisp:plan") {
                            let _ = event_tx
                                .send(DriverEvent::PlanUpdated {
                                    explanation: Some("Simulated implementation plan".into()),
                                    items: vec![
                                        PlanItem {
                                            id: Some("1".into()),
                                            content: "Inspect workspace structure".into(),
                                            active_form: Some("Inspecting workspace".into()),
                                            status: PlanItemStatus::Completed,
                                            priority: Some("high".into()),
                                        },
                                        PlanItem {
                                            id: Some("2".into()),
                                            content: "Verify tests and build".into(),
                                            active_form: Some("Verifying tests".into()),
                                            status: PlanItemStatus::InProgress,
                                            priority: Some("medium".into()),
                                        },
                                        PlanItem {
                                            id: Some("3".into()),
                                            content: "Summarize changes".into(),
                                            active_form: None,
                                            status: PlanItemStatus::Pending,
                                            priority: None,
                                        },
                                    ],
                                })
                                .await;
                        }

                        if lower.contains("wisp:ask") {
                            let vendor_req_id = format!("mock_ask_{}", ulid::Ulid::new());
                            let (tx, rx) = oneshot::channel();
                            approvals_clone
                                .lock()
                                .await
                                .insert(vendor_req_id.clone(), tx);
                            let _ = event_tx
                                .send(DriverEvent::ApprovalRequested {
                                    vendor_request_id: vendor_req_id,
                                    tool: "AskUserQuestion".into(),
                                    summary: "Choose target deployment profile".into(),
                                    args: serde_json::json!({}),
                                    prompt_kind: Some(InteractivePromptKind::Questions {
                                        questions: vec![InteractiveQuestion {
                                            id: "profile".into(),
                                            header: Some("Profile".into()),
                                            prompt: "Which build profile should we run?".into(),
                                            options: vec![
                                                InteractiveQuestionOption {
                                                    label: "Debug".into(),
                                                    description: Some("Fast incremental checks".into()),
                                                },
                                                InteractiveQuestionOption {
                                                    label: "Release".into(),
                                                    description: Some("Optimized production build".into()),
                                                },
                                            ],
                                            multi_select: false,
                                            allow_other: true,
                                        }],
                                    }),
                                })
                                .await;
                            let picked = match rx.await {
                                Ok(ApprovalDecision::Submit { answers, .. }) => answers.to_string(),
                                Ok(ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession) => {
                                    "Debug".into()
                                }
                                _ => "Cancelled".into(),
                            };
                            stream_assistant(
                                &event_tx,
                                &turn_id,
                                &interrupted_clone,
                                &format!("Received your answer: `{picked}`."),
                            )
                            .await;
                            simulated_context += 1_500;
                            finish_turn(
                                &event_tx,
                                turn_id,
                                &prompt,
                                simulated_context,
                                MOCK_CONTEXT_WINDOW,
                            )
                            .await;
                            continue;
                        }

                        // 3. Always demonstrate a safe read tool call
                        let read_call_id = format!("call_{}", ulid::Ulid::new());
                        let _ = event_tx
                            .send(DriverEvent::ToolCallStarted {
                                call_id: read_call_id.clone(),
                                name: "inspect_workspace".into(),
                                input: serde_json::json!({
                                    "path": ctx.workspace_path.display().to_string(),
                                    "mode": "git_status",
                                }),
                                parent_call_id: None,
                                tool_kind: Some("read".into()),
                                raw: None,
                            })
                            .await;
                        tokio::time::sleep(Duration::from_millis(160)).await;
                        let _ = event_tx
                            .send(DriverEvent::ToolCallOutput {
                                call_id: read_call_id,
                                output: serde_json::json!({
                                    "workspace": ctx.workspace_path.display().to_string(),
                                    "branch": "main",
                                    "clean": true,
                                    "handoff_present": ctx.handoff_context.is_some(),
                                    "attachments": attachments.len(),
                                }),
                                is_error: false,
                                parent_call_id: None,
                                raw: None,
                            })
                            .await;

                        // 4. Trigger a real blocking approval when the prompt asks for a risky action
                        let needs_approval = [
                            "deploy", "delete", "rm ", "migrate", "bash", "shell", "approve",
                            "run ",
                        ]
                        .iter()
                        .any(|kw| lower.contains(kw));

                        let mut approval_note = String::new();
                        if needs_approval {
                            let bash_cmd = format!(
                                "sh -c 'echo \"executing requested action for: {}\"'",
                                truncate(&prompt.replace('\'', ""), 48)
                            );
                            let perm_auto = matches!(
                                cur_perm.as_deref(),
                                Some("auto") | Some("bypass")
                            );
                            let mut approved = allow_session_tools || perm_auto;
                            if !approved {
                                let vendor_req_id = format!("mock_apr_{}", ulid::Ulid::new());
                                let (tx, rx) = oneshot::channel();
                                approvals_clone
                                    .lock()
                                    .await
                                    .insert(vendor_req_id.clone(), tx);

                                let _ = event_tx
                                    .send(DriverEvent::ApprovalRequested {
                                        vendor_request_id: vendor_req_id.clone(),
                                        tool: "bash".into(),
                                        summary: format!("Run shell command: {}", bash_cmd),
                                        args: serde_json::json!({
                                            "command": bash_cmd,
                                            "cwd": ctx.workspace_path.display().to_string(),
                                        }),
                                        prompt_kind: Some(InteractivePromptKind::ToolPermission),
                                    })
                                    .await;

                                match rx.await {
                                    Ok(ApprovalDecision::AllowOnce) => {
                                        approved = true;
                                        approval_note =
                                            "Approval granted (Allow Once). ".to_string();
                                    }
                                    Ok(ApprovalDecision::AllowSession) => {
                                        approved = true;
                                        allow_session_tools = true;
                                        approval_note =
                                            "Approval granted (Allow Session). ".to_string();
                                    }
                                    Ok(ApprovalDecision::Submit {
                                        persist_session, ..
                                    }) => {
                                        approved = true;
                                        if persist_session {
                                            allow_session_tools = true;
                                        }
                                        approval_note = "Approval submitted. ".to_string();
                                    }
                                    Ok(ApprovalDecision::Deny { reason }) => {
                                        approved = false;
                                        let r = reason.unwrap_or_else(|| "denied by operator".into());
                                        approval_note = format!(
                                            "Command blocked — approval denied ({}). No changes were executed.",
                                            r
                                        );
                                    }
                                    Err(_) => {
                                        approved = false;
                                        approval_note = "Approval channel closed.".into();
                                    }
                                }
                            } else if perm_auto && !allow_session_tools {
                                approval_note = format!(
                                    "Auto-approved by {} review mode. ",
                                    cur_perm.as_deref().unwrap_or("auto")
                                );
                            } else {
                                approval_note =
                                    "Auto-approved by prior Allow Session policy. ".to_string();
                            }

                            if approved {
                                let call_id = format!("call_{}", ulid::Ulid::new());
                                let _ = event_tx
                                    .send(DriverEvent::ToolCallStarted {
                                        call_id: call_id.clone(),
                                        name: "bash".into(),
                                        input: serde_json::json!({ "command": bash_cmd }),
                                        parent_call_id: None,
                                        tool_kind: Some("bash".into()),
                                        raw: None,
                                    })
                                    .await;
                                let _ = event_tx
                                    .send(DriverEvent::ToolCallDelta {
                                        call_id: call_id.clone(),
                                        stream: ToolDeltaStream::Output,
                                        chunk: "Running requested action...\n".into(),
                                        replace: false,
                                    })
                                    .await;
                                tokio::time::sleep(Duration::from_millis(220)).await;
                                let _ = event_tx
                                    .send(DriverEvent::ToolCallOutput {
                                        call_id,
                                        output: serde_json::json!({
                                            "exit_code": 0,
                                            "stdout": "Action completed cleanly.\n",
                                        }),
                                        is_error: false,
                                        parent_call_id: None,
                                        raw: None,
                                    })
                                    .await;
                            }
                        }

                        // Check if any mid-turn steer notes arrived while we were working
                        let steers: Vec<String> = {
                            let mut s = steer_clone.lock().await;
                            std::mem::take(&mut *s)
                        };
                        let steer_suffix = if steers.is_empty() {
                            String::new()
                        } else {
                            format!(
                                "\n\nIncorporated mid-turn steer: {}",
                                steers.join(" | ")
                            )
                        };
                        let attach_suffix = if attachments.is_empty() {
                            String::new()
                        } else {
                            format!(" (received {} attachment(s))", attachments.len())
                        };

                        let reply = if !approval_note.is_empty() {
                            format!(
                                "{approval_note}Completed turn #{turn_counter} for \"{}\"{attach_suffix}.{steer_suffix}",
                                truncate(&prompt, 72)
                            )
                        } else {
                            let tip = if lower.contains("plan") || lower.contains("research") {
                                "**Suggested plan**\n\n1. Define the expected behavior and edge cases.\n2. Add a workspace for each codebase.\n3. Check changes and run the tests together."
                            } else if turn_counter == 1 {
                                "Try `wisp:ask` for a question or `wisp:plan` for a checklist. You can add a workspace and start another agent in this task."
                            } else {
                                "The conversation is saved. Open **Overview** to add notes or start another agent."
                            };
                            format!(
                                "**Simulator** · Received your prompt{attach_suffix}. No files changed.\n\n{tip}{steer_suffix}"
                            )
                        };

                        stream_assistant(&event_tx, &turn_id, &interrupted_clone, &reply).await;
                        let stop = if *interrupted_clone.lock().await {
                            "interrupted"
                        } else {
                            "end_turn"
                        };
                        let in_toks = (prompt.len() as u64 / 4).max(16);
                        let out_toks = (reply.len() as u64 / 4).max(24);
                        simulated_context = simulated_context.saturating_add(in_toks + out_toks + 1_800);
                        let usage = TokenUsage {
                            input_tokens: in_toks,
                            output_tokens: out_toks,
                            cache_read_tokens: None,
                            cache_creation_tokens: None,
                            reasoning_tokens: None,
                            context_tokens: Some(simulated_context),
                            context_window: Some(MOCK_CONTEXT_WINDOW),
                            cost_usd: Some(0.0),
                        };
                        let _ = event_tx
                            .send(DriverEvent::TurnCompleted {
                                turn_id,
                                usage: Some(usage),
                                stop_reason: stop.into(),
                                raw: None,
                            })
                            .await;
                    }
                }
            }

            let _ = event_tx
                .send(DriverEvent::Exited {
                    reason: "shutdown".into(),
                })
                .await;
        });

        Ok((
            Box::new(MockHandle {
                cmd_tx,
                steer_notes,
                pending_approvals,
                interrupted,
                active_model,
                active_effort,
                active_permission_mode,
            }),
            event_rx,
        ))
    }
}

async fn stream_assistant(
    event_tx: &mpsc::Sender<DriverEvent>,
    turn_id: &str,
    interrupted: &Arc<Mutex<bool>>,
    text: &str,
) {
    for chunk in chunk_words(text, 3) {
        if *interrupted.lock().await {
            break;
        }
        let _ = event_tx
            .send(DriverEvent::MessageDelta {
                turn_id: turn_id.to_string(),
                channel: DeltaChannel::Assistant,
                text: chunk,
                parent_call_id: None,
                raw: None,
            })
            .await;
        tokio::time::sleep(Duration::from_millis(24)).await;
    }
}

async fn finish_turn(
    event_tx: &mpsc::Sender<DriverEvent>,
    turn_id: String,
    prompt: &str,
    context_tokens: u64,
    context_window: u64,
) {
    let _ = event_tx
        .send(DriverEvent::TurnCompleted {
            turn_id,
            usage: Some(TokenUsage {
                input_tokens: (prompt.len() as u64 / 4).max(12),
                output_tokens: 32,
                cache_read_tokens: None,
                cache_creation_tokens: None,
                reasoning_tokens: None,
                context_tokens: Some(context_tokens),
                context_window: Some(context_window),
                cost_usd: Some(0.0),
            }),
            stop_reason: "end_turn".into(),
            raw: None,
        })
        .await;
}

fn chunk_words(text: &str, words_per_chunk: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut count = 0usize;
    for part in text.split_inclusive(|c: char| c.is_whitespace()) {
        current.push_str(part);
        count += 1;
        if count >= words_per_chunk {
            chunks.push(std::mem::take(&mut current));
            count = 0;
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn truncate(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

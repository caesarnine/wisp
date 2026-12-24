use crate::theme::{self, Theme};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use wisp_proto::assignments::AssignmentSignal;
use wisp_proto::{
    AgentEnvelope, ApprovalDecision, DeltaChannel, EventKind, EventRecord, PendingApproval,
    PromptMode, SessionState, SessionSummary, TokenUsage,
};

enum BlockItem {
    UserPrompt {
        label: String,
        time: String,
        text: String,
        is_steer: bool,
    },
    Reasoning {
        text: String,
    },
    Assistant {
        driver: String,
        time: String,
        text: String,
        usage: Option<TokenUsage>,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: Value,
        output: Option<Value>,
        is_error: bool,
        completed: bool,
        started_ms: i64,
        ended_ms: Option<i64>,
    },
    Compaction {
        label: String,
        detail: Option<String>,
        tone: SystemTone,
    },
    System {
        text: String,
        tone: SystemTone,
    },
    Envelope {
        direction: &'static str,
        peer: String,
        time: String,
        body: String,
        has_diff: bool,
    },
}

#[derive(Clone, Copy)]
enum SystemTone {
    Muted,
    Accent,
    Ok,
    Warn,
    Danger,
    Violet,
}

struct ParsedEnvelopePrompt<'a> {
    body: &'a str,
    msg_id: Option<&'a str>,
    from_session: Option<&'a str>,
}

struct PendingEnvelopeRecord {
    msg_id: Option<String>,
    from_session_id: Option<String>,
    from_label: String,
    body: String,
}

fn envelope_direction(envelope: &AgentEnvelope, outgoing: bool) -> &'static str {
    match (&envelope.assignment, outgoing) {
        (Some(AssignmentSignal::Result { .. }), true) => "→ Report to",
        (Some(AssignmentSignal::Result { .. }), false) => "← Report from",
        (Some(AssignmentSignal::Steer { .. }), true) => "→ Steer to",
        (Some(AssignmentSignal::Steer { .. }), false) => "← Steer from",
        (None, true) if envelope.msg_id.starts_with("asn_") => "→ Assigned to",
        (None, false) if envelope.msg_id.starts_with("asn_") => "← Assignment from",
        (None, true) => "→ Sent to",
        (None, false) => "← From",
    }
}

fn extract_meta_field<'a>(header: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}:");
    let pos = header.find(&needle)?;
    let rest = header[pos + needle.len()..].trim_start();
    let end = rest
        .find(|c: char| matches!(c, ',' | ')' | ']'))
        .unwrap_or(rest.len());
    let val = rest[..end].trim();
    if val.is_empty() { None } else { Some(val) }
}

fn parse_injected_envelope_prompt(text: &str) -> Option<ParsedEnvelopePrompt<'_>> {
    if !text.starts_with("[Message from ") {
        return None;
    }
    let (first_line, body) = match text.find('\n') {
        Some(nl) => (&text[..nl], text[nl + 1..].trim()),
        None => (text, ""),
    };
    if !first_line.ends_with(']') {
        return None;
    }
    Some(ParsedEnvelopePrompt {
        body,
        msg_id: extract_meta_field(first_line, "msg_id"),
        from_session: extract_meta_field(first_line, "from_session"),
    })
}

/// Strip `(msg_id: ..., from_session: ..., correlation_id: ...)` metadata noise from a standalone
/// `[Message from ...]` prompt header when no preceding `EnvelopeReceived` card exists.
pub fn clean_standalone_envelope_prompt(text: &str) -> String {
    if !text.starts_with("[Message from ") {
        return text.to_string();
    }
    let (first_line, rest) = match text.find('\n') {
        Some(nl) => (&text[..nl], Some(&text[nl + 1..])),
        None => (text, None),
    };
    let Some(inner) = first_line.strip_suffix(']') else {
        return text.to_string();
    };
    // Find the trailing parenthetical starting with `(msg_id:`, `(from_session:`, or `(correlation_id:`
    let cleaned_inner = if let Some(paren_idx) = inner
        .rfind("(msg_id:")
        .or_else(|| inner.rfind("(from_session:"))
        .or_else(|| inner.rfind("(correlation_id:"))
    {
        if inner[paren_idx..].ends_with(')') {
            inner[..paren_idx].trim_end()
        } else {
            inner
        }
    } else {
        inner
    };
    match rest {
        Some(body) => format!("{cleaned_inner}]\n{body}"),
        None => format!("{cleaned_inner}]"),
    }
}

fn resolve_peer_label(
    sessions: &[SessionSummary],
    session_id: Option<&str>,
    fallback: &str,
) -> String {
    if let Some(sid) = session_id {
        if let Some(s) = sessions.iter().find(|x| x.session_id == sid) {
            let owner = if s.owner_name.is_empty() {
                "local"
            } else {
                s.owner_name.as_str()
            };
            return format!("@{owner}/{}", s.title);
        }
    }
    fallback.to_string()
}

/// Render one full-width shaded card line with left canvas margin, colored `▎` rail,
/// and exact right padding in `bg` so cards read as crisp tonal surfaces on `th.canvas`.
fn card_line(
    th: &Theme,
    bg: Color,
    rail_col: Color,
    content: Vec<Span<'static>>,
    card_w: usize,
) -> Line<'static> {
    let mut spans = Vec::with_capacity(content.len() + 4);
    spans.push(Span::styled("  ", th.surface(th.canvas)));
    spans.push(Span::styled("▎ ", Style::default().fg(rail_col).bg(bg)));
    let mut used = 2usize;
    for sp in content {
        used += sp.content.chars().count();
        let style = if sp.style.bg.is_none() {
            sp.style.bg(bg)
        } else {
            sp.style
        };
        spans.push(Span::styled(sp.content, style));
    }
    if used < card_w {
        spans.push(Span::styled(
            " ".repeat(card_w - used),
            Style::default().bg(bg),
        ));
    }
    Line::from(spans)
}

/// Build pre-wrapped visual lines sized to `width` columns, so scroll math and
/// auto-follow are exact even for long paragraphs, code blocks, and tool outputs.
#[allow(clippy::too_many_arguments)]
pub fn build_wrapped_timeline(
    session: &SessionSummary,
    events: &[EventRecord],
    tool_deltas: Option<&HashMap<String, String>>,
    sessions: &[SessionSummary],
    width: usize,
    tick: u64,
    expand_thinking: bool,
    expand_tools: bool,
    th: &Theme,
) -> Vec<Line<'static>> {
    let inner_w = width.max(24);
    // `width` already reserves 1 right column for the scrollbar, so 2 left + 1 right = 3 cols
    // aligns timeline cards to the exact same left & right columns as Approval and Composer cards.
    let card_w = inner_w.saturating_sub(3).max(18);
    let card_text_w = card_w.saturating_sub(3).max(12);

    if events.is_empty() {
        let owner = if session.owner_name.is_empty() {
            "local"
        } else {
            &session.owner_name
        };
        return vec![
            Line::from(""),
            Line::from(vec![
                Span::raw("  "),
                Span::styled("◆ ", th.accent()),
                Span::styled(session.driver.clone(), th.bold()),
                Span::styled(
                    format!(
                        " on @{owner} · {}",
                        theme::short_workspace(&session.workspace_path)
                    ),
                    th.muted(),
                ),
            ]),
            Line::from(""),
            Line::from(Span::styled(
                "  Press [i] to send a prompt, [c] to configure model/review mode, or [?] for help.",
                th.muted(),
            )),
        ];
    }

    // 1. Aggregate raw events into semantic conversation blocks, pairing tools by call_id
    //    and deduplicating redundant PromptAccepted injections after EnvelopeReceived.
    let mut blocks: Vec<BlockItem> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();
    let mut seen_envelope_msg_ids: HashSet<String> = HashSet::new();
    let mut pending_envelopes: Vec<PendingEnvelopeRecord> = Vec::new();
    let mut prev_was_envelope_received = false;

    for ev in events {
        let ts = theme::format_time_hm(ev.timestamp_ms);
        match &ev.kind {
            EventKind::SessionCreated {
                driver,
                workspace,
                model,
                effort,
                permission_mode,
                ..
            } => {
                let mut bits = vec![driver.clone()];
                if let Some(m) = model {
                    bits.push(m.clone());
                }
                if let Some(e) = effort {
                    bits.push(format!("{e} effort"));
                }
                if let Some(p) = permission_mode {
                    bits.push(format!(
                        "review: {}",
                        theme::format_permission_mode(Some(p))
                    ));
                }
                bits.push(theme::short_workspace(&workspace.path));
                blocks.push(BlockItem::System {
                    text: format!("Session started · {}", bits.join(" · ")),
                    tone: SystemTone::Muted,
                });
                prev_was_envelope_received = false;
            }
            EventKind::SessionConfigUpdated {
                model,
                effort,
                permission_mode,
            } => {
                blocks.push(BlockItem::System {
                    text: format!(
                        "Config updated · {} · {} · review: {}",
                        model.as_deref().unwrap_or("default model"),
                        effort
                            .as_deref()
                            .map(|e| format!("{e} effort"))
                            .unwrap_or_else(|| "default effort".into()),
                        theme::format_permission_mode(permission_mode.as_deref()),
                    ),
                    tone: SystemTone::Muted,
                });
                prev_was_envelope_received = false;
            }
            EventKind::PromptAccepted {
                source,
                text,
                mode,
                attachments,
            } => {
                let parsed = parse_injected_envelope_prompt(text);
                let src_sid = source.session_id.as_deref();
                let mut suppress = false;

                if let Some(mid) = parsed.as_ref().and_then(|p| p.msg_id) {
                    if seen_envelope_msg_ids.contains(mid) {
                        suppress = true;
                        if let Some(pos) = pending_envelopes
                            .iter()
                            .position(|e| e.msg_id.as_deref() == Some(mid))
                        {
                            pending_envelopes.remove(pos);
                        }
                    }
                }

                if !suppress && (src_sid.is_some() || parsed.is_some()) {
                    let cand_body = parsed
                        .as_ref()
                        .map(|p| p.body)
                        .unwrap_or_else(|| text.trim());
                    let cand_sid = src_sid.or_else(|| parsed.as_ref().and_then(|p| p.from_session));
                    if let Some(pos) = pending_envelopes.iter().position(|e| {
                        let body_match = !e.body.is_empty()
                            && (cand_body == e.body || cand_body.starts_with(&e.body));
                        let sid_match =
                            cand_sid.is_some() && e.from_session_id.as_deref() == cand_sid;
                        let label_match = !source.label.is_empty() && e.from_label == source.label;
                        (sid_match && (body_match || prev_was_envelope_received))
                            || (parsed.is_some()
                                && body_match
                                && (sid_match || label_match || e.from_session_id.is_none()))
                            || (src_sid.is_some() && prev_was_envelope_received)
                    }) {
                        pending_envelopes.remove(pos);
                        suppress = true;
                    }
                }

                prev_was_envelope_received = false;
                if suppress {
                    continue;
                }

                let label = if source.label.is_empty()
                    || source.label == "operator"
                    || source.label == "tui"
                    || source.label == "cli"
                {
                    "You".to_string()
                } else {
                    source.label.clone()
                };
                let mut display_text = clean_standalone_envelope_prompt(text);
                if !attachments.is_empty() {
                    let names: Vec<String> = attachments
                        .iter()
                        .map(|a| format!("[image: {}]", a.name))
                        .collect();
                    if !display_text.is_empty() {
                        display_text.push('\n');
                    }
                    display_text.push_str(&names.join(" "));
                }
                blocks.push(BlockItem::UserPrompt {
                    label,
                    time: ts,
                    text: display_text,
                    is_steer: *mode == PromptMode::Steer,
                });
            }
            EventKind::MessageDelta {
                channel,
                text,
                parent_call_id,
                ..
            } => {
                if parent_call_id.is_some() {
                    continue;
                }
                prev_was_envelope_received = false;
                match channel {
                    DeltaChannel::Reasoning => {
                        if let Some(BlockItem::Reasoning { text: prev }) = blocks.last_mut() {
                            prev.push_str(text);
                        } else {
                            blocks.push(BlockItem::Reasoning { text: text.clone() });
                        }
                    }
                    DeltaChannel::Assistant => {
                        if let Some(BlockItem::Assistant { text: prev, .. }) = blocks.last_mut() {
                            prev.push_str(text);
                        } else {
                            blocks.push(BlockItem::Assistant {
                                driver: session.driver.clone(),
                                time: ts,
                                text: text.clone(),
                                usage: None,
                            });
                        }
                    }
                }
            }
            EventKind::TurnCompleted {
                usage, stop_reason, ..
            } => {
                if let Some(u) = usage {
                    if let Some(BlockItem::Assistant { usage: slot, .. }) = blocks
                        .iter_mut()
                        .rev()
                        .find(|b| matches!(b, BlockItem::Assistant { .. }))
                    {
                        *slot = Some(u.clone());
                    }
                }
                if stop_reason == "interrupted" {
                    blocks.push(BlockItem::System {
                        text: "Turn interrupted".into(),
                        tone: SystemTone::Warn,
                    });
                }
            }
            EventKind::ToolCallStarted {
                call_id,
                name,
                input,
                parent_call_id,
                ..
            } => {
                if parent_call_id.is_some() {
                    continue;
                }
                prev_was_envelope_received = false;
                let idx = blocks.len();
                tool_index.insert(call_id.clone(), idx);
                blocks.push(BlockItem::ToolCall {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                    output: None,
                    is_error: false,
                    completed: false,
                    started_ms: ev.timestamp_ms,
                    ended_ms: None,
                });
            }
            EventKind::ToolCallOutput {
                call_id,
                output,
                is_error,
                parent_call_id,
            } => {
                if parent_call_id.is_some() {
                    continue;
                }
                if let Some(&idx) = tool_index.get(call_id) {
                    if let Some(BlockItem::ToolCall {
                        output: out_slot,
                        is_error: err_slot,
                        completed,
                        ended_ms,
                        ..
                    }) = blocks.get_mut(idx)
                    {
                        *out_slot = Some(output.clone());
                        *err_slot = *is_error;
                        *completed = true;
                        *ended_ms = Some(ev.timestamp_ms);
                        continue;
                    }
                }
                blocks.push(BlockItem::ToolCall {
                    call_id: call_id.clone(),
                    name: "tool".into(),
                    input: Value::Null,
                    output: Some(output.clone()),
                    is_error: *is_error,
                    completed: true,
                    started_ms: ev.timestamp_ms,
                    ended_ms: Some(ev.timestamp_ms),
                });
            }
            EventKind::ApprovalRequested { tool, summary, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("▲ Approval requested · {tool} — {summary}"),
                    tone: SystemTone::Warn,
                });
            }
            EventKind::ApprovalResolved {
                decision,
                resolved_by,
                ..
            } => {
                let (dec_str, tone) = match decision {
                    ApprovalDecision::AllowOnce => ("allowed once", SystemTone::Ok),
                    ApprovalDecision::AllowSession => ("allowed for session", SystemTone::Ok),
                    ApprovalDecision::Deny { .. } => ("denied", SystemTone::Danger),
                    ApprovalDecision::Submit { .. } => ("submitted", SystemTone::Ok),
                };
                blocks.push(BlockItem::System {
                    text: format!("✓ Approval {dec_str} ({resolved_by})"),
                    tone,
                });
            }
            EventKind::CompactionEvent {
                phase,
                trigger,
                tokens_before,
                tokens_after,
                summary,
            } => {
                let (label, tone) = match phase {
                    wisp_proto::CompactionPhase::Started => (
                        match trigger.as_deref() {
                            Some(t) => format!("Compacting context ({t})…"),
                            None => "Compacting context…".into(),
                        },
                        SystemTone::Accent,
                    ),
                    wisp_proto::CompactionPhase::Completed => {
                        let mut s = "✦ Context compacted".to_string();
                        if let (Some(b), Some(a)) = (tokens_before, tokens_after) {
                            s.push_str(&format!(
                                " · {} → {}",
                                theme::format_tokens(*b),
                                theme::format_tokens(*a)
                            ));
                        } else if let Some(b) = tokens_before {
                            s.push_str(&format!(" · was {}", theme::format_tokens(*b)));
                        }
                        if let Some(t) = trigger.as_deref() {
                            s.push_str(&format!(" ({t})"));
                        }
                        (s, SystemTone::Muted)
                    }
                    wisp_proto::CompactionPhase::Failed => {
                        ("Compaction failed".into(), SystemTone::Warn)
                    }
                };
                blocks.push(BlockItem::Compaction {
                    label,
                    detail: summary.clone(),
                    tone,
                });
            }
            EventKind::RateLimitNotice {
                status,
                message,
                utilization,
                ..
            } => {
                let mut msg = message
                    .clone()
                    .unwrap_or_else(|| format!("Rate limit: {status}"));
                if let Some(u) = utilization {
                    msg.push_str(&format!(" ({:.0}%)", u * 100.0));
                }
                let tone = if status.to_ascii_lowercase().contains("reject")
                    || status.to_ascii_lowercase().contains("limit")
                {
                    SystemTone::Danger
                } else {
                    SystemTone::Warn
                };
                blocks.push(BlockItem::System {
                    text: format!("▲ {msg}"),
                    tone,
                });
            }
            EventKind::SystemNotice {
                category,
                title,
                body,
            } => {
                let text = match title.as_deref() {
                    Some(t) if !t.is_empty() => format!("{t}: {body}"),
                    _ => body.clone(),
                };
                let cat = category.to_ascii_lowercase();
                let tone = if cat.contains("error") || cat.contains("danger") {
                    SystemTone::Danger
                } else if cat.contains("warn") || cat.contains("hook") {
                    SystemTone::Warn
                } else {
                    SystemTone::Muted
                };
                blocks.push(BlockItem::System { text, tone });
            }
            EventKind::EnvelopeSent { envelope } => {
                prev_was_envelope_received = false;
                let peer = match &envelope.to {
                    wisp_proto::TargetRef::Session { session_id } => {
                        resolve_peer_label(sessions, Some(session_id.as_str()), session_id)
                    }
                    wisp_proto::TargetRef::Role { driver, alias, .. } => {
                        alias.clone().unwrap_or_else(|| driver.clone())
                    }
                };
                blocks.push(BlockItem::Envelope {
                    direction: envelope_direction(envelope, true),
                    peer,
                    time: ts,
                    body: envelope.body.clone(),
                    has_diff: envelope.workspace_ref.is_some(),
                });
            }
            EventKind::EnvelopeReceived { envelope } => {
                if !envelope.msg_id.is_empty() {
                    seen_envelope_msg_ids.insert(envelope.msg_id.clone());
                }
                pending_envelopes.push(PendingEnvelopeRecord {
                    msg_id: if envelope.msg_id.is_empty() {
                        None
                    } else {
                        Some(envelope.msg_id.clone())
                    },
                    from_session_id: envelope.from.session_id.clone(),
                    from_label: envelope.from.label.clone(),
                    body: envelope.body.trim().to_string(),
                });
                let peer = resolve_peer_label(
                    sessions,
                    envelope.from.session_id.as_deref(),
                    &envelope.from.label,
                );
                blocks.push(BlockItem::Envelope {
                    direction: envelope_direction(envelope, false),
                    peer,
                    time: ts,
                    body: envelope.body.clone(),
                    has_diff: envelope.workspace_ref.is_some(),
                });
                prev_was_envelope_received = true;
            }
            EventKind::ArtifactPublished { name, bytes, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("Shared file · {name} ({bytes} B)"),
                    tone: SystemTone::Violet,
                });
            }
            EventKind::PortExposed { port, label, .. } => {
                let lbl = label.as_deref().unwrap_or("dev server");
                blocks.push(BlockItem::System {
                    text: format!("Port :{port} exposed ({lbl}) — press [o] to forward"),
                    tone: SystemTone::Accent,
                });
            }
            EventKind::SessionMigrated {
                from_node,
                to_node,
                new_generation,
            } => {
                blocks.push(BlockItem::System {
                    text: format!("Moved {from_node} → {to_node} (gen {new_generation})"),
                    tone: SystemTone::Violet,
                });
            }
            EventKind::MigrationNote { text } => {
                blocks.push(BlockItem::System {
                    text: text.clone(),
                    tone: SystemTone::Muted,
                });
            }
            EventKind::ThreadBudgetReached { limit, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("Thread message budget reached (limit {limit})"),
                    tone: SystemTone::Warn,
                });
            }
            EventKind::Error { message } => {
                blocks.push(BlockItem::System {
                    text: format!("✗ {message}"),
                    tone: SystemTone::Danger,
                });
            }
            // Dedicated UI chrome handles plans, context gauges, slash commands, and ephemeral deltas
            EventKind::SessionStateChanged { .. }
            | EventKind::NativeSessionBound { .. }
            | EventKind::PlanUpdated { .. }
            | EventKind::ContextUsageUpdated { .. }
            | EventKind::CommandsUpdated { .. }
            | EventKind::ToolCallDelta { .. } => {}
        }
    }

    // 2. Render blocks into exact-width pre-wrapped Lines (folding consecutive read-only explore bursts).
    let mut lines: Vec<Line<'static>> = vec![Line::from("")];
    let mut b_idx = 0usize;
    while b_idx < blocks.len() {
        if !expand_tools {
            if let BlockItem::ToolCall {
                ref name,
                is_error: false,
                ..
            } = blocks[b_idx]
            {
                if is_read_only_explore_tool(name) {
                    let mut end = b_idx + 1;
                    while end < blocks.len() {
                        if let BlockItem::ToolCall {
                            name: ref n2,
                            is_error: false,
                            ..
                        } = blocks[end]
                        {
                            if is_read_only_explore_tool(n2) {
                                end += 1;
                                continue;
                            }
                        }
                        break;
                    }
                    if end - b_idx >= 2 {
                        let summary = summarize_explore_cluster(&blocks[b_idx..end]);
                        let any_running = blocks[b_idx..end].iter().any(|b| {
                            matches!(
                                b,
                                BlockItem::ToolCall {
                                    completed: false,
                                    ..
                                }
                            )
                        });
                        let rail = if any_running { th.warn } else { th.hairline };
                        let sym = if any_running {
                            Span::styled(
                                format!("{} ", theme::spinner(tick)),
                                Style::default().fg(th.warn).bg(th.card),
                            )
                        } else {
                            Span::styled("▸ ", th.muted_on(th.card))
                        };
                        lines.push(card_line(
                            th,
                            th.card,
                            rail,
                            vec![
                                sym,
                                Span::styled(summary, th.secondary_on(th.card)),
                                Span::styled("  [e] expand", th.italic_muted_on(th.card)),
                            ],
                            card_w,
                        ));
                        b_idx = end;
                        continue;
                    }
                }
            }
        }

        let block = &blocks[b_idx];
        b_idx += 1;
        match block {
            BlockItem::UserPrompt {
                label,
                time,
                text,
                is_steer,
            } => {
                if lines.len() > 1 {
                    lines.push(Line::from(""));
                }
                let rail = if *is_steer { th.warn } else { th.accent };
                let mut hdr = vec![Span::styled(
                    label.clone(),
                    Style::default()
                        .fg(rail)
                        .bg(th.user_bubble)
                        .add_modifier(Modifier::BOLD),
                )];
                if *is_steer {
                    hdr.push(Span::styled(
                        "  steer",
                        Style::default().fg(th.warn).bg(th.user_bubble),
                    ));
                }
                if !time.is_empty() {
                    hdr.push(Span::styled(
                        format!(" · {time}"),
                        th.muted_on(th.user_bubble),
                    ));
                }
                lines.push(card_line(th, th.user_bubble, rail, hdr, card_w));
                for wrapped in wrap_plain(text, card_text_w) {
                    lines.push(card_line(
                        th,
                        th.user_bubble,
                        rail,
                        vec![Span::styled(wrapped, th.text_on(th.user_bubble))],
                        card_w,
                    ));
                }
            }
            BlockItem::Reasoning { text } => {
                let cleaned = text.trim();
                if cleaned.is_empty() {
                    continue;
                }
                let line_count = cleaned.lines().count();
                if !expand_thinking {
                    let preview = cleaned.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
                    let max_p = card_text_w.saturating_sub(24).max(12);
                    lines.push(Line::from(vec![
                        Span::raw("  "),
                        Span::styled("▎ ", th.hairline_on(th.canvas)),
                        Span::styled(
                            format!("◌ Thought ({line_count}L · [t])  "),
                            th.italic_muted(),
                        ),
                        Span::styled(
                            theme::truncate_chars(preview.trim(), max_p),
                            th.italic_muted(),
                        ),
                    ]));
                } else {
                    lines.push(Line::from(vec![
                        Span::raw("  "),
                        Span::styled("▎ ", th.hairline_on(th.canvas)),
                        Span::styled("◌ Thought ([t] collapse)", th.italic_muted()),
                    ]));
                    for wl in wrap_plain(cleaned, card_text_w) {
                        lines.push(Line::from(vec![
                            Span::raw("  "),
                            Span::styled("▎ ", th.hairline_on(th.canvas)),
                            Span::styled(wl, th.italic_muted()),
                        ]));
                    }
                }
            }
            BlockItem::Assistant {
                driver,
                time,
                text,
                usage,
            } => {
                if lines.len() > 1 {
                    lines.push(Line::from(""));
                }
                let mut hdr = vec![
                    Span::raw("  "),
                    Span::styled("◆ ", th.accent()),
                    Span::styled(driver.clone(), th.bold()),
                ];
                if !time.is_empty() {
                    hdr.push(Span::styled(format!(" · {time}"), th.muted()));
                }
                lines.push(Line::from(hdr));
                render_markdown_lines(
                    text,
                    inner_w.saturating_sub(4),
                    "  ",
                    card_w,
                    th,
                    &mut lines,
                );
                if let Some(u) = usage {
                    let mut stats = format!(
                        "  {} in · {} out",
                        theme::format_tokens(u.input_tokens),
                        theme::format_tokens(u.output_tokens)
                    );
                    if let Some(cost) = u.cost_usd {
                        if cost > 0.0 {
                            stats.push_str(&format!(" · ${cost:.3}"));
                        }
                    }
                    lines.push(Line::from(Span::styled(stats, th.muted())));
                }
            }
            BlockItem::ToolCall {
                call_id,
                name,
                input,
                output,
                is_error,
                completed,
                started_ms,
                ended_ms,
            } => {
                let live_delta = if !completed {
                    tool_deltas.and_then(|m| m.get(call_id)).map(String::as_str)
                } else {
                    None
                };
                let duration_ms = ended_ms.map(|e| e.saturating_sub(*started_ms));
                render_tool_block(
                    name,
                    input,
                    output.as_ref(),
                    live_delta,
                    duration_ms,
                    *is_error,
                    *completed,
                    card_w,
                    tick,
                    expand_tools,
                    th,
                    &mut lines,
                );
            }
            BlockItem::Compaction {
                label,
                detail,
                tone,
            } => {
                if lines.len() > 1 {
                    lines.push(Line::from(""));
                }
                let st = match tone {
                    SystemTone::Accent => th.accent(),
                    SystemTone::Warn => Style::default().fg(th.warn),
                    _ => th.muted(),
                };
                let label_w = label.chars().count();
                let total_rule = card_w.saturating_sub(label_w + 4);
                let left_r = (total_rule / 2).max(2);
                let right_r = total_rule.saturating_sub(left_r).max(2);
                lines.push(Line::from(vec![
                    Span::raw("  "),
                    Span::styled("─".repeat(left_r), th.hairline_on(th.canvas)),
                    Span::styled(format!(" {label} "), st),
                    Span::styled("─".repeat(right_r), th.hairline_on(th.canvas)),
                ]));
                if let Some(d) = detail {
                    if !d.trim().is_empty() && expand_tools {
                        for wl in wrap_plain(d.trim(), inner_w.saturating_sub(8)) {
                            lines.push(Line::from(vec![
                                Span::raw("    "),
                                Span::styled(wl, th.italic_muted()),
                            ]));
                        }
                    }
                }
            }
            BlockItem::Envelope {
                direction,
                peer,
                time,
                body,
                has_diff,
            } => {
                if lines.len() > 1 {
                    lines.push(Line::from(""));
                }
                let mut hdr = vec![Span::styled(
                    format!("{direction} {peer}"),
                    Style::default()
                        .fg(th.accent)
                        .bg(th.envelope_bg)
                        .add_modifier(Modifier::BOLD),
                )];
                if *has_diff {
                    hdr.push(Span::styled(
                        "  +git diff",
                        Style::default().fg(th.violet).bg(th.envelope_bg),
                    ));
                }
                if !time.is_empty() {
                    hdr.push(Span::styled(
                        format!(" · {time}"),
                        th.muted_on(th.envelope_bg),
                    ));
                }
                lines.push(card_line(th, th.envelope_bg, th.accent, hdr, card_w));
                for wl in wrap_plain(body, card_text_w) {
                    lines.push(card_line(
                        th,
                        th.envelope_bg,
                        th.accent,
                        vec![Span::styled(wl, th.text_on(th.envelope_bg))],
                        card_w,
                    ));
                }
            }
            BlockItem::System { text, tone } => {
                let st = match tone {
                    SystemTone::Muted => th.muted(),
                    SystemTone::Accent => th.accent(),
                    SystemTone::Ok => Style::default().fg(th.ok),
                    SystemTone::Warn => Style::default().fg(th.warn),
                    SystemTone::Danger => {
                        Style::default().fg(th.danger).add_modifier(Modifier::BOLD)
                    }
                    SystemTone::Violet => Style::default().fg(th.violet),
                };
                for wl in wrap_plain(text, inner_w.saturating_sub(6)) {
                    lines.push(Line::from(vec![
                        Span::styled("  · ", th.muted()),
                        Span::styled(wl, st),
                    ]));
                }
            }
        }
    }

    if session.state == SessionState::Running {
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled(
                format!("  {} ", theme::spinner(tick)),
                Style::default().fg(th.ok),
            ),
            Span::styled(format!("{} is working…", session.driver), th.muted()),
        ]));
    }
    lines.push(Line::from(""));

    lines
}

fn is_read_only_explore_tool(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    if n.is_empty() || n.starts_with("wisp_") || n.contains("mcp") {
        return false;
    }
    matches!(
        n.as_str(),
        "read"
            | "read_file"
            | "view"
            | "view_file"
            | "grep"
            | "ripgrep"
            | "search"
            | "grep_search"
            | "glob"
            | "find"
            | "find_by_name"
            | "ls"
            | "list"
            | "list_dir"
            | "websearch"
            | "web_search"
            | "webfetch"
            | "fetch"
    )
}

fn summarize_explore_cluster(items: &[BlockItem]) -> String {
    let mut reads = 0usize;
    let mut searches = 0usize;
    let mut dirs = 0usize;
    let mut running = 0usize;
    for b in items {
        if let BlockItem::ToolCall {
            name, completed, ..
        } = b
        {
            if !completed {
                running += 1;
            }
            let n = name.to_ascii_lowercase();
            if n.contains("grep")
                || n.contains("glob")
                || n.contains("search")
                || n.contains("find")
            {
                searches += 1;
            } else if n == "ls" || n.starts_with("list") {
                dirs += 1;
            } else {
                reads += 1;
            }
        }
    }
    let mut bits = Vec::new();
    if reads > 0 {
        bits.push(format!("{reads} file{}", if reads == 1 { "" } else { "s" }));
    }
    if searches > 0 {
        bits.push(format!(
            "{searches} search{}",
            if searches == 1 { "" } else { "es" }
        ));
    }
    if dirs > 0 {
        bits.push(format!("{dirs} dir{}", if dirs == 1 { "" } else { "s" }));
    }
    let verb = if running > 0 { "Exploring" } else { "Explored" };
    format!("{verb} {}", bits.join(" · "))
}

pub fn build_edit_diff_lines(input: &Value, max_lines: usize) -> Option<Vec<(char, String)>> {
    let old_s = input
        .get("old_string")
        .or_else(|| input.get("old_str"))
        .and_then(Value::as_str);
    let new_s = input
        .get("new_string")
        .or_else(|| input.get("new_str"))
        .and_then(Value::as_str);
    if old_s.is_some() || new_s.is_some() {
        let mut out = Vec::new();
        for l in old_s.unwrap_or("").lines() {
            if out.len() >= max_lines {
                break;
            }
            out.push(('-', l.to_string()));
        }
        for l in new_s.unwrap_or("").lines() {
            if out.len() >= max_lines {
                break;
            }
            out.push(('+', l.to_string()));
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    // Claude MultiEdit (`edits: [{ old_string, new_string }]`)
    if let Some(edits) = input.get("edits").and_then(Value::as_array) {
        let mut out = Vec::new();
        for edit in edits {
            if out.len() >= max_lines {
                break;
            }
            if let Some(os) = edit.get("old_string").and_then(Value::as_str) {
                for l in os.lines() {
                    if out.len() >= max_lines {
                        break;
                    }
                    out.push(('-', l.to_string()));
                }
            }
            if let Some(ns) = edit.get("new_string").and_then(Value::as_str) {
                for l in ns.lines() {
                    if out.len() >= max_lines {
                        break;
                    }
                    out.push(('+', l.to_string()));
                }
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    // Codex fileChange (`changes: [{ path, diff }]`)
    if let Some(changes) = input.get("changes").and_then(Value::as_array) {
        let mut out = Vec::new();
        for ch in changes {
            if out.len() >= max_lines {
                break;
            }
            if let Some(diff_txt) = ch.get("diff").and_then(Value::as_str) {
                for l in diff_txt.lines() {
                    if out.len() >= max_lines {
                        break;
                    }
                    if let Some(rest) = l.strip_prefix('+') {
                        if !l.starts_with("+++") {
                            out.push(('+', rest.to_string()));
                        }
                    } else if let Some(rest) = l.strip_prefix('-') {
                        if !l.starts_with("---") {
                            out.push(('-', rest.to_string()));
                        }
                    }
                }
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    if let Some(content) = input.get("content").and_then(Value::as_str) {
        let mut out = Vec::new();
        for l in content.lines().take(max_lines) {
            out.push(('+', l.to_string()));
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

/// Build scrollable rich lines for the Approval Inspector modal (`[I]` / `Enter`).
pub fn build_approval_inspect_lines(
    apr: &PendingApproval,
    width: usize,
    th: &Theme,
) -> Vec<Line<'static>> {
    let w = width.max(20);
    let bg = th.modal_bg;
    let mut lines: Vec<Line<'static>> = Vec::new();
    lines.push(Line::from(vec![
        Span::styled(" Tool  ", th.muted_on(bg)),
        Span::styled(apr.tool.clone(), th.bold_on(bg)),
    ]));
    if !apr.summary.trim().is_empty() {
        for wl in wrap_plain(&apr.summary, w.saturating_sub(2)) {
            lines.push(Line::from(Span::styled(format!(" {wl}"), th.text_on(bg))));
        }
    }
    if let Some(cwd) = apr.args.get("cwd").and_then(Value::as_str) {
        lines.push(Line::from(vec![
            Span::styled(" Cwd   ", th.muted_on(bg)),
            Span::styled(cwd.to_string(), th.accent_on(bg)),
        ]));
    }
    if let Some(fp) = apr
        .args
        .get("file_path")
        .or_else(|| apr.args.get("path"))
        .and_then(Value::as_str)
    {
        lines.push(Line::from(vec![
            Span::styled(" File  ", th.muted_on(bg)),
            Span::styled(fp.to_string(), th.accent_on(bg)),
        ]));
    }
    lines.push(Line::from(Span::styled("─".repeat(w), th.hairline_on(bg))));

    if let Some(cmd) = apr
        .args
        .get("command")
        .or_else(|| apr.args.get("cmd"))
        .and_then(Value::as_str)
    {
        for raw in cmd.lines() {
            for wl in wrap_plain(raw, w.saturating_sub(4)) {
                lines.push(Line::from(vec![
                    Span::styled(" $ ", th.accent_bold_on(th.code_bg)),
                    Span::styled(wl, th.text_on(th.code_bg)),
                ]));
            }
        }
    } else if let Some(diff_lines) = build_edit_diff_lines(&apr.args, 400) {
        for (sign, text) in diff_lines {
            let style = match sign {
                '+' => Style::default().fg(th.ok).bg(th.diff_add_bg),
                '-' => Style::default().fg(th.danger).bg(th.diff_del_bg),
                _ => th.muted_on(bg),
            };
            for wl in wrap_plain(&text, w.saturating_sub(4)) {
                lines.push(Line::from(Span::styled(format!(" {sign} {wl}"), style)));
            }
        }
    } else {
        let pretty =
            serde_json::to_string_pretty(&apr.args).unwrap_or_else(|_| apr.args.to_string());
        for raw in pretty.lines() {
            for wl in wrap_plain(raw, w.saturating_sub(2)) {
                lines.push(Line::from(Span::styled(format!(" {wl}"), th.text_on(bg))));
            }
        }
    }

    lines
}

#[allow(clippy::too_many_arguments)]
fn render_tool_block(
    name: &str,
    input: &Value,
    output: Option<&Value>,
    live_delta: Option<&str>,
    duration_ms: Option<i64>,
    is_error: bool,
    completed: bool,
    card_w: usize,
    tick: u64,
    expand_tools: bool,
    th: &Theme,
    out: &mut Vec<Line<'static>>,
) {
    let summary = summarize_tool_input(name, input);
    let (status_sym, rail_col) = if !completed {
        (theme::spinner(tick), th.warn)
    } else if is_error {
        ("✗", th.danger)
    } else {
        ("✓", th.ok)
    };

    // Compact 1-line summary for collapsed JSON / MCP tool outputs so real sessions
    // never dump multi-line `{ "peers": ...` blobs unless `[e]` is expanded (or error).
    let collapsed_json_badge = if !expand_tools && !is_error {
        output.and_then(|v| compact_json_tool_summary(name, v))
    } else {
        None
    };

    let mut header_spans = vec![
        Span::styled(
            format!("{status_sym} "),
            Style::default()
                .fg(rail_col)
                .bg(th.card)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(name.to_string(), th.bold_on(th.card)),
    ];
    let dur_badge = duration_ms.and_then(|ms| {
        if ms >= 1000 {
            Some(format!("{:.1}s", ms as f64 / 1000.0))
        } else if ms >= 100 {
            Some(format!("{ms}ms"))
        } else {
            None
        }
    });
    let badge_w = collapsed_json_badge
        .as_ref()
        .map(|b| b.chars().count() + 8)
        .unwrap_or(0)
        + dur_badge.as_ref().map(|d| d.len() + 3).unwrap_or(0);
    let header_max = card_w
        .saturating_sub(name.chars().count() + 8 + badge_w)
        .max(10);
    if !summary.is_empty() {
        header_spans.push(Span::styled("  ", Style::default().bg(th.card)));
        header_spans.push(Span::styled(
            theme::truncate_chars(&summary, header_max),
            th.secondary_on(th.card),
        ));
    }
    if let Some(ref dur) = dur_badge {
        header_spans.push(Span::styled(format!(" · {dur}"), th.muted_on(th.card)));
    }
    if let Some(ref badge) = collapsed_json_badge {
        header_spans.push(Span::styled(" · ", th.muted_on(th.card)));
        header_spans.push(Span::styled(badge.clone(), th.muted_on(th.card)));
        header_spans.push(Span::styled("  [e]", th.italic_muted_on(th.card)));
    }
    out.push(card_line(th, th.card, rail_col, header_spans, card_w));

    let body_w = card_w.saturating_sub(5).max(14);

    // Inline colored diff preview for Edit/MultiEdit/Codex fileChange/Write tools
    if let Some(diff_preview) = build_edit_diff_lines(input, if expand_tools { 64 } else { 6 }) {
        for (sign, text) in diff_preview {
            let (bg_d, fg_d) = if sign == '+' {
                (th.diff_add_bg, th.ok)
            } else {
                (th.diff_del_bg, th.danger)
            };
            let line_txt = format!(
                "  {sign} {}",
                theme::truncate_chars(&text, body_w.saturating_sub(2))
            );
            out.push(card_line(
                th,
                bg_d,
                fg_d,
                vec![Span::styled(line_txt, Style::default().fg(fg_d).bg(bg_d))],
                card_w,
            ));
        }
    }

    // Live streaming output tail while running (last 4 lines)
    if !completed {
        if let Some(delta) = live_delta {
            let tail: Vec<&str> = delta
                .lines()
                .rev()
                .take(4)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            for l in tail {
                out.push(card_line(
                    th,
                    th.card,
                    rail_col,
                    vec![
                        Span::styled("  ", Style::default().bg(th.card)),
                        Span::styled(theme::truncate_chars(l, body_w), th.muted_on(th.card)),
                    ],
                    card_w,
                ));
            }
        }
        return;
    }

    if collapsed_json_badge.is_some() {
        return;
    }

    if let Some(val) = output {
        let preview_text = extract_tool_output_text(val);
        let raw_lines: Vec<&str> = preview_text.lines().collect();
        if !raw_lines.is_empty() {
            let max_show = if expand_tools { 256 } else { 3 };
            let mut shown = 0usize;
            for l in raw_lines.iter().take(max_show) {
                for wl in wrap_plain(l, body_w) {
                    if shown >= max_show && !expand_tools {
                        break;
                    }
                    let txt_style = if is_error {
                        Style::default().fg(th.danger).bg(th.card)
                    } else {
                        th.muted_on(th.card)
                    };
                    out.push(card_line(
                        th,
                        th.card,
                        rail_col,
                        vec![
                            Span::styled("  ", Style::default().bg(th.card)),
                            Span::styled(wl, txt_style),
                        ],
                        card_w,
                    ));
                    shown += 1;
                }
            }
            if raw_lines.len() > max_show {
                let more = raw_lines.len() - max_show;
                out.push(card_line(
                    th,
                    th.card,
                    rail_col,
                    vec![
                        Span::styled("  ", Style::default().bg(th.card)),
                        Span::styled(
                            format!("… {more} more lines ([e] expand)"),
                            th.italic_muted_on(th.card),
                        ),
                    ],
                    card_w,
                ));
            }
        }
    }
}

fn compact_json_tool_summary(name: &str, val: &Value) -> Option<String> {
    // Unwrap MCP structured text or direct JSON objects/arrays
    let parsed: Option<Value> = if let Some(s) = val.as_str() {
        let t = s.trim();
        if t.starts_with('{') || t.starts_with('[') {
            serde_json::from_str::<Value>(t).ok()
        } else {
            None
        }
    } else if val.is_object() || val.is_array() {
        // Don't hijack stdout/stderr wrappers from Bash/Edit that have clean short text
        if val.get("stdout").is_some() || val.get("stderr").is_some() || val.get("text").is_some() {
            let txt = extract_tool_output_text(val);
            let t = txt.trim();
            if t.starts_with('{') || t.starts_with('[') {
                serde_json::from_str::<Value>(t).ok()
            } else {
                None
            }
        } else {
            Some(val.clone())
        }
    } else {
        None
    };

    let obj = parsed?;
    if let Some(map) = obj.as_object() {
        // Friendly summaries for wisp_* MCP tools
        let tool = name.rsplit("__").next().unwrap_or(name);
        match tool {
            "wisp_context" => {
                let n = obj["collaborators"].as_u64()?;
                return Some(if n == 1 {
                    "1 collaborator".into()
                } else {
                    format!("{n} collaborators")
                });
            }
            "wisp_search" | "wisp_agents" => {
                let count: usize = obj["hosts"]
                    .as_array()?
                    .iter()
                    .filter_map(|host| host["items"].as_array())
                    .map(Vec::len)
                    .sum();
                let partial = if obj["partial"] == true {
                    " · partial"
                } else {
                    ""
                };
                let noun = if count == 1 { "match" } else { "matches" };
                return Some(format!("{count} {noun}{partial}"));
            }
            "wisp_history" | "wisp_read" => {
                let n = obj["items"].as_array()?.len();
                return Some(if n == 1 {
                    "1 entry".into()
                } else {
                    format!("{n} entries")
                });
            }
            "wisp_delegate" | "wisp_report" | "wisp_status" | "wisp_stop"
                if map.contains_key("report") =>
            {
                return Some(match obj["report"]["phase"].as_str()? {
                    "completed" => "reported done".into(),
                    "returned" => "turn ended".into(),
                    phase => phase.replace('_', " "),
                });
            }
            _ => {}
        }
        if let Some(peers) = map.get("peers").and_then(Value::as_array) {
            let sess = map
                .get("sessions")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            if sess > 0 {
                return Some(format!("{} peers, {sess} sessions", peers.len()));
            }
            return Some(format!("{} peers", peers.len()));
        }
        if map.contains_key("msg_id")
            && let Some(delivery) = obj["driver"].as_str()
        {
            return Some(match delivery {
                "pending" => "in inbox".into(),
                "delivered" => "delivered to agent".into(),
                other => other.into(),
            });
        }
        if let Some(st) = map.get("status").and_then(Value::as_str) {
            return Some(st.to_string());
        }
        if map.get("delivered").and_then(Value::as_bool) == Some(true) {
            return Some("delivered".to_string());
        }
        if let Some(sid) = map.get("session_id").and_then(Value::as_str) {
            return Some(format!("session {sid}"));
        }
        if let Some(hash) = map.get("blob_hash").and_then(Value::as_str) {
            let short = &hash[..hash.len().min(10)];
            return Some(format!("artifact {short}"));
        }
        if let Some(port) = map.get("port").and_then(Value::as_u64) {
            return Some(format!("port :{port}"));
        }
        let pretty_lines = serde_json::to_string_pretty(&obj)
            .map(|s| s.lines().count())
            .unwrap_or(0);
        if pretty_lines > 2 {
            return Some(format!("{pretty_lines}L JSON"));
        }
    } else if let Some(arr) = obj.as_array() {
        return Some(format!("{} items", arr.len()));
    }
    None
}

pub fn summarize_tool_input(name: &str, input: &Value) -> String {
    let fields: &[&str] = match name.rsplit("__").next() {
        Some("wisp_delegate") => &["role", "objective"],
        Some("wisp_report") => &["status", "summary"],
        Some("wisp_identify") => &["name", "purpose"],
        Some("wisp_send" | "wisp_reply" | "wisp_steer") => &["message"],
        Some("wisp_post" | "wisp_remember") => &["scope", "body"],
        _ => &[],
    };
    if !fields.is_empty() {
        return fields
            .iter()
            .filter_map(|field| input.get(*field)?.as_str())
            .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
            .collect::<Vec<_>>()
            .join(" · ");
    }
    if let Some(cmd) = input.get("command").and_then(Value::as_str) {
        return format!("$ {}", cmd.trim());
    }
    if let Some(path) = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .and_then(Value::as_str)
    {
        return path.to_string();
    }
    if let Some(q) = input
        .get("pattern")
        .or_else(|| input.get("query"))
        .and_then(Value::as_str)
    {
        return q.to_string();
    }
    if let Some(target) = input.get("target_session").and_then(Value::as_str) {
        return format!("→ {target}");
    }
    if input.is_null()
        || (input.is_object() && input.as_object().map(|o| o.is_empty()).unwrap_or(false))
    {
        return String::new();
    }
    let compact = input.to_string();
    if compact == "{}" || name.is_empty() {
        String::new()
    } else {
        compact
    }
}

pub fn extract_tool_output_text(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.trim_end().to_string();
    }
    if let Some(stdout) = val.get("stdout").and_then(Value::as_str) {
        let mut s = stdout.trim_end().to_string();
        if let Some(stderr) = val
            .get("stderr")
            .and_then(Value::as_str)
            .filter(|t| !t.trim().is_empty())
        {
            if !s.is_empty() {
                s.push('\n');
            }
            s.push_str(stderr.trim_end());
        }
        if s.is_empty() {
            if let Some(code) = val.get("exit_code").and_then(Value::as_i64) {
                return format!("exit {code}");
            }
        }
        return s;
    }
    if let Some(msg) = val.get("message").and_then(Value::as_str) {
        return msg.to_string();
    }
    if let Some(content) = val.get("content").and_then(Value::as_array) {
        let texts: Vec<&str> = content
            .iter()
            .filter_map(|c| c.get("text").and_then(Value::as_str))
            .collect();
        if !texts.is_empty() {
            return texts.join("\n");
        }
    }
    if val.is_null() {
        String::new()
    } else {
        serde_json::to_string(val).unwrap_or_default()
    }
}

/// Editorial terminal markdown renderer: headings, shaded fenced code blocks,
/// tables, blockquotes, bullets, inline **bold**, *italic*, and shaded `code` chips.
fn render_markdown_lines(
    text: &str,
    width: usize,
    indent: &str,
    card_w: usize,
    th: &Theme,
    out: &mut Vec<Line<'static>>,
) {
    let mut in_code = false;
    let body_w = width.max(16);
    let code_w = card_w.saturating_sub(3).max(14);
    let raw_lines: Vec<&str> = text.lines().collect();
    let mut i = 0usize;

    while i < raw_lines.len() {
        let raw = raw_lines[i];
        let trimmed = raw.trim_start();
        if let Some(lang) = trimmed.strip_prefix("```") {
            in_code = !in_code;
            if in_code {
                let tag = lang.trim();
                let label = if tag.is_empty() { "code" } else { tag };
                out.push(card_line(
                    th,
                    th.code_bg,
                    th.hairline,
                    vec![Span::styled(label.to_string(), th.muted_on(th.code_bg))],
                    card_w,
                ));
            }
            i += 1;
            continue;
        }

        if in_code {
            for wl in wrap_plain(raw, code_w) {
                out.push(card_line(
                    th,
                    th.code_bg,
                    th.hairline,
                    vec![Span::styled(wl, th.text_on(th.code_bg))],
                    card_w,
                ));
            }
            i += 1;
            continue;
        }

        if trimmed.is_empty() {
            out.push(Line::from(""));
            i += 1;
            continue;
        }

        // Markdown tables: header row + |---|---| separator
        if trimmed.contains('|')
            && i + 1 < raw_lines.len()
            && is_md_table_separator(raw_lines[i + 1])
        {
            let headers = split_md_table_row(trimmed);
            let mut body_rows: Vec<Vec<String>> = Vec::new();
            i += 2;
            while i < raw_lines.len() {
                let row_t = raw_lines[i].trim();
                if row_t.is_empty() || !row_t.contains('|') {
                    break;
                }
                body_rows.push(split_md_table_row(row_t));
                i += 1;
            }
            render_md_table(&headers, &body_rows, body_w, indent, th, out);
            continue;
        }

        // Headings (# / ## / ###)
        if let Some(h) = trimmed
            .strip_prefix("### ")
            .or_else(|| trimmed.strip_prefix("## "))
            .or_else(|| trimmed.strip_prefix("# "))
        {
            for wl in wrap_plain(h, body_w) {
                out.push(Line::from(vec![
                    Span::raw(indent.to_string()),
                    Span::styled(wl, th.bold()),
                ]));
            }
            i += 1;
            continue;
        }

        // Blockquotes (> ...)
        if let Some(bq) = trimmed
            .strip_prefix("> ")
            .or_else(|| trimmed.strip_prefix('>'))
        {
            for wl in wrap_plain(bq.trim_start(), body_w.saturating_sub(3)) {
                let mut spans = vec![Span::styled(
                    format!("{indent}▎ "),
                    Style::default().fg(th.hairline_focus),
                )];
                for sp in parse_inline_md(&wl, th) {
                    spans.push(Span::styled(
                        sp.content,
                        sp.style.fg(th.ink_2).add_modifier(Modifier::ITALIC),
                    ));
                }
                out.push(Line::from(spans));
            }
            i += 1;
            continue;
        }

        // Bullet list items (- / * )
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            let lead_spaces = raw.len() - trimmed.len();
            let sub_indent = " ".repeat((lead_spaces / 2).min(4));
            let prefix = format!("{indent}{sub_indent}• ");
            let cont_prefix = format!("{indent}{sub_indent}  ");
            let wrapped = wrap_plain(item, body_w.saturating_sub(sub_indent.len() + 2));
            for (wi, wl) in wrapped.into_iter().enumerate() {
                let mut spans = vec![Span::styled(
                    if wi == 0 {
                        prefix.clone()
                    } else {
                        cont_prefix.clone()
                    },
                    th.accent(),
                )];
                spans.extend(parse_inline_md(&wl, th));
                out.push(Line::from(spans));
            }
            i += 1;
            continue;
        }

        // Regular paragraph line
        for wl in wrap_plain(raw, body_w) {
            let mut spans = vec![Span::raw(indent.to_string())];
            spans.extend(parse_inline_md(&wl, th));
            out.push(Line::from(spans));
        }
        i += 1;
    }
}

fn split_md_table_row(line: &str) -> Vec<String> {
    let trimmed = line.trim().trim_start_matches('|').trim_end_matches('|');
    trimmed.split('|').map(|c| c.trim().to_string()).collect()
}

fn is_md_table_separator(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.contains('|') {
        return false;
    }
    let cells = split_md_table_row(trimmed);
    !cells.is_empty()
        && cells.iter().all(|c| {
            let s = c.trim_matches(':');
            s.len() >= 2 && s.chars().all(|ch| ch == '-')
        })
}

fn render_md_table(
    headers: &[String],
    rows: &[Vec<String>],
    max_w: usize,
    indent: &str,
    th: &Theme,
    out: &mut Vec<Line<'static>>,
) {
    let ncols = headers.len().max(1);
    let mut widths: Vec<usize> = headers.iter().map(|h| h.chars().count()).collect();
    for r in rows {
        for (ci, cell) in r.iter().enumerate().take(ncols) {
            widths[ci] = widths[ci].max(cell.chars().count());
        }
    }
    let budget = max_w.saturating_sub(ncols * 3 + 1).max(ncols * 4);
    let sum: usize = widths.iter().sum();
    if sum > budget && sum > 0 {
        for w in &mut widths {
            *w = ((*w * budget) / sum).max(4);
        }
    }

    let make_row = |cells: &[String], bold_cells: bool| -> Line<'static> {
        let mut spans = vec![Span::styled(
            format!("{indent}│ "),
            th.hairline_on(th.canvas),
        )];
        for (ci, &cw) in widths.iter().enumerate() {
            let raw = cells.get(ci).map(String::as_str).unwrap_or("");
            let trunc = theme::truncate_chars(raw, cw);
            let pad = cw.saturating_sub(trunc.chars().count());
            let padded = format!("{trunc}{}", " ".repeat(pad));
            spans.push(Span::styled(
                padded,
                if bold_cells { th.bold() } else { th.text() },
            ));
            spans.push(Span::styled(" │ ", th.hairline_on(th.canvas)));
        }
        Line::from(spans)
    };

    let sep: String = widths
        .iter()
        .map(|&w| "─".repeat(w + 2))
        .collect::<Vec<_>>()
        .join("┼");
    out.push(make_row(headers, true));
    out.push(Line::from(Span::styled(
        format!("{indent}├{sep}┤"),
        th.hairline_on(th.canvas),
    )));
    for r in rows {
        out.push(make_row(r, false));
    }
}

fn parse_inline_md(s: &str, th: &Theme) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let mut buf = String::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;

    let flush = |buf: &mut String, spans: &mut Vec<Span<'static>>| {
        if !buf.is_empty() {
            spans.push(Span::styled(std::mem::take(buf), th.text()));
        }
    };

    while i < chars.len() {
        // Inline `code`
        if chars[i] == '`' {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == '`') {
                flush(&mut buf, &mut spans);
                let code: String = chars[i + 1..i + 1 + end].iter().collect();
                spans.push(Span::styled(code, th.inline_code()));
                i += end + 2;
                continue;
            }
        }
        // **bold**
        if i + 1 < chars.len() && chars[i] == '*' && chars[i + 1] == '*' {
            let rest = &chars[i + 2..];
            if let Some(end) = rest.windows(2).position(|w| w == ['*', '*']) {
                flush(&mut buf, &mut spans);
                let bold_text: String = rest[..end].iter().collect();
                spans.push(Span::styled(bold_text, th.bold()));
                i += end + 4;
                continue;
            }
        }
        // *italic*
        if chars[i] == '*' && (i + 1 < chars.len() && chars[i + 1] != ' ' && chars[i + 1] != '*') {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == '*') {
                if end > 0 && chars[i + end] != ' ' {
                    flush(&mut buf, &mut spans);
                    let italic_text: String = chars[i + 1..i + 1 + end].iter().collect();
                    spans.push(Span::styled(italic_text, th.italic()));
                    i += end + 2;
                    continue;
                }
            }
        }
        buf.push(chars[i]);
        i += 1;
    }
    flush(&mut buf, &mut spans);
    spans
}

pub fn wrap_plain(text: &str, max_width: usize) -> Vec<String> {
    let w = max_width.max(8);
    let mut out = Vec::new();
    for raw_line in text.split('\n') {
        if raw_line.is_empty() {
            out.push(String::new());
            continue;
        }
        let mut cur = String::new();
        let mut cur_len = 0usize;
        for word in raw_line.split_inclusive(|c: char| c.is_whitespace()) {
            let word_len = word.chars().count();
            if cur_len > 0 && cur_len + word_len > w {
                out.push(cur.trim_end().to_string());
                cur.clear();
                cur_len = 0;
            }
            if word_len > w {
                for ch in word.chars() {
                    if cur_len >= w {
                        out.push(std::mem::take(&mut cur));
                        cur_len = 0;
                    }
                    cur.push(ch);
                    cur_len += 1;
                }
            } else {
                cur.push_str(word);
                cur_len += word_len;
            }
        }
        if !cur.is_empty() {
            out.push(cur.trim_end().to_string());
        }
    }
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::ThemeMode;
    use wisp_proto::{ActorRef, DeliveryPriority, TargetRef};

    #[test]
    fn coordination_summaries_describe_the_action_and_the_actual_receipt() {
        let summary = |name, value| compact_json_tool_summary(name, &value).unwrap();
        use serde_json::json;
        assert_eq!(
            summary(
                "mcp__wisp__wisp_context",
                json!({"session_id":"me","collaborators":1})
            ),
            "1 collaborator"
        );
        assert_eq!(
            summary(
                "wisp_agents",
                json!({"hosts":[{"items":[{},{}]},{"unavailable":"offline"}],"partial":true})
            ),
            "2 matches · partial"
        );
        assert_eq!(
            summary("wisp_history", json!({"session_id":"past","items":[{}]})),
            "1 entry"
        );
        assert_eq!(
            summary(
                "wisp_send",
                json!({"msg_id":"msg_q","status":"acked","driver":"pending"})
            ),
            "in inbox"
        );
        assert_eq!(
            summary("wisp_report", json!({"report":{"phase":"completed"}})),
            "reported done"
        );
        assert_eq!(
            summary("wisp_status", json!({"report":{"phase":"returned"}})),
            "turn ended"
        );
        assert_eq!(
            summarize_tool_input(
                "mcp__wisp__wisp_delegate",
                &json!({
                    "request_id":"hidden","role":"Review","objective":"Check\nEscape"
                })
            ),
            "Review · Check Escape"
        );
    }

    fn sample_session() -> SessionSummary {
        SessionSummary {
            session_id: "ses_test".into(),
            thread_id: "thr_test".into(),
            title: "Test".into(),
            owner_node: "node_1".into(),
            owner_name: "macbook".into(),
            generation: 1,
            driver: "claude".into(),
            native_session_id: None,
            model: Some("opus".into()),
            effort: Some("high".into()),
            permission_mode: Some("auto".into()),
            workspace_path: "/Users/me/code/wisp".into(),
            repo_url: None,
            state: SessionState::Idle,
            moved_to_endpoint: None,
            last_seq: 5,
            pending_approvals: 0,
            updated_at_ms: 1_700_000_000_000,
            parent_session_id: None,
            archived_at_ms: None,
            last_summary: None,
            turn_started_at_ms: None,
            context_tokens: None,
            context_window: None,
            total_cost_usd: None,
            plan_summary: None,
        }
    }

    #[test]
    fn pairs_tool_calls_and_wraps_to_width() {
        let s = sample_session();
        let th = Theme::for_mode(ThemeMode::StudioDark);
        let events = vec![
            EventRecord {
                session_id: "ses_test".into(),
                seq: 1,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_000_000,
                kind: EventKind::PromptAccepted {
                    source: ActorRef {
                        node: "node_1".into(),
                        session_id: None,
                        label: "operator".into(),
                    },
                    text: "Run cargo test across the workspace".into(),
                    mode: PromptMode::FollowUp,
                    attachments: vec![],
                },
                raw_payload: None,
            },
            EventRecord {
                session_id: "ses_test".into(),
                seq: 2,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_001_000,
                kind: EventKind::ToolCallStarted {
                    call_id: "c1".into(),
                    name: "Bash".into(),
                    input: serde_json::json!({ "command": "cargo test --workspace" }),
                    parent_call_id: None,
                    tool_kind: None,
                },
                raw_payload: None,
            },
            EventRecord {
                session_id: "ses_test".into(),
                seq: 3,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_002_000,
                kind: EventKind::ToolCallOutput {
                    call_id: "c1".into(),
                    output: serde_json::json!({ "stdout": "test result: ok. 43 passed", "exit_code": 0 }),
                    is_error: false,
                    parent_call_id: None,
                },
                raw_payload: None,
            },
            EventRecord {
                session_id: "ses_test".into(),
                seq: 4,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_003_000,
                kind: EventKind::MessageDelta {
                    turn_id: "t1".into(),
                    channel: DeltaChannel::Assistant,
                    text: "All **43 tests** passed via `cargo test`.".into(),
                    parent_call_id: None,
                },
                raw_payload: None,
            },
            EventRecord {
                session_id: "ses_test".into(),
                seq: 5,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_004_000,
                kind: EventKind::TurnCompleted {
                    turn_id: "t1".into(),
                    usage: Some(TokenUsage {
                        input_tokens: 1400,
                        output_tokens: 120,
                        cache_read_tokens: None,
                        cache_creation_tokens: None,
                        reasoning_tokens: None,
                        context_tokens: None,
                        context_window: None,
                        cost_usd: Some(0.012),
                    }),
                    stop_reason: "end_turn".into(),
                },
                raw_payload: None,
            },
        ];

        let lines = build_wrapped_timeline(&s, &events, None, &[], 56, 0, false, false, &th);
        let joined: String = lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|sp| sp.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            joined.contains("Bash  $ cargo test --workspace"),
            "{joined}"
        );
        assert!(joined.contains("43 passed"));
        assert!(joined.contains("43 tests"));
        assert!(joined.contains("1.4k in · 120 out"));
    }

    #[test]
    fn deduplicates_injected_prompt_after_envelope_received_and_cleans_standalone() {
        let s = sample_session();
        let th = Theme::for_mode(ThemeMode::StudioDark);
        let peer = SessionSummary {
            session_id: "ses_sender".into(),
            title: "Test2".into(),
            ..sample_session()
        };

        let events = vec![
            EventRecord {
                session_id: "ses_test".into(),
                seq: 1,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_000_000,
                kind: EventKind::EnvelopeReceived {
                    envelope: AgentEnvelope {
                        assignment: None,
                        address: None,
                        msg_id: "msg_abc123".into(),
                        thread_id: "thr_test".into(),
                        from: ActorRef {
                            node: "node_1".into(),
                            session_id: Some("ses_sender".into()),
                            label: "Test2@macbook (claude)".into(),
                        },
                        to: TargetRef::Session {
                            session_id: "ses_test".into(),
                        },
                        correlation_id: Some("msg_root".into()),
                        priority: DeliveryPriority::Normal,
                        body: "Please verify the framing fix.".into(),
                        workspace_ref: None,
                        attachments: vec![],
                        hop_count: 0,
                        expires_at_ms: 0,
                    },
                },
                raw_payload: None,
            },
            // Intervening migration note should not break deduplication
            EventRecord {
                session_id: "ses_test".into(),
                seq: 2,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_000_500,
                kind: EventKind::MigrationNote {
                    text: "Workspace delta materialized".into(),
                },
                raw_payload: None,
            },
            // Redundant PromptAccepted right after EnvelopeReceived -> MUST be suppressed
            EventRecord {
                session_id: "ses_test".into(),
                seq: 3,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_001_000,
                kind: EventKind::PromptAccepted {
                    source: ActorRef {
                        node: "node_1".into(),
                        session_id: Some("ses_sender".into()),
                        label: "Test2@macbook (claude)".into(),
                    },
                    text: "[Message from Test2@macbook (claude) (msg_id: msg_abc123, from_session: ses_sender, correlation_id: msg_root)]\nPlease verify the framing fix.".into(),
                    mode: PromptMode::FollowUp,
                    attachments: vec![],
                },
                raw_payload: None,
            },
            // Standalone PromptAccepted without preceding EnvelopeReceived -> kept, metadata stripped
            EventRecord {
                session_id: "ses_test".into(),
                seq: 4,
                generation: 1,
                thread_id: "thr_test".into(),
                timestamp_ms: 1_700_000_005_000,
                kind: EventKind::PromptAccepted {
                    source: ActorRef {
                        node: "node_1".into(),
                        session_id: None,
                        label: "Test2@macbook (claude)".into(),
                    },
                    text: "[Message from Test2@macbook (claude) (msg_id: msg_orphan, from_session: ses_sender, correlation_id: msg_root)]\nStandalone follow-up body.".into(),
                    mode: PromptMode::FollowUp,
                    attachments: vec![],
                },
                raw_payload: None,
            },
        ];

        let lines = build_wrapped_timeline(&s, &events, None, &[peer], 80, 0, false, false, &th);
        let joined: String = lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|sp| sp.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");

        // Envelope card rendered once with resolved peer name
        assert!(joined.contains("← From @macbook/Test2"), "{joined}");
        assert_eq!(
            joined.matches("Please verify the framing fix.").count(),
            1,
            "{joined}"
        );
        assert!(!joined.contains("msg_abc123"), "{joined}");

        // Standalone prompt rendered cleanly with metadata noise stripped
        assert!(
            joined.contains("[Message from Test2@macbook (claude)]"),
            "{joined}"
        );
        assert!(joined.contains("Standalone follow-up body."), "{joined}");
        assert!(!joined.contains("msg_orphan"), "{joined}");
        assert!(!joined.contains("correlation_id:"), "{joined}");
    }

    #[test]
    fn wrap_plain_respects_max_width() {
        let wrapped = wrap_plain("one two three four five six seven eight", 15);
        assert!(wrapped.len() >= 3);
        for line in wrapped {
            assert!(line.chars().count() <= 15, "line too long: {line}");
        }
    }
}

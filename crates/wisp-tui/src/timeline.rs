use crate::theme;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use serde_json::Value;
use std::collections::HashMap;
use wisp_proto::{
    ApprovalDecision, DeltaChannel, EventKind, EventRecord, PendingApproval, PromptMode,
    SessionState, SessionSummary, TokenUsage,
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
        name: String,
        input: Value,
        output: Option<Value>,
        is_error: bool,
        completed: bool,
    },
    System {
        text: String,
        style: Style,
    },
    Envelope {
        direction: &'static str,
        peer: String,
        body: String,
        has_diff: bool,
    },
}

/// Build pre-wrapped visual lines sized to `width` columns, so scroll math and
/// auto-follow are exact even for long paragraphs, code blocks, and tool outputs.
pub fn build_wrapped_timeline(
    session: &SessionSummary,
    events: &[EventRecord],
    width: usize,
    tick: u64,
    expand_thinking: bool,
    expand_tools: bool,
) -> Vec<Line<'static>> {
    let inner_w = width.max(20);
    if events.is_empty() {
        return vec![
            Line::from(""),
            Line::from(Span::styled(
                format!(
                    "  {} on @{} · {}",
                    session.driver,
                    if session.owner_name.is_empty() {
                        "local"
                    } else {
                        &session.owner_name
                    },
                    theme::short_workspace(&session.workspace_path)
                ),
                theme::dim(),
            )),
            Line::from(Span::styled(
                "  Press [i] to send a prompt, [c] to pick model/review mode, or [?] for shortcuts.",
                theme::dim(),
            )),
        ];
    }

    // 1. Aggregate raw events into semantic conversation blocks, pairing tools by call_id.
    let mut blocks: Vec<BlockItem> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();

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
                    bits.push(format!("review: {}", theme::format_permission_mode(Some(p))));
                }
                bits.push(theme::short_workspace(&workspace.path));
                blocks.push(BlockItem::System {
                    text: format!("Session started · {}", bits.join(" · ")),
                    style: theme::dim(),
                });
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
                    style: theme::dim(),
                });
            }
            EventKind::PromptAccepted {
                source, text, mode, ..
            } => {
                let label = if source.label.is_empty()
                    || source.label == "operator"
                    || source.label == "tui"
                    || source.label == "cli"
                {
                    "You".to_string()
                } else {
                    source.label.clone()
                };
                blocks.push(BlockItem::UserPrompt {
                    label,
                    time: ts,
                    text: text.clone(),
                    is_steer: *mode == PromptMode::Steer,
                });
            }
            EventKind::MessageDelta { channel, text, .. } => match channel {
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
            },
            EventKind::TurnCompleted {
                usage, stop_reason, ..
            } => {
                if let Some(u) = usage {
                    if let Some(BlockItem::Assistant {
                        usage: slot, ..
                    }) = blocks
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
                        style: Style::default().fg(Color::Yellow),
                    });
                }
            }
            EventKind::ToolCallStarted {
                call_id,
                name,
                input,
            } => {
                let idx = blocks.len();
                tool_index.insert(call_id.clone(), idx);
                blocks.push(BlockItem::ToolCall {
                    name: name.clone(),
                    input: input.clone(),
                    output: None,
                    is_error: false,
                    completed: false,
                });
            }
            EventKind::ToolCallOutput {
                call_id,
                output,
                is_error,
            } => {
                if let Some(&idx) = tool_index.get(call_id) {
                    if let Some(BlockItem::ToolCall {
                        output: out_slot,
                        is_error: err_slot,
                        completed,
                        ..
                    }) = blocks.get_mut(idx)
                    {
                        *out_slot = Some(output.clone());
                        *err_slot = *is_error;
                        *completed = true;
                        continue;
                    }
                }
                blocks.push(BlockItem::ToolCall {
                    name: "tool".into(),
                    input: Value::Null,
                    output: Some(output.clone()),
                    is_error: *is_error,
                    completed: true,
                });
            }
            EventKind::ApprovalRequested { tool, summary, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("▲ Approval requested · {tool} — {summary}"),
                    style: Style::default().fg(Color::Yellow),
                });
            }
            EventKind::ApprovalResolved {
                decision,
                resolved_by,
                ..
            } => {
                let (dec_str, color) = match decision {
                    ApprovalDecision::AllowOnce => ("allowed once", Color::Green),
                    ApprovalDecision::AllowSession => ("allowed for session", Color::Green),
                    ApprovalDecision::Deny { reason } => (
                        if reason.is_some() { "denied" } else { "denied" },
                        Color::Red,
                    ),
                };
                blocks.push(BlockItem::System {
                    text: format!("✓ Approval {dec_str} ({resolved_by})"),
                    style: Style::default().fg(color),
                });
            }
            EventKind::EnvelopeSent { envelope } => {
                let peer = match &envelope.to {
                    wisp_proto::TargetRef::Session { session_id } => session_id.clone(),
                    wisp_proto::TargetRef::Role { driver, alias, .. } => {
                        alias.clone().unwrap_or_else(|| driver.clone())
                    }
                };
                blocks.push(BlockItem::Envelope {
                    direction: "→ Sent to",
                    peer,
                    body: envelope.body.clone(),
                    has_diff: envelope.workspace_ref.is_some(),
                });
            }
            EventKind::EnvelopeReceived { envelope } => {
                blocks.push(BlockItem::Envelope {
                    direction: "← Message from",
                    peer: envelope.from.label.clone(),
                    body: envelope.body.clone(),
                    has_diff: envelope.workspace_ref.is_some(),
                });
            }
            EventKind::ArtifactPublished { name, bytes, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("Shared file · {name} ({bytes} B)"),
                    style: Style::default().fg(Color::Magenta),
                });
            }
            EventKind::PortExposed { port, label, .. } => {
                let lbl = label.as_deref().unwrap_or("dev server");
                blocks.push(BlockItem::System {
                    text: format!("Port :{port} exposed ({lbl}) — press [o] to forward"),
                    style: Style::default().fg(Color::Cyan),
                });
            }
            EventKind::SessionMigrated {
                from_node,
                to_node,
                new_generation,
            } => {
                blocks.push(BlockItem::System {
                    text: format!("Moved {from_node} → {to_node} (gen {new_generation})"),
                    style: Style::default().fg(Color::Magenta),
                });
            }
            EventKind::MigrationNote { text } => {
                blocks.push(BlockItem::System {
                    text: text.clone(),
                    style: theme::dim(),
                });
            }
            EventKind::ThreadBudgetReached { limit, .. } => {
                blocks.push(BlockItem::System {
                    text: format!("Thread message budget reached (limit {limit})"),
                    style: Style::default().fg(Color::Yellow),
                });
            }
            EventKind::Error { message } => {
                blocks.push(BlockItem::System {
                    text: format!("✗ {message}"),
                    style: Style::default()
                        .fg(Color::Red)
                        .add_modifier(Modifier::BOLD),
                });
            }
            // Intentionally suppress noisy SessionStateChanged & NativeSessionBound chatter
            EventKind::SessionStateChanged { .. } | EventKind::NativeSessionBound { .. } => {}
        }
    }

    // 2. Render blocks into exact-width pre-wrapped Lines (folding consecutive read-only explore bursts when compact).
    let mut lines: Vec<Line<'static>> = Vec::new();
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
                            matches!(b, BlockItem::ToolCall { completed: false, .. })
                        });
                        let sym = if any_running {
                            Span::styled(
                                format!("{} ", theme::spinner(tick)),
                                Style::default().fg(Color::Cyan),
                            )
                        } else {
                            Span::styled("▸ ", theme::dim())
                        };
                        lines.push(Line::from(vec![
                            Span::raw("  "),
                            sym,
                            Span::styled(summary, theme::dim()),
                            Span::styled(" ([e] expand)", theme::italic_dim()),
                        ]));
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
                if !lines.is_empty() {
                    lines.push(Line::from(""));
                }
                let mut hdr = vec![
                    Span::styled("▎ ", Style::default().fg(Color::Cyan)),
                    Span::styled(label.clone(), theme::accent_bold()),
                ];
                if *is_steer {
                    hdr.push(Span::styled(" [steer]", Style::default().fg(Color::Yellow)));
                }
                if !time.is_empty() {
                    hdr.push(Span::styled(format!(" · {time}"), theme::dim()));
                }
                lines.push(Line::from(hdr));
                for wrapped in wrap_plain(text, inner_w.saturating_sub(3)) {
                    lines.push(Line::from(vec![
                        Span::styled("▎ ", Style::default().fg(Color::Cyan)),
                        Span::styled(wrapped, theme::primary()),
                    ]));
                }
            }
            BlockItem::Reasoning { text } => {
                let cleaned = text.trim();
                if cleaned.is_empty() {
                    continue;
                }
                let line_count = cleaned.lines().count();
                if !expand_thinking {
                    let preview = cleaned
                        .lines()
                        .find(|l| !l.trim().is_empty())
                        .unwrap_or("");
                    let max_p = inner_w.saturating_sub(28).max(12);
                    lines.push(Line::from(vec![
                        Span::styled("  ┆ ", theme::dim()),
                        Span::styled(
                            format!(
                                "Thinking ({line_count}L · [t]): {}",
                                theme::truncate_chars(preview.trim(), max_p)
                            ),
                            theme::italic_dim(),
                        ),
                    ]));
                } else {
                    lines.push(Line::from(vec![
                        Span::styled("  ┆ ", theme::dim()),
                        Span::styled("Thinking ([t] collapse)", theme::italic_dim()),
                    ]));
                    for wl in wrap_plain(cleaned, inner_w.saturating_sub(5)) {
                        lines.push(Line::from(vec![
                            Span::styled("  ┆ ", theme::dim()),
                            Span::styled(wl, theme::italic_dim()),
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
                if !lines.is_empty() {
                    lines.push(Line::from(""));
                }
                let mut hdr = vec![Span::styled(format!("  {driver}"), theme::bold())];
                if !time.is_empty() {
                    hdr.push(Span::styled(format!(" · {time}"), theme::dim()));
                }
                lines.push(Line::from(hdr));
                render_markdown_lines(text, inner_w.saturating_sub(2), "  ", &mut lines);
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
                    lines.push(Line::from(Span::styled(stats, theme::dim())));
                }
            }
            BlockItem::ToolCall {
                name,
                input,
                output,
                is_error,
                completed,
            } => {
                render_tool_block(
                    name,
                    input,
                    output.as_ref(),
                    *is_error,
                    *completed,
                    inner_w,
                    tick,
                    expand_tools,
                    &mut lines,
                );
            }
            BlockItem::Envelope {
                direction,
                peer,
                body,
                has_diff,
            } => {
                lines.push(Line::from(""));
                let mut hdr = vec![
                    Span::styled("  ✉ ", Style::default().fg(Color::Blue)),
                    Span::styled(
                        format!("{direction} {peer}"),
                        Style::default()
                            .fg(Color::Blue)
                            .add_modifier(Modifier::BOLD),
                    ),
                ];
                if *has_diff {
                    hdr.push(Span::styled(" [+git diff]", Style::default().fg(Color::Magenta)));
                }
                lines.push(Line::from(hdr));
                for wl in wrap_plain(body, inner_w.saturating_sub(5)) {
                    lines.push(Line::from(vec![
                        Span::styled("  │ ", Style::default().fg(Color::Blue)),
                        Span::styled(wl, theme::primary()),
                    ]));
                }
            }
            BlockItem::System { text, style } => {
                for wl in wrap_plain(text, inner_w.saturating_sub(4)) {
                    lines.push(Line::from(vec![
                        Span::styled("  · ", theme::dim()),
                        Span::styled(wl, *style),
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
                Style::default().fg(Color::Green),
            ),
            Span::styled(format!("{} is working…", session.driver), theme::dim()),
        ]));
    }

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
            if n.contains("grep") || n.contains("glob") || n.contains("search") || n.contains("find")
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
pub fn build_approval_inspect_lines(apr: &PendingApproval, width: usize) -> Vec<Line<'static>> {
    let w = width.max(20);
    let mut lines: Vec<Line<'static>> = Vec::new();
    lines.push(Line::from(vec![
        Span::styled(" Tool: ", theme::dim()),
        Span::styled(apr.tool.clone(), theme::bold()),
    ]));
    if !apr.summary.trim().is_empty() {
        for wl in wrap_plain(&apr.summary, w.saturating_sub(2)) {
            lines.push(Line::from(Span::styled(format!(" {wl}"), theme::primary())));
        }
    }
    if let Some(cwd) = apr.args.get("cwd").and_then(Value::as_str) {
        lines.push(Line::from(vec![
            Span::styled(" Cwd:  ", theme::dim()),
            Span::styled(cwd.to_string(), theme::accent()),
        ]));
    }
    if let Some(fp) = apr
        .args
        .get("file_path")
        .or_else(|| apr.args.get("path"))
        .and_then(Value::as_str)
    {
        lines.push(Line::from(vec![
            Span::styled(" File: ", theme::dim()),
            Span::styled(fp.to_string(), theme::accent()),
        ]));
    }
    lines.push(Line::from(Span::styled("─".repeat(w), theme::dim())));

    if let Some(cmd) = apr
        .args
        .get("command")
        .or_else(|| apr.args.get("cmd"))
        .and_then(Value::as_str)
    {
        for raw in cmd.lines() {
            for wl in wrap_plain(raw, w.saturating_sub(4)) {
                lines.push(Line::from(vec![
                    Span::styled(" $ ", theme::accent_bold()),
                    Span::styled(wl, theme::primary()),
                ]));
            }
        }
    } else if let Some(diff_lines) = build_edit_diff_lines(&apr.args, 400) {
        for (sign, text) in diff_lines {
            let style = match sign {
                '+' => Style::default().fg(Color::Green),
                '-' => Style::default().fg(Color::Red),
                _ => theme::dim(),
            };
            for wl in wrap_plain(&text, w.saturating_sub(4)) {
                lines.push(Line::from(Span::styled(format!(" {sign} {wl}"), style)));
            }
        }
    } else {
        let pretty = serde_json::to_string_pretty(&apr.args).unwrap_or_else(|_| apr.args.to_string());
        for raw in pretty.lines() {
            for wl in wrap_plain(raw, w.saturating_sub(2)) {
                lines.push(Line::from(Span::styled(format!(" {wl}"), theme::primary())));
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
    is_error: bool,
    completed: bool,
    width: usize,
    tick: u64,
    expand_tools: bool,
    out: &mut Vec<Line<'static>>,
) {
    let summary = summarize_tool_input(name, input);
    let (status_sym, status_style) = if !completed {
        (theme::spinner(tick), Style::default().fg(Color::Cyan))
    } else if is_error {
        ("✗", Style::default().fg(Color::Red))
    } else {
        ("✓", Style::default().fg(Color::Green))
    };

    let rail_style = if is_error {
        Style::default().fg(Color::Red)
    } else {
        Style::default().fg(Color::Blue)
    };

    let header_max = width.saturating_sub(name.len() + 12).max(12);
    let mut header_spans = vec![
        Span::styled("  ╭─ ", rail_style),
        Span::styled(status_sym.to_string(), status_style),
        Span::raw(" "),
        Span::styled(
            name.to_string(),
            Style::default()
                .fg(Color::Blue)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    if !summary.is_empty() {
        header_spans.push(Span::styled(
            format!(" · {}", theme::truncate_chars(&summary, header_max)),
            theme::dim(),
        ));
    }
    out.push(Line::from(header_spans));

    let body_w = width.saturating_sub(6).max(16);

    // Inline colored diff preview for Edit/Write tools
    if let Some(diff_preview) = build_edit_diff_lines(input, if expand_tools { 64 } else { 6 }) {
        for (sign, text) in diff_preview {
            let st = if sign == '+' {
                Style::default().fg(Color::Green)
            } else {
                Style::default().fg(Color::Red)
            };
            out.push(Line::from(vec![
                Span::styled("  │ ", rail_style),
                Span::styled(
                    format!("{sign} {}", theme::truncate_chars(&text, body_w.saturating_sub(2))),
                    st,
                ),
            ]));
        }
    }

    if let Some(val) = output {
        let preview_text = extract_tool_output_text(val);
        let raw_lines: Vec<&str> = preview_text.lines().collect();
        if !raw_lines.is_empty() {
            // Lifted 32-line ceiling: expanded mode shows up to 256 lines for full tracebacks & compiler errors
            let max_show = if expand_tools { 256 } else { 4 };
            let mut shown = 0usize;
            for l in raw_lines.iter().take(max_show) {
                for wl in wrap_plain(l, body_w) {
                    if shown >= max_show && !expand_tools {
                        break;
                    }
                    out.push(Line::from(vec![
                        Span::styled("  │ ", rail_style),
                        Span::styled(
                            wl,
                            if is_error {
                                Style::default().fg(Color::Red)
                            } else {
                                theme::dim()
                            },
                        ),
                    ]));
                    shown += 1;
                }
            }
            if raw_lines.len() > max_show {
                let more = raw_lines.len() - max_show;
                out.push(Line::from(vec![
                    Span::styled("  │ ", rail_style),
                    Span::styled(
                        format!("… {more} more lines ([e] to toggle expand)"),
                        theme::italic_dim(),
                    ),
                ]));
            }
        }
    }
    out.push(Line::from(Span::styled("  ╰───", rail_style)));
}

pub fn summarize_tool_input(name: &str, input: &Value) -> String {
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
    if input.is_null() || (input.is_object() && input.as_object().map(|o| o.is_empty()).unwrap_or(false)) {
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

/// Lightweight terminal markdown renderer: headings, fenced code blocks, tables,
/// blockquotes, bullets, inline **bold**, *italic*, and `code`.
fn render_markdown_lines(text: &str, width: usize, indent: &str, out: &mut Vec<Line<'static>>) {
    let mut in_code = false;
    let body_w = width.max(16);
    let raw_lines: Vec<&str> = text.lines().collect();
    let mut i = 0usize;

    while i < raw_lines.len() {
        let raw = raw_lines[i];
        let trimmed = raw.trim_start();
        if let Some(lang) = trimmed.strip_prefix("```") {
            in_code = !in_code;
            if in_code {
                let tag = lang.trim();
                let hdr = if tag.is_empty() {
                    format!("{indent}┌─ code")
                } else {
                    format!("{indent}┌─ {tag}")
                };
                out.push(Line::from(Span::styled(hdr, theme::dim())));
            } else {
                out.push(Line::from(Span::styled(format!("{indent}└─"), theme::dim())));
            }
            i += 1;
            continue;
        }

        if in_code {
            for wl in wrap_plain(raw, body_w.saturating_sub(2)) {
                out.push(Line::from(vec![
                    Span::styled(format!("{indent}│ "), theme::dim()),
                    Span::styled(wl, Style::default().fg(Color::Cyan)),
                ]));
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
            render_md_table(&headers, &body_rows, body_w, indent, out);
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
                    Span::styled(wl, theme::bold()),
                ]));
            }
            i += 1;
            continue;
        }

        // Blockquotes (> ...)
        if let Some(bq) = trimmed.strip_prefix("> ").or_else(|| trimmed.strip_prefix('>')) {
            for wl in wrap_plain(bq.trim_start(), body_w.saturating_sub(3)) {
                let mut spans = vec![Span::styled(format!("{indent}┃ "), theme::dim())];
                for sp in parse_inline_md(&wl) {
                    spans.push(Span::styled(sp.content, sp.style.add_modifier(Modifier::ITALIC)));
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
                    Style::default().fg(Color::Cyan),
                )];
                spans.extend(parse_inline_md(&wl));
                out.push(Line::from(spans));
            }
            i += 1;
            continue;
        }

        // Regular paragraph line
        for wl in wrap_plain(raw, body_w) {
            let mut spans = vec![Span::raw(indent.to_string())];
            spans.extend(parse_inline_md(&wl));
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
    out: &mut Vec<Line<'static>>,
) {
    let ncols = headers.len().max(1);
    let mut widths: Vec<usize> = headers.iter().map(|h| h.chars().count()).collect();
    for r in rows {
        for (ci, cell) in r.iter().enumerate().take(ncols) {
            widths[ci] = widths[ci].max(cell.chars().count());
        }
    }
    // Cap column widths to fit terminal cleanly
    let budget = max_w.saturating_sub(ncols * 3 + 1).max(ncols * 4);
    let sum: usize = widths.iter().sum();
    if sum > budget && sum > 0 {
        for w in &mut widths {
            *w = ((*w * budget) / sum).max(4);
        }
    }

    let make_row = |cells: &[String], bold_cells: bool| -> Line<'static> {
        let mut spans = vec![Span::styled(format!("{indent}│ "), theme::dim())];
        for (ci, &cw) in widths.iter().enumerate() {
            let raw = cells.get(ci).map(String::as_str).unwrap_or("");
            let trunc = theme::truncate_chars(raw, cw);
            let pad = cw.saturating_sub(trunc.chars().count());
            let padded = format!("{trunc}{}", " ".repeat(pad));
            spans.push(Span::styled(
                padded,
                if bold_cells { theme::bold() } else { theme::primary() },
            ));
            spans.push(Span::styled(" │ ", theme::dim()));
        }
        Line::from(spans)
    };

    let sep: String = widths
        .iter()
        .map(|&w| "─".repeat(w + 2))
        .collect::<Vec<_>>()
        .join("┼");
    out.push(make_row(headers, true));
    out.push(Line::from(Span::styled(format!("{indent}├{sep}┤"), theme::dim())));
    for r in rows {
        out.push(make_row(r, false));
    }
}

fn parse_inline_md(s: &str) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let mut buf = String::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;

    let flush = |buf: &mut String, spans: &mut Vec<Span<'static>>| {
        if !buf.is_empty() {
            spans.push(Span::styled(std::mem::take(buf), theme::primary()));
        }
    };

    while i < chars.len() {
        // Inline `code`
        if chars[i] == '`' {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == '`') {
                flush(&mut buf, &mut spans);
                let code: String = chars[i + 1..i + 1 + end].iter().collect();
                spans.push(Span::styled(code, Style::default().fg(Color::Cyan)));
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
                spans.push(Span::styled(bold_text, theme::bold()));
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
                    spans.push(Span::styled(italic_text, theme::italic()));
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
    use wisp_proto::ActorRef;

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
        }
    }

    #[test]
    fn pairs_tool_calls_and_wraps_to_width() {
        let s = sample_session();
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
                        cost_usd: Some(0.012),
                    }),
                    stop_reason: "end_turn".into(),
                },
                raw_payload: None,
            },
        ];

        let lines = build_wrapped_timeline(&s, &events, 48, 0, false, false);
        let joined: String = lines
            .iter()
            .map(|l| l.spans.iter().map(|sp| sp.content.as_ref()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(joined.contains("Bash · $ cargo test --workspace"));
        assert!(joined.contains("43 passed"));
        assert!(joined.contains("43 tests"));
        assert!(joined.contains("1.4k in · 120 out"));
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

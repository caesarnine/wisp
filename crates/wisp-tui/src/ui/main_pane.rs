use crate::state::{App, CompletionKind, Focus, InputMode, MainView};
use crate::theme;
use crate::timeline::{build_wrapped_timeline, wrap_plain};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
};
use serde_json::Value;
use wisp_proto::{PendingApproval, PromptMode, SessionState, SessionSummary};

pub fn draw_main_pane(f: &mut Frame, app: &mut App, area: Rect) {
    let Some(session) = app.active_session().cloned() else {
        let block = Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(theme::border_unfocused());
        let text = vec![
            Line::from(""),
            Line::from(Span::styled("  No session selected", theme::bold())),
            Line::from(""),
            Line::from(Span::styled(
                "  Press [n] to start a new session, [F] to inspect agents, or [?] for help.",
                theme::dim(),
            )),
        ];
        f.render_widget(Paragraph::new(text).block(block), area);
        return;
    };

    let approvals = app.active_approvals().to_vec();
    let approval_h: u16 = if approvals.is_empty() { 0 } else { 6 };
    let thread_peers_len = app.thread_peers(&session).len();
    let thread_h: u16 = if thread_peers_len >= 2 { 1 } else { 0 };

    // Auto-grow composer 1..=5 visual lines (+ 2 border rows)
    let composer_inner_w = area.width.saturating_sub(6).max(12) as usize;
    let comp_visual_rows = app.composer.visual_lines(composer_inner_w).len().clamp(1, 5) as u16;
    let composer_h = comp_visual_rows + 2;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),          // 2-row context header + bottom rule
            Constraint::Length(thread_h),   // optional thread participants bar
            Constraint::Min(5),             // timeline or diff view
            Constraint::Length(approval_h), // approval dock when pending
            Constraint::Length(composer_h), // auto-growing composer
        ])
        .split(area);

    draw_session_header(f, app, &session, chunks[0]);
    if thread_h > 0 {
        draw_thread_strip(f, app, &session, chunks[1]);
    }

    match app.main_view {
        MainView::Chat => draw_timeline(f, app, &session, chunks[2]),
        MainView::Diff => draw_diff_view(f, app, &session, chunks[2]),
    }

    if let Some(first) = approvals.first() {
        draw_approval_banner(f, app, first, approvals.len(), chunks[3]);
    }

    draw_composer(f, app, &session, chunks[4]);

    // Live /slash, @session, and @file autocomplete popover anchored directly above composer
    if app.input_mode == InputMode::Insert
        && app.completion.open
        && !app.completion.items.is_empty()
    {
        draw_completion_popover(f, app, chunks[4], area);
    }
}

fn draw_thread_strip(f: &mut Frame, app: &mut App, active: &SessionSummary, area: Rect) {
    let peers: Vec<SessionSummary> = app.thread_peers(active).into_iter().cloned().collect();
    if peers.len() < 2 {
        return;
    }
    let mut spans: Vec<Span<'static>> = vec![
        Span::styled(" Thread ", theme::dim()),
    ];
    let mut cur_x = area.x + 8;

    for (idx, p) in peers.iter().enumerate() {
        if idx > 0 {
            spans.push(Span::styled(" ↔ ", theme::dim()));
            cur_x = cur_x.saturating_add(3);
        }
        let is_act = p.session_id == active.session_id;
        let is_unread = app.is_session_unread_done(p);
        let (sym, sym_style) = if is_unread {
            ("●", theme::unread_dot())
        } else {
            theme::state_indicator(p.state, app.tick)
        };
        let owner = if p.owner_name.is_empty() {
            "local"
        } else {
            p.owner_name.as_str()
        };
        let budget = ((area.width as usize).saturating_sub(12) / peers.len().max(1))
            .saturating_sub(owner.len() + p.driver.len() + 9)
            .clamp(8, 18);
        let short_t = theme::truncate_chars(&p.title, budget);
        let label = format!(" {sym} @{owner}/{short_t} [{}] ", p.driver);
        let seg_w = label.chars().count() as u16;
        if cur_x < area.right() {
            let hit_w = seg_w.min(area.right().saturating_sub(cur_x));
            app.regions
                .thread_peer_pills
                .push((Rect::new(cur_x, area.y, hit_w, 1), p.session_id.clone()));
        }
        cur_x = cur_x.saturating_add(seg_w);

        if is_act {
            spans.push(Span::styled(label, theme::pill_subtle().add_modifier(Modifier::REVERSED)));
        } else {
            spans.push(Span::styled(format!(" {sym} "), sym_style));
            spans.push(Span::styled(
                format!("@{owner}/{short_t} [{}] ", p.driver),
                theme::dim(),
            ));
        }
    }

    f.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn draw_session_header(f: &mut Frame, app: &mut App, s: &SessionSummary, area: Rect) {
    let (st_sym, st_style) = theme::state_indicator(s.state, app.tick);
    let owner = if s.owner_name.is_empty() {
        "local"
    } else {
        s.owner_name.as_str()
    };
    let ws = theme::short_workspace(&s.workspace_path);

    let line1 = Line::from(vec![
        Span::raw(" "),
        Span::styled(s.title.clone(), theme::bold()),
        Span::raw("  "),
        Span::styled(format!("{st_sym} {}", theme::state_label(s.state)), st_style),
        Span::styled(format!("  · @{owner} · {} · {ws}", s.driver), theme::dim()),
    ]);

    let desc = app.driver_desc_for(&s.owner_node, &s.driver);
    let model_lbl = theme::format_model_label(desc.as_ref(), s.model.as_deref());
    let effort_lbl = theme::format_effort(s.effort.as_deref());
    let mode_lbl = theme::format_permission_mode(s.permission_mode.as_deref());
    let mode_style = match s.permission_mode.as_deref() {
        Some("bypass") => Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
        Some("auto") => Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
        _ => theme::dim(),
    };

    let diff_badge = app.diffs.get(&s.session_id).map(|d| {
        if d.files.is_empty() {
            ("clean".to_string(), theme::dim())
        } else {
            let adds: u32 = d.files.iter().map(|f| f.insertions).sum();
            let dels: u32 = d.files.iter().map(|f| f.deletions).sum();
            (
                format!("{} files +{adds} -{dels}", d.files.len()),
                Style::default().fg(Color::Yellow),
            )
        }
    });

    let mut line2 = vec![
        Span::raw(" "),
        Span::styled(format!("[{model_lbl}]"), Style::default().fg(Color::Magenta)),
        Span::raw(" "),
        Span::styled(format!("[{effort_lbl}]"), theme::dim()),
        Span::raw(" "),
        Span::styled(format!("[{mode_lbl}]"), mode_style),
        Span::styled(" [c]", theme::key_hint()),
        Span::styled("   ", theme::dim()),
    ];

    let cfg_w = line2
        .iter()
        .map(|sp| sp.content.chars().count())
        .sum::<usize>() as u16;
    app.regions.header_config_pill = Rect::new(area.x, area.y + 1, cfg_w.min(area.width), 1);

    let diff_x = area.x + cfg_w;
    if app.main_view == MainView::Diff {
        line2.push(Span::styled(" Changes ", theme::pill_brand()));
        line2.push(Span::styled(" [v] chat", theme::key_hint()));
    } else if let Some((badge, style)) = diff_badge {
        line2.push(Span::styled(badge, style));
        line2.push(Span::styled(" [v]", theme::key_hint()));
    } else {
        line2.push(Span::styled("diff", theme::dim()));
        line2.push(Span::styled(" [v]", theme::key_hint()));
    }
    if diff_x < area.right() {
        let diff_seg_w = line2
            .iter()
            .map(|sp| sp.content.chars().count())
            .sum::<usize>() as u16;
        app.regions.header_diff_pill =
            Rect::new(diff_x, area.y + 1, diff_seg_w.saturating_sub(cfg_w).max(8).min(area.right().saturating_sub(diff_x)), 1);
    }

    // Subtle cumulative session token & cost readout
    let (tot_in, tot_out, tot_cost, has_usage) = app.session_usage_totals(&s.session_id);
    if has_usage {
        let mut usage_str = format!("  · {} tok", theme::format_tokens(tot_in + tot_out));
        if tot_cost > 0.0 {
            usage_str.push_str(&format!(" · ${tot_cost:.3}"));
        }
        line2.push(Span::styled(usage_str, theme::dim()));
    }

    let rule = "─".repeat(area.width as usize);
    let lines = vec![line1, Line::from(line2), Line::from(Span::styled(rule, theme::dim()))];
    f.render_widget(Paragraph::new(lines), area);
}

fn draw_timeline(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.timeline = area;
    let focused = app.focus == Focus::Timeline;
    let border_style = if focused {
        theme::border_focused()
    } else {
        theme::border_unfocused()
    };

    let title = if app.unseen_below && !app.auto_follow {
        Span::styled(" ↓ New output · press [G] ", theme::pill_brand())
    } else if !app.auto_follow {
        Span::styled(" Scrolled · [G] bottom ", theme::dim())
    } else {
        Span::styled("", theme::dim())
    };

    let block = Block::default()
        .title_bottom(title)
        .borders(Borders::LEFT | Borders::RIGHT)
        .border_type(BorderType::Rounded)
        .border_style(border_style);

    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.height == 0 || inner.width < 10 {
        return;
    }

    let events = app
        .events
        .get(&session.session_id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    // Reserve 1 column on right for scrollbar when scrollable.
    let text_w = inner.width.saturating_sub(1) as usize;
    let lines = build_wrapped_timeline(
        session,
        events,
        text_w,
        app.tick,
        app.expand_thinking,
        app.expand_tools,
    );

    let total = lines.len();
    let view_h = inner.height as usize;
    let max_scroll = total.saturating_sub(view_h) as u16;
    app.last_max_scroll = max_scroll;

    if app.auto_follow {
        app.scroll_offset = max_scroll;
        app.unseen_below = false;
    } else if app.scroll_offset >= max_scroll {
        app.scroll_offset = max_scroll;
        app.auto_follow = true;
        app.unseen_below = false;
    }

    let para = Paragraph::new(lines).scroll((app.scroll_offset, 0));
    let content_rect = Rect::new(inner.x, inner.y, inner.width.saturating_sub(1), inner.height);
    f.render_widget(para, content_rect);

    if max_scroll > 0 {
        let mut sb_state = ScrollbarState::new(max_scroll as usize + 1)
            .position(app.scroll_offset as usize);
        let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .thumb_symbol("┃")
            .track_symbol(Some("│"))
            .thumb_style(if focused { theme::accent() } else { theme::dim() })
            .track_style(theme::dim());
        f.render_stateful_widget(scrollbar, inner, &mut sb_state);
    }
}

/// Exact `diff --git` section matcher (prevents substring collision bugs like `lib.rs`).
pub fn diff_header_matches_path(raw: &str, path: &str) -> bool {
    let Some(rest) = raw.strip_prefix("diff --git ") else {
        return false;
    };
    let exact = format!("a/{path} b/{path}");
    if rest == exact {
        return true;
    }
    let suffix_b = format!(" b/{path}");
    let prefix_a = format!("a/{path} ");
    rest.ends_with(&suffix_b) || rest.starts_with(&prefix_a)
}

fn parse_hunk_starts(header: &str) -> Option<(u32, u32)> {
    let body = header.strip_prefix("@@ ")?;
    let end = body.find(" @@")?;
    let mut parts = body[..end].split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let old_start = old_part.split(',').next()?.parse::<u32>().ok()?;
    let new_start = new_part.split(',').next()?.parse::<u32>().ok()?;
    Some((old_start, new_start))
}

fn draw_diff_view(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.timeline = area;
    let scope_lbl = app.diff_scope.label();
    let wrap_lbl = if app.diff_wrap { "on" } else { "off" };
    let block = Block::default()
        .title(Span::styled(
            format!(" Git Changes ({scope_lbl}) · [s] scope  [w] wrap:{wrap_lbl}  [n/N] hunk  [C] commit  [v] chat "),
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.height < 3 || inner.width < 20 {
        return;
    }

    let Some(diff) = app.diffs.get(&session.session_id).cloned() else {
        f.render_widget(
            Paragraph::new(format!("  {} Loading git status…", theme::spinner(app.tick)))
                .style(theme::dim()),
            inner,
        );
        return;
    };

    if !diff.is_git {
        f.render_widget(
            Paragraph::new("  This session's workspace is not a git repository.").style(theme::dim()),
            inner,
        );
        return;
    }

    if diff.files.is_empty() {
        let br = diff.branch.as_deref().unwrap_or("detached");
        let hint = if app.diff_scope == crate::state::DiffScope::Working {
            format!("  Working tree clean on `{br}`. Press [s] to inspect full Branch diff.")
        } else {
            format!(
                "  No branch changes on `{br}`{}. Press [s] for Uncommitted.",
                diff.base_ref
                    .as_deref()
                    .map(|b| format!(" vs `{b}`"))
                    .unwrap_or_default()
            )
        };
        f.render_widget(Paragraph::new(hint).style(theme::dim()), inner);
        return;
    }

    let total_files = diff.files.len();
    let sel_idx = app.diff_selected_file.min(total_files.saturating_sub(1));
    app.diff_selected_file = sel_idx;

    let max_visible_files = 6usize.min(inner.height.saturating_sub(5).max(1) as usize);
    let visible_files = total_files.min(max_visible_files);
    if sel_idx < app.diff_file_scroll {
        app.diff_file_scroll = sel_idx;
    } else if sel_idx >= app.diff_file_scroll + visible_files {
        app.diff_file_scroll = sel_idx + 1 - visible_files;
    }

    let file_rows = visible_files as u16 + 1;
    let panes = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(file_rows), Constraint::Min(3)])
        .split(inner);

    // Scrollable File List with clickable mouse regions
    let mut flines = Vec::new();
    let br = diff.branch.as_deref().unwrap_or("detached");
    let base_note = diff
        .base_ref
        .as_deref()
        .map(|b| format!(" vs {b}"))
        .unwrap_or_default();
    let scroll_note = if total_files > visible_files {
        format!("  ({}/{total_files} · [Tab/[]])", sel_idx + 1)
    } else {
        "  ([Tab] next file)".to_string()
    };
    flines.push(Line::from(vec![
        Span::styled(format!("  ⎇ {br}{base_note}"), Style::default().fg(Color::Magenta)),
        Span::styled(format!(" · {total_files} file(s)"), theme::dim()),
        Span::styled(scroll_note, theme::dim()),
    ]));

    for (vis_i, idx) in (app.diff_file_scroll..(app.diff_file_scroll + visible_files).min(total_files)).enumerate() {
        let file = &diff.files[idx];
        let sel = idx == sel_idx;
        let st_color = match file.status.as_str() {
            "added" | "untracked" => Color::Green,
            "deleted" => Color::Red,
            _ => Color::Yellow,
        };
        let row_style = if sel {
            theme::selected_focused()
        } else {
            theme::primary()
        };
        let row_y = panes[0].y + 1 + vis_i as u16;
        app.regions
            .diff_file_rows
            .push((Rect::new(panes[0].x, row_y, panes[0].width, 1), idx));

        let max_path_w = (panes[0].width as usize).saturating_sub(26).max(12);
        flines.push(Line::from(vec![
            Span::raw(if sel { " ▸ " } else { "   " }),
            Span::styled(format!("{:<9} ", file.status), Style::default().fg(st_color)),
            Span::styled(theme::truncate_chars(&file.path, max_path_w), row_style),
            Span::styled(format!("  +{}", file.insertions), Style::default().fg(Color::Green)),
            Span::styled(format!(" -{}", file.deletions), Style::default().fg(Color::Red)),
        ]));
    }
    f.render_widget(Paragraph::new(flines), panes[0]);

    // Clean 2-col line-number gutter diff body (stripping raw diff --git / index / --- / +++ plumbing)
    let selected_path = diff.files.get(sel_idx).map(|f| f.path.as_str());
    let mut dlines: Vec<Line<'static>> = Vec::new();
    let mut hunk_offsets: Vec<u16> = Vec::new();

    let hdr_file = selected_path.unwrap_or("all files");
    let rule_len = (panes[1].width as usize).saturating_sub(hdr_file.chars().count() + 6);
    dlines.push(Line::from(vec![
        Span::styled("── ", theme::dim()),
        Span::styled(hdr_file.to_string(), theme::bold()),
        Span::styled(format!(" {}", "─".repeat(rule_len)), theme::dim()),
    ]));

    let code_w = (panes[1].width as usize).saturating_sub(14).max(12);
    let mut include_section = selected_path.is_none();
    let mut matched_any = false;
    let mut old_ln: u32 = 0;
    let mut new_ln: u32 = 0;

    for raw in diff.diff.lines() {
        if raw.starts_with("diff --git ") {
            include_section = selected_path
                .map(|p| diff_header_matches_path(raw, p))
                .unwrap_or(true);
            if include_section {
                matched_any = true;
            }
            continue;
        }
        if !include_section && matched_any {
            continue;
        }
        if !include_section {
            continue;
        }
        // Strip raw git plumbing noise
        if raw.starts_with("index ")
            || raw.starts_with("--- ")
            || raw.starts_with("+++ ")
            || raw.starts_with("new file mode")
            || raw.starts_with("deleted file mode")
            || raw.starts_with("old mode")
            || raw.starts_with("new mode")
            || raw.starts_with("similarity index")
            || raw.starts_with("rename from")
            || raw.starts_with("rename to")
        {
            continue;
        }

        if raw.starts_with("@@") {
            if let Some((o, n)) = parse_hunk_starts(raw) {
                old_ln = o;
                new_ln = n;
            }
            hunk_offsets.push(dlines.len() as u16);
            dlines.push(Line::from(Span::styled(
                format!(" {raw}"),
                Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
            )));
            continue;
        }

        let (gutter, sign, body, style) = if let Some(rest) = raw.strip_prefix('+') {
            let g = format!("     {:>4} │ ", new_ln);
            new_ln = new_ln.saturating_add(1);
            (g, "+", rest, Style::default().fg(Color::Green))
        } else if let Some(rest) = raw.strip_prefix('-') {
            let g = format!(" {:>4}     │ ", old_ln);
            old_ln = old_ln.saturating_add(1);
            (g, "−", rest, Style::default().fg(Color::Red))
        } else if let Some(rest) = raw.strip_prefix(' ') {
            let g = format!(" {:>4} {:>4} │ ", old_ln, new_ln);
            old_ln = old_ln.saturating_add(1);
            new_ln = new_ln.saturating_add(1);
            (g, " ", rest, theme::primary())
        } else {
            ("          │ ".to_string(), " ", raw, theme::dim())
        };

        if app.diff_wrap {
            let wrapped = wrap_plain(body, code_w);
            for (wi, seg) in wrapped.into_iter().enumerate() {
                let g_str = if wi == 0 {
                    gutter.clone()
                } else {
                    "          │ ".to_string()
                };
                let s_str = if wi == 0 { sign } else { " " };
                dlines.push(Line::from(vec![
                    Span::styled(g_str, theme::dim()),
                    Span::styled(format!("{s_str}{seg}"), style),
                ]));
            }
        } else {
            dlines.push(Line::from(vec![
                Span::styled(gutter, theme::dim()),
                Span::styled(format!("{sign}{body}"), style),
            ]));
        }
    }

    if dlines.len() == 1 {
        dlines.push(Line::from(Span::styled(
            " (no unified diff preview — binary or empty file)",
            theme::dim(),
        )));
    }

    app.diff_hunk_lines = hunk_offsets;
    let view_h = panes[1].height as usize;
    let max_scroll = dlines.len().saturating_sub(view_h) as u16;
    app.last_max_scroll = max_scroll;
    app.diff_scroll = app.diff_scroll.min(max_scroll);

    let content_rect = Rect::new(
        panes[1].x,
        panes[1].y,
        panes[1].width.saturating_sub(1),
        panes[1].height,
    );
    f.render_widget(Paragraph::new(dlines).scroll((app.diff_scroll, 0)), content_rect);

    if max_scroll > 0 {
        let mut sb_state = ScrollbarState::new(max_scroll as usize + 1)
            .position(app.diff_scroll as usize);
        let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .thumb_symbol("┃")
            .track_symbol(Some("│"))
            .thumb_style(theme::accent())
            .track_style(theme::dim());
        f.render_stateful_widget(scrollbar, panes[1], &mut sb_state);
    }
}

fn draw_approval_banner(
    f: &mut Frame,
    app: &mut App,
    apr: &PendingApproval,
    total_count: usize,
    area: Rect,
) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(Color::Yellow));
    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.height < 2 || inner.width < 20 {
        return;
    }

    let w = inner.width as usize;
    let badge = if total_count > 1 {
        format!(" APPROVAL 1/{total_count} ")
    } else {
        " APPROVAL ".to_string()
    };

    let line1 = Line::from(vec![
        Span::styled(badge, theme::pill_warn()),
        Span::raw(" "),
        Span::styled(apr.tool.clone(), theme::bold()),
        Span::styled(
            format!(" — {}", theme::truncate_chars(&apr.summary, w.saturating_sub(apr.tool.len() + 18))),
            theme::primary(),
        ),
    ]);

    let raw_cmd = apr
        .args
        .get("command")
        .and_then(Value::as_str)
        .map(|c| format!("$ {c}"))
        .or_else(|| apr.args.get("message").and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| crate::timeline::summarize_tool_input(&apr.tool, &apr.args));
    let extra_lines = raw_cmd.lines().count().saturating_sub(1);
    let first_line = raw_cmd.lines().next().unwrap_or("");
    let preview_str = if extra_lines > 0 {
        format!("{first_line}  (+{extra_lines}L · [I] inspect)")
    } else {
        first_line.to_string()
    };

    let line2 = Line::from(Span::styled(
        format!(" {}", theme::truncate_chars(&preview_str, w.saturating_sub(2))),
        theme::dim(),
    ));

    let btn_y = inner.y + inner.height.saturating_sub(1);
    let b1 = " [a] Allow Once ";
    let b2 = " [s] Allow Session ";
    let b3 = " [d] Deny ";
    let b4 = " [I] Inspect ";

    let mut line3_spans = vec![
        Span::raw(" "),
        Span::styled(b1, theme::pill_ok()),
        Span::raw("  "),
        Span::styled(b2, theme::pill_brand()),
        Span::raw("  "),
        Span::styled(b3, theme::pill_danger()),
        Span::raw("  "),
        Span::styled(b4, theme::pill_subtle()),
    ];
    if w >= 72 {
        line3_spans.push(Span::styled("  [D] note", theme::dim()));
    }
    let line3 = Line::from(line3_spans);

    let x1 = inner.x + 1;
    let x2 = x1 + b1.len() as u16 + 2;
    let x3 = x2 + b2.len() as u16 + 2;
    let x4 = x3 + b3.len() as u16 + 2;
    app.regions.approve_once_btn = Rect::new(x1, btn_y, b1.len() as u16, 1);
    app.regions.approve_session_btn = Rect::new(x2, btn_y, b2.len() as u16, 1);
    app.regions.approve_deny_btn = Rect::new(x3, btn_y, b3.len() as u16, 1);
    if x4 < inner.right() {
        app.regions.approve_inspect_btn =
            Rect::new(x4, btn_y, (b4.len() as u16).min(inner.right().saturating_sub(x4)), 1);
    }

    let mut rows = vec![line1];
    if inner.height >= 4 {
        rows.push(line2);
        rows.push(Line::from(""));
    } else if inner.height == 3 {
        rows.push(line2);
    }
    rows.push(line3);
    f.render_widget(Paragraph::new(rows), inner);
}

fn draw_composer(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.composer = area;
    let editing = app.input_mode == InputMode::Insert;
    let focused = editing || app.focus == Focus::Composer;
    let is_running = session.state == SessionState::Running;

    let title = if editing {
        if is_running && app.prompt_mode == PromptMode::Steer {
            Span::styled(" Steer running turn · [Tab] follow-up ", theme::pill_warn())
        } else if is_running {
            Span::styled(" Follow-Up · [Tab] steer ", theme::accent_bold())
        } else {
            Span::styled(" Prompt · /model /mode /diff · @node/session ", theme::accent_bold())
        }
    } else {
        Span::styled(" Press [i] to type · /help ", theme::dim())
    };

    let border_style = if editing {
        Style::default().fg(Color::Green)
    } else if focused {
        theme::border_focused()
    } else {
        theme::border_unfocused()
    };

    let block = Block::default()
        .title(title)
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(border_style);

    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.height == 0 || inner.width < 4 {
        return;
    }

    let text_w = inner.width.saturating_sub(3).max(1) as usize;
    if app.composer.is_empty() {
        let placeholder = format!(
            "Ask {} (or /model, /mode, /diff, @node/session)…",
            session.driver
        );
        let line = Line::from(vec![
            Span::styled(" ❯ ", if editing { Style::default().fg(Color::Green) } else { theme::dim() }),
            Span::styled(theme::truncate_chars(&placeholder, text_w), theme::dim()),
        ]);
        f.render_widget(Paragraph::new(line), inner);
        if editing {
            f.set_cursor_position((inner.x + 3, inner.y));
        }
        return;
    }

    let vlines = app.composer.visual_lines(text_w);
    let (cur_row, cur_col) = app.composer.visual_cursor_pos(text_w);
    let view_h = inner.height as usize;
    let start_row = cur_row.saturating_sub(view_h.saturating_sub(1));

    let rendered: Vec<Line> = vlines
        .iter()
        .enumerate()
        .skip(start_row)
        .take(view_h)
        .map(|(i, l)| {
            let pfx = if i == 0 { " ❯ " } else { "   " };
            Line::from(vec![
                Span::styled(
                    pfx,
                    if editing {
                        Style::default().fg(Color::Green)
                    } else {
                        theme::dim()
                    },
                ),
                Span::styled(l.clone(), theme::primary()),
            ])
        })
        .collect();
    f.render_widget(Paragraph::new(rendered), inner);

    if editing {
        let cx = inner.x + 3 + (cur_col as u16).min(inner.width.saturating_sub(4));
        let cy = inner.y + (cur_row.saturating_sub(start_row) as u16).min(inner.height.saturating_sub(1));
        f.set_cursor_position((cx, cy));
    }
}

fn draw_completion_popover(f: &mut Frame, app: &App, composer_rect: Rect, bounds: Rect) {
    let items = &app.completion.items;
    if items.is_empty() || composer_rect.y <= bounds.y + 3 {
        return;
    }
    let visible = items.len().min(8);
    let pop_h = (visible as u16 + 2).min(composer_rect.y.saturating_sub(bounds.y));
    let pop_w = composer_rect.width.min(72).max(28.min(composer_rect.width));
    let pop_y = composer_rect.y.saturating_sub(pop_h);
    let pop_rect = Rect::new(composer_rect.x, pop_y, pop_w, pop_h);

    f.render_widget(Clear, pop_rect);
    let header_label = match items.first().map(|i| &i.kind) {
        Some(CompletionKind::Slash) => " Commands · [Tab/↵] accept  [Esc] close ",
        Some(CompletionKind::File) => " Workspace Files · [Tab/↵] insert  [Esc] close ",
        _ => " Sessions & Files · [Tab/↵] accept  [Esc] close ",
    };
    let block = Block::default()
        .title(Span::styled(header_label, theme::accent_bold()))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(pop_rect);
    f.render_widget(block, pop_rect);
    if inner.height == 0 || inner.width < 10 {
        return;
    }

    let sel = app.completion.selected.min(items.len().saturating_sub(1));
    let start = sel.saturating_sub((inner.height as usize).saturating_sub(1));
    let w = inner.width as usize;

    let lines: Vec<Line> = items
        .iter()
        .enumerate()
        .skip(start)
        .take(inner.height as usize)
        .map(|(idx, item)| {
            let is_sel = idx == sel;
            let tag = match item.kind {
                CompletionKind::Slash => "cmd ",
                CompletionKind::Session => "ses ",
                CompletionKind::File => "file",
            };
            let max_lbl = (w / 2).max(12);
            let max_det = w.saturating_sub(max_lbl + 9).max(6);
            Line::from(vec![
                Span::raw(if is_sel { " ▸ " } else { "   " }),
                Span::styled(
                    theme::truncate_chars(&item.label, max_lbl),
                    if is_sel {
                        theme::selected_focused()
                    } else {
                        theme::bold()
                    },
                ),
                Span::raw("  "),
                Span::styled(theme::truncate_chars(&item.detail, max_det), theme::dim()),
                Span::styled(format!(" [{tag}]"), theme::dim()),
            ])
        })
        .collect();

    f.render_widget(Paragraph::new(lines), inner);
}

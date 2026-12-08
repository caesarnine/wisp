use crate::state::{App, ChildStatus, CompletionKind, Focus, InputMode, InspectTarget, MainView, RightSplit};
use crate::theme;
use crate::timeline::{build_wrapped_timeline, wrap_plain};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
};
use serde_json::Value;
use wisp_proto::{PendingApproval, PromptMode, SessionState, SessionSummary};

pub fn draw_main_pane(f: &mut Frame, app: &mut App, area: Rect) {
    let th = app.theme();
    f.render_widget(Block::default().style(th.surface(th.canvas)), area);

    let Some(session) = app.active_session().cloned() else {
        // Composer-First New Session Canvas: ready to type & press Enter immediately!
        let node_lbl = app
            .info
            .as_ref()
            .map(|i| i.node_name.as_str())
            .unwrap_or("local");
        let perm_lbl = theme::format_permission_mode(Some(&app.settings.default_permission_mode));
        let wt_lbl = if app.settings.default_worktree {
            "Worktree"
        } else {
            "In-place"
        };
        let col = if area.width > 96 {
            let x = area.x + (area.width - 96) / 2;
            Rect::new(x, area.y, 96, area.height)
        } else {
            area
        };
        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Min(6),
                Constraint::Length(5),
                Constraint::Length(2),
            ])
            .split(col);
        let text = vec![
            Line::from(""),
            Line::from(vec![
                Span::raw("  "),
                Span::styled("◆ ", th.accent()),
                Span::styled("What should an agent work on?", th.bold()),
            ]),
            Line::from(""),
            Line::from(Span::styled(
                format!("  @{node_lbl} · {perm_lbl} · {wt_lbl}   ·   ^X n full options · ^K switch · ^X f fleet"),
                th.muted(),
            )),
            Line::from(Span::styled(
                "  Type below and press Enter to launch immediately.",
                th.muted(),
            )),
        ];
        f.render_widget(Paragraph::new(text).style(th.surface(th.canvas)), rows[0]);

        let dummy = SessionSummary {
            session_id: String::new(),
            thread_id: String::new(),
            title: "New session".into(),
            generation: 0,
            driver: "agent".into(),
            native_session_id: None,
            model: None,
            effort: None,
            permission_mode: Some(app.settings.default_permission_mode.clone()),
            workspace_path: ".".into(),
            repo_url: None,
            state: SessionState::Idle,
            moved_to_endpoint: None,
            last_seq: 0,
            pending_approvals: 0,
            updated_at_ms: 0,
            owner_node: String::new(),
            owner_name: node_lbl.into(),
            parent_session_id: None,
            archived_at_ms: None,
            last_summary: None,
            turn_started_at_ms: None,
            context_tokens: None,
            context_window: None,
            total_cost_usd: None,
            plan_summary: None,
        };
        draw_composer(f, app, &dummy, rows[1]);
        return;
    };

    let approvals = app.active_approvals().to_vec();
    // 4-row tonal approval card + 1-row canvas spacer above composer
    let approval_h: u16 = if approvals.is_empty() { 0 } else { 5 };
    let thread_peers_len = app.thread_peers(&session).len();
    let thread_h: u16 = if thread_peers_len >= 2 { 1 } else { 0 };
    let plan_h: u16 = match app.active_plan(&session.session_id) {
        Some((_, items)) if !items.is_empty() => {
            if app.plan_expanded {
                (items.len().min(6) as u16) + 2
            } else {
                2
            }
        }
        _ => 0,
    };

    // Cap & center the editorial chat/approval/composer column on very wide terminals
    // (mirrors Web UI's max-width: 760px so short prompts don't stretch across 140 cols).
    let chat_col = |r: Rect| -> Rect {
        const MAX_CHAT_COL: u16 = 104;
        if r.width > MAX_CHAT_COL {
            let x = r.x + (r.width - MAX_CHAT_COL) / 2;
            Rect::new(x, r.y, MAX_CHAT_COL, r.height)
        } else {
            r
        }
    };

    let queued_count = app
        .queued_prompts
        .get(&session.session_id)
        .map(|v| v.len())
        .unwrap_or(0);
    let chips_h: u16 = if queued_count > 0 || !app.composer_comments.is_empty() {
        1
    } else {
        0
    };

    // Auto-growing borderless OpenCode-style composer card (1..=5 text rows + integrated footer)
    let composer_col_w = area.width.min(104);
    let composer_inner_w = composer_col_w.saturating_sub(10).max(12) as usize;
    let comp_visual_rows = app.composer.visual_lines(composer_inner_w).len().clamp(1, 5) as u16;
    let composer_h = comp_visual_rows.max(2) + 1 + chips_h;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),          // 2-row editorial header + hairline
            Constraint::Length(thread_h),   // optional tinted thread participants strip
            Constraint::Min(5),             // borderless timeline or diff workbench
            Constraint::Length(plan_h),     // docked collapsible plan/todo progress bar
            Constraint::Length(approval_h), // borderless warm amber approval card
            Constraint::Length(composer_h), // integrated composer card
        ])
        .split(area);

    draw_session_header(f, app, &session, chunks[0]);
    if thread_h > 0 {
        draw_thread_strip(f, app, &session, chunks[1]);
    }

    match app.main_view {
        MainView::Chat => draw_timeline(f, app, &session, chat_col(chunks[2])),
        MainView::Diff => draw_diff_view(f, app, &session, chunks[2]),
    }

    if plan_h > 0 {
        draw_plan_bar(f, app, &session, chat_col(chunks[3]));
    }

    if let Some(first) = approvals.first() {
        draw_approval_banner(f, app, first, approvals.len(), chat_col(chunks[4]));
    }

    let composer_rect = chat_col(chunks[5]);
    draw_composer(f, app, &session, composer_rect);

    // Live /slash, @session, and @file autocomplete popover anchored directly above composer
    if app.input_mode == InputMode::Insert
        && app.completion.open
        && !app.completion.items.is_empty()
    {
        draw_completion_popover(f, app, composer_rect, area);
    }
}

fn draw_plan_bar(f: &mut Frame, app: &App, session: &SessionSummary, area: Rect) {
    let Some((explanation, items)) = app.active_plan(&session.session_id) else {
        return;
    };
    if items.is_empty() || area.height < 2 || area.width < 20 {
        return;
    }
    let th = app.theme();
    let card_h = area.height.saturating_sub(1).max(1);
    let card = Rect::new(
        area.x + 2,
        area.y,
        area.width.saturating_sub(4),
        card_h,
    );
    let bg = th.card;
    f.render_widget(Block::default().style(th.surface(bg)), card);

    let total = items
        .iter()
        .filter(|i| i.status != wisp_proto::PlanItemStatus::Cancelled)
        .count();
    let done = items
        .iter()
        .filter(|i| i.status == wisp_proto::PlanItemStatus::Completed)
        .count();
    let active_txt = items
        .iter()
        .find(|i| i.status == wisp_proto::PlanItemStatus::InProgress)
        .map(|i| i.active_form.as_deref().unwrap_or(i.content.as_str()))
        .or(explanation)
        .unwrap_or("All tasks complete");

    let all_done = total > 0 && done == total;
    let rail_col = if all_done { th.ok } else { th.accent };
    let rail = Span::styled("▎ ", Style::default().fg(rail_col).bg(bg));
    let arrow = if app.plan_expanded { "▾" } else { "▸" };
    let hint = if app.plan_expanded { " [L] hide " } else { " [L] plan " };
    let prefix = format!("{arrow} Plan {done}/{total}");
    let budget = (card.width as usize)
        .saturating_sub(2 + prefix.chars().count() + 3 + hint.chars().count())
        .max(8);
    let active_trunc = theme::truncate_chars(active_txt, budget);
    let pad = (card.width as usize)
        .saturating_sub(2 + prefix.chars().count() + 3 + active_trunc.chars().count() + hint.chars().count());

    let mut rows = vec![Line::from(vec![
        rail.clone(),
        Span::styled(prefix, th.bold_on(bg)),
        Span::styled(" · ", th.muted_on(bg)),
        Span::styled(active_trunc, th.secondary_on(bg)),
        Span::styled(" ".repeat(pad), Style::default().bg(bg)),
        Span::styled(hint, th.muted_on(bg)),
    ])];

    if app.plan_expanded && card_h > 1 {
        let item_budget = (card.width as usize).saturating_sub(8).max(10);
        for item in items.iter().take((card_h - 1) as usize) {
            let (glyph, g_col, txt_st) = match item.status {
                wisp_proto::PlanItemStatus::Completed => ("✓", th.ok, th.muted_on(bg)),
                wisp_proto::PlanItemStatus::InProgress => ("◐", th.accent, th.text_on(bg)),
                wisp_proto::PlanItemStatus::Cancelled => ("×", th.muted, th.muted_on(bg)),
                wisp_proto::PlanItemStatus::Pending => ("○", th.muted, th.secondary_on(bg)),
            };
            rows.push(Line::from(vec![
                rail.clone(),
                Span::styled(format!("  {glyph} "), Style::default().fg(g_col).bg(bg)),
                Span::styled(theme::truncate_chars(&item.content, item_budget), txt_st),
            ]));
        }
    }

    f.render_widget(Paragraph::new(rows).style(th.surface(bg)), card);
}

fn draw_thread_strip(f: &mut Frame, app: &mut App, active: &SessionSummary, area: Rect) {
    let th = app.theme();
    let bg = th.sidebar;
    let peers: Vec<SessionSummary> = app.thread_peers(active).into_iter().cloned().collect();
    if peers.len() < 2 {
        return;
    }

    f.render_widget(Block::default().style(th.surface(bg)), area);

    let prefix = "  Thread  ";
    let mut spans: Vec<Span<'static>> = vec![Span::styled(prefix, th.muted_on(bg))];
    let mut cur_x = area.x + prefix.chars().count() as u16;
    let right_limit = area.right().saturating_sub(2);
    let sep_total = (peers.len().saturating_sub(1)) * 3;
    let avail_total = (area.width as usize).saturating_sub(prefix.chars().count() + 2 + sep_total);
    let per_peer_budget = (avail_total / peers.len().max(1)).max(12);

    for (idx, p) in peers.iter().enumerate() {
        if cur_x + 8 >= right_limit {
            break;
        }
        if idx > 0 {
            spans.push(Span::styled(" ↔ ", th.muted_on(bg)));
            cur_x = cur_x.saturating_add(3);
        }

        let is_act = p.session_id == active.session_id;
        let is_unread = app.is_session_unread_done(p);
        let pill_bg = if is_act { th.pill_accent_bg } else { th.chip_bg };
        let (sym, sym_style) = if is_unread {
            ("●", th.unread_dot(pill_bg))
        } else {
            th.state_indicator(p.state, app.tick, pill_bg)
        };
        let owner = if p.owner_name.is_empty() {
            "local"
        } else {
            p.owner_name.as_str()
        };

        let remaining = right_limit.saturating_sub(cur_x) as usize;
        let this_budget = per_peer_budget.min(remaining);
        // Fixed chars inside pill: " {sym} @{owner}/" (5 + owner) + trailing " " (1) = 6 + owner
        let fixed_w = 6 + owner.chars().count();
        let title_budget = this_budget.saturating_sub(fixed_w).clamp(5, 22);
        let short_t = theme::truncate_chars(&p.title, title_budget);
        let text_body = format!("@{owner}/{short_t} ");
        let seg_w = (3 + text_body.chars().count()) as u16;

        let hit_w = seg_w.min(right_limit.saturating_sub(cur_x));
        if hit_w > 0 {
            app.regions
                .thread_peer_pills
                .push((Rect::new(cur_x, area.y, hit_w, 1), p.session_id.clone()));
        }
        cur_x = cur_x.saturating_add(seg_w);

        let text_style = if is_act {
            Style::default()
                .fg(th.accent)
                .bg(pill_bg)
                .add_modifier(Modifier::BOLD)
        } else {
            th.secondary_on(pill_bg)
        };

        spans.push(Span::styled(format!(" {sym} "), sym_style));
        spans.push(Span::styled(text_body, text_style));
    }

    f.render_widget(Paragraph::new(Line::from(spans)).style(th.surface(bg)), area);
}

fn draw_session_header(f: &mut Frame, app: &mut App, s: &SessionSummary, area: Rect) {
    let th = app.theme();
    let bg = th.canvas;
    let owner = if s.owner_name.is_empty() {
        "local"
    } else {
        s.owner_name.as_str()
    };
    let ws = theme::short_workspace(&s.workspace_path);
    let (pill_txt, pill_style) = th.state_pill(s.state, app.tick);

    // Line 1: Bold title + sleek state pill on left, quiet `@owner · driver · …/wisp` right-aligned
    let meta_right = format!("@{owner} · {} · {ws}  ", s.driver);
    let max_title = (area.width as usize)
        .saturating_sub(pill_txt.chars().count() + meta_right.chars().count() + 6)
        .max(12);
    let title_str = theme::truncate_chars(&s.title, max_title);
    let left1_w = 2 + title_str.chars().count() + 2 + pill_txt.chars().count();
    let pad1 = (area.width as usize).saturating_sub(left1_w + meta_right.chars().count());

    let line1 = Line::from(vec![
        Span::styled("  ", th.surface(bg)),
        Span::styled(title_str, th.bold_on(bg)),
        Span::styled("  ", th.surface(bg)),
        Span::styled(pill_txt, pill_style),
        Span::styled(" ".repeat(pad1.max(1)), th.surface(bg)),
        Span::styled(meta_right, th.muted_on(bg)),
    ]);

    // Line 2: Tonal config chips + diff stat pill on left, right-aligned context/token/cost readout
    let desc = app.driver_desc_for(&s.owner_node, &s.driver);
    let model_lbl = theme::format_model_label(desc.as_ref(), s.model.as_deref());
    let effort_lbl = theme::format_effort(s.effort.as_deref());
    let mode_lbl = theme::format_permission_mode(s.permission_mode.as_deref());
    let mode_fg = match s.permission_mode.as_deref() {
        Some("bypass") => th.danger,
        Some("auto") => th.accent,
        _ => th.ink_2,
    };

    let mut line2 = vec![
        Span::styled("  ", th.surface(bg)),
        Span::styled(format!(" {model_lbl} "), th.chip(th.violet)),
        Span::styled(" ", th.surface(bg)),
        Span::styled(format!(" {effort_lbl} "), th.chip(th.ink_2)),
        Span::styled(" ", th.surface(bg)),
        Span::styled(format!(" {mode_lbl} "), th.chip(mode_fg)),
        Span::styled(" c", th.muted_on(bg)),
        Span::styled("  ", th.surface(bg)),
    ];

    let cfg_w = line2
        .iter()
        .map(|sp| sp.content.chars().count())
        .sum::<usize>() as u16;
    app.regions.header_config_pill = Rect::new(area.x, area.y + 1, cfg_w.min(area.width), 1);

    let diff_x = area.x + cfg_w;
    if app.main_view == MainView::Diff || app.right_split == RightSplit::Diff {
        line2.push(Span::styled(" Diff ", th.pill_accent()));
        line2.push(Span::styled(" ^Xd", th.muted_on(bg)));
    } else if let Some(d) = app.diffs.get(&s.session_id) {
        if d.files.is_empty() {
            line2.push(Span::styled(" clean ", th.chip(th.muted)));
            line2.push(Span::styled(" v", th.muted_on(bg)));
        } else {
            let adds: u32 = d.files.iter().map(|f| f.insertions).sum();
            let dels: u32 = d.files.iter().map(|f| f.deletions).sum();
            line2.push(Span::styled(format!(" +{adds}"), th.chip(th.ok)));
            line2.push(Span::styled(format!(" -{dels}"), th.chip(th.danger)));
            line2.push(Span::styled(
                format!(
                    " · {} file{} ",
                    d.files.len(),
                    if d.files.len() == 1 { "" } else { "s" }
                ),
                th.chip(th.ink_2),
            ));
            line2.push(Span::styled(" v", th.muted_on(bg)));
        }
    } else {
        line2.push(Span::styled(" diff ", th.chip(th.muted)));
        line2.push(Span::styled(" v", th.muted_on(bg)));
    }

    let after_diff_w = line2
        .iter()
        .map(|sp| sp.content.chars().count())
        .sum::<usize>() as u16;
    if diff_x < area.right() {
        app.regions.header_diff_pill = Rect::new(
            diff_x,
            area.y + 1,
            after_diff_w
                .saturating_sub(cfg_w)
                .max(6)
                .min(area.right().saturating_sub(diff_x)),
            1,
        );
    }

    let (tot_in, tot_out, tot_cost, ctx_tokens, ctx_window, has_usage) =
        app.session_context_usage(&s.session_id);
    if has_usage {
        let (mut usage_str, usage_style) = match (ctx_tokens, ctx_window) {
            (Some(ct), Some(cw)) if cw > 0 => {
                let pct = ((ct as f64 / cw as f64) * 100.0).round().clamp(0.0, 100.0) as u64;
                let st = if pct >= 85 {
                    Style::default().fg(th.danger).bg(bg)
                } else if pct >= 70 {
                    Style::default().fg(th.warn).bg(bg)
                } else {
                    th.muted_on(bg)
                };
                (
                    format!(
                        "ctx {pct}% ({}/{})",
                        theme::format_tokens(ct),
                        theme::format_tokens(cw)
                    ),
                    st,
                )
            }
            _ => (
                format!("{} tok", theme::format_tokens(tot_in + tot_out)),
                th.muted_on(bg),
            ),
        };
        if tot_cost > 0.0 {
            usage_str.push_str(&format!(" · ${tot_cost:.3}"));
        }
        usage_str.push_str("  ");
        let pad2 = (area.width as usize)
            .saturating_sub(after_diff_w as usize + usage_str.chars().count());
        if pad2 >= 2 {
            line2.push(Span::styled(" ".repeat(pad2), th.surface(bg)));
            line2.push(Span::styled(usage_str, usage_style));
        }
    }

    let rule = "─".repeat(area.width as usize);
    let lines = vec![
        line1,
        Line::from(line2),
        Line::from(Span::styled(rule, th.hairline_on(bg))),
    ];
    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), area);
}

fn draw_timeline(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.timeline = area;
    let th = app.theme();
    let bg = th.canvas;
    f.render_widget(Block::default().style(th.surface(bg)), area);

    if area.height == 0 || area.width < 12 {
        return;
    }

    let events = app
        .events
        .get(&session.session_id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    // Reserve 1 column on right edge for subtle scrollbar when scrollable
    let text_w = area.width.saturating_sub(1) as usize;
    let lines = build_wrapped_timeline(
        session,
        events,
        app.tool_deltas.get(&session.session_id),
        &app.sessions,
        text_w,
        app.tick,
        app.expand_thinking,
        app.expand_tools,
        &th,
    );

    let total = lines.len();
    let view_h = area.height as usize;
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

    let para = Paragraph::new(lines)
        .style(th.surface(bg))
        .scroll((app.scroll_offset, 0));
    let content_rect = Rect::new(area.x, area.y, area.width.saturating_sub(1), area.height);
    f.render_widget(para, content_rect);

    if max_scroll > 0 {
        let mut sb_state = ScrollbarState::new(max_scroll as usize + 1)
            .position(app.scroll_offset as usize);
        let thumb_col = if app.focus == Focus::Timeline {
            th.muted
        } else {
            th.hairline
        };
        let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .thumb_symbol("│")
            .track_symbol(Some(" "))
            .thumb_style(Style::default().fg(thumb_col).bg(bg))
            .track_style(Style::default().bg(bg));
        f.render_stateful_widget(scrollbar, area, &mut sb_state);
    }

    // Subtle floating scroll-to-bottom pill when user scrolled up
    if !app.auto_follow && area.height >= 2 {
        let (pill_txt, pill_st) = if app.unseen_below {
            (" ↓ New output · G ", th.pill_accent())
        } else {
            (" Scrolled · G bottom ", th.chip(th.muted))
        };
        let pw = (pill_txt.chars().count() as u16).min(area.width.saturating_sub(4));
        let px = area.right().saturating_sub(pw + 2);
        let py = area.bottom().saturating_sub(1);
        f.render_widget(
            Paragraph::new(Line::from(Span::styled(pill_txt, pill_st))),
            Rect::new(px, py, pw, 1),
        );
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

pub fn draw_right_split(f: &mut Frame, app: &mut App, area: Rect) {
    let th = app.theme();
    let bg = th.canvas;
    f.render_widget(Block::default().style(th.surface(bg)), area);
    if area.width < 12 || area.height < 4 {
        return;
    }

    // Subtle 1-col left hairline separating chat and workbench
    let rail_lines: Vec<Line> = (0..area.height)
        .map(|_| Line::from(Span::styled("│", Style::default().fg(th.hairline).bg(bg))))
        .collect();
    f.render_widget(
        Paragraph::new(rail_lines),
        Rect::new(area.x, area.y, 1, area.height),
    );
    let inner = Rect::new(area.x + 1, area.y, area.width.saturating_sub(1), area.height);

    match app.right_split.clone() {
        RightSplit::None => {}
        RightSplit::Diff => {
            if let Some(session) = app.active_session().cloned() {
                draw_diff_view(f, app, &session, inner);
            }
        }
        RightSplit::Inspect(target) => {
            draw_inspect_split(f, app, &target, inner);
        }
    }
}

fn draw_inspect_split(f: &mut Frame, app: &App, target: &InspectTarget, area: Rect) {
    let th = app.theme();
    let bg = th.canvas;
    let bar_bg = th.sidebar;
    let split = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(3)])
        .split(area);

    match target {
        InspectTarget::Subagent { parent_id, call_id } => {
            let subs = app.extract_subagents_for(parent_id);
            let sub = subs.into_iter().find(|s| &s.call_id == call_id);
            let title = sub
                .as_ref()
                .map(|s| s.title.clone())
                .unwrap_or_else(|| "Subagent".into());
            let hdr = Line::from(vec![
                Span::styled("  Inspect  ", th.bold_on(bar_bg)),
                Span::styled(" subagent · read-only ", th.pill_accent()),
                Span::styled("   [Esc] close", th.muted_on(bar_bg)),
            ]);
            f.render_widget(Paragraph::new(hdr).style(th.surface(bar_bg)), split[0]);

            let mut lines = vec![
                Line::from(""),
                Line::from(vec![
                    Span::styled("  ", th.surface(bg)),
                    Span::styled(title, th.bold_on(bg)),
                ]),
                Line::from(Span::styled(
                    "  In-harness subagent · Steer via parent composer",
                    th.muted_on(bg),
                )),
                Line::from(""),
            ];
            let wrap_w = split[1].width.saturating_sub(4).max(16) as usize;
            if let Some(sub) = sub {
                if !sub.prompt.is_empty() {
                    lines.push(Line::from(Span::styled("  TASK", th.accent_bold_on(bg))));
                    for l in wrap_plain(&sub.prompt, wrap_w) {
                        lines.push(Line::from(Span::styled(format!("  {l}"), th.secondary_on(bg))));
                    }
                    lines.push(Line::from(""));
                }
                lines.push(Line::from(Span::styled(
                    match sub.status {
                        ChildStatus::Working => "  STATUS (running)",
                        ChildStatus::Error => "  ERROR",
                        _ => "  RESULT",
                    },
                    th.accent_bold_on(bg),
                )));
                let body = sub
                    .output
                    .unwrap_or_else(|| "Subagent is running inside the parent harness…".into());
                for l in wrap_plain(&body, wrap_w) {
                    lines.push(Line::from(Span::styled(format!("  {l}"), th.text_on(bg))));
                }
            }
            f.render_widget(Paragraph::new(lines).style(th.surface(bg)), split[1]);
        }
        InspectTarget::Linked(child_sid) => {
            let child = app.sessions.iter().find(|s| &s.session_id == child_sid);
            let title = child
                .map(|s| s.title.clone())
                .unwrap_or_else(|| child_sid.clone());
            let owner = child.map(|s| s.owner_name.as_str()).unwrap_or("local");
            let drv = child.map(|s| s.driver.as_str()).unwrap_or("agent");
            let hdr = Line::from(vec![
                Span::styled("  Inspect  ", th.bold_on(bar_bg)),
                Span::styled(format!(" ⇄ @{owner} · {drv} "), th.pill_accent()),
                Span::styled("   [Esc] close", th.muted_on(bar_bg)),
            ]);
            f.render_widget(Paragraph::new(hdr).style(th.surface(bar_bg)), split[0]);

            let wrap_w = split[1].width.saturating_sub(4).max(16) as usize;
            let mut lines = vec![
                Line::from(""),
                Line::from(vec![
                    Span::styled("  ", th.surface(bg)),
                    Span::styled(title, th.bold_on(bg)),
                ]),
                Line::from(""),
            ];
            if let Some(evs) = app.events.get(child_sid) {
                for ev in evs {
                    match &ev.kind {
                        wisp_proto::EventKind::PromptAccepted { text, .. } => {
                            lines.push(Line::from(Span::styled("  › Prompt", th.accent_bold_on(bg))));
                            for l in wrap_plain(text, wrap_w) {
                                lines.push(Line::from(Span::styled(
                                    format!("  {l}"),
                                    th.secondary_on(bg),
                                )));
                            }
                            lines.push(Line::from(""));
                        }
                        wisp_proto::EventKind::MessageDelta {
                            channel: wisp_proto::DeltaChannel::Assistant,
                            text,
                            ..
                        } => {
                            for l in wrap_plain(text, wrap_w) {
                                lines.push(Line::from(Span::styled(format!("  {l}"), th.text_on(bg))));
                            }
                        }
                        wisp_proto::EventKind::Error { message } => {
                            lines.push(Line::from(Span::styled(
                                format!("  Error: {message}"),
                                Style::default().fg(th.danger).bg(bg),
                            )));
                        }
                        _ => {}
                    }
                }
            } else if let Some(sum) = child.and_then(|c| c.last_summary.as_deref()) {
                for l in wrap_plain(sum, wrap_w) {
                    lines.push(Line::from(Span::styled(format!("  {l}"), th.text_on(bg))));
                }
            }
            f.render_widget(Paragraph::new(lines).style(th.surface(bg)), split[1]);
        }
    }
}

fn draw_diff_view(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.diff_pane = area;
    if app.main_view == MainView::Diff {
        app.regions.timeline = area;
    }
    let th = app.theme();
    let bg = th.canvas;
    f.render_widget(Block::default().style(th.surface(bg)), area);

    if area.height < 4 || area.width < 20 {
        return;
    }

    let scope_lbl = app.diff_scope.label();
    let wrap_lbl = if app.diff_wrap { "on" } else { "off" };

    // Borderless tonal diff toolbar
    let toolbar_split = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(3)])
        .split(area);

    let bar_bg = th.sidebar;
    let bar = Line::from(vec![
        Span::styled("  Diff  ", th.bold_on(bar_bg)),
        Span::styled(format!(" {scope_lbl} "), th.pill_accent()),
        Span::styled(
            format!("  [s] scope · [c] comment · [r] viewed · [w] wrap:{wrap_lbl} · [C] commit"),
            th.muted_on(bar_bg),
        ),
    ]);
    f.render_widget(
        Paragraph::new(bar).style(th.surface(bar_bg)),
        toolbar_split[0],
    );

    let inner = toolbar_split[1];
    let Some(diff) = app.diffs.get(&session.session_id).cloned() else {
        f.render_widget(
            Paragraph::new(format!("\n  {} Loading git status…", theme::spinner(app.tick)))
                .style(th.muted_on(bg)),
            inner,
        );
        return;
    };

    if !diff.is_git {
        f.render_widget(
            Paragraph::new("\n  This session's workspace is not a git repository.")
                .style(th.muted_on(bg)),
            inner,
        );
        return;
    }

    if diff.files.is_empty() {
        let br = diff.branch.as_deref().unwrap_or("detached");
        let hint = if app.diff_scope == crate::state::DiffScope::Working {
            format!("\n  Working tree clean on `{br}`. Press [s] to inspect full Branch diff.")
        } else {
            format!(
                "\n  No branch changes on `{br}`{}. Press [s] for Uncommitted.",
                diff.base_ref
                    .as_deref()
                    .map(|b| format!(" vs `{b}`"))
                    .unwrap_or_default()
            )
        };
        f.render_widget(Paragraph::new(hint).style(th.muted_on(bg)), inner);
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

    let file_rows = visible_files as u16 + 2; // branch row + files + hairline
    let panes = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(file_rows), Constraint::Min(3)])
        .split(inner);

    // Scrollable file list on subtle card surface
    let fbg = th.card;
    f.render_widget(Block::default().style(th.surface(fbg)), panes[0]);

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
        Span::styled(
            format!("  ⎇ {br}{base_note}"),
            Style::default().fg(th.violet).bg(fbg),
        ),
        Span::styled(format!(" · {total_files} file(s)"), th.muted_on(fbg)),
        Span::styled(scroll_note, th.muted_on(fbg)),
    ]));

    let pw = panes[0].width as usize;
    for (vis_i, idx) in
        (app.diff_file_scroll..(app.diff_file_scroll + visible_files).min(total_files)).enumerate()
    {
        let file = &diff.files[idx];
        let sel = idx == sel_idx;
        let rbg = if sel { th.selected } else { fbg };
        let st_color = match file.status.as_str() {
            "added" | "untracked" => th.ok,
            "deleted" => th.danger,
            _ => th.warn,
        };
        let row_y = panes[0].y + 1 + vis_i as u16;
        app.regions
            .diff_file_rows
            .push((Rect::new(panes[0].x, row_y, panes[0].width, 1), idx));

        let rev_key = format!("{}::{}", session.session_id, file.path);
        let is_rev = app.diff_reviewed_files.contains(&rev_key);
        let rev_tag = if is_rev { "✓ " } else { "  " };
        let stat_str = format!("  +{} -{}", file.insertions, file.deletions);
        let max_path_w = pw.saturating_sub(17 + stat_str.chars().count()).max(10);
        let path_trunc = theme::truncate_chars(&file.path, max_path_w);
        let used = 15 + path_trunc.chars().count() + stat_str.chars().count();
        let pad = pw.saturating_sub(used);

        flines.push(Line::from(vec![
            if sel {
                Span::styled("▎ ", Style::default().fg(th.accent).bg(rbg))
            } else {
                Span::styled("  ", Style::default().bg(rbg))
            },
            Span::styled(
                rev_tag,
                Style::default().fg(th.ok).bg(rbg),
            ),
            Span::styled(
                format!("{:<9} ", file.status),
                Style::default().fg(st_color).bg(rbg),
            ),
            Span::styled(
                path_trunc,
                if sel {
                    th.selected_text(true)
                } else {
                    th.text_on(rbg)
                },
            ),
            Span::styled(" ".repeat(pad), Style::default().bg(rbg)),
            Span::styled(
                format!(" +{}", file.insertions),
                Style::default().fg(th.ok).bg(rbg),
            ),
            Span::styled(
                format!(" -{} ", file.deletions),
                Style::default().fg(th.danger).bg(rbg),
            ),
        ]));
    }
    flines.push(Line::from(Span::styled(
        "─".repeat(pw),
        th.hairline_on(bg),
    )));
    f.render_widget(Paragraph::new(flines).style(th.surface(fbg)), panes[0]);

    // Adaptive diff gutter: 6-col compact gutter when pane width < 76 cols, 2-col full gutter on wide!
    let selected_path = diff.files.get(sel_idx).map(|f| f.path.as_str());
    let mut dlines: Vec<Line<'static>> = Vec::new();
    let mut dmeta: Vec<(u32, String)> = Vec::new();
    let mut hunk_offsets: Vec<u16> = Vec::new();
    let diff_w = panes[1].width.saturating_sub(1) as usize;
    let compact_gutter = diff_w < 76;
    let gutter_cols = if compact_gutter { 8usize } else { 15usize };
    let code_w = diff_w.saturating_sub(gutter_cols).max(12);

    let pad_diff_line = |gutter: String,
                         sign: &str,
                         body: &str,
                         fg: ratatui::style::Color,
                         row_bg: ratatui::style::Color|
     -> Line<'static> {
        let used = gutter.chars().count() + sign.chars().count() + body.chars().count();
        let pad = diff_w.saturating_sub(used);
        Line::from(vec![
            Span::styled(gutter, th.muted_on(row_bg)),
            Span::styled(
                sign.to_string(),
                Style::default()
                    .fg(fg)
                    .bg(row_bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(body.to_string(), Style::default().fg(fg).bg(row_bg)),
            Span::styled(" ".repeat(pad), Style::default().bg(row_bg)),
        ])
    };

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
            let txt = format!("  {raw}");
            let pad = diff_w.saturating_sub(txt.chars().count());
            dlines.push(Line::from(vec![
                Span::styled(txt, th.accent_on(th.chip_bg)),
                Span::styled(" ".repeat(pad), Style::default().bg(th.chip_bg)),
            ]));
            dmeta.push((new_ln.max(1), raw.to_string()));
            continue;
        }

        let (line_num_meta, gutter, sign, body, fg, row_bg) = if let Some(rest) = raw.strip_prefix('+') {
            let ln = new_ln;
            let g = if compact_gutter {
                format!("{:>4} │", ln)
            } else {
                format!("     {:>4} │ ", ln)
            };
            new_ln = new_ln.saturating_add(1);
            (ln, g, "+", rest, th.ok, th.diff_add_bg)
        } else if let Some(rest) = raw.strip_prefix('-') {
            let ln = old_ln;
            let g = if compact_gutter {
                format!("{:>4} │", ln)
            } else {
                format!(" {:>4}     │ ", ln)
            };
            old_ln = old_ln.saturating_add(1);
            (ln, g, "−", rest, th.danger, th.diff_del_bg)
        } else if let Some(rest) = raw.strip_prefix(' ') {
            let ln = new_ln;
            let g = if compact_gutter {
                format!("{:>4} │", ln)
            } else {
                format!(" {:>4} {:>4} │ ", old_ln, new_ln)
            };
            old_ln = old_ln.saturating_add(1);
            new_ln = new_ln.saturating_add(1);
            (ln, g, " ", rest, th.ink, bg)
        } else {
            let g = if compact_gutter {
                "     │".to_string()
            } else {
                "          │ ".to_string()
            };
            (new_ln.max(1), g, " ", raw, th.muted, bg)
        };

        let cont_gutter = if compact_gutter {
            "     │".to_string()
        } else {
            "          │ ".to_string()
        };

        if app.diff_wrap {
            let wrapped = wrap_plain(body, code_w);
            for (wi, seg) in wrapped.into_iter().enumerate() {
                let g_str = if wi == 0 {
                    gutter.clone()
                } else {
                    cont_gutter.clone()
                };
                let s_str = if wi == 0 { sign } else { " " };
                dlines.push(pad_diff_line(g_str, s_str, &seg, fg, row_bg));
                dmeta.push((line_num_meta.max(1), body.to_string()));
            }
        } else {
            dlines.push(pad_diff_line(gutter, sign, body, fg, row_bg));
            dmeta.push((line_num_meta.max(1), body.to_string()));
        }
    }

    if dlines.is_empty() {
        dlines.push(Line::from(Span::styled(
            "  (no unified diff preview — binary or empty file)",
            th.muted_on(bg),
        )));
    }

    app.diff_hunk_lines = hunk_offsets;
    let view_h = panes[1].height as usize;
    let max_scroll = dlines.len().saturating_sub(view_h) as u16;
    app.diff_last_max_scroll = max_scroll;
    if app.main_view == MainView::Diff {
        app.last_max_scroll = max_scroll;
    }
    app.diff_scroll = app.diff_scroll.min(max_scroll);
    if let Some((ln, snip)) = dmeta.get(app.diff_scroll as usize) {
        app.diff_cursor_line = *ln;
        app.diff_cursor_snippet = snip.chars().take(80).collect();
    }

    let content_rect = Rect::new(
        panes[1].x,
        panes[1].y,
        panes[1].width.saturating_sub(1),
        panes[1].height,
    );
    f.render_widget(
        Paragraph::new(dlines)
            .style(th.surface(bg))
            .scroll((app.diff_scroll, 0)),
        content_rect,
    );

    if max_scroll > 0 {
        let mut sb_state = ScrollbarState::new(max_scroll as usize + 1)
            .position(app.diff_scroll as usize);
        let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .thumb_symbol("│")
            .track_symbol(Some(" "))
            .thumb_style(Style::default().fg(th.muted).bg(bg))
            .track_style(Style::default().bg(bg));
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
    let th = app.theme();
    if area.height < 3 || area.width < 24 {
        return;
    }

    // Borderless warm amber card aligned with timeline `▎` rails + 1-row bottom canvas gap
    let card_h = area.height.saturating_sub(1).max(3);
    let card = Rect::new(
        area.x + 2,
        area.y,
        area.width.saturating_sub(4),
        card_h,
    );
    let bg = th.approval_bg;
    f.render_widget(Block::default().style(th.surface(bg)), card);

    let w = card.width as usize;
    let rail = Span::styled("▎ ", Style::default().fg(th.warn).bg(bg));

    let kind_label = match apr.prompt_kind.as_ref() {
        Some(wisp_proto::InteractivePromptKind::Questions { .. }) => "QUESTIONS",
        Some(wisp_proto::InteractivePromptKind::PlanReview { .. }) => "PLAN REVIEW",
        Some(wisp_proto::InteractivePromptKind::Form { .. }) => "INPUT FORM",
        _ => "APPROVAL",
    };
    let badge = if total_count > 1 {
        format!("{kind_label} 1/{total_count}")
    } else {
        kind_label.to_string()
    };

    let sum_budget = w.saturating_sub(badge.len() + apr.tool.len() + 10).max(8);
    let line1 = Line::from(vec![
        rail.clone(),
        Span::styled(
            badge,
            Style::default()
                .fg(th.warn)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" · ", th.muted_on(bg)),
        Span::styled(apr.tool.clone(), th.bold_on(bg)),
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(
            theme::truncate_chars(&apr.summary, sum_budget),
            th.secondary_on(bg),
        ),
    ]);

    let raw_cmd = match apr.prompt_kind.as_ref() {
        Some(wisp_proto::InteractivePromptKind::Questions { questions }) => questions
            .first()
            .map(|q| {
                let opts = q
                    .options
                    .iter()
                    .map(|o| o.label.as_str())
                    .collect::<Vec<_>>()
                    .join(" / ");
                if opts.is_empty() {
                    q.prompt.clone()
                } else {
                    format!("{}  [{}]", q.prompt, opts)
                }
            })
            .unwrap_or_else(|| apr.summary.clone()),
        Some(wisp_proto::InteractivePromptKind::PlanReview { plan_markdown, .. }) => plan_markdown
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Review proposed implementation plan")
            .to_string(),
        Some(wisp_proto::InteractivePromptKind::Form { title, .. }) => title
            .clone()
            .unwrap_or_else(|| "Structured input form requested — [I] inspect".into()),
        _ => apr
            .args
            .get("command")
            .and_then(Value::as_str)
            .map(|c| format!("$ {c}"))
            .or_else(|| apr.args.get("message").and_then(Value::as_str).map(String::from))
            .unwrap_or_else(|| crate::timeline::summarize_tool_input(&apr.tool, &apr.args)),
    };
    let extra_lines = raw_cmd.lines().count().saturating_sub(1);
    let first_line = raw_cmd.lines().next().unwrap_or("");
    let preview_str = if extra_lines > 0 {
        format!("{first_line}  (+{extra_lines}L · [I] inspect)")
    } else {
        first_line.to_string()
    };

    let cmd_w = w.saturating_sub(6).max(10);
    let cmd_trunc = theme::truncate_chars(&preview_str, cmd_w);
    let cmd_pad = cmd_w.saturating_sub(cmd_trunc.chars().count());
    let line2 = Line::from(vec![
        rail.clone(),
        Span::styled(" ", Style::default().bg(th.code_bg)),
        Span::styled(cmd_trunc, th.text_on(th.code_bg)),
        Span::styled(" ".repeat(cmd_pad + 1), Style::default().bg(th.code_bg)),
    ]);

    let btn_y = card.y + card.height.saturating_sub(1);
    let b1 = " [a] Allow Once ";
    let b2 = " [s] Allow Session ";
    let b3 = " [d] Deny ";
    let b4 = " [I] Inspect ";

    let mut line3_spans = vec![
        rail.clone(),
        Span::styled(b1, th.btn_primary_ok()),
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(b2, th.btn_secondary_accent()),
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(b3, th.btn_secondary_danger()),
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(b4, th.btn_neutral()),
    ];
    if w >= 72 {
        line3_spans.push(Span::styled("  [D] Note", th.muted_on(bg)));
    }
    let line3 = Line::from(line3_spans);

    // Exact mouse click regions for each approval button
    let x1 = card.x + 2;
    let x2 = x1 + b1.len() as u16 + 2;
    let x3 = x2 + b2.len() as u16 + 2;
    let x4 = x3 + b3.len() as u16 + 2;
    app.regions.approve_once_btn = Rect::new(x1, btn_y, b1.len() as u16, 1);
    app.regions.approve_session_btn = Rect::new(x2, btn_y, b2.len() as u16, 1);
    app.regions.approve_deny_btn = Rect::new(x3, btn_y, b3.len() as u16, 1);
    if x4 < card.right() {
        app.regions.approve_inspect_btn = Rect::new(
            x4,
            btn_y,
            (b4.len() as u16).min(card.right().saturating_sub(x4)),
            1,
        );
    }

    let mut rows = vec![line1];
    if card.height >= 4 {
        rows.push(line2);
        rows.push(Line::from(rail));
    } else if card.height == 3 {
        rows.push(line2);
    }
    rows.push(line3);
    f.render_widget(Paragraph::new(rows).style(th.surface(bg)), card);
}

fn draw_composer(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.composer = area;
    let th = app.theme();
    if area.height < 2 || area.width < 12 {
        return;
    }

    let editing = app.input_mode == InputMode::Insert;
    let is_running = session.state == SessionState::Running;
    let bg = th.card;

    let queued = app.queued_prompts.get(&session.session_id);
    let has_strip = queued.map(|v| !v.is_empty()).unwrap_or(false) || !app.composer_comments.is_empty();
    let card = if has_strip && area.height >= 4 {
        let strip_rect = Rect::new(area.x + 2, area.y, area.width.saturating_sub(4), 1);
        let mut strip_spans: Vec<Span<'static>> = Vec::new();
        if let Some(q) = queued {
            if let Some(first) = q.first() {
                strip_spans.push(Span::styled(" Queued ", th.pill_accent()));
                strip_spans.push(Span::styled(
                    format!(" {} ", theme::truncate_chars(first, 36)),
                    th.muted_on(th.canvas),
                ));
                if q.len() > 1 {
                    strip_spans.push(Span::styled(
                        format!("(+{}) ", q.len() - 1),
                        th.muted_on(th.canvas),
                    ));
                }
            }
        }
        for c in app.composer_comments.iter().take(2) {
            let short = c.file.rsplit('/').next().unwrap_or(&c.file);
            strip_spans.push(Span::styled(
                format!(" {short}:{} ", c.line),
                th.chip(th.accent),
            ));
            strip_spans.push(Span::styled(" ", th.surface(th.canvas)));
        }
        f.render_widget(
            Paragraph::new(Line::from(strip_spans)).style(th.surface(th.canvas)),
            strip_rect,
        );
        Rect::new(
            area.x + 2,
            area.y + 1,
            area.width.saturating_sub(4),
            area.height.saturating_sub(1),
        )
    } else {
        Rect::new(
            area.x + 2,
            area.y,
            area.width.saturating_sub(4),
            area.height,
        )
    };
    f.render_widget(Block::default().style(th.surface(bg)), card);

    let rail_col = if editing && is_running && app.prompt_mode == PromptMode::Steer {
        th.warn
    } else if editing {
        th.ok
    } else {
        th.accent
    };
    let rail = Span::styled("▎ ", Style::default().fg(rail_col).bg(bg));

    let text_rows_h = card.height.saturating_sub(1) as usize;
    let text_w = card.width.saturating_sub(6).max(8) as usize;

    let mut lines: Vec<Line> = Vec::with_capacity(card.height as usize);
    let mut cursor_pos: Option<(u16, u16)> = None;

    if app.composer.is_empty() {
        let placeholder = format!(
            "Ask {}, /command, or @file / @session…",
            session.driver
        );
        lines.push(Line::from(vec![
            rail.clone(),
            Span::styled(
                "› ",
                Style::default()
                    .fg(rail_col)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                theme::truncate_chars(&placeholder, text_w),
                th.muted_on(bg),
            ),
        ]));
        for _ in 1..text_rows_h {
            lines.push(Line::from(rail.clone()));
        }
        if editing {
            cursor_pos = Some((card.x + 4, card.y));
        }
    } else {
        let vlines = app.composer.visual_lines(text_w);
        let (cur_row, cur_col) = app.composer.visual_cursor_pos(text_w);
        let start_row = cur_row.saturating_sub(text_rows_h.saturating_sub(1));

        for (vis_i, (i, l)) in vlines
            .iter()
            .enumerate()
            .skip(start_row)
            .take(text_rows_h)
            .enumerate()
        {
            let pfx = if i == 0 { "› " } else { "  " };
            lines.push(Line::from(vec![
                rail.clone(),
                Span::styled(
                    pfx,
                    Style::default()
                        .fg(rail_col)
                        .bg(bg)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    l.clone(),
                    if editing {
                        th.text_on(bg)
                    } else {
                        th.muted_on(bg)
                    },
                ),
            ]));
            let _ = vis_i;
        }
        while lines.len() < text_rows_h {
            lines.push(Line::from(rail.clone()));
        }
        if editing {
            let cx = card.x + 4 + (cur_col as u16).min(card.width.saturating_sub(5));
            let cy = card.y
                + (cur_row.saturating_sub(start_row) as u16)
                    .min(text_rows_h.saturating_sub(1) as u16);
            cursor_pos = Some((cx, cy));
        }
    }

    // Integrated bottom bar inside the composer card
    let desc = app.driver_desc_for(&session.owner_node, &session.driver);
    let model_lbl = theme::format_model_label(desc.as_ref(), session.model.as_deref());
    let effort_lbl = theme::format_effort(session.effort.as_deref());
    let mode_lbl = theme::format_permission_mode(session.permission_mode.as_deref());

    let (left_tag, left_style, right_hint) = if editing && is_running && app.prompt_mode == PromptMode::Steer {
        (
            "STEER · Tab follow-up".to_string(),
            Style::default()
                .fg(th.warn)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
            "Enter steer · ^J newline · Esc normal ",
        )
    } else if editing && is_running {
        (
            "FOLLOW-UP · Tab steer".to_string(),
            th.accent_bold_on(bg),
            "Enter queue · ^J newline · Esc normal ",
        )
    } else if editing {
        (
            format!("{model_lbl} · {effort_lbl} · {mode_lbl}"),
            th.secondary_on(bg),
            "Enter send · ^J newline · / cmd · @ ref ",
        )
    } else {
        (
            format!("{model_lbl} · {effort_lbl} · {mode_lbl}"),
            th.muted_on(bg),
            "[i] type · Shift+Tab mode · /help ",
        )
    };

    let w = card.width as usize;
    let right_len = right_hint.chars().count();
    let left_budget = w.saturating_sub(right_len + 4).max(8);
    let left_trunc = theme::truncate_chars(&left_tag, left_budget);
    let pad = w.saturating_sub(2 + left_trunc.chars().count() + right_len);

    let mut footer_spans = vec![rail, Span::styled(left_trunc, left_style)];
    if pad >= 1 {
        footer_spans.push(Span::styled(" ".repeat(pad), Style::default().bg(bg)));
        footer_spans.push(Span::styled(right_hint, th.muted_on(bg)));
    }
    lines.push(Line::from(footer_spans));

    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), card);

    if let Some((cx, cy)) = cursor_pos {
        f.set_cursor_position((cx, cy));
    }
}

fn draw_completion_popover(f: &mut Frame, app: &App, composer_rect: Rect, bounds: Rect) {
    let th = app.theme();
    let bg = th.card;
    let items = &app.completion.items;
    if items.is_empty() || composer_rect.y <= bounds.y + 3 {
        return;
    }
    let visible = items.len().min(8);
    let pop_h = (visible as u16 + 2).min(composer_rect.y.saturating_sub(bounds.y));
    let pop_w = composer_rect
        .width
        .saturating_sub(4)
        .min(72)
        .max(28.min(composer_rect.width));
    let pop_y = composer_rect.y.saturating_sub(pop_h);
    let pop_rect = Rect::new(composer_rect.x + 2, pop_y, pop_w, pop_h);

    f.render_widget(Clear, pop_rect);
    let header_label = match items.first().map(|i| &i.kind) {
        Some(CompletionKind::Slash) => " Commands · Tab/↵ accept · Esc close ",
        Some(CompletionKind::File) => " Workspace Files · Tab/↵ insert · Esc close ",
        _ => " Sessions & Files · Tab/↵ accept · Esc close ",
    };
    let block = Block::default()
        .style(th.surface(bg))
        .title(Span::styled(header_label, th.accent_bold_on(bg)))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(th.modal_border(None));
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
            let rbg = if is_sel { th.selected } else { bg };
            let tag = match item.kind {
                CompletionKind::Slash => "cmd ",
                CompletionKind::Session => "ses ",
                CompletionKind::File => "file",
            };
            let max_lbl = (w / 2).max(12);
            let max_det = w.saturating_sub(max_lbl + 10).max(6);
            let lbl = theme::truncate_chars(&item.label, max_lbl);
            let det = theme::truncate_chars(&item.detail, max_det);
            let tag_s = format!(" {tag} ");
            let used = 2 + lbl.chars().count() + 2 + det.chars().count() + tag_s.chars().count();
            let pad = w.saturating_sub(used);

            Line::from(vec![
                if is_sel {
                    Span::styled("▎ ", Style::default().fg(th.accent).bg(rbg))
                } else {
                    Span::styled("  ", Style::default().bg(rbg))
                },
                Span::styled(
                    lbl,
                    if is_sel {
                        th.selected_text(true)
                    } else {
                        th.bold_on(rbg)
                    },
                ),
                Span::styled("  ", Style::default().bg(rbg)),
                Span::styled(det, th.muted_on(rbg)),
                Span::styled(" ".repeat(pad), Style::default().bg(rbg)),
                Span::styled(tag_s, th.muted_on(rbg)),
            ])
        })
        .collect();

    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), inner);
}

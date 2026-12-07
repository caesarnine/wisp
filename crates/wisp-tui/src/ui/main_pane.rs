use crate::state::{App, Focus, InputMode, MainView};
use crate::theme;
use crate::timeline::build_wrapped_timeline;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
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

    // Auto-grow composer 1..=5 visual lines (+ 2 border rows)
    let composer_inner_w = area.width.saturating_sub(6).max(12) as usize;
    let comp_visual_rows = app.composer.visual_lines(composer_inner_w).len().clamp(1, 5) as u16;
    let composer_h = comp_visual_rows + 2;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),          // 2-row context header + bottom rule
            Constraint::Min(5),             // timeline or diff view
            Constraint::Length(approval_h), // approval dock when pending
            Constraint::Length(composer_h), // auto-growing composer
        ])
        .split(area);

    draw_session_header(f, app, &session, chunks[0]);

    match app.main_view {
        MainView::Chat => draw_timeline(f, app, &session, chunks[1]),
        MainView::Diff => draw_diff_view(f, app, &session, chunks[1]),
    }

    if let Some(first) = approvals.first() {
        draw_approval_banner(f, app, first, approvals.len(), chunks[2]);
    }

    draw_composer(f, app, &session, chunks[3]);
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
        app.regions.header_diff_pill =
            Rect::new(diff_x, area.y + 1, area.right().saturating_sub(diff_x), 1);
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

fn draw_diff_view(f: &mut Frame, app: &mut App, session: &SessionSummary, area: Rect) {
    app.regions.timeline = area;
    let block = Block::default()
        .title(Span::styled(
            " Git Changes · [C] commit  [P] pull local  [u] revert  [r] refresh  [v] chat ",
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

    let Some(diff) = app.diffs.get(&session.session_id) else {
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
        f.render_widget(
            Paragraph::new(format!("  Working tree clean on branch `{br}`.")).style(theme::dim()),
            inner,
        );
        return;
    }

    let file_rows = (diff.files.len() as u16).clamp(1, 6) + 1;
    let panes = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(file_rows), Constraint::Min(3)])
        .split(inner);

    // File list
    let mut flines = Vec::new();
    let br = diff.branch.as_deref().unwrap_or("detached");
    flines.push(Line::from(vec![
        Span::styled(format!("  branch {br}"), Style::default().fg(Color::Magenta)),
        Span::styled(format!(" · {} changed file(s)", diff.files.len()), theme::dim()),
    ]));
    for (idx, file) in diff.files.iter().enumerate() {
        let sel = idx == app.diff_selected_file.min(diff.files.len().saturating_sub(1));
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
        flines.push(Line::from(vec![
            Span::raw(if sel { " ▸ " } else { "   " }),
            Span::styled(format!("{:<9} ", file.status), Style::default().fg(st_color)),
            Span::styled(file.path.clone(), row_style),
            Span::styled(format!("  +{}", file.insertions), Style::default().fg(Color::Green)),
            Span::styled(format!(" -{}", file.deletions), Style::default().fg(Color::Red)),
        ]));
    }
    f.render_widget(Paragraph::new(flines), panes[0]);

    // Diff body filtered to selected file if present, else full diff
    let selected_path = diff
        .files
        .get(app.diff_selected_file.min(diff.files.len().saturating_sub(1)))
        .map(|f| f.path.as_str());
    let mut dlines: Vec<Line<'static>> = Vec::new();
    dlines.push(Line::from(Span::styled(
        "─".repeat(panes[1].width as usize),
        theme::dim(),
    )));

    let mut include_section = selected_path.is_none();
    let mut matched_any = false;
    for raw in diff.diff.lines() {
        if raw.starts_with("diff --git ") {
            include_section = selected_path
                .map(|p| raw.contains(p))
                .unwrap_or(true);
            if include_section {
                matched_any = true;
            }
        }
        if !include_section && matched_any {
            continue;
        }
        if include_section {
            let style = if raw.starts_with('+') && !raw.starts_with("+++") {
                Style::default().fg(Color::Green)
            } else if raw.starts_with('-') && !raw.starts_with("---") {
                Style::default().fg(Color::Red)
            } else if raw.starts_with("@@") {
                Style::default().fg(Color::Cyan)
            } else if raw.starts_with("diff --git") {
                theme::bold()
            } else {
                theme::dim()
            };
            dlines.push(Line::from(Span::styled(format!(" {raw}"), style)));
        }
    }
    if dlines.len() == 1 {
        dlines.push(Line::from(Span::styled(
            " (no unified diff preview — untracked or binary file)",
            theme::dim(),
        )));
    }

    let max_scroll = dlines.len().saturating_sub(panes[1].height as usize) as u16;
    app.last_max_scroll = max_scroll;
    app.diff_scroll = app.diff_scroll.min(max_scroll);
    f.render_widget(Paragraph::new(dlines).scroll((app.diff_scroll, 0)), panes[1]);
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

    let cmd_preview = apr
        .args
        .get("command")
        .and_then(Value::as_str)
        .map(|c| format!("$ {c}"))
        .or_else(|| apr.args.get("message").and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| crate::timeline::summarize_tool_input(&apr.tool, &apr.args));

    let line2 = Line::from(Span::styled(
        format!(" {}", theme::truncate_chars(&cmd_preview, w.saturating_sub(2))),
        theme::dim(),
    ));

    let btn_y = inner.y + inner.height.saturating_sub(1);
    let b1 = " [a] Allow Once ";
    let b2 = " [s] Allow Session ";
    let b3 = " [d] Deny ";

    let line3 = Line::from(vec![
        Span::raw(" "),
        Span::styled(b1, theme::pill_ok()),
        Span::raw("  "),
        Span::styled(b2, theme::pill_brand()),
        Span::raw("  "),
        Span::styled(b3, theme::pill_danger()),
    ]);

    let x1 = inner.x + 1;
    let x2 = x1 + b1.len() as u16 + 2;
    let x3 = x2 + b2.len() as u16 + 2;
    app.regions.approve_once_btn = Rect::new(x1, btn_y, b1.len() as u16, 1);
    app.regions.approve_session_btn = Rect::new(x2, btn_y, b2.len() as u16, 1);
    app.regions.approve_deny_btn = Rect::new(x3, btn_y, b3.len() as u16, 1);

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

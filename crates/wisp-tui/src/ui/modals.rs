use crate::state::{
    App, ConfigModal, ConfigSection, FleetModal, ForkModal, InspectTarget, Modal, MoveModal,
    NewSessionField, NewSessionModal, QuickSwitcherModal,
};
use crate::theme::{self, Theme};
use crate::timeline::build_approval_inspect_lines;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
    Wrap,
};
use wisp_proto::PendingApproval;

pub fn centered_rect(w: u16, h: u16, area: Rect) -> Rect {
    let rw = w.min(area.width.saturating_sub(2)).max(24);
    let rh = h.min(area.height.saturating_sub(2)).max(6);
    Rect {
        x: area.x + area.width.saturating_sub(rw) / 2,
        y: area.y + area.height.saturating_sub(rh) / 2,
        width: rw,
        height: rh,
    }
}

fn modal_block<'a>(th: &Theme, title: String, accent: Option<Color>) -> Block<'a> {
    let fg = accent.unwrap_or(th.accent);
    Block::default()
        .style(th.surface(th.modal_bg))
        .title(Span::styled(
            title,
            Style::default()
                .fg(fg)
                .bg(th.modal_bg)
                .add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(th.modal_border(accent))
}

fn pad_modal_row(
    th: &Theme,
    selected: bool,
    width: usize,
    content: Vec<Span<'static>>,
) -> Line<'static> {
    let bg = if selected { th.selected } else { th.modal_bg };
    let mut spans = Vec::with_capacity(content.len() + 3);
    if selected {
        spans.push(Span::styled("▎ ", Style::default().fg(th.accent).bg(bg)));
    } else {
        spans.push(Span::styled("  ", Style::default().bg(bg)));
    }
    let mut used = 2usize;
    for sp in content {
        used += sp.content.chars().count();
        let st = if sp.style.bg.is_none() {
            sp.style.bg(bg)
        } else {
            sp.style
        };
        spans.push(Span::styled(sp.content, st));
    }
    if used < width {
        spans.push(Span::styled(" ".repeat(width - used), Style::default().bg(bg)));
    }
    Line::from(spans)
}

pub fn draw_modal(f: &mut Frame, app: &App, area: Rect) {
    let Some(ref modal) = app.modal else {
        return;
    };
    let th = app.theme();
    match modal {
        Modal::Help { scroll } => draw_help(f, &th, area, *scroll),
        Modal::Config(m) => draw_config(f, &th, area, m),
        Modal::NewSession(m) => draw_new_session(f, &th, area, m),
        Modal::Rename { input, .. } => draw_text_prompt(
            f,
            &th,
            area,
            " Rename Session ",
            "New session title:",
            input,
        ),
        Modal::Commit { input, .. } => draw_text_prompt(
            f,
            &th,
            area,
            " Commit Workspace Changes ",
            "Commit message:",
            input,
        ),
        Modal::DeleteConfirm { title, .. } => draw_confirm(
            f,
            &th,
            area,
            " Delete Session ",
            &format!("Delete \"{title}\" and its local event history?"),
            "[Enter/y] Delete   [Esc/n] Cancel",
            th.danger,
        ),
        Modal::RevertConfirm { path, .. } => draw_confirm(
            f,
            &th,
            area,
            " Revert Uncommitted Changes ",
            &format!(
                "Discard uncommitted changes in {}?",
                path.as_deref().unwrap_or("all files")
            ),
            "[Enter/y] Revert   [Esc/n] Cancel",
            th.warn,
        ),
        Modal::Fork(m) => draw_fork(f, &th, area, m),
        Modal::Move(m) => draw_move(f, &th, area, m),
        Modal::Fleet(m) => draw_fleet(f, app, &th, area, m),
        Modal::ApprovalInspect { approval, scroll } => {
            draw_approval_inspect(f, &th, area, approval, *scroll)
        }
        Modal::DenyReason { tool, input, .. } => draw_text_prompt(
            f,
            &th,
            area,
            &format!(" Deny {tool} With Reason "),
            "Tell the agent why you rejected this (optional):",
            input,
        ),
        Modal::QuickSwitcher(m) => draw_quick_switcher(f, app, &th, area, m),
        Modal::DiffComment {
            file, line, input, ..
        } => {
            let short = file.rsplit('/').next().unwrap_or(file);
            draw_text_prompt(
                f,
                &th,
                area,
                &format!(" Inline Diff Comment · {short}:{line} "),
                "Comment attached to next prompt:",
                input,
            )
        }
    }
}

fn draw_config(f: &mut Frame, th: &Theme, area: Rect, m: &ConfigModal) {
    let popup = centered_rect(72, 22, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        format!(
            " Session Config ({}) · Tab section · j/k pick · Enter apply ",
            m.driver_name
        ),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(2), Constraint::Min(6)])
        .split(inner);

    let bg = th.modal_bg;
    let tab = |sec: ConfigSection, label: &str| {
        if m.section == sec {
            Span::styled(format!(" {label} "), th.pill_accent())
        } else {
            Span::styled(format!(" {label} "), th.muted_on(bg))
        }
    };
    let tabs = vec![
        Line::from(vec![
            Span::styled(" ", Style::default().bg(bg)),
            tab(ConfigSection::Model, "1 Model"),
            Span::styled("  ", Style::default().bg(bg)),
            tab(ConfigSection::Effort, "2 Effort"),
            Span::styled("  ", Style::default().bg(bg)),
            tab(ConfigSection::Mode, "3 Review Mode"),
        ]),
        Line::from(Span::styled(
            "─".repeat(rows[0].width as usize),
            th.hairline_on(bg),
        )),
    ];
    f.render_widget(Paragraph::new(tabs).style(th.surface(bg)), rows[0]);

    let w = rows[1].width as usize;
    let mut lines: Vec<Line> = Vec::new();
    match m.section {
        ConfigSection::Model => {
            if m.custom_model_editing {
                let max_w = rows[1].width.saturating_sub(4) as usize;
                let (vis, cur_col) = m.custom_model_input.visible_slice_single_line(max_w);
                lines.push(Line::from(Span::styled(
                    " Enter custom model ID (e.g. claude-sonnet-4-6, gpt-5.4):",
                    th.muted_on(bg),
                )));
                lines.push(Line::from(""));
                lines.push(Line::from(vec![
                    Span::styled(" › ", th.accent_bold_on(th.code_bg)),
                    Span::styled(vis, th.text_on(th.code_bg)),
                ]));
                f.render_widget(Paragraph::new(lines).style(th.surface(bg)), rows[1]);
                let cx = rows[1].x + 3 + cur_col as u16;
                f.set_cursor_position((cx.min(rows[1].right().saturating_sub(1)), rows[1].y + 2));
                return;
            }
            for (idx, (_, label, desc)) in m.model_options.iter().enumerate() {
                let sel = idx == m.model_idx;
                let rbg = if sel { th.selected } else { bg };
                let mut sp = vec![Span::styled(
                    label.clone(),
                    if sel {
                        th.selected_text(true)
                    } else {
                        th.text_on(rbg)
                    },
                )];
                if let Some(d) = desc {
                    sp.push(Span::styled(format!("  {d}"), th.muted_on(rbg)));
                }
                lines.push(pad_modal_row(th, sel, w, sp));
            }
        }
        ConfigSection::Effort => {
            for (idx, (_, label)) in m.effort_options.iter().enumerate() {
                let sel = idx == m.effort_idx;
                let rbg = if sel { th.selected } else { bg };
                lines.push(pad_modal_row(
                    th,
                    sel,
                    w,
                    vec![Span::styled(
                        label.clone(),
                        if sel {
                            th.selected_text(true)
                        } else {
                            th.text_on(rbg)
                        },
                    )],
                ));
            }
        }
        ConfigSection::Mode => {
            if m.mode_options.len() <= 1 {
                lines.push(Line::from(Span::styled(
                    "  This agent does not expose configurable review modes.",
                    th.muted_on(bg),
                )));
            } else {
                for (idx, (id, label, desc)) in m.mode_options.iter().enumerate() {
                    let sel = idx == m.mode_idx;
                    let rbg = if sel { th.selected } else { bg };
                    let lbl_style = if sel {
                        th.selected_text(true)
                    } else if id.as_deref() == Some("bypass") {
                        Style::default()
                            .fg(th.danger)
                            .bg(rbg)
                            .add_modifier(Modifier::BOLD)
                    } else if id.as_deref() == Some("auto") {
                        th.accent_bold_on(rbg)
                    } else {
                        th.text_on(rbg)
                    };
                    lines.push(pad_modal_row(
                        th,
                        sel,
                        w,
                        vec![
                            Span::styled(format!("{label:<16}"), lbl_style),
                            Span::styled(format!(" {desc}"), th.muted_on(rbg)),
                        ],
                    ));
                }
            }
        }
    }
    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), rows[1]);
}

fn draw_new_session(f: &mut Frame, th: &Theme, area: Rect, m: &NewSessionModal) {
    let popup = centered_rect(68, 21, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        " New Session · ↑↓/Tab field · ←→/Space change · Enter start ".into(),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let w = inner.width as usize;
    let peer_label = m
        .peers
        .get(m.peer_idx)
        .map(|p| {
            let tag = if p.is_local {
                "local"
            } else if p.online {
                "online"
            } else {
                "offline"
            };
            format!("@{} ({tag})", p.label)
        })
        .unwrap_or_else(|| "@local".into());

    let drv_label = m
        .drivers
        .get(m.driver_idx)
        .map(|d| {
            let (sym, _, status) = th.health_indicator(d.health, bg);
            format!("{} ({sym} {status})", d.name)
        })
        .unwrap_or_else(|| "mock".into());

    let model_label = m
        .model_options
        .get(m.model_idx)
        .map(|(_, l)| l.clone())
        .unwrap_or_else(|| "Default".into());

    let mode_label = m
        .mode_options
        .get(m.mode_idx)
        .map(|(_, l)| l.clone())
        .unwrap_or_else(|| "Default".into());

    let wt_label = if m.isolate_worktree {
        "[x] Separate git worktree"
    } else {
        "[ ] Separate git worktree"
    };

    let rows_spec: Vec<(NewSessionField, &str, String, bool)> = vec![
        (NewSessionField::Node, "Machine", format!("‹ {peer_label} ›"), false),
        (NewSessionField::Driver, "Agent", format!("‹ {drv_label} ›"), false),
        (NewSessionField::Model, "Model", format!("‹ {model_label} ›"), false),
        (NewSessionField::Mode, "Review Mode", format!("‹ {mode_label} ›"), false),
        (NewSessionField::Workspace, "Folder", m.workspace.text.clone(), true),
        (NewSessionField::Worktree, "Isolation", wt_label.into(), false),
        (NewSessionField::Branch, "Branch", m.branch.text.clone(), true),
        (NewSessionField::Title, "Title", m.title.text.clone(), true),
        (NewSessionField::Prompt, "First Prompt", m.prompt.text.clone(), true),
    ];

    let mut lines = vec![Line::from("")];
    let mut cursor_pos: Option<(u16, u16)> = None;

    let text_max_w = inner.width.saturating_sub(18).max(8) as usize;
    for (i, (field, label, val, is_text)) in rows_spec.into_iter().enumerate() {
        let active = m.field == field;
        let rbg = if active { th.selected } else { bg };
        let row_y = inner.y + 1 + i as u16;
        let (display_val, cur_col) = if is_text && val.is_empty() {
            let ph = match field {
                NewSessionField::Branch => "(optional, auto-named if worktree enabled)",
                NewSessionField::Title => "(optional)",
                NewSessionField::Prompt => "(optional)",
                _ => ".",
            };
            (theme::truncate_chars(ph, text_max_w), 0usize)
        } else if is_text {
            let input_ref = match field {
                NewSessionField::Workspace => &m.workspace,
                NewSessionField::Branch => &m.branch,
                NewSessionField::Title => &m.title,
                NewSessionField::Prompt => &m.prompt,
                _ => &m.title,
            };
            input_ref.visible_slice_single_line(text_max_w)
        } else {
            (theme::truncate_chars(&val, text_max_w), 0usize)
        };
        let val_style = if is_text && val.is_empty() {
            th.muted_on(rbg)
        } else if active {
            th.selected_text(true)
        } else {
            th.text_on(rbg)
        };

        lines.push(pad_modal_row(
            th,
            active,
            w,
            vec![
                Span::styled(
                    format!("{label:<13}"),
                    if active {
                        th.accent_bold_on(rbg)
                    } else {
                        th.muted_on(rbg)
                    },
                ),
                Span::styled(" ", Style::default().bg(rbg)),
                Span::styled(display_val, val_style),
            ],
        ));

        if active && is_text && row_y < inner.bottom() {
            let cx = inner.x + 16 + cur_col as u16;
            cursor_pos = Some((cx.min(inner.right().saturating_sub(1)), row_y));
        }
    }

    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  Press [Enter] anytime to start session · [Esc] cancel",
        th.muted_on(bg),
    )));

    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), inner);
    if let Some((cx, cy)) = cursor_pos {
        f.set_cursor_position((cx, cy));
    }
}

fn draw_fork(f: &mut Frame, th: &Theme, area: Rect, m: &ForkModal) {
    let popup = centered_rect(64, 13, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        " Fork Session · ↑↓/Tab field · ←→ change · Enter fork ".into(),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let w = inner.width as usize;
    let drv = m
        .drivers
        .get(m.driver_idx)
        .map(|d| d.name.clone())
        .unwrap_or_else(|| "claude".into());
    let mdl = m
        .model_options
        .get(m.model_idx)
        .map(|(_, l)| l.clone())
        .unwrap_or_else(|| "Default".into());
    let mode = m
        .mode_options
        .get(m.mode_idx)
        .map(|(_, l)| l.clone())
        .unwrap_or_else(|| "Default".into());

    let text_max_w = inner.width.saturating_sub(18).max(8) as usize;
    let (title_vis, title_cur) = m.title.visible_slice_single_line(text_max_w);
    let items = [
        (0, "Agent", format!("‹ {drv} ›"), false),
        (1, "Model", format!("‹ {mdl} ›"), false),
        (2, "Review Mode", format!("‹ {mode} ›"), false),
        (3, "Title", title_vis, true),
    ];

    let mut lines = vec![Line::from("")];
    for (idx, lbl, val, _is_text) in items {
        let active = m.field == idx;
        let rbg = if active { th.selected } else { bg };
        lines.push(pad_modal_row(
            th,
            active,
            w,
            vec![
                Span::styled(
                    format!("{lbl:<13}"),
                    if active {
                        th.accent_bold_on(rbg)
                    } else {
                        th.muted_on(rbg)
                    },
                ),
                Span::styled(" ", Style::default().bg(rbg)),
                Span::styled(
                    val,
                    if active {
                        th.selected_text(true)
                    } else {
                        th.text_on(rbg)
                    },
                ),
            ],
        ));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  [Enter] create fork · [Esc] cancel",
        th.muted_on(bg),
    )));
    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), inner);
    if m.field == 3 {
        let cx = inner.x + 16 + title_cur as u16;
        f.set_cursor_position((cx.min(inner.right().saturating_sub(1)), inner.y + 4));
    }
}

fn draw_move(f: &mut Frame, th: &Theme, area: Rect, m: &MoveModal) {
    let popup = centered_rect(58, (m.peers.len() as u16 + 7).clamp(8, 18), area);
    f.render_widget(Clear, popup);

    let title = if m.is_drain {
        " Drain All Local Sessions To… "
    } else {
        " Move Session To… "
    };
    let block = modal_block(th, title.into(), None);
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let w = inner.width as usize;
    let mut lines = vec![Line::from("")];
    if m.peers.is_empty() {
        lines.push(Line::from(Span::styled(
            "  No remote machines paired yet. Run `wisp add-node user@host`.",
            th.muted_on(bg),
        )));
    } else {
        for (idx, p) in m.peers.iter().enumerate() {
            let sel = idx == m.selected;
            let rbg = if sel { th.selected } else { bg };
            let status = if p.online { "online" } else { "offline" };
            let dot_style = if p.online {
                Style::default().fg(th.ok).bg(rbg)
            } else {
                th.muted_on(rbg)
            };
            let agents: Vec<&str> = p
                .drivers
                .iter()
                .filter(|d| d.available && d.name != "mock")
                .map(|d| d.name.as_str())
                .collect();
            lines.push(pad_modal_row(
                th,
                sel,
                w,
                vec![
                    Span::styled("● ", dot_style),
                    Span::styled(
                        format!("@{} ({status})", p.label),
                        if sel {
                            th.selected_text(true)
                        } else {
                            th.text_on(rbg)
                        },
                    ),
                    Span::styled(format!("  {}", agents.join(", ")), th.muted_on(rbg)),
                ],
            ));
        }
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  [j/k] select · [Enter] confirm · [Esc] cancel",
        th.muted_on(bg),
    )));
    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), inner);
}

fn draw_fleet(f: &mut Frame, app: &App, th: &Theme, area: Rect, m: &FleetModal) {
    let popup = centered_rect(78, 26, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        " Machines, Agents & Tunnels · r refresh · u check updates · Esc close ".into(),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let w = inner.width as usize;
    let mut lines: Vec<Line> = Vec::new();
    for (idx, p) in app.peers.iter().enumerate() {
        let sel = idx == m.selected_node;
        let rbg = if sel { th.selected } else { bg };
        let tag = if p.is_local {
            "local"
        } else if p.online {
            "online"
        } else {
            "offline"
        };
        let dot_style = if p.is_local || p.online {
            Style::default().fg(th.ok).bg(rbg)
        } else {
            th.muted_on(rbg)
        };
        lines.push(pad_modal_row(
            th,
            sel,
            w,
            vec![
                Span::styled("● ", dot_style),
                Span::styled(
                    format!("@{} ({tag})", p.label),
                    if sel {
                        th.selected_text(true)
                    } else {
                        th.bold_on(rbg)
                    },
                ),
                Span::styled(
                    format!("  {}", &p.endpoint_id[..p.endpoint_id.len().min(12)]),
                    th.muted_on(rbg),
                ),
            ],
        ));
        for d in p.drivers.iter().filter(|d| d.name != "mock") {
            let (sym, st, lbl) = th.health_indicator(d.health, bg);
            let ver = d.version.as_deref().unwrap_or("-");
            let latest_note = m
                .updates
                .iter()
                .find(|u| u.driver == d.name)
                .and_then(|u| u.latest_version.as_deref())
                .map(|lat| format!(" (latest: {lat})"))
                .unwrap_or_default();
            lines.push(Line::from(vec![
                Span::styled("    ", Style::default().bg(bg)),
                Span::styled(format!("{:<7}", d.name), th.text_on(bg)),
                Span::styled(format!("{sym} {lbl:<13} "), st),
                Span::styled(format!("{ver}{latest_note}"), th.muted_on(bg)),
            ]));
        }
    }

    if !m.tunnels.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  Active Port Forwards",
            th.bold_on(bg),
        )));
        for t in &m.tunnels {
            lines.push(Line::from(vec![
                Span::styled("    ", Style::default().bg(bg)),
                Span::styled(t.local_url.clone(), th.accent_on(bg)),
                Span::styled(
                    format!(" → @{}:{}", t.node_name, t.remote_port),
                    th.muted_on(bg),
                ),
            ]));
        }
    }

    if !m.lan_pending.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  Pending LAN Pair Requests (press [y] to approve first)",
            Style::default()
                .fg(th.warn)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        )));
        for req in &m.lan_pending {
            lines.push(Line::from(vec![
                Span::styled("    ", Style::default().bg(bg)),
                Span::styled(
                    format!("@{}  code {}", req.remote_name, req.sas_code),
                    th.bold_on(bg),
                ),
            ]));
        }
    }

    if m.checking_updates {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            format!("  {} Checking upstream registries…", theme::spinner(app.tick)),
            th.muted_on(bg),
        )));
    }

    f.render_widget(
        Paragraph::new(lines)
            .style(th.surface(bg))
            .wrap(Wrap { trim: false }),
        inner,
    );
}

fn draw_text_prompt(
    f: &mut Frame,
    th: &Theme,
    area: Rect,
    title: &str,
    label: &str,
    input: &crate::state::TextInput,
) {
    let popup = centered_rect(58, 7, area);
    f.render_widget(Clear, popup);

    let block = modal_block(th, title.into(), None);
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let max_w = inner.width.saturating_sub(4) as usize;
    let (vis, cur_col) = input.visible_slice_single_line(max_w);
    let pad = max_w.saturating_sub(vis.chars().count());
    let lines = vec![
        Line::from(Span::styled(format!(" {label}"), th.muted_on(bg))),
        Line::from(vec![
            Span::styled(" › ", th.accent_bold_on(th.code_bg)),
            Span::styled(vis, th.text_on(th.code_bg)),
            Span::styled(" ".repeat(pad), Style::default().bg(th.code_bg)),
        ]),
        Line::from(""),
        Line::from(Span::styled(
            " [Enter] confirm · [Esc] cancel",
            th.muted_on(bg),
        )),
    ];
    f.render_widget(Paragraph::new(lines).style(th.surface(bg)), inner);
    let cx = inner.x + 3 + cur_col as u16;
    f.set_cursor_position((cx.min(inner.right().saturating_sub(1)), inner.y + 1));
}

fn draw_approval_inspect(
    f: &mut Frame,
    th: &Theme,
    area: Rect,
    apr: &PendingApproval,
    scroll: u16,
) {
    let popup = centered_rect(86, 26, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        format!(" Inspect Approval · {} · j/k scroll · Esc close ", apr.tool),
        Some(th.warn),
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);
    if inner.height < 3 || inner.width < 20 {
        return;
    }

    let bg = th.modal_bg;
    let panes = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(2), Constraint::Length(2)])
        .split(inner);

    let body_w = panes[0].width.saturating_sub(1) as usize;
    let lines = build_approval_inspect_lines(apr, body_w, th);
    let max_scroll = lines.len().saturating_sub(panes[0].height as usize) as u16;
    let clamped = scroll.min(max_scroll);

    f.render_widget(
        Paragraph::new(lines)
            .style(th.surface(bg))
            .scroll((clamped, 0)),
        Rect::new(
            panes[0].x,
            panes[0].y,
            panes[0].width.saturating_sub(1),
            panes[0].height,
        ),
    );
    if max_scroll > 0 {
        let mut sb = ScrollbarState::new(max_scroll as usize + 1).position(clamped as usize);
        f.render_stateful_widget(
            Scrollbar::new(ScrollbarOrientation::VerticalRight)
                .begin_symbol(None)
                .end_symbol(None)
                .thumb_symbol("│")
                .track_symbol(Some(" "))
                .thumb_style(Style::default().fg(th.warn).bg(bg))
                .track_style(Style::default().bg(bg)),
            panes[0],
            &mut sb,
        );
    }

    let footer = vec![
        Line::from(Span::styled(
            "─".repeat(panes[1].width as usize),
            th.hairline_on(bg),
        )),
        Line::from(vec![
            Span::styled(" ", Style::default().bg(bg)),
            Span::styled(" [a] Allow Once ", th.btn_primary_ok()),
            Span::styled("  ", Style::default().bg(bg)),
            Span::styled(" [s] Allow Session ", th.btn_secondary_accent()),
            Span::styled("  ", Style::default().bg(bg)),
            Span::styled(" [d] Deny ", th.btn_secondary_danger()),
            Span::styled("  ", Style::default().bg(bg)),
            Span::styled("[D] Deny w/ reason", th.muted_on(bg)),
        ]),
    ];
    f.render_widget(Paragraph::new(footer).style(th.surface(bg)), panes[1]);
}

#[derive(Debug, Clone)]
pub enum SwitcherAction {
    Session(String),
    InspectTarget(InspectTarget),
    NewSession,
    ToggleDiff,
    ArchiveActive,
    UndoArchive,
    OpenEditor,
    OpenConfig,
    OpenFleet,
    PushBranch,
    DrainLaptop,
    YankReply,
    ToggleMouse,
    CycleTheme,
    ToggleDefaultWorktree,
}

#[derive(Debug, Clone)]
pub struct SwitcherItem {
    pub label: String,
    pub detail: String,
    pub action: SwitcherAction,
    pub score: u32,
}

pub fn build_quick_switcher_items(app: &App, query: &str) -> Vec<SwitcherItem> {
    let mut out = Vec::new();
    for s in &app.sessions {
        let owner = if s.owner_name.is_empty() {
            "local"
        } else {
            s.owner_name.as_str()
        };
        let hay = format!(
            "@{owner} {owner}/{} {} {} {} {}",
            s.title,
            s.title,
            s.driver,
            s.model.as_deref().unwrap_or(""),
            s.session_id
        );
        if let Some(score) = theme::fuzzy_score(&hay, query) {
            let tag = if app.is_session_unread_done(s) {
                "done (unread)"
            } else {
                theme::state_label(s.state)
            };
            out.push(SwitcherItem {
                label: format!("@{owner} / {}", s.title),
                detail: format!("{} · {tag}", s.driver),
                action: SwitcherAction::Session(s.session_id.clone()),
                score,
            });
        }
    }

    // Also include active session's native subagents for quick peek
    if let Some(active_id) = app.active_session_id.as_deref() {
        for sub in app.extract_subagents_for(active_id) {
            let hay = format!("subagent inspect {} {}", sub.title, sub.agent_type);
            if let Some(score) = theme::fuzzy_score(&hay, query) {
                out.push(SwitcherItem {
                    label: format!("↳ Inspect subagent: {}", sub.title),
                    detail: sub.agent_type,
                    action: SwitcherAction::InspectTarget(InspectTarget::Subagent {
                        parent_id: active_id.to_string(),
                        call_id: sub.call_id,
                    }),
                    score: score + 5,
                });
            }
        }
    }

    let actions = [
        (
            "New session…",
            "^X n",
            "new start spawn session worktree",
            SwitcherAction::NewSession,
        ),
        (
            "Toggle Diff split",
            "^X d",
            "git diff changes branch split",
            SwitcherAction::ToggleDiff,
        ),
        (
            "Archive / restore active session",
            "^X a",
            "archive done restore hide session",
            SwitcherAction::ArchiveActive,
        ),
        (
            "Undo last archive",
            "^X u",
            "undo restore archive",
            SwitcherAction::UndoArchive,
        ),
        (
            "Compose draft in $EDITOR",
            "^G",
            "editor vim nvim nano compose draft",
            SwitcherAction::OpenEditor,
        ),
        (
            "Configure model / effort / approvals",
            "^X m",
            "model effort approvals mode permission",
            SwitcherAction::OpenConfig,
        ),
        (
            "Machines, agents & tunnels (Fleet)",
            "fleet",
            "machines nodes peers agents fleet",
            SwitcherAction::OpenFleet,
        ),
        (
            if app.settings.default_worktree {
                "Default new sessions: Worktree ON (toggle)"
            } else {
                "Default new sessions: Worktree OFF (toggle)"
            },
            "settings",
            "settings default worktree isolate branch",
            SwitcherAction::ToggleDefaultWorktree,
        ),
        (
            "Cycle theme (Dark / Light / ANSI)",
            "theme",
            "theme dark light ansi color appearance",
            SwitcherAction::CycleTheme,
        ),
        (
            "Push branch to remote",
            "git push",
            "push origin git branch",
            SwitcherAction::PushBranch,
        ),
        (
            "Drain local sessions to server",
            "drain",
            "drain move laptop handoff",
            SwitcherAction::DrainLaptop,
        ),
        (
            "Copy last reply (OSC 52)",
            "yank",
            "copy yank clipboard osc52",
            SwitcherAction::YankReply,
        ),
        (
            if app.mouse_captured {
                "Disable mouse capture (drag-select text)"
            } else {
                "Enable mouse capture"
            },
            "mouse",
            "mouse capture select copy drag",
            SwitcherAction::ToggleMouse,
        ),
    ];

    for (label, detail, kw, act) in actions {
        let hay = format!("{label} {kw}");
        if let Some(score) = theme::fuzzy_score(&hay, query) {
            out.push(SwitcherItem {
                label: label.to_string(),
                detail: detail.to_string(),
                action: act,
                score: score + 20,
            });
        }
    }

    out.sort_by(|a, b| a.score.cmp(&b.score));
    out
}

fn draw_quick_switcher(
    f: &mut Frame,
    app: &App,
    th: &Theme,
    area: Rect,
    m: &QuickSwitcherModal,
) {
    let popup = centered_rect(68, 18, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        " Quick Switcher (Ctrl+K) · ↑↓ select · Enter run · Esc close ".into(),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);
    if inner.height < 4 || inner.width < 16 {
        return;
    }

    let bg = th.modal_bg;
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(2), Constraint::Min(2)])
        .split(inner);

    let max_q = rows[0].width.saturating_sub(4) as usize;
    let (vis_q, cur_col) = m.query.visible_slice_single_line(max_q);
    let q_lines = vec![
        Line::from(vec![
            Span::styled(" › ", th.accent_bold_on(bg)),
            if m.query.is_empty() {
                Span::styled("Jump to session or run action…", th.muted_on(bg))
            } else {
                Span::styled(vis_q, th.text_on(bg))
            },
        ]),
        Line::from(Span::styled(
            "─".repeat(rows[0].width as usize),
            th.hairline_on(bg),
        )),
    ];
    f.render_widget(Paragraph::new(q_lines).style(th.surface(bg)), rows[0]);

    let items = build_quick_switcher_items(app, &m.query.text);
    if items.is_empty() {
        f.render_widget(
            Paragraph::new("  No matching sessions or commands.").style(th.muted_on(bg)),
            rows[1],
        );
    } else {
        let sel = m.selected.min(items.len().saturating_sub(1));
        let start = sel.saturating_sub((rows[1].height as usize).saturating_sub(1));
        let w = rows[1].width as usize;
        let lines: Vec<Line> = items
            .iter()
            .enumerate()
            .skip(start)
            .take(rows[1].height as usize)
            .map(|(idx, item)| {
                let is_sel = idx == sel;
                let rbg = if is_sel { th.selected } else { bg };
                let max_l = w.saturating_sub(item.detail.chars().count() + 6).max(12);
                let lbl = theme::truncate_chars(&item.label, max_l);
                let pad = w.saturating_sub(2 + lbl.chars().count() + item.detail.chars().count() + 1);
                pad_modal_row(
                    th,
                    is_sel,
                    w,
                    vec![
                        Span::styled(
                            lbl,
                            if is_sel {
                                th.selected_text(true)
                            } else {
                                th.text_on(rbg)
                            },
                        ),
                        Span::styled(" ".repeat(pad.max(2)), Style::default().bg(rbg)),
                        Span::styled(format!("{} ", item.detail), th.muted_on(rbg)),
                    ],
                )
            })
            .collect();
        f.render_widget(Paragraph::new(lines).style(th.surface(bg)), rows[1]);
    }

    let cx = rows[0].x + 3 + cur_col as u16;
    f.set_cursor_position((cx.min(rows[0].right().saturating_sub(1)), rows[0].y));
}

fn draw_confirm(
    f: &mut Frame,
    th: &Theme,
    area: Rect,
    title: &str,
    prompt: &str,
    footer: &str,
    color: Color,
) {
    let popup = centered_rect(58, 7, area);
    f.render_widget(Clear, popup);

    let block = modal_block(th, title.into(), Some(color));
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let lines = vec![
        Line::from(""),
        Line::from(Span::styled(format!(" {prompt}"), th.bold_on(bg))),
        Line::from(""),
        Line::from(Span::styled(format!(" {footer}"), th.muted_on(bg))),
    ];
    f.render_widget(
        Paragraph::new(lines)
            .style(th.surface(bg))
            .wrap(Wrap { trim: false }),
        inner,
    );
}

fn draw_help(f: &mut Frame, th: &Theme, area: Rect, scroll: u16) {
    let popup = centered_rect(76, 26, area);
    f.render_widget(Clear, popup);

    let block = modal_block(
        th,
        " wisp tui shortcuts · j/k scroll · Esc/? close ".into(),
        None,
    );
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let bg = th.modal_bg;
    let row = |k: &'static str, d: &'static str| {
        Line::from(vec![
            Span::styled(format!("  {k:<15}"), th.accent_bold_on(bg)),
            Span::styled(d, th.text_on(bg)),
        ])
    };
    let head = |t: &'static str| Line::from(Span::styled(format!(" {t}"), th.bold_on(bg)));

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(50), Constraint::Percentage(50)])
        .split(inner);

    let left = vec![
        head("Type-First & Leader (^X)"),
        row("Ctrl+K / ^P", "Command palette & quick switcher"),
        row("Ctrl+X d", "Toggle side-by-side Diff split"),
        row("Ctrl+X a / u", "Archive active session / Undo (6s)"),
        row("Ctrl+X n / f", "New session / Fleet & machines"),
        row("Ctrl+X m / e", "Model & approvals / $EDITOR"),
        row("Ctrl+X j / k", "Next / previous session"),
        row("Ctrl+X ! / b", "Jump attention / toggle sidebar"),
        row("Ctrl+X g / y", "Group (Inbox/Machine) / Yank"),
        row("Ctrl+X x / q", "Stop running turn / Quit"),
        Line::from(""),
        head("Diff Review & Inline Comments"),
        row("v / s / w", "Diff split / scope / line wrap"),
        row("Tab / [/] / n", "Next file / prev-next hunk"),
        row("c / r", "Inline comment chip / mark viewed"),
        row("C / P / u", "Commit / Pull local / Revert"),
    ];

    let right = vec![
        head("Browse Mode (Esc from Type)"),
        row("i / Enter", "Return to Type mode"),
        row("j / k / ↑ / ↓", "Navigate sessions or scroll"),
        row("e / u / A", "Archive / Undo / Show archived"),
        row("a / s / d / D", "Allow once/sess / deny / +note"),
        row("c / f / m", "Config / Fork / Move machine"),
        row("o / t / T", "Expand tools / thinking / theme"),
        row("y / M", "Yank (tmux OSC 52) / toggle mouse"),
        Line::from(""),
        head("Composer & Autocomplete"),
        row("Enter / ^J", "Send prompt / insert newline"),
        row("Shift+Enter", "Newline (Kitty protocol aware)"),
        row("Tab / ^G", "Queue↔Steer / compose in $EDITOR"),
        row("PgUp / PgDn", "Scroll timeline while typing"),
        row("/ / @", "Slash commands, @session & @file"),
        row("Ctrl+C", "Close → clear → stop → quit (2×)"),
    ];

    f.render_widget(
        Paragraph::new(left).style(th.surface(bg)).scroll((scroll, 0)),
        cols[0],
    );
    f.render_widget(
        Paragraph::new(right)
            .style(th.surface(bg))
            .scroll((scroll, 0)),
        cols[1],
    );
}

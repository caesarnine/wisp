use crate::state::{
    App, ConfigModal, ConfigSection, FleetModal, ForkModal, Modal, MoveModal, NewSessionField,
    NewSessionModal, QuickSwitcherModal,
};
use crate::theme;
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

pub fn draw_modal(f: &mut Frame, app: &App, area: Rect) {
    let Some(ref modal) = app.modal else {
        return;
    };
    match modal {
        Modal::Help { scroll } => draw_help(f, area, *scroll),
        Modal::Config(m) => draw_config(f, area, m),
        Modal::NewSession(m) => draw_new_session(f, area, m),
        Modal::Rename { input, .. } => draw_text_prompt(
            f,
            area,
            " Rename Session ",
            "New session title:",
            input,
        ),
        Modal::Commit { input, .. } => draw_text_prompt(
            f,
            area,
            " Commit Workspace Changes ",
            "Commit message:",
            input,
        ),
        Modal::DeleteConfirm { title, .. } => draw_confirm(
            f,
            area,
            " Delete Session ",
            &format!("Delete \"{title}\" and its local event history?"),
            "[Enter/y] Delete   [Esc/n] Cancel",
            Color::Red,
        ),
        Modal::RevertConfirm { path, .. } => draw_confirm(
            f,
            area,
            " Revert Uncommitted Changes ",
            &format!(
                "Discard uncommitted changes in {}?",
                path.as_deref().unwrap_or("all files")
            ),
            "[Enter/y] Revert   [Esc/n] Cancel",
            Color::Yellow,
        ),
        Modal::Fork(m) => draw_fork(f, area, m),
        Modal::Move(m) => draw_move(f, area, m),
        Modal::Fleet(m) => draw_fleet(f, app, area, m),
        Modal::ApprovalInspect { approval, scroll } => {
            draw_approval_inspect(f, area, approval, *scroll)
        }
        Modal::DenyReason { tool, input, .. } => draw_text_prompt(
            f,
            area,
            &format!(" Deny {tool} With Reason "),
            "Tell the agent why you rejected this (optional):",
            input,
        ),
        Modal::QuickSwitcher(m) => draw_quick_switcher(f, app, area, m),
    }
}

fn draw_config(f: &mut Frame, area: Rect, m: &ConfigModal) {
    let popup = centered_rect(72, 22, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            format!(" Session Config ({}) · [Tab] section  [j/k] pick  [Enter] apply ", m.driver_name),
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(2), Constraint::Min(6)])
        .split(inner);

    // Tab header
    let tab = |sec: ConfigSection, label: &str| {
        if m.section == sec {
            Span::styled(format!(" {label} "), theme::pill_brand())
        } else {
            Span::styled(format!(" {label} "), theme::dim())
        }
    };
    let tabs = Line::from(vec![
        Span::raw(" "),
        tab(ConfigSection::Model, "1 Model"),
        Span::raw("  "),
        tab(ConfigSection::Effort, "2 Effort"),
        Span::raw("  "),
        tab(ConfigSection::Mode, "3 Review Mode"),
    ]);
    f.render_widget(Paragraph::new(tabs), rows[0]);

    let mut lines: Vec<Line> = Vec::new();
    match m.section {
        ConfigSection::Model => {
            if m.custom_model_editing {
                let max_w = rows[1].width.saturating_sub(4) as usize;
                let (vis, cur_col) = m.custom_model_input.visible_slice_single_line(max_w);
                lines.push(Line::from(Span::styled(
                    " Enter custom model ID (e.g. claude-sonnet-4-6, gpt-5.4):",
                    theme::dim(),
                )));
                lines.push(Line::from(""));
                lines.push(Line::from(vec![
                    Span::styled(" ❯ ", theme::accent_bold()),
                    Span::styled(vis, theme::primary()),
                ]));
                f.render_widget(Paragraph::new(lines), rows[1]);
                let cx = rows[1].x + 3 + cur_col as u16;
                f.set_cursor_position((cx.min(rows[1].right().saturating_sub(1)), rows[1].y + 2));
                return;
            }
            for (idx, (_, label, desc)) in m.model_options.iter().enumerate() {
                let sel = idx == m.model_idx;
                let mut sp = vec![
                    Span::raw(if sel { " ▸ " } else { "   " }),
                    Span::styled(
                        label.clone(),
                        if sel {
                            theme::selected_focused()
                        } else {
                            theme::primary()
                        },
                    ),
                ];
                if let Some(d) = desc {
                    sp.push(Span::styled(format!("  {d}"), theme::dim()));
                }
                lines.push(Line::from(sp));
            }
        }
        ConfigSection::Effort => {
            for (idx, (_, label)) in m.effort_options.iter().enumerate() {
                let sel = idx == m.effort_idx;
                lines.push(Line::from(vec![
                    Span::raw(if sel { " ▸ " } else { "   " }),
                    Span::styled(
                        label.clone(),
                        if sel {
                            theme::selected_focused()
                        } else {
                            theme::primary()
                        },
                    ),
                ]));
            }
        }
        ConfigSection::Mode => {
            if m.mode_options.len() <= 1 {
                lines.push(Line::from(Span::styled(
                    " This agent does not expose configurable review modes.",
                    theme::dim(),
                )));
            } else {
                for (idx, (id, label, desc)) in m.mode_options.iter().enumerate() {
                    let sel = idx == m.mode_idx;
                    let lbl_style = if sel {
                        theme::selected_focused()
                    } else if id.as_deref() == Some("bypass") {
                        Style::default().fg(Color::Red).add_modifier(Modifier::BOLD)
                    } else if id.as_deref() == Some("auto") {
                        Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)
                    } else {
                        theme::primary()
                    };
                    lines.push(Line::from(vec![
                        Span::raw(if sel { " ▸ " } else { "   " }),
                        Span::styled(format!("{label:<16}"), lbl_style),
                        Span::styled(format!(" {desc}"), theme::dim()),
                    ]));
                }
            }
        }
    }
    f.render_widget(Paragraph::new(lines), rows[1]);
}

fn draw_new_session(f: &mut Frame, area: Rect, m: &NewSessionModal) {
    let popup = centered_rect(68, 21, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            " New Session · [↑↓/Tab] field  [←→/Space] change  [Enter] start ",
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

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
            let (sym, _, status) = theme::health_indicator(d.health);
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
            theme::dim()
        } else if active && !is_text {
            theme::selected_focused()
        } else if active {
            theme::bold()
        } else {
            theme::primary()
        };

        lines.push(Line::from(vec![
            Span::styled(
                if active { " ▸ " } else { "   " },
                if active { theme::accent_bold() } else { theme::dim() },
            ),
            Span::styled(format!("{label:<13}"), if active { theme::accent_bold() } else { theme::dim() }),
            Span::raw(" "),
            Span::styled(display_val, val_style),
        ]));

        if active && is_text && row_y < inner.bottom() {
            let cx = inner.x + 17 + cur_col as u16;
            cursor_pos = Some((cx.min(inner.right().saturating_sub(1)), row_y));
        }
    }

    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "   Press [Enter] anytime to start session · [Esc] cancel",
        theme::dim(),
    )));

    f.render_widget(Paragraph::new(lines), inner);
    if let Some((cx, cy)) = cursor_pos {
        f.set_cursor_position((cx, cy));
    }
}

fn draw_fork(f: &mut Frame, area: Rect, m: &ForkModal) {
    let popup = centered_rect(64, 13, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            " Fork Session · [↑↓/Tab] field  [←→] change  [Enter] fork ",
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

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
    for (idx, lbl, val, is_text) in items {
        let active = m.field == idx;
        lines.push(Line::from(vec![
            Span::styled(
                if active { " ▸ " } else { "   " },
                if active { theme::accent_bold() } else { theme::dim() },
            ),
            Span::styled(
                format!("{lbl:<13}"),
                if active { theme::accent_bold() } else { theme::dim() },
            ),
            Span::raw(" "),
            Span::styled(
                val,
                if active && !is_text {
                    theme::selected_focused()
                } else {
                    theme::primary()
                },
            ),
        ]));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "   [Enter] create fork · [Esc] cancel",
        theme::dim(),
    )));
    f.render_widget(Paragraph::new(lines), inner);
    if m.field == 3 {
        let cx = inner.x + 17 + title_cur as u16;
        f.set_cursor_position((cx.min(inner.right().saturating_sub(1)), inner.y + 4));
    }
}

fn draw_move(f: &mut Frame, area: Rect, m: &MoveModal) {
    let popup = centered_rect(58, (m.peers.len() as u16 + 7).clamp(8, 18), area);
    f.render_widget(Clear, popup);

    let title = if m.is_drain {
        " Drain All Local Sessions To… "
    } else {
        " Move Session To… "
    };
    let block = Block::default()
        .title(Span::styled(title, theme::accent_bold()))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let mut lines = vec![Line::from("")];
    if m.peers.is_empty() {
        lines.push(Line::from(Span::styled(
            "  No remote machines paired yet. Run `wisp add-node user@host`.",
            theme::dim(),
        )));
    } else {
        for (idx, p) in m.peers.iter().enumerate() {
            let sel = idx == m.selected;
            let status = if p.online { "online" } else { "offline" };
            let dot_style = if p.online {
                Style::default().fg(Color::Green)
            } else {
                theme::dim()
            };
            let agents: Vec<&str> = p
                .drivers
                .iter()
                .filter(|d| d.available && d.name != "mock")
                .map(|d| d.name.as_str())
                .collect();
            lines.push(Line::from(vec![
                Span::raw(if sel { " ▸ " } else { "   " }),
                Span::styled("● ", dot_style),
                Span::styled(
                    format!("@{} ({status})", p.label),
                    if sel {
                        theme::selected_focused()
                    } else {
                        theme::primary()
                    },
                ),
                Span::styled(format!("  {}", agents.join(", ")), theme::dim()),
            ]));
        }
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "   [j/k] select · [Enter] confirm · [Esc] cancel",
        theme::dim(),
    )));
    f.render_widget(Paragraph::new(lines), inner);
}

fn draw_fleet(f: &mut Frame, app: &App, area: Rect, m: &FleetModal) {
    let popup = centered_rect(78, 26, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            " Machines, Agents & Tunnels · [r] refresh  [u] check updates  [Esc] close ",
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let mut lines: Vec<Line> = Vec::new();
    for (idx, p) in app.peers.iter().enumerate() {
        let sel = idx == m.selected_node;
        let tag = if p.is_local {
            "local"
        } else if p.online {
            "online"
        } else {
            "offline"
        };
        let dot_style = if p.is_local || p.online {
            Style::default().fg(Color::Green)
        } else {
            theme::dim()
        };
        lines.push(Line::from(vec![
            Span::raw(if sel { " ▸ " } else { "   " }),
            Span::styled("● ", dot_style),
            Span::styled(
                format!("@{} ({tag})", p.label),
                if sel {
                    theme::selected_focused()
                } else {
                    theme::bold()
                },
            ),
            Span::styled(
                format!("  {}", &p.endpoint_id[..p.endpoint_id.len().min(12)]),
                theme::dim(),
            ),
        ]));
        for d in p.drivers.iter().filter(|d| d.name != "mock") {
            let (sym, st, lbl) = theme::health_indicator(d.health);
            let ver = d.version.as_deref().unwrap_or("-");
            let latest_note = m
                .updates
                .iter()
                .find(|u| u.driver == d.name)
                .and_then(|u| u.latest_version.as_deref())
                .map(|lat| format!(" (latest: {lat})"))
                .unwrap_or_default();
            lines.push(Line::from(vec![
                Span::raw("     "),
                Span::styled(format!("{:<7}", d.name), theme::primary()),
                Span::styled(format!("{sym} {lbl:<13} "), st),
                Span::styled(format!("{ver}{latest_note}"), theme::dim()),
            ]));
        }
    }

    if !m.tunnels.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled("  Active Port Forwards", theme::bold())));
        for t in &m.tunnels {
            lines.push(Line::from(vec![
                Span::raw("    "),
                Span::styled(t.local_url.clone(), theme::accent()),
                Span::styled(format!(" → @{}:{}", t.node_name, t.remote_port), theme::dim()),
            ]));
        }
    }

    if !m.lan_pending.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  Pending LAN Pair Requests (press [y] to approve first)",
            Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
        )));
        for req in &m.lan_pending {
            lines.push(Line::from(vec![
                Span::raw("    "),
                Span::styled(format!("@{}  code {}", req.remote_name, req.sas_code), theme::bold()),
            ]));
        }
    }

    if m.checking_updates {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            format!("  {} Checking upstream registries…", theme::spinner(app.tick)),
            theme::dim(),
        )));
    }

    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

fn draw_text_prompt(
    f: &mut Frame,
    area: Rect,
    title: &str,
    label: &str,
    input: &crate::state::TextInput,
) {
    let popup = centered_rect(58, 7, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(title, theme::accent_bold()))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let max_w = inner.width.saturating_sub(4) as usize;
    let (vis, cur_col) = input.visible_slice_single_line(max_w);
    let lines = vec![
        Line::from(Span::styled(format!(" {label}"), theme::dim())),
        Line::from(vec![
            Span::styled(" ❯ ", theme::accent_bold()),
            Span::styled(vis, theme::primary()),
        ]),
        Line::from(""),
        Line::from(Span::styled(" [Enter] confirm · [Esc] cancel", theme::dim())),
    ];
    f.render_widget(Paragraph::new(lines), inner);
    let cx = inner.x + 3 + cur_col as u16;
    f.set_cursor_position((cx.min(inner.right().saturating_sub(1)), inner.y + 1));
}

fn draw_approval_inspect(f: &mut Frame, area: Rect, apr: &PendingApproval, scroll: u16) {
    let popup = centered_rect(86, 26, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            format!(" Inspect Approval · {} · [j/k] scroll  [Esc] close ", apr.tool),
            Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(Color::Yellow));
    let inner = block.inner(popup);
    f.render_widget(block, popup);
    if inner.height < 3 || inner.width < 20 {
        return;
    }

    let panes = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(2), Constraint::Length(2)])
        .split(inner);

    let body_w = panes[0].width.saturating_sub(1) as usize;
    let lines = build_approval_inspect_lines(apr, body_w);
    let max_scroll = lines.len().saturating_sub(panes[0].height as usize) as u16;
    let clamped = scroll.min(max_scroll);

    f.render_widget(
        Paragraph::new(lines).scroll((clamped, 0)),
        Rect::new(panes[0].x, panes[0].y, panes[0].width.saturating_sub(1), panes[0].height),
    );
    if max_scroll > 0 {
        let mut sb = ScrollbarState::new(max_scroll as usize + 1).position(clamped as usize);
        f.render_stateful_widget(
            Scrollbar::new(ScrollbarOrientation::VerticalRight)
                .begin_symbol(None)
                .end_symbol(None)
                .thumb_symbol("┃")
                .track_symbol(Some("│"))
                .thumb_style(Style::default().fg(Color::Yellow))
                .track_style(theme::dim()),
            panes[0],
            &mut sb,
        );
    }

    let footer = vec![
        Line::from(Span::styled("─".repeat(panes[1].width as usize), theme::dim())),
        Line::from(vec![
            Span::raw(" "),
            Span::styled(" [a] Allow Once ", theme::pill_ok()),
            Span::raw("  "),
            Span::styled(" [s] Allow Session ", theme::pill_brand()),
            Span::raw("  "),
            Span::styled(" [d] Deny ", theme::pill_danger()),
            Span::raw("  "),
            Span::styled("[D] Deny w/ reason", theme::key_hint()),
        ]),
    ];
    f.render_widget(Paragraph::new(footer), panes[1]);
}

#[derive(Debug, Clone)]
pub enum SwitcherAction {
    Session(String),
    NewSession,
    ToggleDiff,
    OpenConfig,
    OpenFleet,
    PushBranch,
    DrainLaptop,
    YankReply,
    ToggleMouse,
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

    let actions = [
        ("New session…", "create", "new start spawn session worktree", SwitcherAction::NewSession),
        ("Toggle Git Changes diff", "diff", "git diff changes branch", SwitcherAction::ToggleDiff),
        ("Configure model / effort / review mode", "config", "model effort review mode permission", SwitcherAction::OpenConfig),
        ("Machines, agents & tunnels (Fleet)", "fleet", "machines nodes peers agents fleet", SwitcherAction::OpenFleet),
        ("Push branch to remote", "git push", "push origin git branch", SwitcherAction::PushBranch),
        ("Drain local sessions to server", "drain", "drain move laptop handoff", SwitcherAction::DrainLaptop),
        ("Copy last reply (OSC 52)", "yank", "copy yank clipboard osc52", SwitcherAction::YankReply),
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

fn draw_quick_switcher(f: &mut Frame, app: &App, area: Rect, m: &QuickSwitcherModal) {
    let popup = centered_rect(68, 18, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            " Quick Switcher (Ctrl+K) · [↑↓] select  [Enter] run  [Esc] close ",
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);
    if inner.height < 4 || inner.width < 16 {
        return;
    }

    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(2), Constraint::Min(2)])
        .split(inner);

    let max_q = rows[0].width.saturating_sub(4) as usize;
    let (vis_q, cur_col) = m.query.visible_slice_single_line(max_q);
    let q_lines = vec![
        Line::from(vec![
            Span::styled(" ❯ ", theme::accent_bold()),
            if m.query.is_empty() {
                Span::styled("Jump to session or run action…", theme::dim())
            } else {
                Span::styled(vis_q, theme::primary())
            },
        ]),
        Line::from(Span::styled("─".repeat(rows[0].width as usize), theme::dim())),
    ];
    f.render_widget(Paragraph::new(q_lines), rows[0]);

    let items = build_quick_switcher_items(app, &m.query.text);
    if items.is_empty() {
        f.render_widget(
            Paragraph::new("  No matching sessions or commands.").style(theme::dim()),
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
                let max_l = w.saturating_sub(item.detail.chars().count() + 7).max(12);
                Line::from(vec![
                    Span::raw(if is_sel { " ▸ " } else { "   " }),
                    Span::styled(
                        theme::truncate_chars(&item.label, max_l),
                        if is_sel {
                            theme::selected_focused()
                        } else {
                            theme::primary()
                        },
                    ),
                    Span::styled(format!("  {}", item.detail), theme::dim()),
                ])
            })
            .collect();
        f.render_widget(Paragraph::new(lines), rows[1]);
    }

    let cx = rows[0].x + 3 + cur_col as u16;
    f.set_cursor_position((cx.min(rows[0].right().saturating_sub(1)), rows[0].y));
}

fn draw_confirm(
    f: &mut Frame,
    area: Rect,
    title: &str,
    prompt: &str,
    footer: &str,
    color: Color,
) {
    let popup = centered_rect(58, 7, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            title,
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(color));
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let lines = vec![
        Line::from(""),
        Line::from(Span::styled(format!(" {prompt}"), theme::bold())),
        Line::from(""),
        Line::from(Span::styled(format!(" {footer}"), theme::dim())),
    ];
    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

fn draw_help(f: &mut Frame, area: Rect, scroll: u16) {
    let popup = centered_rect(76, 26, area);
    f.render_widget(Clear, popup);

    let block = Block::default()
        .title(Span::styled(
            " wisp tui shortcuts · [j/k] scroll  [Esc/?] close ",
            theme::accent_bold(),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(theme::border_focused());
    let inner = block.inner(popup);
    f.render_widget(block, popup);

    let row = |k: &'static str, d: &'static str| {
        Line::from(vec![
            Span::styled(format!("  {k:<15}"), theme::key_hint()),
            Span::styled(d, theme::primary()),
        ])
    };
    let head = |t: &'static str| Line::from(Span::styled(format!(" {t}"), theme::bold()));

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(50), Constraint::Percentage(50)])
        .split(inner);

    let left = vec![
        head("Navigation & Triage"),
        row("Ctrl+K", "Fuzzy Quick Switcher (any width)"),
        row("j / k / ↑ / ↓", "Switch session / scroll"),
        row("h / l / Tab", "Focus sidebar / timeline"),
        row("Ctrl+D / U", "Half-page scroll (or PgUp/Dn)"),
        row("G / End", "Jump to bottom (auto-follow)"),
        row("b", "Toggle sidebar / narrow drawer"),
        row("g / /", "Group mode / filter sessions"),
        row("!", "Jump: approval → failed → done"),
        row("y / M", "Yank reply (OSC52) / toggle mouse"),
        Line::from(""),
        head("Approvals & Diff View"),
        row("a / s / d / D", "Allow once/sess / deny / +note"),
        row("I / Enter", "Inspect full approval / diff"),
        row("v / s / w", "Diff view / scope / line wrap"),
        row("Tab / [/] / n", "Next file / prev-next hunk"),
        row("C / P / u", "Commit / Pull local / Revert"),
    ];

    let right = vec![
        head("Sessions & Config"),
        row("i / Shift+Tab", "Insert mode / cycle review mode"),
        row("c", "Model / Effort / Review Mode"),
        row("t / e", "Expand thinking / tool output"),
        row("n / r / f", "New / Rename / Fork session"),
        row("m / D / Del", "Move / Drain / Delete session"),
        row("p / x / o", "Pause / Stop / Forward port"),
        row("F", "Machines, agents & tunnels"),
        Line::from(""),
        head("Composer & Autocomplete"),
        row("Enter / ^J", "Send prompt / insert newline"),
        row("↑ / ↓", "Multi-line nav & prompt history"),
        row("^W / ^U / ^K", "Delete word / to start / to EOL"),
        row("Alt+← / Alt+→", "Jump word left / right"),
        row("/ / @", "Live slash, @session & @file popup"),
        row("Ctrl+C", "Close → clear → stop → quit (2×)"),
    ];

    f.render_widget(Paragraph::new(left).scroll((scroll, 0)), cols[0]);
    f.render_widget(Paragraph::new(right).scroll((scroll, 0)), cols[1]);
}

use crate::state::{
    App, ConfigModal, ConfigSection, FleetModal, ForkModal, Modal, MoveModal, NewSessionField,
    NewSessionModal,
};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph, Wrap};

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
                lines.push(Line::from(Span::styled(
                    " Enter custom model ID (e.g. claude-sonnet-4-6, gpt-5.4):",
                    theme::dim(),
                )));
                lines.push(Line::from(""));
                lines.push(Line::from(vec![
                    Span::styled(" ❯ ", theme::accent_bold()),
                    Span::styled(m.custom_model_input.text.clone(), theme::primary()),
                ]));
                f.render_widget(Paragraph::new(lines), rows[1]);
                let cx = rows[1].x
                    + 3
                    + m.custom_model_input.text[..m.custom_model_input.cursor]
                        .chars()
                        .count() as u16;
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

    for (i, (field, label, val, is_text)) in rows_spec.into_iter().enumerate() {
        let active = m.field == field;
        let row_y = inner.y + 1 + i as u16;
        let display_val = if is_text && val.is_empty() {
            match field {
                NewSessionField::Branch => "(optional, auto-named if worktree enabled)".into(),
                NewSessionField::Title => "(optional)".into(),
                NewSessionField::Prompt => "(optional)".into(),
                _ => ".".into(),
            }
        } else {
            val.clone()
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
            let input_ref = match field {
                NewSessionField::Workspace => &m.workspace,
                NewSessionField::Branch => &m.branch,
                NewSessionField::Title => &m.title,
                NewSessionField::Prompt => &m.prompt,
                _ => &m.title,
            };
            let cx = inner.x
                + 17
                + input_ref.text[..input_ref.cursor].chars().count() as u16;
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

    let items = [
        (0, "Agent", format!("‹ {drv} ›"), false),
        (1, "Model", format!("‹ {mdl} ›"), false),
        (2, "Review Mode", format!("‹ {mode} ›"), false),
        (3, "Title", m.title.text.clone(), true),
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
        let cx = inner.x + 17 + m.title.text[..m.title.cursor].chars().count() as u16;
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

    let lines = vec![
        Line::from(Span::styled(format!(" {label}"), theme::dim())),
        Line::from(vec![
            Span::styled(" ❯ ", theme::accent_bold()),
            Span::styled(input.text.clone(), theme::primary()),
        ]),
        Line::from(""),
        Line::from(Span::styled(" [Enter] confirm · [Esc] cancel", theme::dim())),
    ];
    f.render_widget(Paragraph::new(lines), inner);
    let cx = inner.x + 3 + input.text[..input.cursor].chars().count() as u16;
    f.set_cursor_position((cx.min(inner.right().saturating_sub(1)), inner.y + 1));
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
        head("Navigation"),
        row("j / k / ↑ / ↓", "Switch session (or scroll)"),
        row("h / l / Tab", "Focus sidebar / timeline"),
        row("PgUp / PgDn", "Scroll timeline or diff"),
        row("G / End", "Jump to bottom (auto-follow)"),
        row("b", "Toggle sidebar (zen mode)"),
        row("g", "Group: Machine / Thread / Recent"),
        row("/", "Filter sessions"),
        row("!", "Jump to next approval"),
        Line::from(""),
        head("Approvals & View"),
        row("a / s / d", "Allow once / session / deny"),
        row("t / e", "Expand thinking / tool output"),
        row("v", "Toggle Git Changes diff view"),
        row("C / P / u", "Commit / Pull local / Revert"),
    ];

    let right = vec![
        head("Sessions & Config"),
        row("i", "Compose prompt (Insert mode)"),
        row("c", "Model / Effort / Review Mode"),
        row("n", "New session (with worktree)"),
        row("r / f / Del", "Rename / Fork / Delete"),
        row("m / D", "Move session / Drain laptop"),
        row("p / x", "Pause / Stop active turn"),
        row("o", "Forward exposed remote port"),
        row("F", "Machines, agents & tunnels"),
        Line::from(""),
        head("Composer & Slash Commands"),
        row("Enter", "Send prompt"),
        row("Alt+Enter", "Insert newline (paste safe)"),
        row("@node/session", "Message another session"),
        row("/model /mode", "Open config or set directly"),
        row("/diff /fleet", "Jump straight to diff / fleet"),
    ];

    f.render_widget(Paragraph::new(left).scroll((scroll, 0)), cols[0]);
    f.render_widget(Paragraph::new(right).scroll((scroll, 0)), cols[1]);
}

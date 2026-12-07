use crate::state::{App, Focus, InputMode, SidebarRow};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};

pub fn draw_sidebar(f: &mut Frame, app: &mut App, area: Rect) {
    app.regions.sidebar = area;
    let focused = app.focus == Focus::Sidebar || app.input_mode == InputMode::Filter;
    let border_style = if focused {
        theme::border_focused()
    } else {
        theme::border_unfocused()
    };

    let title = format!(
        " Sessions ({}) · {} ",
        app.sessions.len(),
        app.sort_mode.label()
    );
    let block = Block::default()
        .title(Span::styled(
            title,
            if focused { theme::accent_bold() } else { theme::dim() },
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(border_style);

    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.height == 0 || inner.width < 6 {
        return;
    }

    let show_filter = app.input_mode == InputMode::Filter || !app.sidebar_filter.is_empty();
    let list_area = if show_filter && inner.height > 2 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(1), Constraint::Min(1)])
            .split(inner);
        let prefix = if app.input_mode == InputMode::Filter {
            Span::styled("/ ", theme::accent_bold())
        } else {
            Span::styled("/ ", theme::dim())
        };
        let filter_line = Line::from(vec![
            prefix,
            Span::styled(app.sidebar_filter.text.clone(), theme::primary()),
        ]);
        f.render_widget(Paragraph::new(filter_line), split[0]);
        if app.input_mode == InputMode::Filter {
            let cx = split[0].x + 2 + app.sidebar_filter.text[..app.sidebar_filter.cursor].chars().count() as u16;
            f.set_cursor_position((cx.min(split[0].right().saturating_sub(1)), split[0].y));
        }
        split[1]
    } else {
        inner
    };

    let rows = app.build_sidebar_rows();
    if rows.is_empty() {
        let msg = if app.sidebar_filter.is_empty() {
            "No sessions yet.\nPress [n] to start one."
        } else {
            "No matching sessions.\nPress [Esc] to clear."
        };
        f.render_widget(Paragraph::new(msg).style(theme::dim()), list_area);
        return;
    }

    // Build flat rendered slots with exact y coordinates so scrolling follows the active session
    // and mouse clicks map directly to SessionIds.
    let mut y = list_area.y;
    let max_y = list_area.bottom();
    let w = list_area.width as usize;

    // Determine scroll window so active session is always visible.
    let mut active_row_idx = 0usize;
    let mut row_heights: Vec<u16> = Vec::with_capacity(rows.len());
    for (idx, row) in rows.iter().enumerate() {
        match row {
            SidebarRow::GroupHeader { .. } => row_heights.push(1),
            SidebarRow::Session { session_id } => {
                if app.active_session_id.as_deref() == Some(session_id.as_str()) {
                    active_row_idx = idx;
                }
                row_heights.push(2);
            }
        }
    }

    let mut start_idx = 0usize;
    let avail_h = list_area.height;
    let height_up_to = |from: usize, to: usize| -> u16 {
        row_heights[from..=to.min(row_heights.len().saturating_sub(1))]
            .iter()
            .sum()
    };
    while start_idx < active_row_idx && height_up_to(start_idx, active_row_idx) > avail_h {
        start_idx += 1;
    }
    // Include preceding group header when active item is right under it.
    if start_idx > 0
        && matches!(rows[start_idx - 1], SidebarRow::GroupHeader { .. })
        && height_up_to(start_idx - 1, active_row_idx) <= avail_h
    {
        start_idx -= 1;
    }

    for row in rows.iter().skip(start_idx) {
        if y >= max_y {
            break;
        }
        match row {
            SidebarRow::GroupHeader {
                label,
                meta,
                online,
            } => {
                let dot = if *online {
                    Span::styled("●", Style::default().fg(Color::Green))
                } else {
                    Span::styled("○", theme::dim())
                };
                let max_lbl = w.saturating_sub(meta.len() + 6).max(6);
                let line = Line::from(vec![
                    Span::styled("▾ ", theme::dim()),
                    Span::styled(theme::truncate_chars(label, max_lbl), theme::dim()),
                    Span::raw(" "),
                    dot,
                    if meta.is_empty() {
                        Span::raw("")
                    } else {
                        Span::styled(format!(" {meta}"), theme::dim())
                    },
                ]);
                f.render_widget(Paragraph::new(line), Rect::new(list_area.x, y, list_area.width, 1));
                y += 1;
            }
            SidebarRow::Session { session_id } => {
                let Some(s) = app.sessions.iter().find(|x| &x.session_id == session_id) else {
                    continue;
                };
                let is_active = app.active_session_id.as_deref() == Some(session_id.as_str());
                let is_unread = app.is_session_unread_done(s);
                let row_h = if y + 1 < max_y { 2 } else { 1 };
                let row_rect = Rect::new(list_area.x, y, list_area.width, row_h);
                app.regions.sidebar_rows.push((row_rect, session_id.clone()));

                let (icon, icon_style) = if is_unread {
                    ("●", theme::unread_dot())
                } else {
                    theme::state_indicator(s.state, app.tick)
                };
                let badge_len = if s.pending_approvals > 0 {
                    format!(" !{} ", s.pending_approvals).len() + 1
                } else if is_unread {
                    5 // " done"
                } else {
                    0
                };
                let max_title = w.saturating_sub(badge_len + 5).max(8);
                let prefix = if is_active { "▸ " } else { "  " };

                let title_style = if is_active && focused {
                    theme::selected_focused()
                } else if is_active || is_unread {
                    theme::selected_unfocused()
                } else {
                    theme::primary()
                };

                let mut line1_spans = vec![
                    Span::styled(prefix, if is_active { theme::accent_bold() } else { theme::dim() }),
                    Span::styled(format!("{icon} "), icon_style),
                    Span::styled(theme::truncate_chars(&s.title, max_title), title_style),
                ];
                if s.pending_approvals > 0 {
                    line1_spans.push(Span::raw(" "));
                    line1_spans.push(Span::styled(
                        format!(" !{} ", s.pending_approvals),
                        theme::pill_warn(),
                    ));
                } else if is_unread {
                    line1_spans.push(Span::styled(" done", theme::unread_dot()));
                }

                let mut lines = vec![Line::from(line1_spans)];
                if row_h == 2 {
                    let mut sub_bits = vec![s.driver.clone()];
                    if let Some(ref m) = s.model {
                        sub_bits.push(m.clone());
                    } else {
                        sub_bits.push(theme::state_label(s.state).to_string());
                    }
                    if let Some(ref pm) = s.permission_mode {
                        sub_bits.push(theme::format_permission_mode(Some(pm)));
                    }
                    let sub_text = theme::truncate_chars(&sub_bits.join(" · "), w.saturating_sub(5));
                    let sub_style = if is_active && focused {
                        Style::default().fg(Color::Cyan)
                    } else {
                        theme::dim()
                    };
                    lines.push(Line::from(vec![
                        Span::raw("    "),
                        Span::styled(sub_text, sub_style),
                    ]));
                }

                f.render_widget(Paragraph::new(lines), row_rect);
                y += row_h;
            }
        }
    }
}

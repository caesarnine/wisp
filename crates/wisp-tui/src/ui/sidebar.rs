use crate::state::{App, ChildStatus, Focus, InputMode, SidebarRow, SortMode};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};
use wisp_proto::SessionState;

pub fn draw_sidebar(f: &mut Frame, app: &mut App, area: Rect) {
    app.regions.sidebar = area;
    let th = app.theme();
    let bg = th.sidebar;

    // Fill entire sidebar surface cleanly — zero outer box border
    f.render_widget(Block::default().style(th.surface(bg)), area);
    if area.height < 2 || area.width < 10 {
        return;
    }

    // Paint subtle 1-column right hairline separating sidebar from canvas
    let hairline_col = if app.sidebar_overlay {
        th.hairline_focus
    } else {
        th.hairline
    };
    let rail_style = Style::default().fg(hairline_col).bg(bg);
    let right_x = area.right().saturating_sub(1);
    let rail_lines: Vec<Line> = (0..area.height)
        .map(|_| Line::from(Span::styled("│", rail_style)))
        .collect();
    f.render_widget(
        Paragraph::new(rail_lines),
        Rect::new(right_x, area.y, 1, area.height),
    );

    let inner = Rect::new(area.x, area.y, area.width.saturating_sub(1), area.height);
    let focused = app.focus == Focus::Sidebar || app.input_mode == InputMode::Filter;

    // Always 3 rows (header + filter bar + aligned hairline) so the sidebar hairline
    // meets the main pane's header hairline seamlessly with zero layout jump on `/`.
    let sections = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(3), Constraint::Min(1)])
        .split(inner);

    // Row 0: Sleek sidebar section header
    let left_hdr = format!("  Sessions · {}", app.sessions.len());
    let right_hdr = format!("{} ", app.sort_mode.label());
    let hdr_pad = (inner.width as usize).saturating_sub(
        left_hdr.chars().count() + right_hdr.chars().count(),
    );
    let hdr_title_style = if focused {
        th.accent_bold_on(bg)
    } else {
        th.secondary_on(bg).add_modifier(Modifier::BOLD)
    };
    let hdr_line = Line::from(vec![
        Span::styled(left_hdr, hdr_title_style),
        Span::styled(" ".repeat(hdr_pad), th.surface(bg)),
        Span::styled(right_hdr, th.muted_on(bg)),
    ]);

    // Row 1: Recessed filter bar (shows placeholder when idle, live cursor when filtering)
    let is_filtering = app.input_mode == InputMode::Filter;
    let f_bg = if is_filtering || !app.sidebar_filter.is_empty() {
        th.card
    } else {
        th.code_bg
    };
    let max_q = inner.width.saturating_sub(7).max(4) as usize;
    let filter_row = if is_filtering || !app.sidebar_filter.is_empty() {
        let (vis_q, cur_col) = app.sidebar_filter.visible_slice_single_line(max_q);
        let used = 5 + vis_q.chars().count();
        let pad = (inner.width as usize).saturating_sub(used + 1);
        if is_filtering {
            let cx = sections[0].x + 5 + cur_col as u16;
            f.set_cursor_position((cx.min(sections[0].right().saturating_sub(2)), sections[0].y + 1));
        }
        Line::from(vec![
            Span::styled("  ", th.surface(bg)),
            Span::styled(
                " / ",
                if is_filtering {
                    th.accent_bold_on(f_bg)
                } else {
                    th.muted_on(f_bg)
                },
            ),
            Span::styled(vis_q, th.text_on(f_bg)),
            Span::styled(" ".repeat(pad), Style::default().bg(f_bg)),
            Span::styled(" ", th.surface(bg)),
        ])
    } else {
        let ph = theme::truncate_chars("filter sessions…", max_q);
        let used = 5 + ph.chars().count();
        let pad = (inner.width as usize).saturating_sub(used + 1);
        Line::from(vec![
            Span::styled("  ", th.surface(bg)),
            Span::styled(" / ", th.muted_on(f_bg)),
            Span::styled(ph, th.muted_on(f_bg)),
            Span::styled(" ".repeat(pad), Style::default().bg(f_bg)),
            Span::styled(" ", th.surface(bg)),
        ])
    };

    // Row 2: Horizontal hairline aligned with main pane header hairline
    let hdr_rows = vec![
        hdr_line,
        filter_row,
        Line::from(Span::styled(
            "─".repeat(inner.width as usize),
            th.hairline_on(bg),
        )),
    ];
    f.render_widget(Paragraph::new(hdr_rows).style(th.surface(bg)), sections[0]);

    let list_area = sections[1];
    if list_area.height == 0 {
        return;
    }

    let rows = app.build_sidebar_rows();
    if rows.is_empty() {
        let msg = if app.sidebar_filter.is_empty() {
            "\n  No sessions yet.\n  Press [n] to start one."
        } else {
            "\n  No matching sessions.\n  Press [Esc] to clear."
        };
        f.render_widget(
            Paragraph::new(msg).style(th.muted_on(bg)),
            list_area,
        );
        return;
    }

    let mut y = list_area.y;
    let max_y = list_area.bottom();
    let w = list_area.width as usize;

    // Determine scroll window so active session stays visible
    let mut active_row_idx = 0usize;
    let mut row_heights: Vec<u16> = Vec::with_capacity(rows.len());
    for (idx, row) in rows.iter().enumerate() {
        match row {
            SidebarRow::GroupHeader { .. } => {
                // Add 1-row visual breather before subsequent machine/thread groups
                let h = if idx == 0 { 1 } else { 2 };
                row_heights.push(h);
            }
            SidebarRow::Session { session_id } => {
                if app.active_session_id.as_deref() == Some(session_id.as_str()) {
                    active_row_idx = idx;
                }
                row_heights.push(2);
            }
            SidebarRow::Child { .. } | SidebarRow::ChildSummary { .. } => {
                row_heights.push(1);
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
    if start_idx > 0
        && matches!(rows[start_idx - 1], SidebarRow::GroupHeader { .. })
        && height_up_to(start_idx - 1, active_row_idx) <= avail_h
    {
        start_idx -= 1;
    }

    for (vis_idx, row) in rows.iter().skip(start_idx).enumerate() {
        if y >= max_y {
            break;
        }
        match row {
            SidebarRow::GroupHeader {
                label,
                meta,
                online,
            } => {
                if vis_idx > 0 && y + 1 < max_y {
                    y += 1; // airy group spacing
                }
                let (dot, hdr_style) = match label.as_str() {
                    "NEEDS YOU" => (
                        Span::styled("▲", Style::default().fg(th.warn).bg(bg)),
                        Style::default()
                            .fg(th.warn)
                            .bg(bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    "READY" => (
                        Span::styled("●", Style::default().fg(th.accent).bg(bg)),
                        Style::default()
                            .fg(th.accent)
                            .bg(bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    "WORKING" => (
                        Span::styled(theme::spinner(app.tick), Style::default().fg(th.ok).bg(bg)),
                        Style::default()
                            .fg(th.ok)
                            .bg(bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    "OPEN" => (
                        Span::styled("○", th.muted_on(bg)),
                        th.muted_on(bg).add_modifier(Modifier::BOLD),
                    ),
                    _ if label.starts_with("ARCHIVED") => (
                        Span::styled("▪", th.muted_on(bg)),
                        th.muted_on(bg),
                    ),
                    _ => {
                        let d = if *online {
                            Span::styled("●", Style::default().fg(th.ok).bg(bg))
                        } else {
                            Span::styled("○", th.muted_on(bg))
                        };
                        (d, th.secondary_on(bg).add_modifier(Modifier::BOLD))
                    }
                };
                // Clean compact header: `@macbook · 2` or `NEEDS YOU · 2`
                let clean_lbl = label
                    .trim_end_matches(" (local)")
                    .trim_end_matches(" (online)");
                let right_meta = if meta.is_empty() {
                    String::new()
                } else {
                    format!("{meta} ")
                };
                let max_lbl = w.saturating_sub(right_meta.chars().count() + 6).max(6);
                let trunc_lbl = theme::truncate_chars(clean_lbl, max_lbl);
                let used = 4 + trunc_lbl.chars().count() + right_meta.chars().count();
                let pad = w.saturating_sub(used);

                let line = Line::from(vec![
                    Span::styled("  ", th.surface(bg)),
                    dot,
                    Span::styled(" ", th.surface(bg)),
                    Span::styled(trunc_lbl, hdr_style),
                    Span::styled(" ".repeat(pad), th.surface(bg)),
                    Span::styled(right_meta, th.muted_on(bg)),
                ]);
                f.render_widget(
                    Paragraph::new(line).style(th.surface(bg)),
                    Rect::new(list_area.x, y, list_area.width, 1),
                );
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

                let row_bg = if is_active { th.selected } else { bg };
                let rail_color = match s.state {
                    SessionState::WaitingApproval => th.warn,
                    SessionState::Failed => th.danger,
                    _ => th.accent,
                };
                let rail_span = if is_active {
                    Span::styled("▎", Style::default().fg(rail_color).bg(row_bg))
                } else {
                    Span::styled(" ", Style::default().bg(row_bg))
                };

                let (icon, icon_style) = if is_unread {
                    ("●", th.unread_dot(row_bg))
                } else {
                    th.state_indicator(s.state, app.tick, row_bg)
                };

                let badge: Option<(String, Style)> = if s.pending_approvals > 0 {
                    Some((format!(" !{} ", s.pending_approvals), th.pill_warn()))
                } else if is_unread {
                    Some((" done ".to_string(), th.pill_accent()))
                } else if s.state == SessionState::Failed {
                    Some((" err ".to_string(), th.pill_danger()))
                } else {
                    None
                };

                let badge_w = badge
                    .as_ref()
                    .map(|(t, _)| t.chars().count() + 2)
                    .unwrap_or(1);
                let max_title = w.saturating_sub(4 + badge_w).max(6);
                let trunc_title = theme::truncate_chars(&s.title, max_title);

                let title_style = if is_active {
                    th.selected_text(focused)
                } else if is_unread {
                    th.bold_on(row_bg)
                } else {
                    th.text_on(row_bg)
                };

                let used1 = 4 + trunc_title.chars().count() + badge_w;
                let pad1 = w.saturating_sub(used1);

                let mut line1_spans = vec![
                    rail_span.clone(),
                    Span::styled(" ", Style::default().bg(row_bg)),
                    Span::styled(format!("{icon} "), icon_style),
                    Span::styled(trunc_title, title_style),
                    Span::styled(" ".repeat(pad1), Style::default().bg(row_bg)),
                ];
                if let Some((b_txt, b_st)) = badge {
                    line1_spans.push(Span::styled(" ", Style::default().bg(row_bg)));
                    line1_spans.push(Span::styled(b_txt, b_st));
                }
                line1_spans.push(Span::styled(" ", Style::default().bg(row_bg)));

                let mut lines = vec![Line::from(line1_spans)];

                if row_h == 2 {
                    let parent_provenance = if app.sort_mode == SortMode::ByNode {
                        s.parent_session_id.as_deref().and_then(|pid| {
                            app.sessions
                                .iter()
                                .find(|p| p.session_id == pid)
                                .map(|p| format!("↳ from {}", p.title))
                        })
                    } else {
                        None
                    };
                    let mut sub_bits = if let Some(prov) = parent_provenance {
                        vec![prov, s.driver.clone()]
                    } else {
                        let mut bits = vec![s.driver.clone()];
                        if let Some(ref m) = s.model {
                            bits.push(m.clone());
                        } else {
                            bits.push(theme::state_label(s.state).to_string());
                        }
                        bits
                    };

                    // Show compact diff stat (`+18 -6`) if session has local changes, else permission mode
                    let diff_stat = app.diffs.get(&s.session_id).and_then(|d| {
                        if d.files.is_empty() {
                            None
                        } else {
                            let adds: u32 = d.files.iter().map(|f| f.insertions).sum();
                            let dels: u32 = d.files.iter().map(|f| f.deletions).sum();
                            Some((adds, dels))
                        }
                    });

                    let mut line2_spans = vec![
                        rail_span,
                        Span::styled("   ", Style::default().bg(row_bg)),
                    ];

                    let sub_style = if is_active {
                        th.secondary_on(row_bg)
                    } else {
                        th.muted_on(row_bg)
                    };

                    if let Some((adds, dels)) = diff_stat {
                        let stat_w = format!(" +{adds} -{dels}").chars().count();
                        let left_budget = w.saturating_sub(5 + stat_w).max(6);
                        let left_str = theme::truncate_chars(&sub_bits.join(" · "), left_budget);
                        let used2 = 4 + left_str.chars().count() + stat_w + 1;
                        let pad2 = w.saturating_sub(used2);
                        line2_spans.push(Span::styled(left_str, sub_style));
                        line2_spans.push(Span::styled(" ".repeat(pad2), Style::default().bg(row_bg)));
                        line2_spans.push(Span::styled(
                            format!(" +{adds}"),
                            Style::default().fg(th.ok).bg(row_bg),
                        ));
                        line2_spans.push(Span::styled(
                            format!(" -{dels}"),
                            Style::default().fg(th.danger).bg(row_bg),
                        ));
                        line2_spans.push(Span::styled(" ", Style::default().bg(row_bg)));
                    } else {
                        if let Some(ref pm) = s.permission_mode {
                            sub_bits.push(theme::format_permission_mode(Some(pm)));
                        }
                        let sub_text = theme::truncate_chars(&sub_bits.join(" · "), w.saturating_sub(5));
                        let used2 = 4 + sub_text.chars().count();
                        let pad2 = w.saturating_sub(used2);
                        line2_spans.push(Span::styled(sub_text, sub_style));
                        line2_spans.push(Span::styled(" ".repeat(pad2), Style::default().bg(row_bg)));
                    }

                    lines.push(Line::from(line2_spans));
                }

                f.render_widget(Paragraph::new(lines).style(th.surface(row_bg)), row_rect);
                y += row_h;
            }
            SidebarRow::Child {
                target,
                title,
                tag,
                status,
            } => {
                let row_rect = Rect::new(list_area.x, y, list_area.width, 1);
                app.regions
                    .sidebar_child_rows
                    .push((row_rect, target.clone()));
                let (glyph, g_style) = match status {
                    ChildStatus::NeedsYou => ("▲", Style::default().fg(th.warn).bg(bg)),
                    ChildStatus::Error => ("✕", Style::default().fg(th.danger).bg(bg)),
                    ChildStatus::Working => (
                        theme::spinner(app.tick),
                        Style::default().fg(th.ok).bg(bg),
                    ),
                    ChildStatus::Done => ("✓", Style::default().fg(th.ok).bg(bg)),
                };
                let tag_s = format!(" {tag} ");
                let max_t = w.saturating_sub(8 + tag_s.chars().count()).max(5);
                let trunc_t = theme::truncate_chars(title, max_t);
                let used = 7 + trunc_t.chars().count() + tag_s.chars().count();
                let pad = w.saturating_sub(used);
                let line = Line::from(vec![
                    Span::styled("   ├─ ", th.muted_on(bg)),
                    Span::styled(format!("{glyph} "), g_style),
                    Span::styled(trunc_t, th.secondary_on(bg)),
                    Span::styled(" ".repeat(pad), th.surface(bg)),
                    Span::styled(tag_s, th.muted_on(bg)),
                ]);
                f.render_widget(Paragraph::new(line).style(th.surface(bg)), row_rect);
                y += 1;
            }
            SidebarRow::ChildSummary { count } => {
                let row_rect = Rect::new(list_area.x, y, list_area.width, 1);
                let label = format!("   └─ ↳ {count} done ▸");
                let line = Line::from(Span::styled(
                    theme::truncate_chars(&label, w),
                    th.muted_on(bg),
                ));
                f.render_widget(Paragraph::new(line).style(th.surface(bg)), row_rect);
                y += 1;
            }
        }
    }
}

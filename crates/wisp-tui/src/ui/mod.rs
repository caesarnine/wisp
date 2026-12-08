pub mod main_pane;
pub mod modals;
pub mod sidebar;

use crate::state::{App, Focus, InputMode, MainView, RightSplit, UiRegions};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Clear, Paragraph};

pub fn draw(f: &mut Frame, app: &mut App) {
    app.regions = UiRegions::default();
    let area = f.area();
    app.last_terminal_width = area.width;
    let th = app.theme();

    // Paint full-canvas surface so every cell has cohesive tonal depth
    f.render_widget(Block::default().style(th.surface(th.canvas)), area);

    let outer = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // sleek top bar on sidebar surface
            Constraint::Min(8),    // borderless workspace body
            Constraint::Length(1), // quiet contextual footer + toast
        ])
        .split(area);

    draw_top_bar(f, app, outer[0]);

    let wide = area.width >= 88;
    let has_right_split = app.right_split != RightSplit::None && area.width >= 108;
    // 3-tier responsive studio:
    // - >= 144 cols: full 3-pane (Sidebar + Chat + RightSplit)
    // - 108..144 cols: auto-collapse sidebar when RightSplit is open so Chat + Diff split cleanly
    // - < 108 cols: single-pane main (Diff replaces Chat) + narrow drawer overlay when < 88
    let auto_hide_sidebar = has_right_split && area.width < 144;
    let show_sidebar = app.sidebar_visible && wide && !auto_hide_sidebar;

    if show_sidebar {
        app.sidebar_overlay = false;
        let sidebar_w = if area.width >= 144 { 31 } else { 29 };
        let body = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(sidebar_w), Constraint::Min(40)])
            .split(outer[1]);
        sidebar::draw_sidebar(f, app, body[0]);
        if has_right_split {
            let split = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(52), Constraint::Percentage(48)])
                .split(body[1]);
            main_pane::draw_main_pane(f, app, split[0]);
            main_pane::draw_right_split(f, app, split[1]);
        } else {
            main_pane::draw_main_pane(f, app, body[1]);
        }
    } else {
        if has_right_split {
            let split = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(50), Constraint::Percentage(50)])
                .split(outer[1]);
            main_pane::draw_main_pane(f, app, split[0]);
            main_pane::draw_right_split(f, app, split[1]);
        } else {
            main_pane::draw_main_pane(f, app, outer[1]);
        }
        if !wide && app.sidebar_overlay {
            let drawer_w = area.width.saturating_sub(4).clamp(24, 34);
            let drawer_rect = Rect::new(outer[1].x, outer[1].y, drawer_w, outer[1].height);
            f.render_widget(Clear, drawer_rect);
            sidebar::draw_sidebar(f, app, drawer_rect);
        }
    }

    draw_bottom_bar(f, app, outer[2]);

    if app.modal.is_some() {
        modals::draw_modal(f, app, area);
    }
}

fn draw_top_bar(f: &mut Frame, app: &App, area: Rect) {
    let th = app.theme();
    let bg = th.sidebar;
    f.render_widget(Block::default().style(th.surface(bg)), area);

    let node_label = app
        .info
        .as_ref()
        .map(|i| i.node_name.as_str())
        .unwrap_or("local");
    let online_peers = app.peers.iter().filter(|p| p.is_local || p.online).count();
    let total_peers = app.peers.len().max(1);
    let total_aprs = app.total_pending_approvals();

    let mut left: Vec<Span> = vec![
        Span::styled("  ◆ wisp", th.accent_bold_on(bg)),
        Span::styled("  ", th.surface(bg)),
        Span::styled(format!("@{node_label}"), th.bold_on(bg)),
        Span::styled("  ", th.surface(bg)),
    ];

    if app.connected {
        left.push(Span::styled("● ", Style::default().fg(th.ok).bg(bg)));
        left.push(Span::styled(
            format!("live ({online_peers}/{total_peers})"),
            th.muted_on(bg),
        ));
    } else {
        left.push(Span::styled(
            format!("{} ", theme::spinner(app.tick)),
            Style::default().fg(th.warn).bg(bg),
        ));
        left.push(Span::styled(
            "reconnecting…",
            Style::default().fg(th.warn).bg(bg),
        ));
    }

    if total_aprs > 0 {
        left.push(Span::styled("  ", th.surface(bg)));
        left.push(Span::styled(
            format!(
                " ▲ {total_aprs} approval{} ",
                if total_aprs == 1 { "" } else { "s" }
            ),
            th.pill_warn(),
        ));
    }

    let unread_done = app.total_unread_done();
    if unread_done > 0 {
        left.push(Span::styled("  ", th.surface(bg)));
        left.push(Span::styled(
            format!(" ● {unread_done} done "),
            th.pill_accent(),
        ));
    }

    if !app.lan_pending.is_empty() {
        left.push(Span::styled("  ", th.surface(bg)));
        left.push(Span::styled(" LAN pair · F ", th.pill_accent()));
    }

    let right_spans: Vec<Span> = if !app.sidebar_visible || area.width < 88 {
        vec![
            Span::styled("^K", th.key_hint(bg)),
            Span::styled(" switch · ", th.muted_on(bg)),
            Span::styled("b", th.key_hint(bg)),
            Span::styled(" list · ", th.muted_on(bg)),
            Span::styled("T", th.key_hint(bg)),
            Span::styled(" theme · ", th.muted_on(bg)),
            Span::styled("?", th.key_hint(bg)),
            Span::styled(" help  ", th.muted_on(bg)),
        ]
    } else {
        vec![
            Span::styled("^K", th.key_hint(bg)),
            Span::styled(" switch · ", th.muted_on(bg)),
            Span::styled("F", th.key_hint(bg)),
            Span::styled(" fleet · ", th.muted_on(bg)),
            Span::styled("T", th.key_hint(bg)),
            Span::styled(" theme · ", th.muted_on(bg)),
            Span::styled("?", th.key_hint(bg)),
            Span::styled(" help  ", th.muted_on(bg)),
        ]
    };

    let right_w: u16 = right_spans
        .iter()
        .map(|s| s.content.chars().count())
        .sum::<usize>() as u16;

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Min(10),
            Constraint::Length(right_w.min(area.width / 2)),
        ])
        .split(area);

    f.render_widget(Paragraph::new(Line::from(left)).style(th.surface(bg)), cols[0]);
    f.render_widget(
        Paragraph::new(Line::from(right_spans)).style(th.surface(bg)),
        cols[1],
    );
}

fn draw_bottom_bar(f: &mut Frame, app: &App, area: Rect) {
    let th = app.theme();
    let bg = th.sidebar;
    f.render_widget(Block::default().style(th.surface(bg)), area);

    let k = |label: &'static str| Span::styled(label, th.key_hint(bg));
    let d = |label: &'static str| Span::styled(label, th.muted_on(bg));

    let hints: Vec<Span> = if app.leader_pending.is_some() {
        vec![
            Span::styled("  ", th.surface(bg)),
            Span::styled(" ^X ", th.pill_accent()),
            Span::styled("  ", th.surface(bg)),
            k("d"),
            d(" diff · "),
            k("a"),
            d(" archive · "),
            k("u"),
            d(" undo · "),
            k("n"),
            d(" new · "),
            k("f"),
            d(" fleet · "),
            k("m"),
            d(" config · "),
            k("e"),
            d(" editor · "),
            k("!"),
            d(" attn · "),
            k("j/k"),
            d(" ses · "),
            k("b"),
            d(" list · "),
            k("q"),
            d(" quit · "),
            k("?"),
            d(" help"),
        ]
    } else {
        match (&app.modal, app.input_mode, app.main_view) {
            (Some(_), _, _) => vec![
                Span::styled("  ", th.surface(bg)),
                k("↑↓/Tab"),
                d(" navigate · "),
                k("Enter"),
                d(" apply · "),
                k("Esc"),
                d(" close"),
            ],
            (None, InputMode::Insert, _) => vec![
                Span::styled("  ", th.surface(bg)),
                Span::styled(" TYPE ", th.pill_ok()),
                Span::styled("  ", th.surface(bg)),
                k("Enter"),
                d(" send · "),
                k("^J"),
                d(" newline · "),
                k("^K"),
                d(" switch · "),
                k("^X"),
                d(" actions · "),
                k("^G"),
                d(" editor · "),
                k("Esc"),
                d(" browse"),
            ],
            (None, InputMode::Filter, _) => vec![
                Span::styled("  ", th.surface(bg)),
                Span::styled(" FILTER ", th.pill_accent()),
                d("  type to filter · "),
                k("Enter"),
                d(" keep · "),
                k("Esc"),
                d(" clear"),
            ],
            (None, InputMode::Normal, MainView::Diff) => vec![
                Span::styled("  ", th.surface(bg)),
                Span::styled(" BROWSE ", th.pill_accent()),
                Span::styled("  ", th.surface(bg)),
                k("j/k"),
                d(" scroll · "),
                k("Tab"),
                d(" file · "),
                k("c"),
                d(" comment · "),
                k("r"),
                d(" reviewed · "),
                k("s"),
                d(" scope · "),
                k("C"),
                d(" commit · "),
                k("v"),
                d(" close"),
            ],
            (None, InputMode::Normal, MainView::Chat) => {
                if !app.active_approvals().is_empty() {
                    vec![
                        Span::styled("  ", th.surface(bg)),
                        Span::styled(
                            "a",
                            Style::default()
                                .fg(th.ok)
                                .bg(bg)
                                .add_modifier(Modifier::BOLD),
                        ),
                        d(" allow · "),
                        Span::styled(
                            "s",
                            Style::default()
                                .fg(th.accent)
                                .bg(bg)
                                .add_modifier(Modifier::BOLD),
                        ),
                        d(" session · "),
                        Span::styled(
                            "d",
                            Style::default()
                                .fg(th.danger)
                                .bg(bg)
                                .add_modifier(Modifier::BOLD),
                        ),
                        d(" deny · "),
                        k("D"),
                        d(" note · "),
                        k("I"),
                        d(" inspect · "),
                        k("?"),
                        d(" help"),
                    ]
                } else {
                    let nav_hint = match app.focus {
                        Focus::Sidebar => "session",
                        Focus::Timeline => "scroll",
                        Focus::Composer => "browse",
                    };
                    vec![
                        Span::styled("  ", th.surface(bg)),
                        Span::styled(" BROWSE ", th.pill_accent()),
                        Span::styled("  ", th.surface(bg)),
                        k("j/k"),
                        Span::styled(format!(" {nav_hint} · "), th.muted_on(bg)),
                        k("i/↵"),
                        d(" type · "),
                        k("e"),
                        d(" archive · "),
                        k("v"),
                        d(" diff · "),
                        k("^K"),
                        d(" switch · "),
                        k("^X"),
                        d(" actions · "),
                        k("?"),
                        d(" help"),
                    ]
                }
            }
        }
    };

    let right_span = if app.busy_ops > 0 {
        Span::styled(
            format!("{} working…  ", theme::spinner(app.tick)),
            th.accent_on(bg),
        )
    } else if let Some(ref toast) = app.toast {
        let style = if toast.is_error {
            Style::default()
                .fg(th.danger)
                .bg(bg)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(th.ok).bg(bg)
        };
        Span::styled(
            format!("{}  ", theme::truncate_chars(&toast.message, 44)),
            style,
        )
    } else {
        Span::styled(format!("{}  ", app.theme_mode.label()), th.muted_on(bg))
    };

    let rw = (right_span.content.chars().count() as u16).min(area.width / 2);
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(10), Constraint::Length(rw)])
        .split(area);
    f.render_widget(Paragraph::new(Line::from(hints)).style(th.surface(bg)), cols[0]);
    f.render_widget(
        Paragraph::new(Line::from(right_span)).style(th.surface(bg)),
        cols[1],
    );
}

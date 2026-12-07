pub mod main_pane;
pub mod modals;
pub mod sidebar;

use crate::state::{App, Focus, InputMode, MainView, UiRegions};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;

pub fn draw(f: &mut Frame, app: &mut App) {
    app.regions = UiRegions::default();
    let area = f.area();

    let outer = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // calm header
            Constraint::Min(8),    // body
            Constraint::Length(1), // persistent contextual footer + toast
        ])
        .split(area);

    draw_top_bar(f, app, outer[0]);

    let show_sidebar = app.sidebar_visible && area.width >= 88;
    if show_sidebar {
        let sidebar_w = if area.width >= 130 { 32 } else { 28 };
        let body = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(sidebar_w), Constraint::Min(40)])
            .split(outer[1]);
        sidebar::draw_sidebar(f, app, body[0]);
        main_pane::draw_main_pane(f, app, body[1]);
    } else {
        main_pane::draw_main_pane(f, app, outer[1]);
    }

    draw_bottom_bar(f, app, outer[2]);

    if app.modal.is_some() {
        modals::draw_modal(f, app, area);
    }
}

fn draw_top_bar(f: &mut Frame, app: &App, area: Rect) {
    let node_label = app
        .info
        .as_ref()
        .map(|i| i.node_name.as_str())
        .unwrap_or("local");
    let online_peers = app.peers.iter().filter(|p| p.is_local || p.online).count();
    let total_peers = app.peers.len().max(1);
    let total_aprs = app.total_pending_approvals();

    let mut left: Vec<Span> = vec![
        Span::styled(" wisp ", theme::pill_brand()),
        Span::raw(" "),
        Span::styled(format!("@{node_label}"), theme::bold()),
        Span::styled("  ", theme::dim()),
    ];

    if app.connected {
        left.push(Span::styled("● ", Style::default().fg(Color::Green)));
        left.push(Span::styled(
            format!("live ({online_peers}/{total_peers})"),
            theme::dim(),
        ));
    } else {
        left.push(Span::styled(
            format!("{} ", theme::spinner(app.tick)),
            Style::default().fg(Color::Yellow),
        ));
        left.push(Span::styled("reconnecting…", Style::default().fg(Color::Yellow)));
    }

    if total_aprs > 0 {
        left.push(Span::raw("  "));
        left.push(Span::styled(
            format!(" !{total_aprs} approval{} · ! ", if total_aprs == 1 { "" } else { "s" }),
            theme::pill_warn(),
        ));
    }

    if !app.lan_pending.is_empty() {
        left.push(Span::raw("  "));
        left.push(Span::styled(
            format!(" LAN pair request · F "),
            theme::pill_subtle(),
        ));
    }

    let right_hint = if !app.sidebar_visible || area.width < 88 {
        "[b] sidebar  [?] help "
    } else {
        "[F] fleet  [?] help "
    };

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Min(10),
            Constraint::Length(right_hint.len() as u16),
        ])
        .split(area);

    f.render_widget(Paragraph::new(Line::from(left)), cols[0]);
    f.render_widget(
        Paragraph::new(Line::from(Span::styled(right_hint, theme::dim()))),
        cols[1],
    );
}

fn draw_bottom_bar(f: &mut Frame, app: &App, area: Rect) {
    let hints: Vec<Span> = match (&app.modal, app.input_mode, app.main_view) {
        (Some(_), _, _) => vec![
            Span::styled(" [↑↓/Tab]", theme::key_hint()),
            Span::styled(" navigate  ", theme::dim()),
            Span::styled("[Enter]", theme::key_hint()),
            Span::styled(" apply  ", theme::dim()),
            Span::styled("[Esc]", theme::key_hint()),
            Span::styled(" close", theme::dim()),
        ],
        (None, InputMode::Insert, _) => vec![
            Span::styled(" INSERT ", theme::pill_ok()),
            Span::styled(" [Enter]", theme::key_hint()),
            Span::styled(" send  ", theme::dim()),
            Span::styled("[Alt+Enter]", theme::key_hint()),
            Span::styled(" newline  ", theme::dim()),
            Span::styled("[Tab]", theme::key_hint()),
            Span::styled(" steer  ", theme::dim()),
            Span::styled("[Esc]", theme::key_hint()),
            Span::styled(" normal", theme::dim()),
        ],
        (None, InputMode::Filter, _) => vec![
            Span::styled(" FILTER ", theme::pill_brand()),
            Span::styled(" type to search  ", theme::dim()),
            Span::styled("[Enter]", theme::key_hint()),
            Span::styled(" keep  ", theme::dim()),
            Span::styled("[Esc]", theme::key_hint()),
            Span::styled(" clear", theme::dim()),
        ],
        (None, InputMode::Normal, MainView::Diff) => vec![
            Span::styled(" [v]", theme::key_hint()),
            Span::styled(" chat  ", theme::dim()),
            Span::styled("[j/k]", theme::key_hint()),
            Span::styled(" file  ", theme::dim()),
            Span::styled("[PgUp/Dn]", theme::key_hint()),
            Span::styled(" scroll  ", theme::dim()),
            Span::styled("[C]", theme::key_hint()),
            Span::styled(" commit  ", theme::dim()),
            Span::styled("[P]", theme::key_hint()),
            Span::styled(" pull  ", theme::dim()),
            Span::styled("[u]", theme::key_hint()),
            Span::styled(" revert  ", theme::dim()),
            Span::styled("[r]", theme::key_hint()),
            Span::styled(" refresh", theme::dim()),
        ],
        (None, InputMode::Normal, MainView::Chat) => {
            if !app.active_approvals().is_empty() {
                vec![
                    Span::styled(" [a]", Style::default().fg(Color::Green).add_modifier(Modifier::BOLD)),
                    Span::styled(" allow once  ", theme::dim()),
                    Span::styled("[s]", Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)),
                    Span::styled(" allow session  ", theme::dim()),
                    Span::styled("[d]", Style::default().fg(Color::Red).add_modifier(Modifier::BOLD)),
                    Span::styled(" deny  ", theme::dim()),
                    Span::styled("[i]", theme::key_hint()),
                    Span::styled(" prompt  ", theme::dim()),
                    Span::styled("[c]", theme::key_hint()),
                    Span::styled(" config  ", theme::dim()),
                    Span::styled("[?]", theme::key_hint()),
                    Span::styled(" help", theme::dim()),
                ]
            } else {
                let nav_hint = match app.focus {
                    Focus::Sidebar => "session",
                    Focus::Timeline => "scroll",
                    Focus::Composer => "edit",
                };
                vec![
                    Span::styled(" [j/k]", theme::key_hint()),
                    Span::styled(format!(" {nav_hint}  "), theme::dim()),
                    Span::styled("[i]", theme::key_hint()),
                    Span::styled(" prompt  ", theme::dim()),
                    Span::styled("[c]", theme::key_hint()),
                    Span::styled(" config  ", theme::dim()),
                    Span::styled("[v]", theme::key_hint()),
                    Span::styled(" diff  ", theme::dim()),
                    Span::styled("[n]", theme::key_hint()),
                    Span::styled(" new  ", theme::dim()),
                    Span::styled("[m]", theme::key_hint()),
                    Span::styled(" move  ", theme::dim()),
                    Span::styled("[F]", theme::key_hint()),
                    Span::styled(" fleet  ", theme::dim()),
                    Span::styled("[?]", theme::key_hint()),
                    Span::styled(" help", theme::dim()),
                ]
            }
        }
    };

    let right_span = if app.busy_ops > 0 {
        Some(Span::styled(
            format!(" {} working… ", theme::spinner(app.tick)),
            Style::default().fg(Color::Cyan),
        ))
    } else if let Some(ref toast) = app.toast {
        let style = if toast.is_error {
            Style::default().fg(Color::Red).add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(Color::Green)
        };
        Some(Span::styled(
            format!(" {} ", theme::truncate_chars(&toast.message, 46)),
            style,
        ))
    } else {
        None
    };

    if let Some(rs) = right_span {
        let rw = (rs.content.chars().count() as u16).min(area.width / 2);
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Min(10), Constraint::Length(rw)])
            .split(area);
        f.render_widget(Paragraph::new(Line::from(hints)), cols[0]);
        f.render_widget(Paragraph::new(Line::from(rs)), cols[1]);
    } else {
        f.render_widget(Paragraph::new(Line::from(hints)), area);
    }
}

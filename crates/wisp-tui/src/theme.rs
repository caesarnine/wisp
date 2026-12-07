use ratatui::style::{Color, Modifier, Style};
use wisp_proto::{DriverDescriptor, DriverHealth, SessionState};

pub const SPINNER_FRAMES: &[&str] = &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

pub fn spinner(tick: u64) -> &'static str {
    SPINNER_FRAMES[(tick as usize) % SPINNER_FRAMES.len()]
}

// Adaptive styles — never hardcode bare White/Black text on transparent backgrounds
// so the TUI looks sharp in dark, light, Solarized, Catppuccin, and translucent terminals.

pub fn primary() -> Style {
    Style::default().fg(Color::Reset)
}

pub fn bold() -> Style {
    Style::default()
        .fg(Color::Reset)
        .add_modifier(Modifier::BOLD)
}

pub fn dim() -> Style {
    Style::default().add_modifier(Modifier::DIM)
}

pub fn italic_dim() -> Style {
    Style::default().add_modifier(Modifier::DIM | Modifier::ITALIC)
}

pub fn accent() -> Style {
    Style::default().fg(Color::Cyan)
}

pub fn accent_bold() -> Style {
    Style::default()
        .fg(Color::Cyan)
        .add_modifier(Modifier::BOLD)
}

pub fn border_focused() -> Style {
    Style::default().fg(Color::Cyan)
}

pub fn border_unfocused() -> Style {
    Style::default().add_modifier(Modifier::DIM)
}

pub fn selected_focused() -> Style {
    Style::default().add_modifier(Modifier::REVERSED | Modifier::BOLD)
}

pub fn selected_unfocused() -> Style {
    Style::default().add_modifier(Modifier::BOLD)
}

pub fn pill_brand() -> Style {
    Style::default()
        .fg(Color::Black)
        .bg(Color::Cyan)
        .add_modifier(Modifier::BOLD)
}

pub fn pill_warn() -> Style {
    Style::default()
        .fg(Color::Black)
        .bg(Color::Yellow)
        .add_modifier(Modifier::BOLD)
}

pub fn pill_danger() -> Style {
    Style::default()
        .fg(Color::White)
        .bg(Color::Red)
        .add_modifier(Modifier::BOLD)
}

pub fn pill_ok() -> Style {
    Style::default()
        .fg(Color::Black)
        .bg(Color::Green)
        .add_modifier(Modifier::BOLD)
}

pub fn pill_subtle() -> Style {
    Style::default()
        .fg(Color::Cyan)
        .add_modifier(Modifier::BOLD)
}

pub fn key_hint() -> Style {
    Style::default()
        .fg(Color::Cyan)
        .add_modifier(Modifier::BOLD)
}

pub fn state_indicator(state: SessionState, tick: u64) -> (&'static str, Style) {
    match state {
        SessionState::Running => (spinner(tick), Style::default().fg(Color::Green)),
        SessionState::Idle => ("●", Style::default().fg(Color::Cyan)),
        SessionState::WaitingApproval => (
            "▲",
            Style::default()
                .fg(Color::Yellow)
                .add_modifier(Modifier::BOLD),
        ),
        SessionState::Migrating => ("⇄", Style::default().fg(Color::Magenta)),
        SessionState::Failed => ("✗", Style::default().fg(Color::Red)),
        SessionState::Cold => ("○", dim()),
        SessionState::Moved => ("→", dim()),
    }
}

pub fn state_label(state: SessionState) -> &'static str {
    match state {
        SessionState::Cold => "paused",
        SessionState::Running => "running",
        SessionState::Idle => "idle",
        SessionState::WaitingApproval => "needs approval",
        SessionState::Migrating => "moving",
        SessionState::Moved => "moved",
        SessionState::Failed => "failed",
    }
}

pub fn health_indicator(health: DriverHealth) -> (&'static str, Style, &'static str) {
    match health {
        DriverHealth::Ready => ("✓", Style::default().fg(Color::Green), "ready"),
        DriverHealth::NeedsAuth => ("!", Style::default().fg(Color::Yellow), "needs login"),
        DriverHealth::Broken => ("✗", Style::default().fg(Color::Red), "broken"),
        DriverHealth::NotInstalled => ("–", dim(), "not installed"),
    }
}

pub fn format_permission_mode(mode: Option<&str>) -> String {
    match mode.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") => "Default".into(),
        Some("ask") | Some("manual") => "Ask".into(),
        Some("accept_edits") | Some("acceptedits") => "Accept Edits".into(),
        Some("auto") => "Auto".into(),
        Some("bypass") | Some("full_access") | Some("bypasspermissions") => {
            "No Restrictions".into()
        }
        Some("plan") => "Plan".into(),
        Some(other) => other.to_string(),
    }
}

pub fn permission_mode_desc(mode: &str) -> &'static str {
    match mode.trim().to_ascii_lowercase().as_str() {
        "" => "Follow agent's local config",
        "ask" | "manual" => "Prompt before tools and commands",
        "accept_edits" | "acceptedits" => "Auto-approve file edits; ask before commands",
        "auto" => "Let agent review and approve safe actions",
        "bypass" | "full_access" => "Skip all prompts and sandbox checks",
        "plan" => "Read-only planning mode",
        _ => "",
    }
}

pub fn format_effort(effort: Option<&str>) -> String {
    match effort.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") => "Default".into(),
        Some("off") => "Off".into(),
        Some("minimal") => "Minimal".into(),
        Some("low") => "Low".into(),
        Some("medium") => "Medium".into(),
        Some("high") => "High".into(),
        Some("xhigh") => "Extra High".into(),
        Some("max") => "Max".into(),
        Some(other) => other.to_string(),
    }
}

pub fn format_model_label(desc: Option<&DriverDescriptor>, model: Option<&str>) -> String {
    let Some(m) = model.filter(|s| !s.trim().is_empty()) else {
        return "Default".into();
    };
    if let Some(d) = desc {
        if let Some(opt) = d.models.iter().find(|o| o.id == m) {
            return opt.label.clone();
        }
    }
    m.to_string()
}

pub fn short_workspace(path: &str) -> String {
    let cleaned = path.trim_end_matches("/.").trim_end_matches('/');
    if cleaned.is_empty() || cleaned == "." {
        return ".".into();
    }
    let parts: Vec<&str> = cleaned.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 2 {
        cleaned.to_string()
    } else {
        format!("…/{}", parts[parts.len() - 1])
    }
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        let trimmed: String = head.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{trimmed}…")
    } else {
        head
    }
}

pub fn italic() -> Style {
    Style::default()
        .fg(Color::Reset)
        .add_modifier(Modifier::ITALIC)
}

pub fn unread_dot() -> Style {
    Style::default()
        .fg(Color::Cyan)
        .add_modifier(Modifier::BOLD)
}

pub fn format_time_hm(ms: i64) -> String {
    if ms <= 0 {
        return String::new();
    }
    let secs = ms / 1000;
    #[cfg(unix)]
    {
        let t = secs as libc::time_t;
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        let res = unsafe { libc::localtime_r(&t, &mut tm) };
        if !res.is_null() {
            return format!("{:02}:{:02}", tm.tm_hour, tm.tm_min);
        }
    }
    let total_secs = secs.rem_euclid(86_400);
    let h = total_secs / 3600;
    let m = (total_secs % 3600) / 60;
    format!("{h:02}:{m:02}")
}

/// Multi-token fuzzy matcher returning a lower-is-better score, or `None` if unmatched.
pub fn fuzzy_score(haystack: &str, query: &str) -> Option<u32> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Some(0);
    }
    let hay = haystack.to_ascii_lowercase();
    let mut score = 0u32;
    for tok in q.split_whitespace() {
        if let Some(idx) = hay.find(tok) {
            let boundary = idx == 0
                || hay[..idx]
                    .chars()
                    .next_back()
                    .map(|c| matches!(c, ' ' | '/' | '.' | '_' | '@' | '-'))
                    .unwrap_or(false);
            score += if boundary { idx as u32 } else { 14 + idx as u32 };
            continue;
        }
        let mut it = hay.chars().enumerate();
        let mut first = None;
        let mut prev = None;
        let mut gaps = 0u32;
        for tc in tok.chars() {
            let mut found = None;
            for (i, hc) in it.by_ref() {
                if hc == tc {
                    found = Some(i);
                    break;
                }
            }
            let pos = found?;
            if first.is_none() {
                first = Some(pos);
            }
            if let Some(p) = prev {
                gaps = gaps.saturating_add((pos.saturating_sub(p).saturating_sub(1)) as u32);
            }
            prev = Some(pos);
        }
        score += 50 + gaps.saturating_mul(2) + (first.unwrap_or(0) as u32) / 2;
    }
    Some(score)
}

pub fn format_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

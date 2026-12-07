use ratatui::style::{Color, Modifier, Style};
use wisp_proto::{DriverDescriptor, DriverHealth, SessionState};

pub const SPINNER_FRAMES: &[&str] = &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

pub fn spinner(tick: u64) -> &'static str {
    SPINNER_FRAMES[(tick as usize) % SPINNER_FRAMES.len()]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeMode {
    StudioDark,
    StudioLight,
    Ansi,
}

impl ThemeMode {
    pub fn detect() -> Self {
        if let Ok(v) = std::env::var("WISP_TUI_THEME") {
            if let Some(m) = Self::from_arg(&v) {
                return m;
            }
        }
        if std::env::var_os("NO_COLOR")
            .map(|v| !v.is_empty())
            .unwrap_or(false)
        {
            return Self::Ansi;
        }
        if let Ok(term) = std::env::var("TERM") {
            if term.eq_ignore_ascii_case("dumb") {
                return Self::Ansi;
            }
        }
        if let Ok(fgbg) = std::env::var("COLORFGBG") {
            if let Some(bg_num) = fgbg
                .rsplit(';')
                .next()
                .and_then(|s| s.trim().parse::<u8>().ok())
            {
                // Standard light terminal background indices (7 = white, 15 = bright white)
                if bg_num == 7 || bg_num >= 15 {
                    return Self::StudioLight;
                }
            }
        }
        Self::StudioDark
    }

    pub fn from_arg(arg: &str) -> Option<Self> {
        match arg.trim().to_ascii_lowercase().as_str() {
            "dark" | "studio-dark" | "studiodark" => Some(Self::StudioDark),
            "light" | "studio-light" | "studiolight" => Some(Self::StudioLight),
            "ansi" | "plain" | "reset" | "none" => Some(Self::Ansi),
            _ => None,
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::StudioDark => Self::StudioLight,
            Self::StudioLight => Self::Ansi,
            Self::Ansi => Self::StudioDark,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::StudioDark => "Dark",
            Self::StudioLight => "Light",
            Self::Ansi => "ANSI",
        }
    }
}

/// Tonal surface-layered palette inspired by OpenCode / Herdr / Codex CLI.
#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub mode: ThemeMode,

    // Layered surfaces
    pub canvas: Color,
    pub sidebar: Color,
    pub card: Color,
    pub modal_bg: Color,
    pub user_bubble: Color,
    pub selected: Color,
    pub code_bg: Color,
    pub approval_bg: Color,
    pub envelope_bg: Color,
    pub diff_add_bg: Color,
    pub diff_del_bg: Color,
    pub chip_bg: Color,
    pub pill_accent_bg: Color,
    pub pill_ok_bg: Color,
    pub pill_warn_bg: Color,
    pub pill_danger_bg: Color,

    // Hairlines
    pub hairline: Color,
    pub hairline_focus: Color,

    // Typography inks
    pub ink: Color,
    pub ink_2: Color,
    pub muted: Color,

    // Semantic accents
    pub accent: Color,
    pub ok: Color,
    pub warn: Color,
    pub danger: Color,
    pub violet: Color,

    // High-contrast ink on solid accent CTAs
    pub on_ok: Color,
}

impl Theme {
    pub fn for_mode(mode: ThemeMode) -> Self {
        match mode {
            ThemeMode::StudioDark => Self {
                mode,
                canvas: Color::Rgb(13, 15, 20),
                sidebar: Color::Rgb(18, 21, 29),
                card: Color::Rgb(23, 27, 38),
                modal_bg: Color::Rgb(23, 27, 38),
                user_bubble: Color::Rgb(23, 27, 38),
                selected: Color::Rgb(31, 38, 54),
                code_bg: Color::Rgb(19, 23, 33),
                approval_bg: Color::Rgb(37, 30, 18),
                envelope_bg: Color::Rgb(19, 29, 46),
                diff_add_bg: Color::Rgb(18, 36, 26),
                diff_del_bg: Color::Rgb(44, 21, 26),
                chip_bg: Color::Rgb(27, 32, 46),
                pill_accent_bg: Color::Rgb(24, 42, 70),
                pill_ok_bg: Color::Rgb(18, 44, 30),
                pill_warn_bg: Color::Rgb(54, 41, 18),
                pill_danger_bg: Color::Rgb(58, 23, 29),
                hairline: Color::Rgb(37, 43, 59),
                hairline_focus: Color::Rgb(68, 96, 148),
                ink: Color::Rgb(232, 236, 244),
                ink_2: Color::Rgb(148, 157, 178),
                muted: Color::Rgb(92, 100, 120),
                accent: Color::Rgb(96, 165, 250),
                ok: Color::Rgb(74, 222, 128),
                warn: Color::Rgb(251, 191, 36),
                danger: Color::Rgb(248, 113, 113),
                violet: Color::Rgb(167, 139, 250),
                on_ok: Color::Rgb(10, 22, 15),
            },
            ThemeMode::StudioLight => Self {
                mode,
                canvas: Color::Rgb(252, 252, 251),
                sidebar: Color::Rgb(242, 244, 247),
                card: Color::Rgb(243, 245, 249),
                modal_bg: Color::Rgb(255, 255, 255),
                user_bubble: Color::Rgb(238, 242, 248),
                selected: Color::Rgb(229, 238, 253),
                code_bg: Color::Rgb(234, 238, 245),
                approval_bg: Color::Rgb(254, 247, 232),
                envelope_bg: Color::Rgb(236, 244, 255),
                diff_add_bg: Color::Rgb(232, 248, 238),
                diff_del_bg: Color::Rgb(254, 238, 240),
                chip_bg: Color::Rgb(236, 240, 247),
                pill_accent_bg: Color::Rgb(224, 236, 254),
                pill_ok_bg: Color::Rgb(220, 247, 230),
                pill_warn_bg: Color::Rgb(254, 238, 198),
                pill_danger_bg: Color::Rgb(254, 226, 228),
                hairline: Color::Rgb(223, 227, 235),
                hairline_focus: Color::Rgb(147, 180, 246),
                ink: Color::Rgb(20, 23, 31),
                ink_2: Color::Rgb(86, 94, 112),
                muted: Color::Rgb(134, 142, 160),
                accent: Color::Rgb(37, 99, 235),
                ok: Color::Rgb(21, 128, 61),
                warn: Color::Rgb(180, 83, 9),
                danger: Color::Rgb(220, 38, 38),
                violet: Color::Rgb(124, 58, 237),
                on_ok: Color::Rgb(255, 255, 255),
            },
            ThemeMode::Ansi => Self {
                mode,
                canvas: Color::Reset,
                sidebar: Color::Reset,
                card: Color::Reset,
                modal_bg: Color::Reset,
                user_bubble: Color::Reset,
                selected: Color::Reset,
                code_bg: Color::Reset,
                approval_bg: Color::Reset,
                envelope_bg: Color::Reset,
                diff_add_bg: Color::Reset,
                diff_del_bg: Color::Reset,
                chip_bg: Color::Reset,
                pill_accent_bg: Color::Reset,
                pill_ok_bg: Color::Reset,
                pill_warn_bg: Color::Reset,
                pill_danger_bg: Color::Reset,
                hairline: Color::DarkGray,
                hairline_focus: Color::Cyan,
                ink: Color::Reset,
                ink_2: Color::Reset,
                muted: Color::DarkGray,
                accent: Color::Cyan,
                ok: Color::Green,
                warn: Color::Yellow,
                danger: Color::Red,
                violet: Color::Magenta,
                on_ok: Color::Black,
            },
        }
    }

    pub fn is_ansi(&self) -> bool {
        self.mode == ThemeMode::Ansi
    }

    pub fn surface(&self, bg: Color) -> Style {
        Style::default().fg(self.ink).bg(bg)
    }

    pub fn text(&self) -> Style {
        Style::default().fg(self.ink)
    }

    pub fn text_on(&self, bg: Color) -> Style {
        Style::default().fg(self.ink).bg(bg)
    }

    pub fn bold(&self) -> Style {
        Style::default()
            .fg(self.ink)
            .add_modifier(Modifier::BOLD)
    }

    pub fn bold_on(&self, bg: Color) -> Style {
        Style::default()
            .fg(self.ink)
            .bg(bg)
            .add_modifier(Modifier::BOLD)
    }

    pub fn secondary_on(&self, bg: Color) -> Style {
        Style::default().fg(self.ink_2).bg(bg)
    }

    pub fn muted(&self) -> Style {
        if self.is_ansi() {
            Style::default().add_modifier(Modifier::DIM)
        } else {
            Style::default().fg(self.muted)
        }
    }

    pub fn muted_on(&self, bg: Color) -> Style {
        if self.is_ansi() {
            Style::default().bg(bg).add_modifier(Modifier::DIM)
        } else {
            Style::default().fg(self.muted).bg(bg)
        }
    }

    pub fn italic(&self) -> Style {
        Style::default()
            .fg(self.ink)
            .add_modifier(Modifier::ITALIC)
    }

    pub fn italic_muted(&self) -> Style {
        if self.is_ansi() {
            Style::default().add_modifier(Modifier::DIM | Modifier::ITALIC)
        } else {
            Style::default()
                .fg(self.muted)
                .add_modifier(Modifier::ITALIC)
        }
    }

    pub fn italic_muted_on(&self, bg: Color) -> Style {
        if self.is_ansi() {
            Style::default()
                .bg(bg)
                .add_modifier(Modifier::DIM | Modifier::ITALIC)
        } else {
            Style::default()
                .fg(self.muted)
                .bg(bg)
                .add_modifier(Modifier::ITALIC)
        }
    }

    pub fn accent(&self) -> Style {
        Style::default().fg(self.accent)
    }

    pub fn accent_on(&self, bg: Color) -> Style {
        Style::default().fg(self.accent).bg(bg)
    }

    pub fn accent_bold_on(&self, bg: Color) -> Style {
        Style::default()
            .fg(self.accent)
            .bg(bg)
            .add_modifier(Modifier::BOLD)
    }

    pub fn hairline_on(&self, bg: Color) -> Style {
        if self.is_ansi() {
            Style::default().bg(bg).add_modifier(Modifier::DIM)
        } else {
            Style::default().fg(self.hairline).bg(bg)
        }
    }

    pub fn modal_border(&self, accent_override: Option<Color>) -> Style {
        let fg = accent_override.unwrap_or(self.hairline_focus);
        Style::default().fg(fg).bg(self.modal_bg)
    }

    pub fn selected_text(&self, focused: bool) -> Style {
        if self.is_ansi() {
            if focused {
                Style::default().add_modifier(Modifier::REVERSED | Modifier::BOLD)
            } else {
                Style::default().add_modifier(Modifier::BOLD)
            }
        } else {
            Style::default()
                .fg(self.ink)
                .bg(self.selected)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn chip(&self, fg: Color) -> Style {
        Style::default().fg(fg).bg(self.chip_bg)
    }

    pub fn chip_bold(&self, fg: Color) -> Style {
        Style::default()
            .fg(fg)
            .bg(self.chip_bg)
            .add_modifier(Modifier::BOLD)
    }

    pub fn pill_accent(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.accent)
                .bg(self.pill_accent_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn pill_ok(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Black)
                .bg(Color::Green)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.ok)
                .bg(self.pill_ok_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn pill_warn(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Black)
                .bg(Color::Yellow)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.warn)
                .bg(self.pill_warn_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn pill_danger(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::White)
                .bg(Color::Red)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.danger)
                .bg(self.pill_danger_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn btn_primary_ok(&self) -> Style {
        Style::default()
            .fg(self.on_ok)
            .bg(self.ok)
            .add_modifier(Modifier::BOLD)
    }

    pub fn btn_secondary_accent(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Black)
                .bg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.accent)
                .bg(self.pill_accent_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn btn_secondary_danger(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::White)
                .bg(Color::Red)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.danger)
                .bg(self.pill_danger_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn btn_neutral(&self) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.ink)
                .bg(self.chip_bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn key_hint(&self, bg: Color) -> Style {
        if self.is_ansi() {
            Style::default()
                .fg(Color::Cyan)
                .bg(bg)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
                .fg(self.ink_2)
                .bg(bg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn inline_code(&self) -> Style {
        Style::default().fg(self.accent).bg(self.code_bg)
    }

    pub fn unread_dot(&self, bg: Color) -> Style {
        Style::default()
            .fg(self.accent)
            .bg(bg)
            .add_modifier(Modifier::BOLD)
    }

    pub fn state_indicator(&self, state: SessionState, tick: u64, bg: Color) -> (&'static str, Style) {
        match state {
            SessionState::Running => (spinner(tick), Style::default().fg(self.ok).bg(bg)),
            SessionState::Idle => ("●", Style::default().fg(self.accent).bg(bg)),
            SessionState::WaitingApproval => (
                "▲",
                Style::default()
                    .fg(self.warn)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            SessionState::Migrating => ("⇄", Style::default().fg(self.violet).bg(bg)),
            SessionState::Failed => (
                "✗",
                Style::default()
                    .fg(self.danger)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            SessionState::Cold => ("○", self.muted_on(bg)),
            SessionState::Moved => ("→", self.muted_on(bg)),
        }
    }

    pub fn state_pill(&self, state: SessionState, tick: u64) -> (String, Style) {
        let label = state_label(state);
        match state {
            SessionState::WaitingApproval => (format!(" ▲ {label} "), self.pill_warn()),
            SessionState::Running => (format!(" {} {label} ", spinner(tick)), self.pill_ok()),
            SessionState::Failed => (format!(" ✗ {label} "), self.pill_danger()),
            SessionState::Migrating => (
                format!(" ⇄ {label} "),
                self.chip_bold(self.violet),
            ),
            SessionState::Idle => (format!(" ● {label} "), self.chip(self.ink_2)),
            SessionState::Cold => (format!(" ○ {label} "), self.chip(self.muted)),
            SessionState::Moved => (format!(" → {label} "), self.chip(self.muted)),
        }
    }

    pub fn health_indicator(
        &self,
        health: DriverHealth,
        bg: Color,
    ) -> (&'static str, Style, &'static str) {
        match health {
            DriverHealth::Ready => ("✓", Style::default().fg(self.ok).bg(bg), "ready"),
            DriverHealth::NeedsAuth => ("!", Style::default().fg(self.warn).bg(bg), "needs login"),
            DriverHealth::Broken => ("✗", Style::default().fg(self.danger).bg(bg), "broken"),
            DriverHealth::NotInstalled => ("–", self.muted_on(bg), "not installed"),
        }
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

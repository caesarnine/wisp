use anyhow::{Context, Result};
use crossterm::event::{Event, EventStream, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use crossterm::ExecutableCommand;
use futures_util::{SinkExt, StreamExt};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, List, ListItem, ListState, Paragraph, Wrap};
use std::collections::HashMap;
use std::io::stdout;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use wisp_proto::{
    ApprovalDecision, DeltaChannel, EventKind, EventRecord, NodeInfo, PendingApproval, PromptMode,
    SessionId, SessionState, SessionSummary, WsClientMessage, WsServerMessage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputMode {
    Normal,
    Insert,
}

struct App {
    base_url: String,
    http: reqwest::Client,
    info: Option<NodeInfo>,
    sessions: Vec<SessionSummary>,
    selected: usize,
    events: HashMap<SessionId, Vec<EventRecord>>,
    approvals: HashMap<SessionId, Vec<PendingApproval>>,
    input_mode: InputMode,
    prompt_mode: PromptMode,
    input_buf: String,
    scroll_offset: u16,
    auto_follow: bool,
    connected: bool,
    status_msg: String,
    spawn_driver_idx: usize,
}

impl App {
    fn new(base_url: String) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            http: reqwest::Client::new(),
            info: None,
            sessions: Vec::new(),
            selected: 0,
            events: HashMap::new(),
            approvals: HashMap::new(),
            input_mode: InputMode::Normal,
            prompt_mode: PromptMode::FollowUp,
            input_buf: String::new(),
            scroll_offset: 0,
            auto_follow: true,
            connected: false,
            status_msg: "Connecting to wisp daemon…".into(),
            spawn_driver_idx: 0,
        }
    }

    fn active_session(&self) -> Option<&SessionSummary> {
        self.sessions.get(self.selected)
    }

    fn active_session_id(&self) -> Option<String> {
        self.active_session().map(|s| s.session_id.clone())
    }

    fn upsert_session(&mut self, summary: SessionSummary) {
        let prev_active = self.active_session_id();
        if let Some(existing) = self
            .sessions
            .iter_mut()
            .find(|s| s.session_id == summary.session_id)
        {
            *existing = summary;
        } else {
            self.sessions.push(summary);
        }
        self.sessions
            .sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        if let Some(prev) = prev_active {
            if let Some(idx) = self.sessions.iter().position(|s| s.session_id == prev) {
                self.selected = idx;
            }
        }
        if self.selected >= self.sessions.len() && !self.sessions.is_empty() {
            self.selected = self.sessions.len() - 1;
        }
    }

    fn merge_events(&mut self, session_id: &str, incoming: Vec<EventRecord>) {
        let entry = self.events.entry(session_id.to_string()).or_default();
        for ev in incoming {
            if !entry.iter().any(|e| e.seq == ev.seq) {
                entry.push(ev);
            }
        }
        entry.sort_by_key(|e| e.seq);
    }

    async fn fetch_initial(&mut self) -> Result<()> {
        let info: NodeInfo = self
            .http
            .get(format!("{}/api/info", self.base_url))
            .send()
            .await
            .context("could not reach wisp daemon — start it with `wisp daemon`")?
            .json()
            .await?;
        self.info = Some(info);

        let sessions: Vec<SessionSummary> = self
            .http
            .get(format!("{}/api/sessions", self.base_url))
            .send()
            .await?
            .json()
            .await?;
        self.sessions = sessions;
        if let Some(sid) = self.active_session_id() {
            self.load_session_details(&sid).await?;
        }
        self.status_msg = "Ready · Press [n] new session, [i] prompt, [a/d] approve/deny, [q] quit".into();
        Ok(())
    }

    async fn load_session_details(&mut self, session_id: &str) -> Result<()> {
        let after_seq = self
            .events
            .get(session_id)
            .and_then(|v| v.last())
            .map(|e| e.seq)
            .unwrap_or(0);
        let events: Vec<EventRecord> = self
            .http
            .get(format!(
                "{}/api/sessions/{}/events?after_seq={}",
                self.base_url, session_id, after_seq
            ))
            .send()
            .await?
            .json()
            .await?;
        self.merge_events(session_id, events);

        let approvals: Vec<PendingApproval> = self
            .http
            .get(format!(
                "{}/api/sessions/{}/approvals",
                self.base_url, session_id
            ))
            .send()
            .await?
            .json()
            .await?;
        self.approvals.insert(session_id.to_string(), approvals);
        Ok(())
    }

    async fn spawn_session(&mut self) {
        let driver = self
            .info
            .as_ref()
            .and_then(|i| i.drivers.get(self.spawn_driver_idx))
            .map(|d| d.name.clone())
            .unwrap_or_else(|| "mock".into());
        let body = serde_json::json!({
            "title": format!("{driver} session"),
            "driver": driver,
            "workspace": { "path": "." },
            "initial_prompt": if driver == "mock" {
                Some("Inspect the workspace and summarize current status")
            } else {
                None::<&str>
            }
        });
        match self
            .http
            .post(format!("{}/api/sessions", self.base_url))
            .json(&body)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(sum) = resp.json::<SessionSummary>().await {
                    let sid = sum.session_id.clone();
                    self.upsert_session(sum);
                    if let Some(idx) = self.sessions.iter().position(|s| s.session_id == sid) {
                        self.selected = idx;
                    }
                    let _ = self.load_session_details(&sid).await;
                    self.status_msg = format!("Spawned {sid} ({driver})");
                }
            }
            Ok(resp) => {
                self.status_msg = format!("Spawn failed: HTTP {}", resp.status());
            }
            Err(e) => {
                self.status_msg = format!("Spawn error: {e}");
            }
        }
    }

    async fn send_prompt(&mut self) {
        let text = self.input_buf.trim().to_string();
        if text.is_empty() {
            return;
        }
        let Some(sid) = self.active_session_id() else {
            self.status_msg = "No session selected — press [n] to spawn one".into();
            return;
        };
        self.input_buf.clear();
        let body = serde_json::json!({
            "text": text,
            "mode": self.prompt_mode,
            "source": "tui",
        });
        match self
            .http
            .post(format!("{}/api/sessions/{}/prompt", self.base_url, sid))
            .json(&body)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                self.auto_follow = true;
                self.status_msg = format!("Prompt sent ({:?})", self.prompt_mode);
            }
            Ok(r) => {
                self.status_msg = format!("Send failed: HTTP {}", r.status());
            }
            Err(e) => {
                self.status_msg = format!("Send error: {e}");
            }
        }
    }

    async fn resolve_first_approval(&mut self, decision: ApprovalDecision) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        let Some(apr) = self.approvals.get(&sid).and_then(|v| v.first()).cloned() else {
            self.status_msg = "No pending approvals on this session".into();
            return;
        };
        let body = serde_json::json!({
            "decision": decision,
            "resolved_by": "wisp-tui",
        });
        match self
            .http
            .post(format!(
                "{}/api/sessions/{}/approvals/{}",
                self.base_url, sid, apr.approval_id
            ))
            .json(&body)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                let _ = self.load_session_details(&sid).await;
                self.status_msg = format!("Resolved approval {}", apr.approval_id);
            }
            Ok(r) => {
                let _ = self.load_session_details(&sid).await;
                self.status_msg = format!("Approval conflict/error: HTTP {}", r.status());
            }
            Err(e) => {
                self.status_msg = format!("Approval error: {e}");
            }
        }
    }

    async fn hibernate_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        match self
            .http
            .post(format!("{}/api/sessions/{}/hibernate", self.base_url, sid))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                self.status_msg = format!("Hibernated {sid} (cold)");
            }
            Ok(r) => self.status_msg = format!("Hibernate failed: HTTP {}", r.status()),
            Err(e) => self.status_msg = format!("Hibernate error: {e}"),
        }
    }

    async fn interrupt_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        let _ = self
            .http
            .post(format!("{}/api/sessions/{}/interrupt", self.base_url, sid))
            .send()
            .await;
        self.status_msg = format!("Interrupted {sid}");
    }

    async fn fork_active(&mut self) {
        let Some(sid) = self.active_session_id() else {
            return;
        };
        match self
            .http
            .post(format!("{}/api/sessions/{}/fork", self.base_url, sid))
            .json(&serde_json::json!({}))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                if let Ok(forked) = r.json::<SessionSummary>().await {
                    let new_id = forked.session_id.clone();
                    self.upsert_session(forked);
                    if let Some(idx) = self.sessions.iter().position(|s| s.session_id == new_id) {
                        self.selected = idx;
                    }
                    let _ = self.load_session_details(&new_id).await;
                    self.status_msg = format!("Forked into {new_id}");
                }
            }
            Ok(r) => self.status_msg = format!("Fork failed: HTTP {}", r.status()),
            Err(e) => self.status_msg = format!("Fork error: {e}"),
        }
    }
}

pub async fn run_tui(daemon_url: String) -> Result<()> {
    let mut app = App::new(daemon_url.clone());
    app.fetch_initial().await?;

    let (ws_tx, mut ws_rx) = mpsc::channel::<Option<WsServerMessage>>(512);
    spawn_ws_listener(daemon_url, ws_tx);

    enable_raw_mode()?;
    let mut out = stdout();
    out.execute(EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(out);
    let mut terminal = Terminal::new(backend)?;

    let res = run_event_loop(&mut terminal, &mut app, &mut ws_rx).await;

    disable_raw_mode()?;
    terminal.backend_mut().execute(LeaveAlternateScreen)?;
    terminal.show_cursor()?;
    res
}

fn spawn_ws_listener(base_url: String, tx: mpsc::Sender<Option<WsServerMessage>>) {
    let ws_url = base_url
        .trim_end_matches('/')
        .replacen("http://", "ws://", 1)
        .replacen("https://", "wss://", 1)
        + "/ws";

    tokio::spawn(async move {
        loop {
            match tokio_tungstenite::connect_async(&ws_url).await {
                Ok((stream, _)) => {
                    let (mut write, mut read) = stream.split();
                    let sub = serde_json::to_string(&WsClientMessage::SubscribeAll).unwrap();
                    let _ = write.send(WsMessage::Text(sub.into())).await;
                    let _ = tx.send(Some(WsServerMessage::Pong)).await;

                    while let Some(msg) = read.next().await {
                        match msg {
                            Ok(WsMessage::Text(txt)) => {
                                if let Ok(frame) = serde_json::from_str::<WsServerMessage>(&txt) {
                                    if tx.send(Some(frame)).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            Ok(WsMessage::Close(_)) | Err(_) => break,
                            _ => {}
                        }
                    }
                    let _ = tx.send(None).await;
                }
                Err(_) => {
                    let _ = tx.send(None).await;
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

async fn run_event_loop(
    terminal: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    app: &mut App,
    ws_rx: &mut mpsc::Receiver<Option<WsServerMessage>>,
) -> Result<()> {
    let mut term_events = EventStream::new();
    let mut tick = tokio::time::interval(Duration::from_millis(80));

    loop {
        terminal.draw(|f| draw_ui(f, app))?;

        tokio::select! {
            _ = tick.tick() => {}
            ws_item = ws_rx.recv() => {
                match ws_item {
                    Some(Some(WsServerMessage::Pong)) => {
                        app.connected = true;
                    }
                    Some(Some(WsServerMessage::SessionUpdated { session })) => {
                        app.connected = true;
                        app.upsert_session(session);
                    }
                    Some(Some(WsServerMessage::Event { event })) => {
                        app.connected = true;
                        let sid = event.session_id.clone();
                        let refresh_apr = matches!(
                            event.kind,
                            EventKind::ApprovalRequested { .. } | EventKind::ApprovalResolved { .. }
                        );
                        app.merge_events(&sid, vec![event]);
                        if refresh_apr {
                            let _ = app.load_session_details(&sid).await;
                        }
                    }
                    Some(None) => {
                        app.connected = false;
                    }
                    _ => {}
                }
            }
            ev = term_events.next() => {
                let Some(Ok(ev)) = ev else { break; };
                if let Event::Key(key) = ev {
                    if key.kind != KeyEventKind::Press {
                        continue;
                    }
                    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
                        break;
                    }
                    match app.input_mode {
                        InputMode::Normal => match key.code {
                            KeyCode::Char('q') => break,
                            KeyCode::Char('j') | KeyCode::Down => {
                                if !app.sessions.is_empty() {
                                    app.selected = (app.selected + 1).min(app.sessions.len() - 1);
                                    app.auto_follow = true;
                                    if let Some(sid) = app.active_session_id() {
                                        let _ = app.load_session_details(&sid).await;
                                    }
                                }
                            }
                            KeyCode::Char('k') | KeyCode::Up => {
                                if !app.sessions.is_empty() {
                                    app.selected = app.selected.saturating_sub(1);
                                    app.auto_follow = true;
                                    if let Some(sid) = app.active_session_id() {
                                        let _ = app.load_session_details(&sid).await;
                                    }
                                }
                            }
                            KeyCode::Char('i') => {
                                app.input_mode = InputMode::Insert;
                            }
                            KeyCode::Tab => {
                                app.prompt_mode = match app.prompt_mode {
                                    PromptMode::FollowUp => PromptMode::Steer,
                                    PromptMode::Steer => PromptMode::FollowUp,
                                };
                            }
                            KeyCode::Char('n') => app.spawn_session().await,
                            KeyCode::Char('N') => {
                                if let Some(ref info) = app.info {
                                    if !info.drivers.is_empty() {
                                        app.spawn_driver_idx = (app.spawn_driver_idx + 1) % info.drivers.len();
                                        let name = &info.drivers[app.spawn_driver_idx].name;
                                        app.status_msg = format!("Next spawn driver: {name}");
                                    }
                                }
                            }
                            KeyCode::Char('a') => app.resolve_first_approval(ApprovalDecision::AllowOnce).await,
                            KeyCode::Char('A') => app.resolve_first_approval(ApprovalDecision::AllowSession).await,
                            KeyCode::Char('d') => app.resolve_first_approval(ApprovalDecision::Deny { reason: Some("Denied in TUI".into()) }).await,
                            KeyCode::Char('h') => app.hibernate_active().await,
                            KeyCode::Char('x') => app.interrupt_active().await,
                            KeyCode::Char('f') => app.fork_active().await,
                            KeyCode::PageUp => {
                                app.auto_follow = false;
                                app.scroll_offset = app.scroll_offset.saturating_sub(6);
                            }
                            KeyCode::PageDown => {
                                app.scroll_offset = app.scroll_offset.saturating_add(6);
                            }
                            _ => {}
                        },
                        InputMode::Insert => match key.code {
                            KeyCode::Esc => {
                                app.input_mode = InputMode::Normal;
                            }
                            KeyCode::Tab => {
                                app.prompt_mode = match app.prompt_mode {
                                    PromptMode::FollowUp => PromptMode::Steer,
                                    PromptMode::Steer => PromptMode::FollowUp,
                                };
                            }
                            KeyCode::Enter => {
                                app.send_prompt().await;
                                app.input_mode = InputMode::Normal;
                            }
                            KeyCode::Backspace => {
                                app.input_buf.pop();
                            }
                            KeyCode::Char(c) => {
                                app.input_buf.push(c);
                            }
                            _ => {}
                        },
                    }
                }
            }
        }
    }

    Ok(())
}

fn draw_ui(f: &mut ratatui::Frame<'_>, app: &mut App) {
    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Min(8),
            Constraint::Length(1),
        ])
        .split(f.area());

    // Header
    let node_label = app
        .info
        .as_ref()
        .map(|i| i.node_name.as_str())
        .unwrap_or("local");
    let conn_span = if app.connected {
        Span::styled(" ● live ", Style::default().fg(Color::Green))
    } else {
        Span::styled(" ○ reconnecting ", Style::default().fg(Color::Yellow))
    };
    let header = Line::from(vec![
        Span::styled(
            " wisp ",
            Style::default()
                .fg(Color::Black)
                .bg(Color::White)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(format!(" {node_label} ")),
        conn_span,
        Span::styled(
            "  [n] new  [N] cycle driver  [i] prompt  [f] fork  [h] hibernate  [x] stop  [q] quit",
            Style::default().fg(Color::DarkGray),
        ),
    ]);
    f.render_widget(Paragraph::new(header), root[0]);

    // Body split: Sessions sidebar | Main timeline + approvals + composer
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Length(34), Constraint::Min(40)])
        .split(root[1]);

    let items: Vec<ListItem> = app
        .sessions
        .iter()
        .map(|s| {
            let color = match s.state {
                SessionState::Running => Color::Green,
                SessionState::WaitingApproval => Color::Yellow,
                SessionState::Idle => Color::Cyan,
                SessionState::Failed => Color::Red,
                _ => Color::DarkGray,
            };
            let apr = if s.pending_approvals > 0 {
                format!(" [!{}]", s.pending_approvals)
            } else {
                String::new()
            };
            let owner = if s.owner_name.is_empty() {
                "local"
            } else {
                s.owner_name.as_str()
            };
            ListItem::new(vec![
                Line::from(vec![
                    Span::styled("● ", Style::default().fg(color)),
                    Span::styled(&s.title, Style::default().add_modifier(Modifier::BOLD)),
                    Span::styled(apr, Style::default().fg(Color::Yellow)),
                ]),
                Line::from(Span::styled(
                    format!("  {} · {} · {} · #{}", owner, s.driver, s.state.as_str(), s.last_seq),
                    Style::default().fg(Color::DarkGray),
                )),
            ])
        })
        .collect();

    let mut list_state = ListState::default();
    if !app.sessions.is_empty() {
        list_state.select(Some(app.selected));
    }
    let session_list = List::new(items)
        .block(
            Block::default()
                .title(format!(" Sessions ({}) ", app.sessions.len()))
                .borders(Borders::ALL),
        )
        .highlight_style(
            Style::default()
                .bg(Color::DarkGray)
                .add_modifier(Modifier::BOLD),
        );
    f.render_stateful_widget(session_list, cols[0], &mut list_state);

    // Right column
    let active_approvals = app
        .active_session_id()
        .and_then(|id| app.approvals.get(&id))
        .cloned()
        .unwrap_or_default();
    let approval_height = if active_approvals.is_empty() { 0 } else { 5 };

    let right = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(6),
            Constraint::Length(approval_height),
            Constraint::Length(3),
        ])
        .split(cols[1]);

    // Timeline rendering
    let mut lines: Vec<Line> = Vec::new();
    let title = if let Some(s) = app.active_session() {
        let events = app
            .events
            .get(&s.session_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        build_timeline_lines(events, &mut lines);
        let owner = if s.owner_name.is_empty() {
            "local"
        } else {
            s.owner_name.as_str()
        };
        format!(
            " {} [@{} · {} · {} · gen {} · seq {}] ",
            s.title,
            owner,
            s.driver,
            s.state.as_str(),
            s.generation,
            s.last_seq
        )
    } else {
        lines.push(Line::from("No sessions yet. Press [n] to spawn a demo session."));
        " Timeline ".to_string()
    };

    let visible_height = right[0].height.saturating_sub(2) as usize;
    let total_lines = lines.len();
    if app.auto_follow {
        app.scroll_offset = total_lines.saturating_sub(visible_height) as u16;
    }

    let timeline = Paragraph::new(lines)
        .block(Block::default().title(title).borders(Borders::ALL))
        .wrap(Wrap { trim: false })
        .scroll((app.scroll_offset, 0));
    f.render_widget(timeline, right[0]);

    // Pending approval bar
    if let Some(apr) = active_approvals.first() {
        let apr_lines = vec![
            Line::from(vec![
                Span::styled(
                    format!(" APPROVAL REQUIRED ({}) ", apr.tool),
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Yellow)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::raw(format!("  {}", apr.summary)),
            ]),
            Line::from(Span::styled(
                format!(" args: {}", apr.args),
                Style::default().fg(Color::Gray),
            )),
            Line::from(Span::styled(
                " [a] Allow Once   [A] Allow Session   [d] Deny",
                Style::default()
                    .fg(Color::Yellow)
                    .add_modifier(Modifier::BOLD),
            )),
        ];
        let apr_widget = Paragraph::new(apr_lines).block(
            Block::default()
                .borders(Borders::ALL)
                .border_style(Style::default().fg(Color::Yellow)),
        );
        f.render_widget(apr_widget, right[1]);
    }

    // Composer
    let mode_tag = match app.prompt_mode {
        PromptMode::FollowUp => "Follow-Up",
        PromptMode::Steer => "Steer",
    };
    let input_title = match app.input_mode {
        InputMode::Insert => format!(" INSERT ({mode_tag}) · [Enter] send · [Tab] mode · [Esc] normal "),
        InputMode::Normal => format!(" Prompt ({mode_tag}) · Press [i] to type · [Tab] switch mode "),
    };
    let border_style = match app.input_mode {
        InputMode::Insert => Style::default().fg(Color::Green),
        InputMode::Normal => Style::default(),
    };
    let composer = Paragraph::new(app.input_buf.as_str()).block(
        Block::default()
            .title(input_title)
            .borders(Borders::ALL)
            .border_style(border_style),
    );
    f.render_widget(composer, right[2]);

    // Status bar
    let footer = Paragraph::new(Line::from(Span::styled(
        format!(" {}", app.status_msg),
        Style::default().fg(Color::Gray),
    )));
    f.render_widget(footer, root[2]);
}

fn build_timeline_lines(events: &[EventRecord], out: &mut Vec<Line<'static>>) {
    let mut active_turn: Option<String> = None;
    let mut reasoning_buf = String::new();
    let mut assistant_buf = String::new();

    let flush_turn = |out: &mut Vec<Line<'static>>, r: &mut String, a: &mut String| {
        if !r.is_empty() {
            out.push(Line::from(Span::styled(
                format!("  [thinking] {}", r.trim()),
                Style::default().fg(Color::DarkGray),
            )));
            r.clear();
        }
        if !a.is_empty() {
            for line in a.lines() {
                out.push(Line::from(format!("  {line}")));
            }
            out.push(Line::from(""));
            a.clear();
        }
    };

    for ev in events {
        match &ev.kind {
            EventKind::MessageDelta {
                turn_id,
                channel,
                text,
            } => {
                if active_turn.as_deref() != Some(turn_id.as_str()) {
                    flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                    active_turn = Some(turn_id.clone());
                    out.push(Line::from(Span::styled(
                        format!("agent (#{})", ev.seq),
                        Style::default()
                            .fg(Color::Green)
                            .add_modifier(Modifier::BOLD),
                    )));
                }
                match channel {
                    DeltaChannel::Reasoning => reasoning_buf.push_str(text),
                    DeltaChannel::Assistant => assistant_buf.push_str(text),
                }
            }
            EventKind::TurnCompleted { stop_reason, .. } => {
                flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                active_turn = None;
                out.push(Line::from(Span::styled(
                    format!("  ── turn complete ({stop_reason}) ──"),
                    Style::default().fg(Color::DarkGray),
                )));
            }
            other => {
                flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
                active_turn = None;
                match other {
                    EventKind::PromptAccepted { source, text, mode, .. } => {
                        out.push(Line::from(Span::styled(
                            format!("{} [{:?}] (#{})", source.label, mode, ev.seq),
                            Style::default()
                                .fg(Color::Cyan)
                                .add_modifier(Modifier::BOLD),
                        )));
                        out.push(Line::from(format!("  {text}")));
                        out.push(Line::from(""));
                    }
                    EventKind::ToolCallStarted { name, input, .. } => {
                        out.push(Line::from(Span::styled(
                            format!("  ⚙ tool {name}: {input}"),
                            Style::default().fg(Color::Blue),
                        )));
                    }
                    EventKind::ToolCallOutput {
                        output, is_error, ..
                    } => {
                        let color = if *is_error { Color::Red } else { Color::DarkGray };
                        out.push(Line::from(Span::styled(
                            format!("    ↳ {output}"),
                            Style::default().fg(color),
                        )));
                    }
                    EventKind::ApprovalRequested { tool, summary, .. } => {
                        out.push(Line::from(Span::styled(
                            format!("  ⚠ approval requested ({tool}): {summary}"),
                            Style::default().fg(Color::Yellow),
                        )));
                    }
                    EventKind::ApprovalResolved {
                        decision,
                        resolved_by,
                        ..
                    } => {
                        out.push(Line::from(Span::styled(
                            format!("  ✓ approval resolved ({decision:?}) by {resolved_by}"),
                            Style::default().fg(Color::Green),
                        )));
                    }
                    EventKind::EnvelopeSent { envelope } => {
                        out.push(Line::from(Span::styled(
                            format!("  ✉ sent envelope -> {:?}", envelope.to),
                            Style::default().fg(Color::LightBlue),
                        )));
                    }
                    EventKind::EnvelopeReceived { envelope } => {
                        out.push(Line::from(Span::styled(
                            format!(
                                "  ✉ received envelope from {}: {}",
                                envelope.from.label, envelope.body
                            ),
                            Style::default().fg(Color::LightBlue),
                        )));
                    }
                    EventKind::SessionStateChanged { state, reason } => {
                        let r = reason
                            .as_deref()
                            .map(|s| format!(" ({s})"))
                            .unwrap_or_default();
                        out.push(Line::from(Span::styled(
                            format!("  · state -> {}{r}", state.as_str()),
                            Style::default().fg(Color::DarkGray),
                        )));
                    }
                    EventKind::MigrationNote { text } => {
                        out.push(Line::from(Span::styled(
                            format!("  · {text}"),
                            Style::default().fg(Color::Yellow),
                        )));
                    }
                    EventKind::Error { message } => {
                        out.push(Line::from(Span::styled(
                            format!("  ✗ error: {message}"),
                            Style::default().fg(Color::Red),
                        )));
                    }
                    _ => {}
                }
            }
        }
    }
    flush_turn(out, &mut reasoning_buf, &mut assistant_buf);
}

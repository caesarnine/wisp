//! Named PTYs live on the session's host. Attachments get a consistent prefix
//! of scrollback, then the live stream. Neither view owns the process.
use super::*;
mod replay;
use replay::Replay;
use std::sync::Mutex as SyncMutex;
use wisp_proto::work::TerminalCommand;

type Stream = (mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>);
const MAX_LIVE: usize = 16;
const MAX_RECORDS: usize = 32;
const MAX_VIEWS: usize = 8;

#[derive(Default)]
pub(super) struct Terminals(SyncMutex<HashMap<String, Terminal>>);

struct Terminal {
    id: String,
    session: String,
    actor: String,
    agent: Option<String>,
    request: Option<String>,
    name: String,
    command_hash: Option<blake3::Hash>,
    started: i64,
    io: Arc<SyncMutex<Io>>,
    process: Arc<crate::pty::PtyProcess>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.process.stop();
    }
}

struct Io {
    input: Option<mpsc::Sender<PtyFrame>>,
    exit: Option<i32>,
    replay: Replay,
    viewers: HashMap<u64, mpsc::Sender<PtyFrame>>,
    serial: u64,
    writer: Option<u64>,
    controller: Option<(String, String)>,
    taken: bool,
}

impl Io {
    fn prune(&mut self) {
        self.viewers.retain(|_, v| !v.is_closed());
        if self
            .writer
            .is_some_and(|id| !self.viewers.contains_key(&id))
        {
            self.writer = None;
        }
    }

    fn emit(&mut self, frame: PtyFrame) {
        if let PtyFrame::Output { data } = &frame {
            self.replay.push(data);
        }
        // A suspended phone must never stall the child or the other clients.
        // A slow consumer gets a fresh replay when it reconnects.
        self.viewers
            .retain(|_, tx| tx.try_send(frame.clone()).is_ok());
        if let PtyFrame::Exited { code } = frame {
            self.input = None;
            self.exit = Some(code);
            self.writer = None;
            self.viewers.clear();
        }
    }
}

// Detect addresses printed by this shell. No listener probing, tunneling or
// disclosure of the underlying log in the general overview.
pub(super) fn printed_ports(recent: &[u8]) -> Vec<u16> {
    let text = String::from_utf8_lossy(recent);
    let mut ports = Vec::new();
    for prefix in ["localhost:", "127.0.0.1:", "0.0.0.0:", "[::1]:"] {
        for tail in text.split(prefix).skip(1) {
            let end = tail.bytes().take_while(u8::is_ascii_digit).count();
            if let Ok(n) = tail[..end].parse::<u16>() {
                if n != 0 && !ports.contains(&n) {
                    ports.push(n);
                }
            }
            if ports.len() >= 12 {
                return ports;
            }
        }
    }
    ports
}

impl Terminal {
    fn summary(&self) -> Value {
        let io = self.io.lock().unwrap();
        json!({
            "id":self.id,"session_id":self.session,"name":self.name,
            "agent_id":self.agent,"taken_over":io.taken,"created_at_ms":self.started,
            "running":io.input.is_some(),"exit_code":io.exit,
            "ports":printed_ports(&io.replay.tail(8192)),
            "link":format!("wisp://terminal/{}",self.id),
        })
    }

    fn attach(&self, actor: &str, req: &wisp_proto::wire::PtyOpenRequest) -> Result<Stream> {
        let managed = req.terminal_id.is_some();
        let (cols, rows) = (req.cols, req.rows);
        let controller = req
            .view_id
            .as_deref()
            .filter(|v| is_safe_id(v) && v.len() <= 80)
            .map(|v| (actor.to_owned(), v.to_owned()));
        let (tx, rx) = mpsc::channel(128);
        let (sink, mut events) = mpsc::channel(32);
        let mut io = self.io.lock().unwrap();
        io.prune();
        if io.viewers.len() >= MAX_VIEWS {
            bail!("too many viewers on this terminal")
        }
        // A mobile browser can reconnect before the old QUIC stream times
        // out. Only its own previous writer may be reclaimed implicitly.
        let resume = controller.is_some() && io.controller == controller;
        let writable = io.input.is_some()
            && (req.take_control
                || resume
                || ((self.agent.is_none() || io.taken) && io.writer.is_none()));
        if !managed && !writable && io.exit.is_none() {
            bail!("terminal is in use, attach by its ID to view or take control")
        }
        io.serial += 1;
        let view = io.serial;
        if managed {
            tx.try_send(PtyFrame::Control { writable })?;
        }
        // Subscribe under the same lock as the snapshot. No output can fall
        // between these two operations or be delivered twice.
        let replay = io.replay.render();
        // Leave at least half the queue for live traffic even for a
        // dense screen with an attribute change on every cell.
        for chunk in replay.chunks(8192.max(replay.len().div_ceil(64))) {
            tx.try_send(PtyFrame::Output {
                data: chunk.to_vec(),
            })?;
        }
        if let Some(code) = io.exit {
            tx.try_send(PtyFrame::Exited { code })?;
            return Ok((sink, rx));
        }
        if writable {
            io.controller = controller;
            if let Some(previous) = io.writer.replace(view) {
                if let Some(other) = io.viewers.get(&previous) {
                    if other
                        .try_send(PtyFrame::Control { writable: false })
                        .is_err()
                    {
                        io.viewers.remove(&previous);
                    }
                }
            }
            if self.agent.is_some() {
                // Never let the agent read input/output from a subsequent user takeover.
                io.taken = true;
            }
            if let Some(input) = &io.input {
                let (cols, rows) = replay::size(cols, rows);
                if input.try_send(PtyFrame::Resize { cols, rows }).is_ok() {
                    io.replay.resize(cols, rows);
                }
            }
        }
        io.viewers.insert(view, tx);
        let weak = Arc::downgrade(&self.io);
        tokio::spawn(async move {
            while let Some(frame) = events.recv().await {
                if !matches!(frame, PtyFrame::Input { .. } | PtyFrame::Resize { .. }) {
                    continue;
                }
                let Some(state) = weak.upgrade() else { break };
                let Some(input) = ({
                    let io = state.lock().unwrap();
                    if !io.viewers.contains_key(&view) {
                        break;
                    }
                    if io.writer != Some(view) {
                        continue;
                    }
                    io.input.clone()
                }) else {
                    break;
                };
                let Ok(slot) = input.reserve_owned().await else {
                    break;
                };
                let mut io = state.lock().unwrap();
                if io.writer == Some(view) && io.viewers.contains_key(&view) && io.input.is_some() {
                    if let PtyFrame::Resize { cols, rows } = frame {
                        let (cols, rows) = replay::size(cols, rows);
                        io.replay.resize(cols, rows);
                        slot.send(PtyFrame::Resize { cols, rows });
                    } else {
                        slot.send(frame);
                    }
                }
            }
            if let Some(state) = weak.upgrade() {
                let mut io = state.lock().unwrap();
                io.viewers.remove(&view);
                if io.writer == Some(view) {
                    io.writer = None;
                }
            }
        });
        Ok((sink, rx))
    }
}

impl Terminals {
    pub(super) fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
    pub(super) fn forget_session(&self, id: &str) {
        self.0
            .lock()
            .unwrap()
            .retain(|_, t| t.session != id && t.agent.as_deref() != Some(id));
    }
    pub(super) fn forget_peer(&self, peer: &str, commands_only: bool) {
        self.0
            .lock()
            .unwrap()
            .retain(|_, t| t.actor != peer || (commands_only && t.agent.is_none()));
    }
    pub(super) fn list(&self, session: Option<&str>, agent: Option<(&str, &str)>) -> Vec<Value> {
        let items = self.0.lock().unwrap();
        let mut terms: Vec<_> = items
            .values()
            .filter(|t| session.is_none_or(|sid| t.session == sid))
            .filter(|t| {
                agent.is_none_or(|(actor, id)| t.actor == actor && t.agent.as_deref() == Some(id))
            })
            .collect();
        terms.sort_by_key(|t| std::cmp::Reverse((t.started, &t.id)));
        terms.into_iter().map(Terminal::summary).collect()
    }
}

struct StartOptions {
    session: String,
    name: Option<String>,
    request: Option<String>,
    program: Option<(String, Vec<String>)>,
}

impl Supervisor {
    pub(super) fn can_terminal(&self, actor: &str) -> bool {
        self.access(actor).is_ok_and(|a| a.terminal)
            && (actor == self.node_id
                || self
                    .store
                    .get_peer_role(actor)
                    .ok()
                    .flatten()
                    .is_some_and(PeerRole::can_open_pty))
    }

    async fn start_terminal(&self, actor: &str, start: StartOptions) -> Result<Value> {
        let StartOptions {
            session,
            name,
            request,
            program,
        } = start;
        let lock = self.session_wake_lock(&session).await;
        let _guard = lock.lock().await;
        let name = name.as_deref().map(str::trim);
        if name.is_some_and(|s| s.is_empty() || s.len() > 80 || s.chars().any(char::is_control)) {
            bail!("give this terminal a short name")
        }
        if request
            .as_deref()
            .is_some_and(|id| id.len() > 80 || !is_safe_id(id))
        {
            bail!("invalid terminal request ID")
        }
        let agent = program.as_ref().map(|(id, _)| id.clone());
        let hash = if let Some((id, argv)) = &program {
            if !is_safe_id(id)
                || argv.is_empty()
                || argv[0].is_empty()
                || argv.len() > 128
                || argv.iter().map(String::len).sum::<usize>() > 16384
            {
                bail!("expected a program and up to 16 KiB of arguments")
            }
            Some(blake3::hash(&serde_json::to_vec(argv)?))
        } else {
            None
        };
        let mut items = self.terminals.0.lock().unwrap();
        // Archive/delete can run concurrently. Revalidate after taking the
        // registry lock so cleanup cannot race ahead of this insertion.
        let workspace = if session.starts_with("ws_") {
            if !self.access(actor)?.workspace {
                bail!("workspace access denied");
            }
            self.checkout(&session)?.path
        } else {
            let row = self.local_work_session(&session)?;
            if row.archived_at_ms.is_some() {
                bail!("restore this session first");
            }
            row.workspace_path
        };
        let cwd = Path::new(&workspace);
        if !cwd.is_dir() {
            bail!("workspace is unavailable");
        }
        if !self.can_terminal(actor) || (agent.is_some() && !self.access(actor)?.commands) {
            bail!("terminal access denied on this machine")
        }
        if *self.subscribe_shutdown().borrow() {
            bail!("host shutting down")
        }
        // Devices share a workspace's shells. Resolve
        // here even if the client hasn't received the latest overview yet.
        if let Some(term) = items
            .values()
            .filter(|t| t.session == session && t.agent == agent)
            .filter(|t| {
                if let Some(key) = &request {
                    return t.actor == actor && t.request.as_ref() == Some(key);
                }
                t.io.lock().unwrap().input.is_some()
                    && if agent.is_some() {
                        t.actor == actor && name == Some(&t.name)
                    } else {
                        name.is_none_or(|n| n == t.name)
                    }
            })
            .max_by_key(|t| (t.started, &t.id))
        {
            if term.command_hash != hash {
                bail!("a different command is already running with this name")
            }
            return Ok(term.summary());
        }
        if items
            .values()
            .filter(|t| t.io.lock().unwrap().exit.is_none())
            .count()
            >= MAX_LIVE
        {
            bail!("stop a running terminal before starting another")
        }
        if items.len() >= MAX_RECORDS {
            if let Some(key) = items
                .values()
                .filter(|t| t.io.lock().unwrap().exit.is_some())
                .min_by_key(|t| t.started)
                .map(|t| t.id.clone())
            {
                items.remove(&key);
            }
        }
        let name = match name {
            Some(name) => name.to_string(),
            None => (1..)
                .map(|n| {
                    if n == 1 {
                        "Shell".into()
                    } else {
                        format!("Shell {n}")
                    }
                })
                .find(|name| {
                    !items.values().any(|t| {
                        t.session == session
                            && t.name == *name
                            && t.io.lock().unwrap().input.is_some()
                    })
                })
                .unwrap(),
        };
        let argv = program.as_ref().map(|(_, args)| args.as_slice());
        let (input, mut stream, process) = crate::pty::spawn_managed_pty(cwd, argv)?;
        let id = format!("term_{}", ulid::Ulid::new().to_string().to_lowercase());
        let term = Terminal {
            id: id.clone(),
            session,
            actor: actor.into(),
            agent,
            request,
            name,
            command_hash: hash,
            started: now_ms(),
            process,
            io: Arc::new(SyncMutex::new(Io {
                input: Some(input),
                exit: None,
                replay: Replay::new(),
                viewers: HashMap::new(),
                serial: 0,
                writer: None,
                controller: None,
                taken: false,
            })),
        };
        let state = Arc::downgrade(&term.io);
        tokio::spawn(async move {
            while let Some(mut frame) = stream.recv().await {
                let mut next = None;
                // Unbuffered programs often emit dozens of tiny writes per
                // line. Fold a burst into one network frame, keeping the
                // delay for an interactive keystroke below a single tick.
                if let PtyFrame::Output { data } = &mut frame {
                    let deadline =
                        tokio::time::Instant::now() + std::time::Duration::from_millis(1);
                    while data.len() < 16 * 1024 {
                        match tokio::time::timeout_at(deadline, stream.recv()).await {
                            Ok(Some(PtyFrame::Output { data: more })) => data.extend(more),
                            Ok(other) => {
                                next = other;
                                break;
                            }
                            Err(_) => break,
                        }
                    }
                }
                let Some(state) = state.upgrade() else { return };
                let mut io = state.lock().unwrap();
                io.emit(frame);
                if let Some(other) = next {
                    io.emit(other);
                }
            }
            if let Some(state) = state.upgrade() {
                let mut io = state.lock().unwrap();
                if io.exit.is_none() {
                    io.emit(PtyFrame::Exited { code: -1 });
                }
            }
        });
        let result = term.summary();
        items.insert(id, term);
        Ok(result)
    }

    pub(super) async fn terminal_command(
        &self,
        actor: &str,
        cmd: TerminalCommand,
    ) -> Result<Value> {
        use TerminalCommand::*;
        if !self.can_terminal(actor) {
            bail!("terminal access denied on this machine")
        }
        if cmd.requires_commands() && !self.access(actor)?.commands {
            bail!("agent commands are disabled on this machine")
        }
        match cmd {
            List {
                session_id,
                agent_id,
            } => Ok(json!({"node_id":self.node_id,"terminals":
                self.terminals.list(session_id.as_deref(),agent_id.as_deref().map(|id|(actor,id)))})),
            Open {
                session_id,
                name,
                request_id,
            } => {
                self.start_terminal(
                    actor,
                    StartOptions {
                        session: session_id,
                        name,
                        request: request_id,
                        program: None,
                    },
                )
                .await
            }
            Start {
                session_id,
                name,
                agent_id,
                argv,
            } => {
                self.start_terminal(
                    actor,
                    StartOptions {
                        session: session_id,
                        name: Some(name),
                        request: None,
                        program: Some((agent_id, argv)),
                    },
                )
                .await
            }
            Read {
                session_id,
                agent_id,
                terminal_id,
            } => {
                let items = self.terminals.0.lock().unwrap();
                let t = items
                    .get(&terminal_id)
                    .filter(|t| {
                        t.session == session_id
                            && t.actor == actor
                            && t.agent.as_ref() == Some(&agent_id)
                    })
                    .context("terminal unavailable")?;
                let io = t.io.lock().unwrap();
                if io.taken {
                    bail!("a person took control of this terminal")
                }
                let data = io.replay.tail(8192);
                Ok(
                    json!({"output":String::from_utf8_lossy(&data),"exit_code":io.exit,"running":io.input.is_some()}),
                )
            }
            Stop {
                session_id,
                terminal_id,
                agent_id,
            } => {
                let items = self.terminals.0.lock().unwrap();
                let t = items
                    .get(&terminal_id)
                    .filter(|t| {
                        t.session == session_id
                            && agent_id
                                .as_ref()
                                .is_none_or(|id| t.actor == actor && t.agent.as_ref() == Some(id))
                    })
                    .context("terminal unavailable")?;
                let mut io = t.io.lock().unwrap();
                if agent_id.is_some() && io.taken {
                    bail!("a person took control of this terminal")
                }
                io.input.take();
                t.process.stop();
                Ok(json!({"stopped":terminal_id}))
            }
        }
    }

    pub(super) async fn attach_terminal(
        &self,
        actor: &str,
        req: &wisp_proto::wire::PtyOpenRequest,
    ) -> Result<Stream> {
        let sid = req.session_id.as_str();
        let id = req.terminal_id.as_deref();
        if sid.starts_with("ws_") && !self.access(actor)?.workspace {
            bail!("workspace access denied");
        }
        let opened;
        let key = match id {
            Some(id) => id,
            None => {
                opened = self
                    .start_terminal(
                        actor,
                        StartOptions {
                            session: sid.into(),
                            name: None,
                            request: None,
                            program: None,
                        },
                    )
                    .await?;
                opened["id"].as_str().context("terminal did not start")?
            }
        };
        let items = self.terminals.0.lock().unwrap();
        if !self.can_terminal(actor) {
            bail!("terminal access denied on this machine")
        }
        let term = items
            .get(key)
            .filter(|t| t.session == sid)
            .context("terminal ended or is no longer available")?;
        term.attach(actor, req)
    }
}

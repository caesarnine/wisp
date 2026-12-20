//! A portal is owned by a durable session, but its sockets and preview state
//! are transient. No browser or MCP caller can supply a network destination.
mod preview;
mod services;
mod socket;

use super::*;
use preview::Preview;
use services::Binding;
use std::sync::MutexGuard;
use tokio::sync::Semaphore;
use wisp_proto::portal::{Device, Interaction, PortalCard, PortalCommand, ServiceRef};

const LIFETIME: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_PORTALS: usize = 12;

#[derive(serde::Deserialize, serde::Serialize)]
pub(super) struct Lead {
    session_id: String,
    selected_at_ms: i64,
}

pub(super) struct Portals {
    live: std::sync::Mutex<HashMap<String, Portal>>,
    setup: Mutex<()>,
    slots: Semaphore,
}

impl Portals {
    pub fn new() -> Self {
        Self {
            live: Default::default(),
            setup: Mutex::new(()),
            slots: Semaphore::new(16),
        }
    }

    // Only hold this lock for synchronous state changes, never network I/O.
    fn live(&self) -> MutexGuard<'_, HashMap<String, Portal>> {
        let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_ms();
        live.retain(|_, p| {
            if let Some(preview) = &mut p.preview {
                preview.sockets.retain(|_, s| s.active());
            }
            p.expires_at_ms > now
        });
        live
    }

    pub fn clear(&self) {
        self.live().clear();
    }

    pub fn count(&self, actor: &str) -> usize {
        self.live()
            .values()
            .filter(|p| p.visible(actor, None))
            .count()
    }

    pub(super) fn check_listener_port(&self, port: u16) -> Result<()> {
        if self
            .live()
            .values()
            .any(|p| p.preview.as_ref().is_some_and(|app| app.port == port))
        {
            bail!("stop the app preview on port {port} before forwarding a service there")
        }
        Ok(())
    }

    pub fn forget_session(&self, id: &str) {
        self.live().retain(|_, p| p.session_id != id);
    }

    pub fn forget_peer(&self, id: &str) {
        let mut live = self.live();
        live.retain(|_, p| p.actor != id);
        for p in live.values_mut() {
            if let Some(preview) = &mut p.preview {
                preview.sockets.retain(|_, s| s.actor != id);
                p.views.retain(|v| v.actor != id);
            }
            if let Some(b) = &mut p.binding {
                if b.source.node_id == id {
                    b.listener = None;
                }
            }
        }
    }
}

/// Keep the lead's authority separate from the session that owns the app.
#[derive(Clone, Copy)]
pub(super) struct Presenter<'a> {
    pub lead: &'a str,
    pub session: &'a str,
}

struct OpenRequest<'a> {
    session_id: &'a str,
    name: &'a str,
    terminal_id: Option<&'a str>,
    source: Option<ServiceRef>,
    app_port: Option<u16>,
    local: bool,
}

struct Portal {
    id: String,
    session_id: String,
    actor: String,
    presented_by: Option<String>,
    local: bool,
    name: String,
    created_at_ms: i64,
    expires_at_ms: i64,
    expiry: JoinHandle<()>,
    binding: Option<Binding>,
    preview: Option<Preview>,
    app_port: Option<u16>,
    version: u64,
    views: Vec<Viewer>,
    terminal_id: Option<String>,
    taps: u64,
    last_tap: Option<(Device, i64)>,
    requests: u64,
    trace: Option<Value>,
    component: Option<Value>,
}

impl Drop for Portal {
    fn drop(&mut self) {
        self.expiry.abort();
    }
}

#[derive(serde::Serialize)]
struct Viewer {
    #[serde(skip)]
    actor: String,
    view_id: String,
    device: Device,
    background: bool,
    seen_at_ms: i64,
    opened_at_ms: i64,
    taps: u64,
    last_tap_ms: Option<i64>,
    report: Option<Value>,
    choice: Option<Value>,
    trace: Option<Value>,
}

impl Portal {
    fn visible(&self, actor: &str, agent: Option<Presenter<'_>>) -> bool {
        if self.local {
            agent.is_none() && self.actor == actor
        } else {
            agent.is_none_or(|a| {
                a.session == self.session_id
                    && (a.session == a.lead
                        || (self.actor == actor
                            && self.binding.is_none()
                            && self.presented_by.as_deref() == Some(a.lead)))
            })
        }
    }

    fn snapshot(&self, agent: bool) -> Value {
        let mut value = json!({
            "id": self.id, "session_id":self.session_id, "name":self.name,
            "created_at_ms":self.created_at_ms, "expires_at_ms":self.expires_at_ms,
            "binding": self.binding.as_ref().map(Binding::snapshot),
            "app_port": self.app_port, "sharing":self.preview.is_some(), "operator_only":self.local,
            "version": self.version, "taps":self.taps, "trace": self.trace,
            "terminal_id":self.terminal_id,"presented_by":self.presented_by,"link":format!("wisp://portal/{}",self.id),
        });
        if self.terminal_id.is_some() && self.preview.is_some() {
            value["pair_link"] = json!(format!("wisp://portal/{}/logs", self.id));
        }
        // App-contributed text stays out of the model's context unless the
        // user explicitly attaches it to a prompt.
        if !agent {
            let current = self.current_view();
            value["viewer"] = json!(current);
            value["views"] = json!(self.views);
            value["last_tap"] = json!(
                self.last_tap
                    .map(|(device, at_ms)| json!({"device":device,"at_ms":at_ms}))
            );
            value["report"] = json!(current.and_then(|v| v.report.as_ref()));
            value["component"] = json!(self.component);
            value["choice"] = json!(current.and_then(|v| v.choice.as_ref()));
        }
        value
    }

    fn preview(&self, version: u64) -> Result<&Preview> {
        if self.version != version {
            bail!("preview changed, reopen it")
        }
        self.preview.as_ref().context("preview is off")
    }

    fn set_preview(&mut self, preview: Option<Preview>) {
        if self.preview.as_ref().map(|a| a.port) != preview.as_ref().map(|a| a.port) {
            self.taps = 0;
            self.last_tap = None;
            self.requests = 0;
        }
        if let Some(p) = &preview {
            self.app_port = Some(p.port);
        }
        self.preview = preview;
        self.version += 1;
        self.views.clear();
        self.trace = None;
    }

    fn current_view(&self) -> Option<&Viewer> {
        // Passive heartbeats and a successful load on a second device must
        // never silence an unresolved warning on the first.
        let now = now_ms();
        self.views.iter().max_by_key(|v| {
            (
                !v.background && now - v.seen_at_ms < 20_000,
                v.report
                    .as_ref()
                    .is_some_and(|r| r["data"]["tone"] == "warning"),
                v.last_tap_ms.unwrap_or(v.opened_at_ms),
            )
        })
    }

    fn visit(
        &mut self,
        actor: &str,
        view_id: String,
        device: Device,
        event: Interaction,
    ) -> Result<()> {
        if !valid_id(&view_id) {
            bail!("invalid view")
        }
        if matches!(event, Interaction::Leave) {
            self.views
                .retain(|v| v.view_id != view_id || v.actor != actor);
            return Ok(());
        }
        if matches!(event, Interaction::Background) {
            if let Some(v) = self
                .views
                .iter_mut()
                .find(|v| v.view_id == view_id && v.actor == actor)
            {
                v.background = true;
            }
            return Ok(());
        }
        let now = now_ms();
        if !self.views.iter().any(|v| v.view_id == view_id) {
            self.views.retain(|v| now - v.seen_at_ms < 60_000);
            if self.views.len() >= 12 {
                bail!("close an unused preview before opening another")
            }
            self.views.push(Viewer {
                actor: actor.into(),
                view_id: view_id.clone(),
                device,
                background: false,
                seen_at_ms: now,
                opened_at_ms: now,
                taps: 0,
                last_tap_ms: None,
                report: None,
                choice: None,
                trace: None,
            });
        }
        let v = self
            .views
            .iter_mut()
            .find(|v| v.view_id == view_id && v.actor == actor)
            .context("invalid viewer")?;
        v.seen_at_ms = now;
        v.background = false;
        if matches!(event, Interaction::Tap) {
            self.taps += 1;
            self.last_tap = Some((device, now));
            v.taps += 1;
            v.last_tap_ms = Some(now);
        }
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}

fn make_card(card: PortalCard) -> Result<Value> {
    let mut ids = HashSet::new();
    if card.title.trim().is_empty()
        || card.title.len() > 100
        || card.detail.len() > 400
        || card.options.len() > 8
        || card.options.iter().any(|i| {
            !valid_id(&i.id)
                || !ids.insert(&i.id)
                || i.label.trim().is_empty()
                || i.label.len() > 100
                || i.value.len() > 80
        })
    {
        bail!("invalid portal card: use a short title, detail and up to eight distinct options")
    }
    Ok(json!({"id":ulid::Ulid::new().to_string(), "data":card}))
}

impl Supervisor {
    pub(super) fn is_lead(&self, session_id: &str) -> Result<bool> {
        Ok(self
            .lead()?
            .is_some_and(|lead| lead.session_id == session_id))
    }

    pub(super) fn lead(&self) -> Result<Option<Lead>> {
        let lead = self.store.work_value::<Option<Lead>>("lead")?.flatten();
        Ok(lead.filter(|l| {
            self.local_work_session(&l.session_id)
                .is_ok_and(|s| s.archived_at_ms.is_none())
        }))
    }

    pub(super) fn set_lead(&self, session_id: Option<String>) -> Result<Value> {
        if let Some(id) = &session_id {
            let session = self.local_work_session(id)?;
            if session.archived_at_ms.is_some() || session.parent_session_id.is_some() {
                bail!("choose an active top-level session")
            }
        }
        let lead = self.store.edit_work("lead", |lead: &mut Option<Lead>| {
            *lead = session_id.map(|session_id| Lead {
                session_id,
                selected_at_ms: now_ms(),
            });
            Ok(())
        })?;
        Ok(json!(lead))
    }

    pub(super) fn check_portal_access(
        &self,
        actor: &str,
        manage: bool,
        agent: Option<Presenter<'_>>,
    ) -> Result<()> {
        let access = self.access(actor)?;
        if !access.tunnel
            || (manage && !access.manage)
            || (actor != self.node_id
                && !self
                    .store
                    .get_peer_role(actor)?
                    .is_some_and(PeerRole::can_open_tunnel))
        {
            bail!("portal access denied on this machine")
        }
        if let Some(a) = agent {
            if actor == self.node_id && !self.is_lead(a.lead)? {
                bail!("only the selected lead can manage portals")
            }
            if a.lead != a.session {
                // The sending daemon checked its selected lead and MCP token.
                // Check the pairing, directory and our copy of the delegation
                // again here, including after any asynchronous app probe.
                let work = self.local_work_session(a.session)?;
                if !access.manage
                    || work.archived_at_ms.is_some()
                    || work.parent_session_id.as_deref() != Some(a.lead)
                    || !self.list_sessions()?.iter().any(|s| {
                        s.session_id == a.lead
                            && s.owner_node == actor
                            && s.thread_id == work.thread_id
                            && s.parent_session_id.is_none()
                            && s.archived_at_ms.is_none()
                    })
                {
                    bail!("this preview needs an active delegation from the lead machine")
                }
            } else if actor != self.node_id {
                bail!("manage the lead on its own machine")
            }
        }
        Ok(())
    }

    pub(super) async fn portal_command(
        self: &Arc<Self>,
        actor: &str,
        agent: Option<Presenter<'_>>,
        command: PortalCommand,
    ) -> Result<Value> {
        use PortalCommand::*;
        self.check_portal_access(actor, command.controls_host(), agent)?;
        if let Some(a) = agent {
            if a.session != a.lead
                && !matches!(
                    command,
                    List | Open {
                        source: None,
                        app_port: Some(_),
                        ..
                    } | Reload { .. }
                        | Close { .. }
                        | Component { .. }
                        | LinkTerminal { .. }
                )
            {
                bail!("a delegated workspace can present an app and its logs only")
            }
            if !matches!(
                command,
                Sources
                    | List
                    | Open { .. }
                    | Connect { .. }
                    | Disconnect { .. }
                    | Preview { .. }
                    | Reload { .. }
                    | Close { .. }
                    | LinkTerminal { .. }
                    | Component { .. }
            ) {
                bail!("this action is reserved for the Wisp client")
            }
        }
        // Shared fleet workers can ask for the aliases granted to their own
        // identity. They cannot use a laptop as a stepping stone to other peers.
        if matches!(
            command,
            Sources
                | Open {
                    source: Some(_),
                    ..
                }
                | Connect { .. }
        ) && actor != self.node_id
            && !matches!(
                self.store.get_peer_role(actor)?,
                Some(PeerRole::Client | PeerRole::Owner)
            )
        {
            bail!("connect from the lead machine or its paired browser to use services")
        }

        if let Fetch {
            portal_id,
            version,
            view_id,
            request,
        } = command
        {
            return self
                .fetch_app(&portal_id, version, actor, view_id.as_deref(), request)
                .await;
        }
        if let Socket {
            portal_id,
            version,
            view_id,
            socket,
        } = command
        {
            return self
                .app_socket(actor, &portal_id, version, &view_id, socket)
                .await;
        }
        // Presence updates can cross a reload, stop or a new device's
        // close. Late updates are harmless and cannot touch a replacement.
        if let Visit {
            portal_id,
            version,
            view_id,
            device,
            event: event @ (Interaction::Leave | Interaction::Background | Interaction::Ping),
        } = command
        {
            let mut live = self.portals.live();
            if let Some(p) = live
                .get_mut(&portal_id)
                .filter(|p| p.version == version && p.visible(actor, agent))
            {
                if let Some(preview) = &mut p.preview {
                    if matches!(event, Interaction::Leave) {
                        preview
                            .sockets
                            .retain(|_, s| s.actor != actor || s.view_id != view_id);
                    }
                    p.visit(actor, view_id, device, event)?;
                }
            }
            return Ok(json!({"left":matches!(event, Interaction::Leave)}));
        }
        let id = match &command {
            Catalog => return self.catalog(actor).await,
            Sources => return self.portal_sources().await,
            List => {
                let live = self.portals.live();
                let mut list: Vec<_> = live.values().filter(|p| p.visible(actor, agent)).collect();
                list.sort_by_key(|p| std::cmp::Reverse(p.created_at_ms));
                let portals: Vec<_> = list
                    .into_iter()
                    .map(|p| p.snapshot(agent.is_some()))
                    .collect();
                return Ok(json!({"node_id":self.node_id, "portals":portals}));
            }
            Open {
                session_id,
                name,
                source,
                app_port,
                terminal_id,
            } => {
                let sid = agent
                    .map(|a| a.session)
                    .or(session_id.as_deref())
                    .context("choose a session first")?;
                return self
                    .open_portal(
                        actor,
                        agent,
                        OpenRequest {
                            session_id: sid,
                            name,
                            terminal_id: terminal_id.as_deref(),
                            source: source.clone(),
                            app_port: *app_port,
                            local: false,
                        },
                    )
                    .await;
            }
            OpenLocal {
                session_id,
                name,
                app_port,
            } => {
                return self
                    .open_portal(
                        actor,
                        None,
                        OpenRequest {
                            session_id,
                            name,
                            app_port: Some(*app_port),
                            terminal_id: None,
                            source: None,
                            local: true,
                        },
                    )
                    .await;
            }
            Fetch { .. } | Socket { .. } => unreachable!(),
            ShareLocal { portal_id }
            | Connect { portal_id, .. }
            | Disconnect { portal_id }
            | Preview { portal_id, .. }
            | Reload { portal_id }
            | Close { portal_id }
            | Visit { portal_id, .. }
            | LinkTerminal { portal_id, .. }
            | Report { portal_id, .. }
            | Component { portal_id, .. }
            | Choose { portal_id, .. } => portal_id.clone(),
        };
        let setup = if matches!(
            command,
            Connect { .. } | Preview { .. } | Reload { .. } | ShareLocal { .. }
        ) {
            Some(self.portals.setup.lock().await)
        } else {
            None
        };
        let (version_before, app_port) = {
            let mut live = self.portals.live();
            let p = live
                .get(&id)
                .filter(|p| p.visible(actor, agent))
                .context("portal closed")?;
            if matches!(command, ShareLocal { .. }) {
                if !p.local || p.preview.is_none() {
                    bail!("open a local preview first")
                }
                if live.values().any(|other| {
                    !other.local && other.session_id == p.session_id && other.app_port == p.app_port
                }) {
                    bail!("this app already has a shared portal in this session")
                }
            }
            if let Preview {
                app_port,
                terminal_id: Some(tid),
                ..
            } = &command
            {
                if app_port.is_none() {
                    bail!("choose an app to link to the terminal")
                }
                self.check_logs(actor, agent, &p.session_id, tid)?;
            }
            if let Preview {
                app_port: Some(port),
                ref terminal_id,
                ..
            } = command
            {
                if live.values().any(|other| {
                    other.id != p.id
                        && other.visible(actor, agent)
                        && other.session_id == p.session_id
                        && other.app_port == Some(port)
                }) {
                    bail!("this app already has a portal in this session")
                }
                if p.preview.as_ref().is_some_and(|app| app.port == port) {
                    // Linking logs or retrying must not reload a live phone view.
                    let p = live.get_mut(&id).context("portal closed")?;
                    if let Some(tid) = terminal_id {
                        p.terminal_id = Some(tid.clone());
                    }
                    return Ok(p.snapshot(agent.is_some()));
                }
            }
            if matches!(command, Connect { .. })
                && p.binding.as_ref().is_some_and(Binding::connected)
            {
                bail!("disconnect the current service first")
            }
            (p.version, p.preview.as_ref().map(|p| p.port))
        };
        let binding = if let Connect { source, .. } = &command {
            Some(self.bind_service(source.clone()).await?)
        } else {
            None
        };
        let preview = match command {
            Preview {
                app_port: Some(port),
                ..
            } => Some(self.preview(port).await?),
            Reload { .. } => Some(self.preview(app_port.context("preview is off")?).await?),
            _ => None,
        };
        let mut live = self.portals.live();
        let p = live.get_mut(&id).context("portal closed")?;
        if setup.is_some() {
            // Pairings, grants and lead selection can all change during a dial.
            self.check_portal_access(actor, true, agent)?;
            if p.version != version_before {
                bail!("portal changed, try again")
            }
        }
        match command {
            ShareLocal { .. } => {
                p.local = false;
            }
            Connect { .. } => {
                if binding
                    .as_ref()
                    .is_some_and(|b| Some(b.source.local_port) == app_port)
                {
                    bail!("the app and service must use different ports")
                }
                p.binding = binding;
            }
            Disconnect { .. } => {
                if let Some(b) = &mut p.binding {
                    b.listener = None;
                }
            }
            Preview { .. } | Reload { .. } => {
                if let Preview {
                    terminal_id: Some(tid),
                    ..
                } = &command
                {
                    // Ownership may have changed while we dialed the app.
                    self.check_logs(actor, agent, &p.session_id, tid)?;
                    p.terminal_id = Some(tid.clone());
                } else if let Some(app) = &preview {
                    if p.app_port != Some(app.port) {
                        p.terminal_id = None;
                    }
                }
                p.set_preview(preview);
            }
            LinkTerminal { terminal_id, .. } => {
                if let Some(ref tid) = terminal_id {
                    self.check_logs(actor, agent, &p.session_id, tid)?;
                }
                p.terminal_id = terminal_id;
            }
            Close { .. } => {
                live.remove(&id);
                return Ok(json!({"closed":true}));
            }
            Visit {
                version,
                view_id,
                device,
                event,
                ..
            } => {
                p.preview(version)?;
                p.visit(actor, view_id, device, event)?;
            }
            Report {
                version,
                view_id,
                card,
                ..
            } => {
                p.preview(version)?;
                let view = p
                    .views
                    .iter_mut()
                    .find(|v| v.view_id == view_id && v.actor == actor)
                    .context("preview is no longer active")?;
                view.report = Some(make_card(card)?);
            }
            Component { card, .. } => p.component = Some(make_card(card)?),
            Choose {
                version,
                card_id,
                option_id,
                view_id,
                ..
            } => {
                p.preview(version)?;
                let target = match view_id {
                    Some(id) => id,
                    None => p
                        .current_view()
                        .context("open a preview first")?
                        .view_id
                        .clone(),
                };
                let view = p
                    .views
                    .iter_mut()
                    .find(|v| {
                        v.view_id == target && !v.background && now_ms() - v.seen_at_ms < 20000
                    })
                    .context("open the preview on your device first")?;
                let valid = [view.report.as_ref(), p.component.as_ref()]
                    .into_iter()
                    .flatten()
                    .any(|card| {
                        card["id"] == card_id
                            && card["data"]["options"]
                                .as_array()
                                .is_some_and(|items| items.iter().any(|i| i["id"] == option_id))
                    });
                if !valid {
                    bail!("that choice is no longer available")
                }
                view.choice = Some(
                    json!({"id":ulid::Ulid::new().to_string(),"view_id":view.view_id,"option_id":option_id}),
                );
            }
            _ => unreachable!(),
        }
        Ok(p.snapshot(agent.is_some()))
    }

    fn check_logs(
        &self,
        actor: &str,
        agent: Option<Presenter<'_>>,
        sid: &str,
        tid: &str,
    ) -> Result<()> {
        if !self.can_terminal(actor)
            || !self
                .terminals
                .linkable(tid, sid, agent.map(|a| (actor, a.lead)))
        {
            bail!("choose a running terminal in this session")
        }
        Ok(())
    }

    async fn open_portal(
        self: &Arc<Self>,
        actor: &str,
        agent: Option<Presenter<'_>>,
        request: OpenRequest<'_>,
    ) -> Result<Value> {
        let OpenRequest {
            session_id: sid,
            name,
            terminal_id,
            source,
            app_port,
            local,
        } = request;
        let _setup = self.portals.setup.lock().await;
        if let Some(tid) = terminal_id {
            if app_port.is_none() {
                bail!("choose an app to link to the terminal")
            }
            self.check_logs(actor, agent, sid, tid)?;
        }
        let name = name.trim();
        if name.is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
            bail!("give the portal a short name")
        }
        if source.is_none() && app_port.is_none() {
            bail!("choose a service or an app")
        }
        // Identity belongs to the session and endpoint, independent of a
        // name the lead happens to use in a later reply. A service-only
        // portal can gain an app without rebinding a live database socket.
        let (reuse, needs_app, needs_service) = {
            let live = self.portals.live();
            if agent.is_some_and(|a| a.lead != a.session)
                && live.values().any(|p| {
                    p.session_id == sid && p.app_port == app_port && !p.visible(actor, agent)
                })
            {
                bail!("this worker app already has a separate preview")
            }
            let mut same_app = None;
            let mut same_service = None;
            for p in live
                .values()
                .filter(|p| p.session_id == sid && p.visible(actor, agent))
            {
                // A click can reuse a shared view, but never restart sharing.
                // Prefer the actor's own view if someone shared the app later.
                if local && app_port == p.app_port {
                    if p.local {
                        return Ok(p.snapshot(false));
                    }
                    same_app = Some(p);
                    continue;
                }
                if p.local && !local {
                    if app_port == p.app_port {
                        bail!(
                            "this preview is only on your operator account, share it from Preview details first"
                        )
                    }
                    continue;
                }
                let matches_service = source.as_ref().is_some_and(|s| {
                    p.binding.as_ref().is_some_and(|b| {
                        b.source.node_id == s.node_id
                            && b.source.service == s.service
                            && (s.local_port == 0 || s.local_port == b.source.local_port)
                    })
                });
                if app_port.is_some() && app_port == p.app_port {
                    if source.is_some() && p.binding.is_some() && !matches_service {
                        bail!("this app already has a service, manage its existing portal")
                    }
                    same_app = Some(p);
                }
                if matches_service && (app_port.is_none() || p.app_port.is_none()) {
                    same_service = Some(p);
                }
            }
            if let Some(p) = same_app.or(same_service) {
                if local {
                    return Ok(p.snapshot(false));
                }
                let needs_app = app_port.is_some() && p.preview.is_none();
                let needs_service =
                    source.is_some() && !p.binding.as_ref().is_some_and(Binding::connected);
                if !needs_app
                    && !needs_service
                    && terminal_id.is_none_or(|id| p.terminal_id.as_deref() == Some(id))
                {
                    return Ok(p.snapshot(agent.is_some()));
                }
                (Some((p.id.clone(), p.version)), needs_app, needs_service)
            } else {
                if live.len() >= MAX_PORTALS {
                    bail!("close a portal first")
                }
                (None, app_port.is_some(), source.is_some())
            }
        };
        let session = self.local_work_session(sid)?;
        if session.archived_at_ms.is_some() {
            bail!("restore this session first")
        }
        let preview = match app_port.filter(|_| needs_app) {
            Some(port) => Some(self.preview(port).await?),
            None => None,
        };
        let binding = match source.filter(|_| needs_service) {
            Some(s) => Some(self.bind_service(s).await?),
            None => None,
        };
        if binding
            .as_ref()
            .is_some_and(|b| Some(b.source.local_port) == app_port)
        {
            bail!("the app and service must use different ports")
        }
        let mut live = self.portals.live();
        self.check_portal_access(actor, true, agent)?;
        if self.local_work_session(sid)?.archived_at_ms.is_some()
            || *self.subscribe_shutdown().borrow()
        {
            bail!("the session is no longer available")
        }
        if let Some(tid) = terminal_id {
            self.check_logs(actor, agent, sid, tid)?;
        }
        if let Some((key, version)) = reuse {
            let p = live
                .get_mut(&key)
                .filter(|p| p.version == version)
                .context("portal changed, try again")?;
            let local = binding
                .as_ref()
                .or(p.binding.as_ref())
                .map(|b| b.source.local_port);
            if local.is_some() && local == app_port.or(p.app_port) {
                bail!("the app and service must use different ports")
            }
            if let Some(app) = preview {
                p.set_preview(Some(app));
            }
            if let Some(tid) = terminal_id {
                p.terminal_id = Some(tid.to_string());
            }
            if let Some(connected) = binding {
                p.binding = Some(connected);
            }
            return Ok(p.snapshot(agent.is_some()));
        }
        let id = format!("portal_{}", ulid::Ulid::new().to_string().to_lowercase());
        let sup = Arc::downgrade(self);
        let key = id.clone();
        let expiry = tokio::spawn(async move {
            tokio::time::sleep(LIFETIME).await;
            if let Some(s) = sup.upgrade() {
                s.portals.live().remove(&key);
            }
        });
        let now = now_ms();
        let portal = Portal {
            id: id.clone(),
            session_id: sid.to_string(),
            actor: actor.to_string(),
            presented_by: agent.map(|a| a.lead.to_owned()),
            local,
            name: name.to_string(),
            created_at_ms: now,
            expires_at_ms: now + LIFETIME.as_millis() as i64,
            expiry,
            binding,
            preview,
            app_port,
            version: 1,
            views: Vec::new(),
            terminal_id: terminal_id.map(str::to_string),
            taps: 0,
            last_tap: None,
            requests: 0,
            trace: None,
            component: None,
        };
        let snapshot = portal.snapshot(agent.is_some());
        live.insert(id, portal);
        Ok(snapshot)
    }
}

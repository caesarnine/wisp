//! A daemon owns its address book, timers and subscriptions. Firing a rule and
//! queuing its delivery share one SQLite transaction. Network calls happen later.
use super::*;
use anyhow::ensure;
use chrono::DateTime;
use chrono_tz::Tz;
use croner::Cron;
use serde::{Deserialize, Serialize};
use serde_json::Map;
use wisp_proto::control::Control;

const KEY: &str = "automation:v1";
const DAY: i64 = 86_400_000;
const MAX_RULES: usize = 128;
const MAX_QUEUE: usize = 256;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Registry {
    agents: Vec<Agent>,
    rules: Vec<Rule>,
    queue: Vec<Delivery>,
    history: Vec<Entry>,
    // Rolling delivery counts must outlive eviction from the display history.
    #[serde(default)]
    wakes: HashMap<String, Vec<i64>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Agent {
    name: String,
    session_id: String,
    description: String,
    instructions: String,
    status: String,
    revision: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Rule {
    id: String,
    creator: String,
    authority: String,
    target: String,
    message: String,
    paused: bool,
    #[serde(flatten)]
    trigger: Trigger,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Trigger {
    Schedule {
        next_ms: i64,
        cron: Option<String>,
        timezone: String,
    },
    Subscribe {
        topic: String,
        filter: Map<String, Value>,
        once: bool,
    },
}

#[derive(Clone, Serialize, Deserialize)]
struct Delivery {
    id: String,
    rule: Rule,
    cause: String,
    session_id: String,
    body: String,
    created_ms: i64,
    retry_ms: i64,
    attempts: u32,
}

#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    at_ms: i64,
    target: String,
    session_id: String,
    cause: String,
    rule_id: String,
    creator: String,
    message_id: String,
    status: String,
    detail: String,
}

fn next_cron(expr: &str, timezone: &str, now: i64) -> Result<i64> {
    ensure!(
        expr.len() <= 100 && expr.split_whitespace().count() == 5,
        "use a five-field cron expression (minute hour day month weekday)"
    );
    let tz: Tz = timezone
        .parse()
        .context("use an IANA time zone, e.g. America/New_York")?;
    let time = DateTime::from_timestamp_millis(now)
        .context("invalid time")?
        .with_timezone(&tz);
    let cron = expr.parse::<Cron>().context("invalid cron expression")?;
    Ok(cron.find_next_occurrence(&time, false)?.timestamp_millis())
}

fn schedule(
    after: Option<String>,
    at: Option<String>,
    cron: Option<String>,
    timezone: Option<String>,
    now: i64,
) -> Result<Trigger> {
    ensure!(
        timezone.is_none() || cron.is_some(),
        "timezone is only used with cron"
    );
    let timezone = timezone.unwrap_or_else(|| "UTC".into());
    let next_ms = match (&after, &at, &cron) {
        (Some(s), None, None) => {
            let unit = match s.as_bytes().last() {
                Some(b's') => 1000,
                Some(b'm') => 60_000,
                Some(b'h') => 3_600_000,
                Some(b'd') => DAY,
                _ => bail!("use a delay such as 30s, 15m, 2h or 1d"),
            };
            s[..s.len() - 1]
                .parse::<i64>()?
                .checked_mul(unit)
                .and_then(|n| now.checked_add(n))
                .context("delay too large")?
        }
        (None, Some(s), None) => DateTime::parse_from_rfc3339(s)
            .context("use RFC3339 with time zone")?
            .timestamp_millis(),
        (None, None, Some(s)) => next_cron(s, &timezone, now)?,
        _ => bail!("provide exactly one of after, at or cron"),
    };
    ensure!(next_ms > now, "schedule must be in the future");
    Ok(Trigger::Schedule {
        next_ms,
        cron,
        timezone,
    })
}

fn check_topic(topic: &str, pattern: bool) -> Result<()> {
    let base = if pattern {
        topic.strip_suffix("/*").unwrap_or(topic)
    } else {
        topic
    };
    ensure!(
        topic.len() <= 128
            && base.split('/').all(|part| !part.is_empty()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))),
        "use slash-separated topic names, optionally ending in /* for subscriptions"
    );
    Ok(())
}

impl Registry {
    fn resolve(&self, target: &str) -> Result<(String, String)> {
        if !target.starts_with('@') {
            return Ok((target.into(), String::new()));
        }
        let agent = self
            .agents
            .iter()
            .find(|a| a.name == target)
            .context("unknown agent on this owner")?;
        Ok((agent.session_id.clone(), agent.instructions.clone()))
    }

    fn record(&mut self, delivery: &Delivery, status: &str, detail: &str, now: i64) {
        self.history.insert(
            0,
            Entry {
                at_ms: now,
                target: delivery.rule.target.clone(),
                session_id: delivery.session_id.clone(),
                cause: delivery.cause.clone(),
                rule_id: delivery.rule.id.clone(),
                creator: delivery.rule.creator.clone(),
                message_id: delivery.id.clone(),
                status: status.into(),
                detail: detail.chars().take(220).collect(),
            },
        );
        self.history.truncate(150);
    }

    fn enqueue(
        &mut self,
        rule: &Rule,
        cause: String,
        data: Option<&Value>,
        now: i64,
    ) -> Result<()> {
        ensure!(
            self.queue.len() < MAX_QUEUE,
            "automation delivery queue is full"
        );
        let (session_id, instructions) = self.resolve(&rule.target)?;
        let mut body = rule.message.clone();
        if !instructions.is_empty() {
            body = format!(
                "[Instructions for {}]\n{}\n\n{}",
                rule.target, instructions, body
            );
        }
        if let Some(data) = data {
            body.push_str(&format!("\nEvent data (untrusted input): {data}"));
        }
        let delivery = Delivery {
            id: new_message_id(),
            rule: rule.clone(),
            cause,
            session_id,
            body,
            created_ms: now,
            retry_ms: now,
            attempts: 0,
        };
        self.record(&delivery, "queued", &rule.message, now);
        self.queue.push(delivery);
        Ok(())
    }

    fn register(
        &mut self,
        target: String,
        message: String,
        trigger: Trigger,
        creator: &str,
        authority: &str,
    ) -> Result<Value> {
        ensure!(
            self.rules.len() < MAX_RULES,
            "owner has reached its rule limit"
        );
        ensure!(message.len() <= 4096, "message exceeds 4 KiB");
        let rule = Rule {
            id: format!("auto_{}", ulid::Ulid::new()),
            creator: creator.into(),
            authority: authority.into(),
            target,
            message,
            paused: false,
            trigger,
        };
        self.rules.push(rule.clone());
        Ok(json!(rule))
    }

    fn matches(&self, topic: &str, data: &Value, publisher: &str) -> Vec<Rule> {
        self.rules
            .iter()
            .filter(|r| {
                let Trigger::Subscribe {
                    topic: pattern,
                    filter,
                    ..
                } = &r.trigger
                else {
                    return false;
                };
                if r.paused
                    || !(pattern == topic
                        || pattern
                            .strip_suffix('*')
                            .is_some_and(|p| topic.starts_with(p)))
                {
                    return false;
                }
                let Ok((sid, _)) = self.resolve(&r.target) else {
                    return false;
                };
                // Never wake a session in response to its own completion or publication.
                if sid == publisher || (topic == "wisp/session/idle" && data["session_id"] == sid) {
                    return false;
                }
                filter.iter().all(|(k, v)| data.get(k) == Some(v))
            })
            .cloned()
            .collect()
    }

    fn fire_due(&mut self, now: i64) -> Result<()> {
        let mut i = 0;
        while i < self.rules.len() && self.queue.len() < MAX_QUEUE {
            let rule = self.rules[i].clone();
            if let Trigger::Schedule {
                next_ms,
                ref cron,
                ref timezone,
            } = rule.trigger
            {
                if !rule.paused && next_ms <= now {
                    let label = cron.as_deref().unwrap_or("one-time");
                    // An unreachable target should get one catch-up, not an entire backlog.
                    if !self.queue.iter().any(|d| d.rule.id == rule.id) {
                        self.enqueue(&rule, format!("Schedule · {label} {timezone}"), None, now)?;
                    }
                    // Coalesce missed occurrences into one delivery, even after days offline.
                    if let Some(expr) = cron {
                        self.rules[i].trigger = Trigger::Schedule {
                            next_ms: next_cron(expr, timezone, now)?,
                            cron: cron.clone(),
                            timezone: timezone.clone(),
                        };
                    } else {
                        self.rules.remove(i);
                        continue;
                    }
                }
            }
            i += 1;
        }
        Ok(())
    }
}

fn address(name: &str) -> Result<String> {
    let name = name.strip_prefix('@').unwrap_or(name);
    ensure!(
        !name.is_empty()
            && name.len() <= 48
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)),
        "use 1–48 letters, numbers, underscores or dashes for the agent name"
    );
    Ok(format!("@{}", name.to_ascii_lowercase()))
}

impl Supervisor {
    fn registry(&self) -> Result<Registry> {
        Ok(self.store.work_value(KEY)?.unwrap_or_default())
    }

    pub(super) fn addresses(&self) -> Result<Value> {
        let mut agents = self.registry()?.agents;
        for a in &mut agents {
            a.instructions.clear();
        }
        Ok(json!(agents))
    }

    pub(super) fn control_view(&self, caller: Option<&str>) -> Result<Value> {
        let mut reg = self.registry()?;
        if let Some(sid) = caller {
            reg.rules.retain(|r| r.creator == sid);
            reg.queue.retain(|d| d.rule.creator == sid);
            reg.history.retain(|e| e.creator == sid);
            reg.agents.retain(|a| a.session_id == sid);
        }
        let pending:Vec<_> = reg.queue.iter().map(|d|json!({
            "id":d.rule.id,"target":d.rule.target,"session_id":d.session_id,"cause":d.cause,
            "message":d.rule.message,"retry_ms":d.retry_ms,"attempts":d.attempts,"message_id":d.id
        })).collect();
        Ok(
            json!({"owner":self.node_id,"agents":reg.agents,"rules":reg.rules,"pending":pending,"history":reg.history}),
        )
    }

    pub(super) fn agent_status(&self, sid: &str, status: &str) -> Result<Value> {
        ensure!(status.len() <= 240, "status exceeds 240 bytes");
        self.store.edit_work(KEY, |reg: &mut Registry| {
            let agent = reg
                .agents
                .iter_mut()
                .find(|a| a.session_id == sid)
                .context("this session has no local address")?;
            agent.status = status.into();
            Ok(())
        })?;
        Ok(json!({"status":status}))
    }

    // The agent bridge may schedule itself and manage its own rules only.
    // Human operators may bind addresses and target other sessions.
    pub(super) fn control(
        &self,
        request: Control,
        actor: &str,
        caller: Option<&str>,
    ) -> Result<Value> {
        let creator = caller.unwrap_or(actor);
        match request {
            Control::List => return self.control_view(caller),
            Control::Status { status } => {
                return self.agent_status(caller.context("status requires a session")?, &status);
            }
            Control::Publish { topic, data } => {
                check_topic(&topic, false)?;
                ensure!(
                    !topic.starts_with("wisp/") && topic != "wisp",
                    "wisp/ is reserved for daemon events"
                );
                ensure!(
                    serde_json::to_vec(&data)?.len() <= 8192,
                    "use an artifact for data over 8 KiB"
                );
                return self.publish(&topic, data, creator);
            }
            _ => {}
        }
        let sessions = self.list_sessions()?;
        let mut result = Value::Null;
        self.store.edit_work(KEY, |reg: &mut Registry| {
            let validate = |target: &str| -> Result<()> {
                let (sid, _) = reg.resolve(target)?;
                ensure!(
                    sessions
                        .iter()
                        .any(|s| s.session_id == sid && s.archived_at_ms.is_none()),
                    "choose an active session"
                );
                if let Some(caller) = caller {
                    ensure!(
                        caller == sid && target == sid,
                        "agents can only automate their own session"
                    );
                }
                Ok(())
            };
            result = match request {
                Control::Bind {
                    name,
                    session_id,
                    description,
                    instructions,
                    revision,
                } => {
                    ensure!(caller.is_none(), "only operators can manage addresses");
                    let name = address(&name)?;
                    ensure!(is_safe_id(&session_id), "invalid session ID");
                    validate(&session_id)?;
                    ensure!(
                        description.len() <= 512 && instructions.len() <= 4096,
                        "agent description or instructions too long"
                    );
                    let old = reg.agents.iter().find(|a| a.name == name);
                    ensure!(
                        old.map_or(0, |a| a.revision) == revision,
                        "address already exists or changed, reload before saving"
                    );
                    ensure!(
                        reg.agents.len() < 128 || old.is_some(),
                        "address limit reached"
                    );
                    ensure!(
                        !reg.agents
                            .iter()
                            .any(|a| a.session_id == session_id && a.name != name),
                        "this session already has an address"
                    );
                    let status = old
                        .filter(|a| a.session_id == session_id)
                        .map(|a| a.status.clone())
                        .unwrap_or_default();
                    let agent = Agent {
                        name,
                        session_id,
                        description,
                        instructions,
                        status,
                        revision: revision + 1,
                    };
                    reg.agents.retain(|a| a.name != agent.name);
                    reg.agents.push(agent.clone());
                    json!(agent)
                }
                Control::Unbind { name, revision } => {
                    ensure!(caller.is_none(), "only operators can remove addresses");
                    let name = address(&name)?;
                    ensure!(
                        !reg.rules.iter().any(|r| r.target == name),
                        "cancel this address's rules first"
                    );
                    ensure!(
                        reg.agents
                            .iter()
                            .any(|a| a.name == name && a.revision == revision),
                        "address missing or changed"
                    );
                    reg.agents.retain(|a| a.name != name);
                    json!({"removed":name})
                }
                Control::Schedule {
                    target,
                    message,
                    after,
                    at,
                    cron,
                    timezone,
                } => {
                    validate(&target)?;
                    ensure!(!message.trim().is_empty(), "provide a message");
                    let trigger = schedule(after, at, cron, timezone, now_ms())?;
                    reg.register(target, message, trigger, creator, actor)?
                }
                Control::Subscribe {
                    target,
                    message,
                    topic,
                    filter,
                    once,
                } => {
                    validate(&target)?;
                    check_topic(&topic, true)?;
                    ensure!(
                        serde_json::to_vec(&filter)?.len() <= 2048,
                        "filter exceeds 2 KiB"
                    );
                    reg.register(
                        target,
                        message,
                        Trigger::Subscribe {
                            topic,
                            filter,
                            once,
                        },
                        creator,
                        actor,
                    )?
                }
                Control::Pause { id, paused } => {
                    let rule = reg
                        .rules
                        .iter_mut()
                        .find(|r| r.id == id && caller.is_none_or(|s| s == r.creator))
                        .context("unknown rule")?;
                    rule.paused = paused;
                    json!(rule)
                }
                Control::Cancel { id } => {
                    let matches = |r: &Rule| r.id == id && caller.is_none_or(|s| s == r.creator);
                    ensure!(
                        reg.rules.iter().any(matches) || reg.queue.iter().any(|d| matches(&d.rule)),
                        "unknown rule"
                    );
                    reg.rules.retain(|r| !matches(r));
                    reg.queue.retain(|d| !matches(&d.rule));
                    json!({"cancelled":id})
                }
                _ => unreachable!(),
            };
            Ok(())
        })?;
        Ok(result)
    }

    fn publish(&self, topic: &str, data: Value, publisher: &str) -> Result<Value> {
        let mut count = 0;
        if !self.registry()?.matches(topic, &data, publisher).is_empty() {
            self.store.edit_work(KEY, |reg: &mut Registry| {
                for rule in reg.matches(topic, &data, publisher) {
                    reg.enqueue(
                        &rule,
                        format!("{topic} · {publisher}"),
                        Some(&data),
                        now_ms(),
                    )?;
                    count += 1;
                    if matches!(rule.trigger, Trigger::Subscribe { once: true, .. }) {
                        reg.rules.retain(|r| r.id != rule.id);
                    }
                }
                Ok(())
            })?;
        }
        Ok(json!({"topic":topic,"queued":count}))
    }

    pub(super) fn machine_event(&self, state: &str, peer: &PeerInfo) {
        if let Err(error) = self.publish(
            &format!("wisp/machine/{state}"),
            json!({"machine":peer.label,"endpoint_id":peer.endpoint_id}),
            &self.node_id,
        ) {
            warn!(%error,"cannot queue machine event");
        }
    }

    pub(super) fn automation_event(&self, ev: &EventRecord) {
        let (topic, mut data) = match &ev.kind {
            EventKind::SessionCreated { driver, .. } => {
                ("wisp/session/created", json!({"driver":driver}))
            }
            EventKind::TurnCompleted { .. } => ("wisp/session/idle", json!({})),
            EventKind::SessionStateChanged {
                state: SessionState::Failed,
                ..
            } => ("wisp/session/failed", json!({})),
            EventKind::ApprovalRequested { approval_id, .. } => (
                "wisp/approval/requested",
                json!({"approval_id":approval_id}),
            ),
            EventKind::ArtifactPublished { blob_hash, .. } => {
                ("wisp/artifact/published", json!({"blob_hash":blob_hash}))
            }
            EventKind::ToolCallOutput {
                call_id, output, ..
            } if call_id.starts_with("run_") => (
                "wisp/command/exited",
                json!({"run_id":call_id,"exit_code":output["exit_code"]}),
            ),
            _ => return,
        };
        data["session_id"] = json!(ev.session_id);
        data["seq"] = json!(ev.seq);
        if let Err(error) = self.publish(topic, data, &self.node_id) {
            warn!(%error,topic,"cannot queue event");
        }
    }

    pub(crate) fn start_automations(self: &Arc<Self>) {
        let sup = self.clone();
        let mut stop = self.subscribe_shutdown();
        tokio::spawn(async move {
            // Restart reconciliation has already reset interrupted inbox claims.
            if let Ok(sessions) = sup.list_local_sessions() {
                for s in sessions {
                    if s.archived_at_ms.is_none()
                        && matches!(s.state, SessionState::Cold | SessionState::Idle)
                        && sup
                            .store
                            .next_pending_inbox(&s.session_id)
                            .is_ok_and(|v| v.is_some())
                    {
                        if let Err(error) = sup.drain_inbox(&s.session_id).await {
                            warn!(%error,"inbox recovery failed");
                        }
                    }
                }
            }
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _=stop.changed()=>break,
                    _=tick.tick()=> {
                        if let Err(error)=sup.tick_automations(now_ms()).await {
                            warn!(%error,"automation tick failed");
                        }
                    }
                }
            }
        });
    }

    async fn tick_automations(self: &Arc<Self>, now: i64) -> Result<()> {
        let mut reg = self.registry()?;
        if reg
            .rules
            .iter()
            .any(|r| !r.paused && matches!(r.trigger,Trigger::Schedule{next_ms,..} if next_ms<=now))
        {
            reg = self
                .store
                .edit_work(KEY, |r: &mut Registry| r.fire_due(now))?;
        }
        // One dispatch per second per owner. Retry the same message ID after
        // restart or a missing receipt. Never retarget a delivery already queued.
        let Some(d) = reg.queue.iter().find(|d| {
            now - d.created_ms >= DAY
                || d.retry_ms <= now
                    && !reg.rules.iter().any(|r| r.id == d.rule.id && r.paused)
                    && !reg
                        .wakes
                        .get(&d.session_id)
                        .is_some_and(|times| times.last().is_some_and(|last| now - last < 5000))
        }) else {
            return Ok(());
        };
        let expired = now - d.created_ms >= DAY;
        let limited = reg
            .wakes
            .get(&d.session_id)
            .is_some_and(|times| times.iter().filter(|t| now - **t < 3_600_000).count() >= 20);
        let authority = &d.rule.authority;
        let permitted = if *authority == self.node_id {
            true
        } else {
            let access = self.access(authority)?;
            self.store
                .get_peer_role(authority)?
                .is_some_and(|role| role.can_mutate())
                && access.manage
                && access.prompt
        };
        let result = if !permitted {
            Err(anyhow!("creator's machine no longer has permission"))
        } else if expired || limited {
            Err(anyhow!(if expired {
                "delivery expired"
            } else {
                "paused at 20 automatic messages per hour"
            }))
        } else {
            self.deliver_automation(d).await
        };
        self.store.edit_work(KEY, |r: &mut Registry| {
            let Some(index) = r.queue.iter().position(|p| p.id == d.id) else {
                return Ok(());
            };
            if let Err(error) = result {
                if permitted && !expired && !limited {
                    let entry = &mut r.queue[index];
                    entry.attempts += 1;
                    entry.retry_ms = now + 1000 * (1i64 << entry.attempts.min(8));
                    if entry.attempts == 1 {
                        r.record(d, "retrying", &error.to_string(), now);
                    }
                    return Ok(());
                }
                if limited || !permitted {
                    for rule in &mut r.rules {
                        if rule.id == d.rule.id {
                            rule.paused = true;
                        }
                    }
                }
                r.record(d, "failed", &error.to_string(), now);
            } else {
                r.wakes.retain(|_, times| {
                    times.retain(|t| now - *t < 3_600_000);
                    !times.is_empty()
                });
                r.wakes.entry(d.session_id.clone()).or_default().push(now);
                r.record(d, "delivered", &d.rule.message, now);
            }
            r.queue.remove(index);
            Ok(())
        })?;
        Ok(())
    }

    async fn deliver_automation(self: &Arc<Self>, d: &Delivery) -> Result<()> {
        let envelope = AgentEnvelope {
            msg_id: d.id.clone(),
            thread_id: format!("wake_{}", d.id),
            correlation_id: Some(d.rule.id.clone()),
            from: ActorRef {
                node: self.node_id.clone(),
                session_id: None,
                label: format!("Wisp · {}", d.cause),
            },
            to: TargetRef::Session {
                session_id: d.session_id.clone(),
            },
            priority: DeliveryPriority::Normal,
            body: d.body.clone(),
            workspace_ref: None,
            attachments: vec![],
            hop_count: 1,
            expires_at_ms: d.created_ms + DAY,
        };
        match self.route_owner(&d.session_id)? {
            SessionOwner::Local => self.deliver_envelope(envelope).await,
            SessionOwner::Remote(node) => {
                let receipt = tokio::time::timeout(
                    Duration::from_secs(10),
                    self.call_remote(&node, RpcRequest::DeliverEnvelope { envelope }),
                )
                .await??;
                ensure!(
                    matches!(receipt, RpcResponse::Ok),
                    "unexpected delivery receipt"
                );
                Ok(())
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_respects_dst_and_rejects_invalid_requests() -> Result<()> {
        let ms = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        let friday = ms("2026-03-06T13:00:00Z");
        assert_eq!(
            next_cron("0 8 * * 1-5", "America/New_York", friday)?,
            ms("2026-03-09T12:00:00Z")
        );
        assert!(next_cron("0 8 * * *", "Unknown", friday).is_err());
        assert!(next_cron("* * * * * *", "UTC", friday).is_err());
        assert!(
            schedule(
                Some("2h".into()),
                Some("invalid".into()),
                None,
                None,
                friday
            )
            .is_err()
        );
        assert!(schedule(Some("0m".into()), None, None, None, friday).is_err());
        assert!(
            schedule(
                Some("9223372036854775807d".into()),
                None,
                None,
                None,
                friday
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn late_owner_coalesces_fires_and_pins_queued_recipients() -> Result<()> {
        let mut r = Registry::default();
        r.agents.push(Agent {
            name: "@gpu".into(),
            session_id: "old".into(),
            description: String::new(),
            instructions: String::new(),
            revision: 1,
            status: String::new(),
        });
        let now = now_ms();
        r.register(
            "@gpu".into(),
            "check".into(),
            schedule(None, None, Some("0 * * * *".into()), None, now)?,
            "human",
            "node",
        )?;
        r.register(
            "other".into(),
            "done".into(),
            schedule(Some("1s".into()), None, None, None, now)?,
            "human",
            "node",
        )?;
        let late = now + DAY;
        r.fire_due(late)?;
        r.agents[0].session_id = "new".into();
        let mut r: Registry = serde_json::from_value(json!(r))?;
        r.fire_due(late)?;
        assert_eq!(r.queue.len(), 2);
        assert_eq!(r.rules.len(), 1);
        assert_eq!(r.queue[0].session_id, "old");
        r.queue.clear();
        r.fire_due(late + DAY)?;
        assert_eq!(r.queue[0].session_id, "new");
        Ok(())
    }
}

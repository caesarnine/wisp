//! Read-only, bounded fleet discovery. Only the authoritative host contributes
//! each report. This endpoint never runs Git, reads the environment, sends a
//! prompt or grants the requester new access.
use super::collaboration::compact;
use super::*;
use wisp_proto::assignments::{Participant, Phase};
use wisp_proto::team::Read;
use wisp_proto::work::Task;

impl Supervisor {
    pub(super) fn host_briefing(
        &self,
        actor: &str,
        origin: Participant,
        since: i64,
        limit: u32,
        query: &str,
        project: Option<&str>,
    ) -> Result<Value> {
        self.check_origin(actor, &origin)?;
        if !(1..=20).contains(&limit)
            || since < 0
            || query.len() > 256
            || project.is_some_and(|id| !is_safe_id(id))
        {
            bail!("Choose a short query, a positive limit up to 20 and a nonnegative since_ms.");
        }
        let limit = limit as usize;
        let now = now_ms();
        let directory = self.directory()?;
        let projects = self.projects()?;
        if let Some(id) = project
            && !projects.items.iter().any(|p| p.id == id)
        {
            bail!("This machine does not own the selected project.")
        }
        let mut sessions = self.list_local_sessions()?;
        sessions.retain(|s| s.state != SessionState::Moved && s.archived_at_ms.is_none());
        let mut tasks = HashMap::new();
        for s in &sessions {
            if !tasks.contains_key(&s.thread_id) {
                let task = self
                    .store
                    .work_value::<Task>(&format!("task:{}", s.thread_id))?
                    .unwrap_or_default();
                tasks.insert(s.thread_id.clone(), task);
            }
        }
        let matches = |thread: &str| {
            project.is_none_or(|id| {
                tasks.get(thread).is_some_and(|t| {
                    t.project_id.as_deref() == Some(id)
                        && t.project_node
                            .as_deref()
                            .is_none_or(|owner| owner == self.node_id)
                })
            })
        };
        let interrupted = self.store.interrupted_turns()?;
        let attention = |s: &SessionSummary| {
            s.pending_approvals > 0
                || s.state == SessionState::Failed
                || (s.state == SessionState::Cold
                    && interrupted.get(&s.session_id) == Some(&s.last_seq))
        };
        sessions.retain(|s| {
            matches(&s.thread_id) && (s.pending_approvals > 0 || !tasks[&s.thread_id].archived)
        });
        sessions.sort_by_key(|s| {
            (
                !attention(s),
                s.state != SessionState::Running,
                std::cmp::Reverse(s.updated_at_ms),
            )
        });
        let mut activity = vec![];
        let mut truncated = false;
        for s in &sessions {
            if !attention(s) && s.state != SessionState::Running && s.updated_at_ms < since {
                continue;
            }
            if activity.len() == limit {
                truncated = true;
                break;
            }
            let task = &tasks[&s.thread_id];
            activity.push(json!({"session_id":s.session_id,"thread":s.thread_id,"title":compact(&s.title,100),
             "identity":directory.bindings.get(&s.session_id),"project":task.project,"project_id":task.project_id,"project_node":task.project_node,
             "state":s.state,"updated_at_ms":s.updated_at_ms,"pending_approvals":s.pending_approvals,
             "interrupted":s.state==SessionState::Cold && interrupted.get(&s.session_id)==Some(&s.last_seq),
             "report":s.last_summary.as_deref().map(|v|compact(v,280))}));
        }
        let mut managers = vec![];
        for (scope, id) in &directory.leads {
            if scope != "personal" && !scope.starts_with("project:") {
                continue;
            }
            if project.is_some_and(|p| scope != &format!("project:{p}")) {
                continue;
            }
            let Some(p) = directory.people.get(id) else {
                continue;
            };
            if managers.len() == limit {
                truncated = true;
                break;
            }
            let available = sessions
                .iter()
                .filter(|s| {
                    directory.bindings.get(&s.session_id) == Some(id)
                        && directory.inboxes.get(id).is_none_or(|k| k == &s.session_id)
                })
                .collect::<Vec<_>>();
            let conversation = if available.len() == 1 {
                Some(&available[0].session_id)
            } else {
                None
            };
            managers.push(json!({"identity_id":id,"name":p.name,"scope":scope,"purpose":compact(&p.purpose,180),
                "session_id":conversation,"supervisor":directory.managers.get(id).and_then(|m|m.supervisor.as_ref())}));
        }
        let mut assignments = vec![];
        let rows = self.store.briefing_assignments(&self.node_id, since, 201)?;
        if rows.len() > 200 {
            truncated = true;
        }
        for a in rows {
            let owner = a.worker.as_ref().unwrap_or(&a.requester);
            if !matches(&owner.thread_id)
                && !(a.requester.node == self.node_id && matches(&a.requester.thread_id))
            {
                continue;
            }
            if assignments.len() == limit {
                truncated = true;
                break;
            }
            let decision = if a.report.forwarded_from.is_some() {
                Some("forwarded")
            } else if matches!(
                a.report.phase,
                Phase::Blocked | Phase::Failed | Phase::Unknown | Phase::Completed
            ) {
                let d = self
                    .store
                    .work_value::<Value>(&format!("decision:{}", a.id))?
                    .unwrap_or_default();
                Some(
                    if d["version"] == a.report.version && d["resolved"] == true {
                        "resolved"
                    } else if matches!(d["delivery"].as_str(), Some("sending" | "unconfirmed")) {
                        "delivery_unknown"
                    } else if a.report.phase == Phase::Completed {
                        "review"
                    } else {
                        "open"
                    },
                )
            } else {
                None
            };
            assignments.push(json!({"id":a.id,"role":a.role,"requester":a.requester.session_id,
                "requester_node":a.requester.node,"worker":a.worker.as_ref().map(|w|&w.session_id),
                "parent_id":a.parent_id,"phase":a.report.phase,"decision":decision,
                "forwarded_from":a.report.forwarded_from,"updated_at_ms":a.report.updated_at_ms,
                "summary":compact(&a.report.summary,320),"objective":compact(&a.objective,220),
                "recorded_checks":a.report.evidence.iter().take(6).map(|e|json!({"run_id":e.run_id,"exit_code":e.exit_code,
                    "revision":e.revision,"checkout_id":e.checkout_id})).collect::<Vec<_>>() }));
        }
        let mut catalog = vec![];
        let mut knowledge = vec![];
        for p in &projects.items {
            if project.is_some_and(|id| id != p.id) {
                continue;
            }
            if catalog.len() < limit {
                catalog.push(json!({"id":p.id,"name":p.name,"manager":directory.leads.get(&format!("project:{}",p.id))}));
            } else {
                truncated = true;
            }
            // Query explicitly. Never export personal or identity boards.
            if query.is_empty() && project.is_none() {
                continue;
            }
            if knowledge.len() == limit {
                truncated = true;
                break;
            }
            let notes = self.store.read_entries(
                &format!("project:{}", p.id),
                &Read {
                    query: query.to_owned(),
                    limit: Some((limit - knowledge.len()) as u32),
                    ..Read::default()
                },
            )?;
            truncated |= notes["more"] == true;
            for item in notes["items"].as_array().into_iter().flatten() {
                knowledge.push(json!({"project":p.name,"project_id":p.id,"id":item["id"],"author":item["author"],
                    "revision":item["revision"],"kind":item["kind"],"excerpt":compact(item["body"].as_str().unwrap_or_default(),400)}));
            }
        }
        let mut issues = vec![];
        for ws in self.checkouts(&sessions)?.values().filter(|w| {
            !w.detached
                && matches(&w.thread_id)
                && sessions.iter().any(|s| s.thread_id == w.thread_id)
        }) {
            self.check_issues(&ws.id, &mut issues)?;
            self.ci_issues(&ws.id, &mut issues)?;
            if issues.len() > limit {
                truncated = true;
                issues.truncate(limit);
                break;
            }
        }
        let profile = self.machine_profile()?;
        Ok(json!({"at_ms":now,"since_ms":since,"truncated":truncated,
            "machine_name":profile.display_name,"group":profile.group,
            "projects":catalog,"managers":managers,"activity":activity,"assignments":assignments,
            "check_failures":issues,"project_knowledge":knowledge,
            "running":sessions.iter().filter(|s|s.state==SessionState::Running).count(),
            "pending_approvals":sessions.iter().map(|s|s.pending_approvals as u64).sum::<u64>()}))
    }
}

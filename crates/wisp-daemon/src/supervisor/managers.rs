//! A Manager is an identity with a default conversation and a personal or
//! project lead role. The machine owning the directory is the only writer.
use super::collaboration::compact;
use super::*;
use wisp_proto::team::{Directory, LeadSelection, ManagerStart};
use wisp_proto::work::{LaunchPlan, Project, Projects, Task};

pub(super) struct Appointment {
    start: ManagerStart,
    lead: LeadSelection,
    project: Option<Project>,
    node: String,
    previous: Option<wisp_store::SessionRow>,
}

pub(super) fn validate_preferences(
    prefs: &wisp_proto::team::ManagerPreferences,
    node: &str,
    id: &str,
) -> Result<()> {
    if prefs.avatar > 7
        || prefs.environments.len() > 16
        || !prefs.limits.valid()
        || prefs
            .environments
            .iter()
            .chain(&prefs.supervisor)
            .any(|r| !is_safe_id(&r.id) || !is_safe_id(&r.node))
        || prefs
            .supervisor
            .as_ref()
            .is_some_and(|r| r.node == node && r.id == id)
    {
        bail!("Check the Manager's avatar, supervisor, delegation limits and environments.")
    }
    Ok(())
}

impl Appointment {
    pub(super) fn policy(&self) -> SessionPolicy {
        if let Some(row) = &self.previous {
            // A new chat never resets an inspect-only Manager to full control.
            return SessionPolicy {
                opening_message: None,
                ..row.policy.clone()
            };
        }
        SessionPolicy {
            coordination: self.start.coordination,
            ..Default::default()
        }
    }

    fn apply(&self, dir: &mut Directory, projects: &mut Projects, sid: &str) -> Result<()> {
        if self.lead.expected != dir.revision || self.start.catalog_revision != projects.revision {
            bail!("Managers or projects changed on another device. Review the current list.")
        }
        let scope = if let Some(p) = &self.project {
            if self.start.create_project {
                if projects.items.len() >= 500
                    || projects.items.iter().any(|existing| {
                        existing.id == p.id || existing.name.to_lowercase() == p.name.to_lowercase()
                    })
                {
                    bail!(
                        "This project already exists or the catalog is full. Select an existing project."
                    )
                }
                projects.items.push(p.clone());
                projects.revision += 1;
                if serde_json::to_vec(projects)?.len() > 128 * 1024 {
                    bail!("Project catalog is full.")
                }
            } else if !projects
                .items
                .iter()
                .any(|existing| existing.id == p.id && existing.name == p.name)
            {
                bail!("The project was renamed or removed. Check its owner.")
            }
            format!("project:{}", p.id)
        } else {
            if self.start.create_project {
                bail!("Choose a project name before creating a project Manager.")
            }
            "personal".into()
        };
        let identity = match (&self.lead.identity_id, &self.lead.profile, &self.previous) {
            (None, Some(p), None) if !dir.leads.contains_key(&scope) => {
                super::team::profile(dir, None, p.clone())?
            }
            (Some(id), None, Some(old))
                if dir.leads.get(&scope) == Some(id)
                    && dir.bindings.get(&old.summary.session_id) == Some(id)
                    && dir
                        .inboxes
                        .get(id)
                        .is_none_or(|default| *default == old.summary.session_id)
                    && dir.people.contains_key(id) =>
            {
                id.clone()
            }
            _ => {
                bail!("That Manager or its default conversation changed. Reopen the Manager first.")
            }
        };
        let prefs = &self.start.preferences;
        validate_preferences(prefs, &self.node, &identity)?;
        if self.previous.is_some()
            && prefs.limits
                != dir
                    .managers
                    .get(&identity)
                    .cloned()
                    .unwrap_or_default()
                    .limits
        {
            bail!(
                "Keep this Manager’s existing limits when starting a conversation. Refresh and try again."
            )
        }
        dir.bindings.insert(sid.to_owned(), identity.clone());
        dir.inboxes.insert(identity.clone(), sid.to_owned());
        dir.managers.insert(identity.clone(), prefs.clone());
        dir.leads.insert(scope, identity);
        dir.revision += 1;
        Ok(())
    }

    pub(super) fn publish(
        &self,
        sup: &Supervisor,
        row: &SessionSummary,
        mut brief: Task,
    ) -> Result<()> {
        if self.start.handoff {
            let old = &self
                .previous
                .as_ref()
                .context("Missing handoff source")?
                .summary;
            let prior = sup
                .store
                .work_value::<Task>(&format!("task:{}", old.thread_id))?
                .unwrap_or_default();
            // Copy bounded, attributed context only. The old event stream,
            // pending approvals, queued messages and drafts keep their owner.
            brief.summary = format!(
                "Handoff from {} ({}, turn log through event {})\n{}",
                old.title,
                old.session_id,
                old.last_seq,
                compact(old.last_summary.as_deref().unwrap_or(&prior.summary), 1200)
            );
            brief.next = compact(&prior.next, 700);
            brief.decisions = compact(&prior.decisions, 700);
            if brief.objective.is_empty() {
                brief.objective = compact(&prior.objective, 1000);
            }
        }
        sup.store
            .edit_manager(&row.thread_id, |dir, projects, task| {
                if task.revision != 0 || dir.bindings.contains_key(&row.session_id) {
                    bail!("This conversation was edited while it was being created.");
                }
                self.apply(dir, projects, &row.session_id)?;
                *task = brief;
                Ok(())
            })?;
        sup.notify_watches();
        Ok(())
    }
}

impl Supervisor {
    pub(super) fn prepare_manager(&self, plan: &LaunchPlan) -> Result<Option<Appointment>> {
        let Some(start) = plan.manager.clone() else {
            return Ok(None);
        };
        let lead = plan.lead.clone().context("Select a Manager identity.")?;
        let mut projects = self.projects()?;
        let previous = start
            .previous
            .as_deref()
            .map(|sid| {
                let old = self
                    .store
                    .get_session(sid)?
                    .context("The previous conversation is unavailable.")?;
                if old.summary.archived_at_ms.is_some()
                    || matches!(
                        old.summary.state,
                        SessionState::Migrating | SessionState::Moved
                    )
                {
                    bail!("Select the current Manager on its owning machine.")
                }
                Ok(old)
            })
            .transpose()?;
        if start.handoff && previous.is_none() || previous.is_some() && start.coordination.is_some()
        {
            bail!("A handoff requires the previous Manager and keeps its existing permissions.");
        }
        let project = plan.project_id.as_ref().map(|id| Project {
            id: id.clone(),
            name: plan.project.trim().to_owned(),
            order: projects
                .items
                .iter()
                .map(|p| p.order)
                .max()
                .unwrap_or_default()
                .saturating_add(1),
            host: self.node_id.clone(),
            driver: plan.driver.clone(),
            folders: plan.folders.iter().map(|f| f.path.clone()).collect(),
            ..Default::default()
        });
        if project.as_ref().is_some_and(|p| {
            p.name.is_empty() || p.name.len() > 200 || p.name.chars().any(char::is_control)
        }) {
            bail!("Provide a short project name.");
        }
        let appointment = Appointment {
            start,
            lead,
            project,
            node: self.node_id.clone(),
            previous,
        };
        // Preflight the exact transaction before materializing any worktree.
        appointment.apply(&mut self.directory()?, &mut projects, "preflight")?;
        Ok(Some(appointment))
    }
}

use super::*;
use wisp_proto::normalize_config_value;

/// The receiving host owns policy and the model catalog. Validate before
/// materializing a checkout, touching a running process or writing a session.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(super) struct Selection {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Option<String>,
}

impl Selection {
    pub(super) fn current(session: &SessionSummary) -> Self {
        Self {
            model: session.model.clone(),
            effort: session.effort.clone(),
            permission: session.permission_mode.clone(),
        }
    }
}

impl Supervisor {
    pub(super) fn selection(
        &self,
        driver: &str,
        model: Option<String>,
        effort: Option<String>,
        permission: Option<String>,
        reset_incompatible: bool,
    ) -> Result<Selection> {
        let model = normalize_config_value(model);
        let mut effort = normalize_config_value(effort);
        let mut permission = normalize_config_value(permission);
        for value in [&model, &effort, &permission].into_iter().flatten() {
            if value.len() > 512 || value.chars().any(char::is_control) || value.starts_with('-') {
                bail!("Invalid model, effort or permission selection.")
            }
        }
        if driver == "pi" {
            if matches!(permission.as_deref(), Some(mode) if mode != "auto") {
                bail!(
                    "Pi manages tool permissions itself. Choose Pi defaults or a driver that supports this mode."
                );
            }
            permission = None;
        }
        if let Some(catalog) = self.drivers.catalog(driver) {
            if let Some(mode) = permission.as_ref()
                && !catalog.permission_modes.contains(mode)
            {
                bail!("{driver} does not support the selected permission mode ({mode}).");
            }
            let chosen = catalog.models.iter().find(|option| {
                model
                    .as_ref()
                    .map_or(option.is_default, |m| m == &option.id)
            });
            if model.is_some() && chosen.is_none() && !catalog.supports_custom_model {
                bail!(
                    "This model is not offered by {driver}. Refresh the host's models or choose Automatic."
                );
            }
            if let Some(level) = &effort {
                // A provider-wide union does not confer capabilities on
                // arbitrary custom IDs. Match the exact model picker.
                let levels = match chosen {
                    Some(m) => m.effort_levels.as_slice(),
                    // Claude publishes a separate "default" row. Other
                    // drivers may only have an aggregate of their menu.
                    None if model.is_none() && driver == "claude" && catalog.source == "cli" => {
                        catalog.effort_levels.as_slice()
                    }
                    None => &[],
                };
                if !levels.contains(level) {
                    if !reset_incompatible {
                        bail!(
                            "{driver} does not offer {level} effort for this selection. Choose Default effort."
                        );
                    }
                    effort = None;
                }
            }
        }
        Ok(Selection {
            model,
            effort,
            permission,
        })
    }

    pub(super) fn initial_selection(
        &self,
        driver: &str,
        model: Option<String>,
        effort: Option<String>,
        permission: Option<String>,
    ) -> Result<Selection> {
        let permission = if driver == "pi" {
            permission
        } else {
            normalize_config_value(permission)
                .or_else(|| Some(self.settings().default_permission_mode))
        };
        self.selection(driver, model, effort, permission, false)
    }

    // The session wake lock is always held. Drop the map guard before awaiting
    // shutdown so another project's actor can continue to publish events.
    pub(super) async fn recycle_for_settings(&self, id: &str) {
        let actor = self.actors.write().await.remove(id);
        if let Some(actor) = actor {
            let _ = actor.shutdown().await;
        }
        self.cleanup_mcp_session(id).await;
    }
}

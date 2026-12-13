use crate::client::DaemonClient;
use anyhow::Result;
use clap::Subcommand;
use serde_json::{Value, json};
use wisp_proto::{control::Control, work::WorkOp};

/// All commands operate on one explicit owner. The target can be remote.
#[derive(Subcommand)]
pub enum Action {
    /// List named sessions, schedules, subscriptions, queue and recent history.
    Automations {
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Give a session an address, or replace an existing binding using its revision.
    Bind {
        name: String,
        session_id: String,
        #[arg(long, default_value = "")]
        description: String,
        #[arg(long, default_value = "")]
        instructions: String,
        #[arg(long, default_value_t = 0)]
        revision: u64,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Remove an address without affecting its session.
    Unbind {
        name: String,
        #[arg(long)]
        revision: u64,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Wake a session ID or @name after a delay, at an RFC3339 time or on a cron schedule.
    Schedule {
        target: String,
        message: String,
        #[arg(long)]
        after: Option<String>,
        #[arg(long)]
        at: Option<String>,
        #[arg(long)]
        cron: Option<String>,
        #[arg(long)]
        timezone: Option<String>,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Subscribe a session ID or @name to an exact topic or prefix/* on a node.
    Subscribe {
        target: String,
        topic: String,
        #[arg(long, default_value = "{}")]
        filter: String,
        #[arg(long, default_value = "")]
        message: String,
        #[arg(long)]
        once: bool,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Publish JSON to subscribers on this node.
    Publish {
        topic: String,
        #[arg(long)]
        json: String,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Pause a schedule or subscription.
    #[command(name = "pause-rule")]
    Pause {
        id: String,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Resume a schedule or subscription.
    #[command(name = "resume-rule")]
    Resume {
        id: String,
        #[arg(long, default_value = "local")]
        node: String,
    },
    /// Cancel a schedule or subscription, including queued deliveries.
    Cancel {
        id: String,
        #[arg(long, default_value = "local")]
        node: String,
    },
}

impl Action {
    pub async fn run(self, client: &DaemonClient) -> Result<()> {
        let (node, request) = match self {
            Self::Automations { node } => (node, Control::List),
            Self::Bind {
                node,
                name,
                session_id,
                description,
                instructions,
                revision,
            } => (
                node,
                Control::Bind {
                    name,
                    session_id,
                    description,
                    instructions,
                    revision,
                },
            ),
            Self::Unbind {
                node,
                name,
                revision,
            } => (node, Control::Unbind { name, revision }),
            Self::Schedule {
                node,
                target,
                message,
                after,
                at,
                cron,
                timezone,
            } => (
                node,
                Control::Schedule {
                    target,
                    message,
                    after,
                    at,
                    cron,
                    timezone,
                },
            ),
            Self::Subscribe {
                node,
                target,
                topic,
                filter,
                message,
                once,
            } => (
                node,
                Control::Subscribe {
                    target,
                    topic,
                    filter: serde_json::from_str(&filter)?,
                    message,
                    once,
                },
            ),
            Self::Publish { node, topic, json } => (
                node,
                Control::Publish {
                    topic,
                    data: serde_json::from_str(&json)?,
                },
            ),
            Self::Pause { node, id } => (node, Control::Pause { id, paused: true }),
            Self::Resume { node, id } => (node, Control::Pause { id, paused: false }),
            Self::Cancel { node, id } => (node, Control::Cancel { id }),
        };
        let response: Value = client
            .post_json(
                "/api/work",
                &json!({"node_id":node,"action":WorkOp::Control{request}}),
            )
            .await?;
        println!("{}", serde_json::to_string_pretty(&response)?);
        Ok(())
    }
}

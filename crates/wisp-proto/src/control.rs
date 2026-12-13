//! Operator requests for the address book and owner-local schedules/topics.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Control {
    List,
    Status {
        status: String,
    },
    Bind {
        name: String,
        session_id: String,
        #[serde(default)]
        description: String,
        #[serde(default)]
        instructions: String,
        /// Required to change an existing address.
        #[serde(default)]
        revision: u64,
    },
    Unbind {
        name: String,
        revision: u64,
    },
    Schedule {
        target: String,
        message: String,
        after: Option<String>,
        at: Option<String>,
        cron: Option<String>,
        timezone: Option<String>,
    },
    Subscribe {
        target: String,
        topic: String,
        #[serde(default)]
        filter: Map<String, Value>,
        #[serde(default)]
        message: String,
        #[serde(default)]
        once: bool,
    },
    Publish {
        topic: String,
        data: Value,
    },
    Pause {
        id: String,
        paused: bool,
    },
    Cancel {
        id: String,
    },
}

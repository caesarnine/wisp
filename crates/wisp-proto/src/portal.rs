//! Capabilities exchanged by Wisp's native and browser clients. Only the
//! destination knows how to resolve a service name to a network address.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceRef {
    pub node_id: String,
    pub service: String,
    #[serde(default)]
    pub local_port: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OptionItem {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub value: String,
}

/// The only markup an app or agent can contribute to chat is this native card.
/// Options emit opaque IDs back to the app. They never execute agent commands.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PortalCard {
    pub title: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub tone: Tone,
    #[serde(default)]
    pub options: Vec<OptionItem>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tone {
    #[default]
    Info,
    Success,
    Warning,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Device {
    Phone,
    Tablet,
    Desktop,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Interaction {
    Open,
    Tap,
    Ping,
    /// The view is still mounted, but no longer on screen.
    Background,
    Leave,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AppRequest {
    pub method: String,
    pub path: String,
    pub content_type: Option<String>,
    pub accept: Option<String>,
    /// Base64. No cookies, Wisp credentials or arbitrary headers are forwarded.
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub asset: bool,
}

/// A browser connection to the same app and port as the preview. Socket IDs
/// are scoped to the calling peer, viewer and preview generation.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum AppSocket {
    Open {
        path: String,
        #[serde(default)]
        protocols: Vec<String>,
    },
    Read {
        id: String,
    },
    Send {
        id: String,
        data: String,
        #[serde(default)]
        binary: bool,
    },
    Close {
        id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum PortalCommand {
    /// Called directly on the service's machine, filtered by the Iroh peer ID.
    Catalog,
    /// Ask the lead machine which services it can reach.
    Sources,
    List,
    Open {
        session_id: Option<String>,
        name: String,
        source: Option<ServiceRef>,
        app_port: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        terminal_id: Option<String>,
    },
    /// A loopback link opened by a person. Scope a new preview to that
    /// Wisp operator until they explicitly share it with paired devices.
    OpenLocal {
        session_id: String,
        name: String,
        app_port: u16,
    },
    ShareLocal {
        portal_id: String,
    },
    Connect {
        portal_id: String,
        source: ServiceRef,
    },
    Disconnect {
        portal_id: String,
    },
    Preview {
        portal_id: String,
        app_port: Option<u16>,
        /// Attach the server's logs as the app joins an existing service.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        terminal_id: Option<String>,
    },
    Reload {
        portal_id: String,
    },
    Close {
        portal_id: String,
    },
    Fetch {
        portal_id: String,
        version: u64,
        view_id: Option<String>,
        request: AppRequest,
    },
    LinkTerminal {
        portal_id: String,
        terminal_id: Option<String>,
    },
    Socket {
        portal_id: String,
        version: u64,
        view_id: String,
        socket: AppSocket,
    },
    Visit {
        portal_id: String,
        version: u64,
        view_id: String,
        device: Device,
        event: Interaction,
    },
    Report {
        portal_id: String,
        version: u64,
        view_id: String,
        card: PortalCard,
    },
    Component {
        portal_id: String,
        card: PortalCard,
    },
    Choose {
        portal_id: String,
        version: u64,
        view_id: Option<String>,
        card_id: String,
        option_id: String,
    },
}

impl PortalCommand {
    pub fn controls_host(&self) -> bool {
        !matches!(
            self,
            Self::Catalog
                | Self::List
                | Self::Fetch { .. }
                | Self::Socket { .. }
                | Self::Visit { .. }
                | Self::Report { .. }
        )
    }
}

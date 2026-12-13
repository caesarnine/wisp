use crate::client::DaemonClient;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use wisp_proto::PeerInfo;
use wisp_proto::work::{MachineProfile, PeerAccess, WorkOp};

pub async fn profile(
    client: &DaemonClient,
    node: String,
    description: Option<String>,
    capabilities: Option<String>,
) -> Result<()> {
    let mut info: Value = client
        .post_json(
            "/api/work",
            &json!({
                "node_id": node, "action": WorkOp::Describe
            }),
        )
        .await?;
    if description.is_some() || capabilities.is_some() {
        let mut profile: MachineProfile = serde_json::from_value(info["profile"].clone())?;
        if let Some(text) = description {
            profile.description = text;
        }
        if let Some(labels) = capabilities {
            profile.capabilities = labels
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            profile.capabilities.sort();
            profile.capabilities.dedup();
        }
        info["profile"] = client
            .post_json(
                "/api/work",
                &json!({
                    "node_id": info["endpoint_id"], "action": WorkOp::SaveProfile { profile }
                }),
            )
            .await?;
    }
    println!("{}", serde_json::to_string_pretty(&info)?);
    Ok(())
}

pub async fn access(
    client: &DaemonClient,
    caller: String,
    allow: Vec<String>,
    deny: Vec<String>,
) -> Result<()> {
    let peers: Vec<PeerInfo> = client.get_json("/api/peers").await?;
    let mut matches = peers.iter().filter(|p| {
        (p.is_local && caller == "local")
            || (caller.len() >= 14 && p.endpoint_id.starts_with(&caller))
    });
    let peer = matches
        .next()
        .context("choose local or an endpoint ID from wisp peers")?;
    ensure!(
        matches.next().is_none(),
        "ambiguous ID, use a full endpoint ID"
    );
    let path = format!("/api/access/{}", peer.endpoint_id);
    let mut policy: Value = client.get_json(&path).await?;
    for (names, enabled) in [(&allow, true), (&deny, false)] {
        for name in names {
            ensure!(
                !peer.is_local || name == "commands",
                "only commands can be configured for local callers"
            );
            ensure!(policy[name].is_boolean(), "unknown operation {name}");
            ensure!(
                !(allow.contains(name) && deny.contains(name)),
                "conflicting switches for {name}"
            );
            policy[name] = json!(enabled);
        }
    }
    if !allow.is_empty() || !deny.is_empty() {
        let update: PeerAccess = serde_json::from_value(policy)?;
        policy = client.put_json(&path, &update).await?;
    }
    println!("{}", serde_json::to_string_pretty(&policy)?);
    Ok(())
}

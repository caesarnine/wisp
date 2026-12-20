use super::*;
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tunnels::{ForwardActivity, ForwardTarget};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Destination {
    host: String,
    port: u16,
    allow: Vec<String>,
    #[serde(default)]
    label: String,
}

#[derive(Serialize, Deserialize)]
struct Service {
    service: String,
    label: String,
}

pub(super) struct Binding {
    pub source: ServiceRef,
    peer: String,
    label: String,
    pub listener: Option<Listener>,
}

pub(super) struct Listener {
    task: JoinHandle<()>,
    activity: Arc<ForwardActivity>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Binding {
    pub fn connected(&self) -> bool {
        self.listener
            .as_ref()
            .is_some_and(|l| !l.task.is_finished())
    }

    pub fn snapshot(&self) -> Value {
        let running = self.listener.as_ref().filter(|l| !l.task.is_finished());
        let activity = running.map(|l| &l.activity);
        json!({
            "source": self.source,
            "node_name": self.peer, "label": self.label, "connected": running.is_some(),
            "connections": activity.map_or(0, |a| a.connections.load(Ordering::Relaxed)),
            "last_connected_ms": activity.map_or(0, |a| a.last_connected_ms.load(Ordering::Relaxed)),
            "last_failed_ms": activity.map_or(0, |a| a.last_failed_ms.load(Ordering::Relaxed)),
        })
    }
}

impl Supervisor {
    /// Read the operator-managed file on every dial so a removed grant cannot
    /// be reused on a cached QUIC connection. Hosts never cross the wire.
    async fn destinations(&self, peer: &str) -> Result<BTreeMap<String, Destination>> {
        let path = self.data_dir.join("portal-services.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(_) => bail!("cannot read portal-services.json"),
        };
        let mut map: BTreeMap<String, Destination> =
            serde_json::from_slice(&bytes).map_err(|_| anyhow!("invalid portal-services.json"))?;
        for (key, d) in &map {
            if !valid_id(key)
                || d.port == 0
                || d.host.is_empty()
                || d.label.len() > 80
                || d.host
                    .chars()
                    .any(|c| c.is_whitespace() || "/?#@".contains(c))
            {
                bail!("invalid service definition in portal-services.json");
            }
        }
        map.retain(|_, d| d.allow.iter().any(|id| id == peer));
        Ok(map)
    }

    pub(in crate::supervisor) async fn connect_service(
        &self,
        peer: &str,
        name: &str,
    ) -> Result<TcpStream> {
        let target = self
            .destinations(peer)
            .await?
            .remove(name)
            .context("service not available to this machine")?;
        TcpStream::connect((target.host.as_str(), target.port))
            .await
            .map_err(|_| anyhow!("service is not accepting connections"))
    }

    pub(super) async fn catalog(&self, peer: &str) -> Result<Value> {
        let entries: Vec<_> = self
            .destinations(peer)
            .await?
            .into_iter()
            .map(|(service, d)| Service {
                service,
                label: d.label,
            })
            .collect();
        Ok(json!(entries))
    }

    async fn services_on(&self, peer: &PeerInfo) -> Result<Vec<Service>> {
        let request = RpcRequest::Work {
            action: wisp_proto::work::WorkOp::Portal {
                command: PortalCommand::Catalog,
            },
        };
        let RpcResponse::Work { result } = tokio::time::timeout(
            Duration::from_secs(4),
            self.call_remote(&peer.endpoint_id, request),
        )
        .await
        .context("machine did not answer")??
        else {
            bail!("this machine does not support portals")
        };
        let mut services: Vec<Service> = serde_json::from_value(result)?;
        services.retain(|s| valid_id(&s.service) && s.label.len() <= 80);
        services.truncate(128);
        Ok(services)
    }

    pub(super) async fn portal_sources(&self) -> Result<Value> {
        let peers = self
            .list_peers()
            .await?
            .into_iter()
            .filter(|p| !p.is_local && p.role.hosts_sessions());
        let sources: Vec<_> = stream::iter(peers)
            .map(|p| async move {
                let (services, error) = match self.services_on(&p).await {
                    Ok(s) => (s, None),
                    Err(e) => (Vec::new(), Some(e.to_string())),
                };
                json!({"node_id":p.endpoint_id,"name":p.label,"services":services,"error":error})
            })
            .buffered(8)
            .collect()
            .await;
        Ok(json!({"node_id": self.node_id, "sources":sources}))
    }

    pub(super) async fn bind_service(self: &Arc<Self>, mut source: ServiceRef) -> Result<Binding> {
        let peer = self
            .resolve_peer_query(&source.node_id)
            .await?
            .filter(|p| p.role.hosts_sessions())
            .context("choose a paired service machine")?;
        let entry = self
            .services_on(&peer)
            .await?
            .into_iter()
            .find(|s| s.service == source.service)
            .context("service is not shared with this machine")?;
        let listener = TcpListener::bind(("127.0.0.1", source.local_port))
            .await
            .with_context(|| format!("local port {} is unavailable", source.local_port))?;
        source.local_port = listener.local_addr()?.port();
        self.portals.check_listener_port(source.local_port)?;
        source.node_id = peer.endpoint_id.clone();
        // Check the real dial and remote grant before showing a working link.
        let net = self
            .net
            .read()
            .await
            .clone()
            .context("Iroh networking unavailable")?;
        let (mut tx, _rx) = tokio::time::timeout(
            Duration::from_secs(10),
            net.open_service_stream(&peer.endpoint_id, peer.addr_json.as_deref(), &entry.service),
        )
        .await
        .context("service did not answer")??;
        let _ = tx.finish();
        let activity = Arc::new(ForwardActivity::default());
        let task = self.spawn_forwarder(
            listener,
            ForwardTarget::Service(peer.clone(), entry.service),
            activity.clone(),
        );
        Ok(Binding {
            source,
            peer: peer.label,
            label: entry.label,
            listener: Some(Listener { task, activity }),
        })
    }

    pub(in crate::supervisor) async fn check_loopback_port(&self, port: u16) -> Result<()> {
        if port == 0
            || port == self.http_port()
            || self.portals.live().values().any(|p| {
                p.binding
                    .as_ref()
                    .is_some_and(|b| b.listener.is_some() && b.source.local_port == port)
            })
        {
            bail!("that port is reserved by Wisp")
        }
        Ok(())
    }
}

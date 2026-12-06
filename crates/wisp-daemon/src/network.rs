use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::watch;
use tracing::{debug, warn};
use wisp_proto::{DiscoveredLanPeer, EndpointId, ReachableOrigin, now_ms};

const ORIGINS_CACHE_TTL: Duration = Duration::from_secs(15);
const TAILSCALE_PROBE_TIMEOUT_MS: u64 = 1500;

type OriginsCacheKey = (u16, Option<String>);
type OriginsCacheMap = HashMap<OriginsCacheKey, (Instant, Vec<ReachableOrigin>)>;
static ORIGINS_CACHE: OnceLock<StdMutex<OriginsCacheMap>> = OnceLock::new();

fn run_cmd_timeout(bin: &str, args: &[&str], timeout_ms: u64) -> Option<std::process::Output> {
    let mut child = std::process::Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return child.wait_with_output().ok(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => return None,
        }
    }
}

pub const LAN_BEACON_MCAST_ADDR: Ipv4Addr = Ipv4Addr::new(239, 255, 74, 20);
pub const LAN_BEACON_PORT: u16 = 7421;

/// Compute a deterministic 6-digit Short Authentication String (SAS) verification code
/// bound to both peers' Iroh Ed25519 EndpointIds and a single-use random nonce.
pub fn derive_sas_code(id_a: &str, id_b: &str, nonce: &str) -> String {
    let (first, second) = if id_a <= id_b {
        (id_a, id_b)
    } else {
        (id_b, id_a)
    };
    let input = format!("wisp-lan-sas-v1:{first}:{second}:{nonce}");
    let hash = blake3::hash(input.as_bytes());
    let bytes = hash.as_bytes();
    let num = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
    format!("{:03} {:03}", num / 1000, num % 1000)
}

#[derive(Debug, Clone)]
pub struct LocalInterfaces {
    pub lan_ipv4s: Vec<Ipv4Addr>,
    pub tailscale_ipv4s: Vec<Ipv4Addr>,
}

/// Enumerate active non-loopback IPv4 interfaces on macOS/Linux via `libc::getifaddrs`.
pub fn detect_local_interfaces() -> LocalInterfaces {
    let mut lan = Vec::new();
    let mut tailscale = Vec::new();

    #[cfg(unix)]
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) == 0 && !ifap.is_null() {
            let mut cur = ifap;
            while !cur.is_null() {
                let ifa = &*cur;
                let flags = ifa.ifa_flags as i32;
                let is_up = (flags & libc::IFF_UP) != 0 && (flags & libc::IFF_RUNNING) != 0;
                let is_loopback = (flags & libc::IFF_LOOPBACK) != 0;
                if is_up && !is_loopback && !ifa.ifa_addr.is_null() {
                    let family = (*ifa.ifa_addr).sa_family as i32;
                    if family == libc::AF_INET {
                        let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                        let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                        if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                            if is_tailscale_cgnat(ip) {
                                if !tailscale.contains(&ip) {
                                    tailscale.push(ip);
                                }
                            } else if !lan.contains(&ip) {
                                lan.push(ip);
                            }
                        }
                    }
                }
                cur = ifa.ifa_next;
            }
            libc::freeifaddrs(ifap);
        }
    }

    // Prefer private RFC1918 LAN addresses first (192.168.*, 10.*, 172.16-31.*)
    lan.sort_by_key(|ip| {
        let o = ip.octets();
        if o[0] == 192 && o[1] == 168 {
            0
        } else if o[0] == 10 {
            1
        } else if o[0] == 172 && (16..=31).contains(&o[1]) {
            2
        } else {
            3
        }
    });

    LocalInterfaces {
        lan_ipv4s: lan,
        tailscale_ipv4s: tailscale,
    }
}

fn is_tailscale_cgnat(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

#[derive(Debug, Clone)]
pub struct TailscaleInfo {
    pub dns_name: Option<String>,
    pub ip: Option<String>,
    pub https_serve_url: Option<String>,
}

/// Best-effort probe of Tailscale MagicDNS hostname and active `tailscale serve` HTTPS URL.
pub fn detect_tailscale(port: u16) -> Option<TailscaleInfo> {
    let ts_bin = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
        .into_iter()
        .find(|b| {
            std::path::Path::new(b).is_file()
                || std::env::var_os("PATH")
                    .map(|p| std::env::split_paths(&p).any(|d| d.join(b).is_file()))
                    .unwrap_or(false)
        })?;

    let output = run_cmd_timeout(ts_bin, &["status", "--json"], TAILSCALE_PROBE_TIMEOUT_MS)?;
    if !output.status.success() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let self_obj = val.get("Self")?;
    if self_obj.get("Online").and_then(|v| v.as_bool()) == Some(false) {
        return None;
    }
    let dns_name = self_obj
        .get("DNSName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('.').to_string())
        .filter(|s| !s.is_empty());
    let ip = self_obj
        .get("TailscaleIPs")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.iter().find_map(|x| x.as_str()))
        .map(String::from);

    // Check if `tailscale serve` is already proxying this port over HTTPS
    let https_serve_url = dns_name.as_ref().and_then(|dns| {
        let serve =
            run_cmd_timeout(ts_bin, &["serve", "status", "--json"], TAILSCALE_PROBE_TIMEOUT_MS)?;
        if !serve.status.success() {
            return None;
        }
        let body = String::from_utf8_lossy(&serve.stdout);
        if body.contains(&format!(":{port}")) {
            Some(format!("https://{dns}"))
        } else {
            None
        }
    });

    if dns_name.is_none() && ip.is_none() {
        return None;
    }
    Some(TailscaleInfo {
        dns_name,
        ip,
        https_serve_url,
    })
}

/// Detect all non-loopback HTTP/HTTPS origins reachable from a phone or other LAN/Tailscale device.
/// Results are cached briefly (`ORIGINS_CACHE_TTL`) so repeated `/api/auth/status` polls do not fork `tailscale`.
pub fn detect_reachable_origins(port: u16, public_url: Option<&str>) -> Vec<ReachableOrigin> {
    let key = (port, public_url.map(|s| s.trim().to_string()));
    let cache = ORIGINS_CACHE.get_or_init(|| StdMutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((at, cached)) = guard.get(&key) {
            if at.elapsed() < ORIGINS_CACHE_TTL {
                return cached.clone();
            }
        }
    }

    let mut out: Vec<ReachableOrigin> = Vec::new();
    let mut seen_urls = std::collections::HashSet::new();

    let mut push_unique = |label: String, kind: &str, url: String| {
        let trimmed = url.trim_end_matches('/').to_string();
        if seen_urls.insert(trimmed.clone()) {
            out.push(ReachableOrigin {
                label,
                kind: kind.to_string(),
                url: trimmed,
                recommended: false,
            });
        }
    };

    if let Some(pub_url) = public_url.map(str::trim).filter(|s| !s.is_empty()) {
        push_unique("Configured Public URL".into(), "public", pub_url.to_string());
    }

    if let Some(ts) = detect_tailscale(port) {
        if let Some(https) = ts.https_serve_url {
            push_unique("Tailscale HTTPS".into(), "tailscale", https);
        }
        if let Some(dns) = ts.dns_name {
            push_unique(
                format!("Tailscale ({dns})"),
                "tailscale",
                format!("http://{dns}:{port}"),
            );
        } else if let Some(ip) = ts.ip {
            push_unique(
                format!("Tailscale ({ip})"),
                "tailscale",
                format!("http://{ip}:{port}"),
            );
        }
    }

    let ifaces = detect_local_interfaces();
    for ip in &ifaces.tailscale_ipv4s {
        push_unique(
            format!("Tailscale ({ip})"),
            "tailscale",
            format!("http://{ip}:{port}"),
        );
    }
    for ip in &ifaces.lan_ipv4s {
        push_unique(
            format!("Wi-Fi / LAN ({ip})"),
            "lan",
            format!("http://{ip}:{port}"),
        );
    }

    if let Some(first) = out.first_mut() {
        first.recommended = true;
    }

    if let Ok(mut guard) = cache.lock() {
        guard.insert(key, (Instant::now(), out.clone()));
    }
    out
}

/// Collect the non-loopback IPv4 addresses suitable for hot-binding an extra LAN/Tailscale listener.
pub fn non_loopback_bind_ips() -> Vec<IpAddr> {
    let ifaces = detect_local_interfaces();
    let mut ips: Vec<IpAddr> = Vec::new();
    for ip in ifaces.tailscale_ipv4s.into_iter().chain(ifaces.lan_ipv4s) {
        let addr = IpAddr::V4(ip);
        if !ips.contains(&addr) {
            ips.push(addr);
        }
    }
    ips
}

#[derive(Debug, Serialize, Deserialize)]
struct LanBeaconPayload {
    magic: String,
    endpoint_id: EndpointId,
    node_name: String,
    addr_json: String,
    http_port: u16,
    #[serde(default)]
    drivers_ready: Vec<String>,
}

/// Callback invoked whenever a LAN beacon from another Wisp node is heard.
pub type LanBeaconCallback = Arc<dyn Fn(DiscoveredLanPeer) + Send + Sync>;
/// Callback queried periodically to construct our own outbound LAN beacon.
pub type LocalBeaconSnapshot = Arc<dyn Fn() -> Option<(EndpointId, String, String, u16, Vec<String>)> + Send + Sync>;

/// Spawn background UDP multicast (`239.255.74.20:7421`) discovery broadcaster & listener
/// for zero-copy-paste LAN node pairing. Exits cleanly when `shutdown` fires.
pub fn spawn_lan_discovery(
    local_snapshot: LocalBeaconSnapshot,
    on_discovered: LanBeaconCallback,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let Some(recv_sock) = bind_lan_multicast_socket() else {
            debug!("LAN UDP multicast discovery unavailable in this environment");
            return;
        };
        let recv_sock = Arc::new(recv_sock);
        let send_sock = match UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)).await {
            Ok(s) => {
                let _ = s.set_multicast_ttl_v4(1);
                let _ = s.set_multicast_loop_v4(true);
                Arc::new(s)
            }
            Err(err) => {
                debug!(?err, "failed binding outbound LAN discovery socket");
                return;
            }
        };

        // Listener task
        let listener_sock = Arc::clone(&recv_sock);
        let self_snap_rx = Arc::clone(&local_snapshot);
        let mut rx_shutdown = shutdown.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            loop {
                tokio::select! {
                    _ = rx_shutdown.changed() => {
                        if *rx_shutdown.borrow() {
                            break;
                        }
                    }
                    res = listener_sock.recv_from(&mut buf) => {
                        let Ok((n, src)) = res else { break };
                        let Ok(beacon) = serde_json::from_slice::<LanBeaconPayload>(&buf[..n]) else {
                            continue;
                        };
                        if beacon.magic != "wisp-lan-v1" {
                            continue;
                        }
                        if let Some((my_id, _, _, _, _)) = self_snap_rx() {
                            if beacon.endpoint_id == my_id {
                                continue;
                            }
                        }
                        let peer = DiscoveredLanPeer {
                            endpoint_id: beacon.endpoint_id,
                            node_name: beacon.node_name,
                            addr_json: beacon.addr_json,
                            lan_ip: src.ip().to_string(),
                            http_port: beacon.http_port,
                            drivers_ready: beacon.drivers_ready,
                            already_paired: false,
                            last_seen_ms: now_ms(),
                        };
                        on_discovered(peer);
                    }
                }
            }
        });

        // Periodic broadcaster (every 3 seconds)
        let target = SocketAddr::V4(SocketAddrV4::new(LAN_BEACON_MCAST_ADDR, LAN_BEACON_PORT));
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    let Some((endpoint_id, node_name, addr_json, http_port, drivers_ready)) =
                        local_snapshot()
                    else {
                        continue;
                    };
                    let payload = LanBeaconPayload {
                        magic: "wisp-lan-v1".into(),
                        endpoint_id,
                        node_name,
                        addr_json,
                        http_port,
                        drivers_ready,
                    };
                    if let Ok(bytes) = serde_json::to_vec(&payload) {
                        if bytes.len() <= 3800 {
                            if let Err(err) = send_sock.send_to(&bytes, target).await {
                                debug!(?err, "LAN beacon send failed");
                            }
                        }
                    }
                }
            }
        }
    });
}

fn bind_lan_multicast_socket() -> Option<UdpSocket> {
    #[cfg(unix)]
    unsafe {
        let fd = libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0);
        if fd < 0 {
            return None;
        }
        let one: libc::c_int = 1;
        let _ = libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEADDR,
            &one as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
        #[cfg(any(target_os = "macos", target_os = "freebsd", target_os = "linux"))]
        let _ = libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEPORT,
            &one as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );

        let mut addr: libc::sockaddr_in = std::mem::zeroed();
        addr.sin_family = libc::AF_INET as libc::sa_family_t;
        addr.sin_port = LAN_BEACON_PORT.to_be();
        addr.sin_addr = libc::in_addr { s_addr: 0 };
        if libc::bind(
            fd,
            &addr as *const libc::sockaddr_in as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
        ) != 0
        {
            libc::close(fd);
            return None;
        }

        use std::os::fd::FromRawFd;
        let std_sock = std::net::UdpSocket::from_raw_fd(fd);
        if std_sock.set_nonblocking(true).is_err() {
            return None;
        }
        if let Err(err) = std_sock.join_multicast_v4(&LAN_BEACON_MCAST_ADDR, &Ipv4Addr::UNSPECIFIED)
        {
            warn!(?err, "failed joining LAN multicast group 239.255.74.20");
            return None;
        }
        UdpSocket::from_std(std_sock).ok()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sas_code_is_symmetric_and_six_digits() {
        let a = "endpoint_alpha_111";
        let b = "endpoint_beta_222";
        let nonce = "n_test_nonce";
        let ab = derive_sas_code(a, b, nonce);
        let ba = derive_sas_code(b, a, nonce);
        assert_eq!(ab, ba, "both nodes must compute identical SAS codes");
        assert_eq!(ab.len(), 7);
        assert_eq!(&ab[3..4], " ");
        assert!(ab.chars().filter(|c| *c != ' ').all(|c| c.is_ascii_digit()));
        assert_ne!(ab, derive_sas_code(a, b, "n_other_nonce"));
    }
}

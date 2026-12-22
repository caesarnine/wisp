use anyhow::{Context, Result};
use axum::http::HeaderMap;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use std::collections::HashMap;
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use wisp_proto::{MobilePairLink, PairedClientInfo, ReachableOrigin, RemoteAuthStatus, now_ms};

pub const AUTH_COOKIE_NAME: &str = "wisp_session";
const PAIR_TTL_MS: i64 = 10 * 60 * 1000; // 10 minutes

/// Dual-trust Remote & Phone Access authentication manager.
///
/// - Requests arriving directly from loopback (`127.0.0.1` / `::1`) without forwarding headers
///   continue with zero login friction unless `require_auth_always` is explicitly enabled.
/// - Remote LAN / Tailscale / reverse-proxy requests must present either
///   `Authorization: Bearer <token>` or a BLAKE3-signed `HttpOnly` cookie minted via login/QR.
pub struct RemoteAuth {
    /// 32-byte key used for BLAKE3 keyed MACs on session cookies.
    mac_key: [u8; 32],
    /// Raw bearer secret string (stored in `<data_dir>/remote_auth.secret` with 0600 perms).
    bearer_token: String,
    pub bind_addr: SocketAddr,
    pub public_url: Option<String>,
    pub require_auth_always: bool,
    /// Path for persisted paired mobile/browser clients.
    clients_path: PathBuf,
    /// True when hot-bound LAN/Tailscale listeners are active alongside a loopback primary bind.
    lan_listener_active: AtomicBool,
    /// Ephemeral one-time mobile pairing codes (`code -> expires_at_ms`).
    mobile_codes: Mutex<HashMap<String, i64>>,
    /// Active paired browser/phone clients (`client_id -> PairedClientInfo`).
    paired_clients: Mutex<HashMap<String, PairedClientInfo>>,
}

impl RemoteAuth {
    pub fn load_or_create(
        data_dir: &Path,
        bind_addr: SocketAddr,
        explicit_token: Option<String>,
        public_url: Option<String>,
        require_auth_always: bool,
    ) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let secret_path = data_dir.join("remote_auth.secret");

        let bearer_token = if let Some(tok) = explicit_token.filter(|s| !s.trim().is_empty()) {
            tok.trim().to_string()
        } else if secret_path.is_file() {
            fs::read_to_string(&secret_path)
                .with_context(|| format!("reading {}", secret_path.display()))?
                .trim()
                .to_string()
        } else {
            // Generate a high-entropy URL-safe bearer token from two ULIDs + timestamp hash
            let seed = format!(
                "{}:{}:{}",
                ulid::Ulid::new(),
                ulid::Ulid::new(),
                std::process::id()
            );
            let h = blake3::hash(seed.as_bytes());
            let tok = format!("wisp_tok_{}", URL_SAFE_NO_PAD.encode(h.as_bytes()));
            fs::write(&secret_path, format!("{tok}\n"))
                .with_context(|| format!("writing {}", secret_path.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o600));
            }
            tok
        };

        let mac_key = *blake3::hash(format!("wisp-cookie-key:{bearer_token}").as_bytes()).as_bytes();
        let clients_path = data_dir.join("paired_clients.json");
        let loaded_clients: HashMap<String, PairedClientInfo> = fs::read_to_string(&clients_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<PairedClientInfo>>(&s).ok())
            .map(|list| list.into_iter().map(|c| (c.client_id.clone(), c)).collect())
            .unwrap_or_default();

        Ok(Self {
            mac_key,
            bearer_token,
            bind_addr,
            public_url: public_url.map(|u| u.trim_end_matches('/').to_string()),
            require_auth_always,
            clients_path,
            lan_listener_active: AtomicBool::new(false),
            mobile_codes: Mutex::new(HashMap::new()),
            paired_clients: Mutex::new(loaded_clients),
        })
    }

    pub fn set_lan_listener_active(&self, active: bool) {
        self.lan_listener_active.store(active, Ordering::Relaxed);
    }

    pub fn is_lan_listener_active(&self) -> bool {
        self.lan_listener_active.load(Ordering::Relaxed)
    }

    pub fn list_paired_clients(&self) -> Vec<PairedClientInfo> {
        let mut list: Vec<PairedClientInfo> = self
            .paired_clients
            .lock()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        list.sort_by(|a, b| b.paired_at_ms.cmp(&a.paired_at_ms));
        list
    }

    pub fn register_paired_client(&self, user_agent: &str, ip: IpAddr) -> PairedClientInfo {
        let client_id = format!("cli_{}", ulid::Ulid::new().to_string().to_lowercase());
        let info = PairedClientInfo {
            client_id: client_id.clone(),
            label: summarize_user_agent(user_agent),
            user_agent: user_agent.chars().take(160).collect(),
            ip: ip.to_string(),
            paired_at_ms: now_ms(),
        };
        if let Ok(mut map) = self.paired_clients.lock() {
            map.insert(client_id, info.clone());
            self.persist_clients_locked(&map);
        }
        info
    }

    pub fn revoke_paired_client(&self, client_id: &str) -> bool {
        if let Ok(mut map) = self.paired_clients.lock() {
            let removed = map.remove(client_id).is_some();
            if removed {
                self.persist_clients_locked(&map);
            }
            return removed;
        }
        false
    }

    fn persist_clients_locked(&self, map: &HashMap<String, PairedClientInfo>) {
        let list: Vec<&PairedClientInfo> = map.values().collect();
        if let Ok(bytes) = serde_json::to_vec_pretty(&list) {
            let _ = fs::write(&self.clients_path, bytes);
        }
    }

    pub fn bearer_token(&self) -> &str {
        &self.bearer_token
    }

    pub fn is_non_loopback_bind(&self) -> bool {
        !self.bind_addr.ip().is_loopback()
    }

    /// True if the request came directly from local loopback without proxy forwarding headers.
    pub fn is_direct_loopback(&self, peer_ip: IpAddr, headers: &HeaderMap) -> bool {
        if !peer_ip.is_loopback() {
            return false;
        }
        // If behind a reverse proxy (Tailscale Funnel, Caddy, Nginx), treat as remote!
        let has_proxy_hdr = headers.contains_key("x-forwarded-for")
            || headers.contains_key("x-real-ip")
            || headers.contains_key("forwarded");
        !has_proxy_hdr
    }

    pub fn is_authorized(&self, peer_ip: IpAddr, headers: &HeaderMap) -> bool {
        if !self.require_auth_always && self.is_direct_loopback(peer_ip, headers) {
            return true;
        }
        if let Some(auth_val) = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            if let Some(tok) = auth_val.strip_prefix("Bearer ").map(str::trim) {
                if constant_time_eq(tok.as_bytes(), self.bearer_token.as_bytes()) {
                    return true;
                }
            }
        }
        if let Some(cookie_hdr) = headers
            .get(axum::http::header::COOKIE)
            .and_then(|v| v.to_str().ok())
        {
            for part in cookie_hdr.split(';') {
                let trimmed = part.trim();
                if let Some(val) = trimmed.strip_prefix(&format!("{AUTH_COOKIE_NAME}=")) {
                    if self.verify_cookie_value(val) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub fn verify_bearer(&self, candidate: &str) -> bool {
        constant_time_eq(candidate.trim().as_bytes(), self.bearer_token.as_bytes())
    }

    /// Issue a signed per-client `wisp_session` cookie (`v2.<client_id>.<exp>.<sig>`) that can be revoked individually.
    pub fn issue_client_cookie_header(&self, client_id: &str, secure: bool) -> String {
        let exp = now_ms() + 30 * 24 * 60 * 60 * 1000;
        let payload = format!("v2.{client_id}.{exp}");
        let sig = blake3::keyed_hash(&self.mac_key, payload.as_bytes());
        let val = format!("{payload}.{}", URL_SAFE_NO_PAD.encode(sig.as_bytes()));
        let sec = if secure { "; Secure" } else { "" };
        format!(
            "{AUTH_COOKIE_NAME}={val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000{sec}"
        )
    }

    pub fn clear_cookie_header(&self) -> String {
        format!("{AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
    }

    /// Extract the authenticated `client_id` from a valid `v2` session cookie in `headers`.
    pub fn extract_cookie_client_id(&self, headers: &HeaderMap) -> Option<String> {
        let cookie_hdr = headers
            .get(axum::http::header::COOKIE)
            .and_then(|v| v.to_str().ok())?;
        for part in cookie_hdr.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix(&format!("{AUTH_COOKIE_NAME}=")) {
                if let Some(cid) = self.verified_cookie_client_id(val) {
                    return Some(cid.to_string());
                }
            }
        }
        None
    }

    /// Revoke the client session carried in the request's `wisp_session` cookie (used by `/api/auth/logout`).
    pub fn revoke_cookie_client(&self, headers: &HeaderMap) -> bool {
        if let Some(cid) = self.extract_cookie_client_id(headers) {
            return self.revoke_paired_client(&cid);
        }
        false
    }

    fn verified_cookie_client_id<'a>(&self, val: &'a str) -> Option<&'a str> {
        let parts: Vec<&str> = val.split('.').collect();
        let ["v2", client_id, exp_str, sig_b64] = parts.as_slice() else {
            return None;
        };
        let exp = exp_str.parse::<i64>().ok()?;
        if now_ms() > exp {
            return None;
        }
        // Verify HMAC before touching the paired_clients mutex.
        let expected = blake3::keyed_hash(
            &self.mac_key,
            format!("v2.{client_id}.{exp_str}").as_bytes(),
        );
        let expected_b64 = URL_SAFE_NO_PAD.encode(expected.as_bytes());
        if !constant_time_eq(sig_b64.as_bytes(), expected_b64.as_bytes()) {
            return None;
        }
        let is_active = self
            .paired_clients
            .lock()
            .map(|m| m.contains_key(*client_id))
            .unwrap_or(false);
        if is_active { Some(*client_id) } else { None }
    }

    fn verify_cookie_value(&self, val: &str) -> bool {
        self.verified_cookie_client_id(val).is_some()
    }

    pub fn status(&self, authenticated: bool) -> RemoteAuthStatus {
        self.status_with_origins(authenticated, Vec::new())
    }

    pub fn status_with_origins(
        &self,
        authenticated: bool,
        detected_origins: Vec<ReachableOrigin>,
    ) -> RemoteAuthStatus {
        let lan_active = self.is_lan_listener_active();
        RemoteAuthStatus {
            remote_access_enabled: self.is_non_loopback_bind()
                || self.public_url.is_some()
                || lan_active,
            require_auth_always: self.require_auth_always,
            authenticated,
            bind_addr: self.bind_addr.to_string(),
            public_url: self.public_url.clone(),
            lan_listener_active: lan_active,
            detected_origins,
            paired_clients: self.list_paired_clients(),
        }
    }

    /// Mint a 10-minute one-time mobile pairing link + scannable QR SVG.
    pub fn mint_mobile_pair_link(&self, fallback_origin: &str) -> MobilePairLink {
        let raw = format!("{}:{}", ulid::Ulid::new(), now_ms());
        let h = blake3::keyed_hash(&self.mac_key, raw.as_bytes());
        let code = URL_SAFE_NO_PAD.encode(&h.as_bytes()[..18]);
        let expires_at_ms = now_ms() + PAIR_TTL_MS;

        if let Ok(mut map) = self.mobile_codes.lock() {
            let now = now_ms();
            map.retain(|_, exp| *exp > now);
            map.insert(code.clone(), expires_at_ms);
        }

        let base = self
            .public_url
            .as_deref()
            .unwrap_or(fallback_origin)
            .trim_end_matches('/');
        let pair_url = format!("{base}/pair-client?code={code}");
        let qr_svg = render_qr_svg(&pair_url);
        let preview = if self.bearer_token.len() > 16 {
            format!(
                "{}…{}",
                &self.bearer_token[..12],
                &self.bearer_token[self.bearer_token.len() - 4..]
            )
        } else {
            self.bearer_token.clone()
        };

        MobilePairLink {
            pair_url,
            bearer_token_preview: preview,
            expires_at_ms,
            qr_svg,
        }
    }

    /// Consume a one-time mobile pairing code, returning true if valid & unexpired.
    pub fn consume_mobile_code(&self, code: &str) -> bool {
        let Ok(mut map) = self.mobile_codes.lock() else {
            return false;
        };
        let now = now_ms();
        map.retain(|_, exp| *exp > now);
        map.remove(code).map(|exp| exp > now).unwrap_or(false)
    }
}

fn summarize_user_agent(ua: &str) -> String {
    let lower = ua.to_ascii_lowercase();
    let device = if lower.contains("iphone") {
        "iPhone"
    } else if lower.contains("ipad") {
        "iPad"
    } else if lower.contains("android") {
        "Android"
    } else if lower.contains("macintosh") || lower.contains("mac os") {
        "Mac"
    } else if lower.contains("windows") {
        "Windows"
    } else if lower.contains("linux") {
        "Linux"
    } else {
        "Browser"
    };
    let browser = if lower.contains("crios") || (lower.contains("chrome") && !lower.contains("edg"))
    {
        "Chrome"
    } else if lower.contains("firefox") || lower.contains("fxios") {
        "Firefox"
    } else if lower.contains("edg") {
        "Edge"
    } else if lower.contains("safari") {
        "Safari"
    } else {
        "Client"
    };
    format!("{device} · {browser}")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ── Pure-Rust ISO-18004 QR Code SVG Encoder (Versions 1..=14, Byte Mode, ECC-L) ─

/// QR modules in byte mode (ECC L), including the four-module quiet zone.
/// A truncated invite cannot be redeemed. Leave oversized links as text.
pub fn pairing_modules(data: &str) -> Option<Vec<Vec<bool>>> {
    let bytes = data.as_bytes();
    // (version, size, total_cw, ec_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw, alignment_centers)
    #[allow(clippy::type_complexity)]
    const SPECS: &[(usize, usize, usize, usize, usize, usize, usize, usize, &[usize])] = &[
        (1, 21, 26, 7, 1, 19, 0, 0, &[]),
        (2, 25, 44, 10, 1, 34, 0, 0, &[6, 18]),
        (3, 29, 70, 15, 1, 55, 0, 0, &[6, 22]),
        (4, 33, 100, 20, 1, 80, 0, 0, &[6, 26]),
        (5, 37, 134, 26, 1, 108, 0, 0, &[6, 30]),
        (6, 41, 172, 18, 2, 68, 0, 0, &[6, 34]),
        (7, 45, 196, 20, 2, 78, 0, 0, &[6, 22, 38]),
        (8, 49, 242, 24, 2, 97, 0, 0, &[6, 24, 42]),
        (9, 53, 292, 30, 2, 116, 0, 0, &[6, 26, 46]),
        (10, 57, 346, 18, 2, 68, 2, 69, &[6, 28, 50]),
        (11, 61, 404, 20, 4, 81, 0, 0, &[6, 30, 54]),
        (12, 65, 466, 24, 2, 92, 2, 93, &[6, 32, 58]),
        (13, 69, 532, 26, 4, 107, 0, 0, &[6, 34, 62]),
        (14, 73, 581, 30, 3, 115, 1, 116, &[6, 26, 46, 66]),
    ];

    let spec = SPECS
        .iter()
        .find(|&&(ver, _, _, _, g1_b, g1_d, g2_b, g2_d, _)| {
            let data_cap = g1_b * g1_d + g2_b * g2_d;
            // 4-bit mode + (8-bit for V1..=9 or 16-bit for V10+) length + bytes + 4-bit terminator
            let overhead_bytes = if ver <= 9 { 2 } else { 3 };
            bytes.len() + overhead_bytes <= data_cap
        })
        .copied()?;

    let (version, size, total_cw, ec_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw, align) =
        spec;
    let data_cap = g1_blocks * g1_data_cw + g2_blocks * g2_data_cw;
    let len_bits = if version <= 9 { 8 } else { 16 };

    // 1. Encode Byte-mode bitstream
    let mut bits: Vec<bool> = Vec::with_capacity(data_cap * 8);
    let push_bits = |bits: &mut Vec<bool>, val: u32, count: usize| {
        for i in (0..count).rev() {
            bits.push(((val >> i) & 1) != 0);
        }
    };
    push_bits(&mut bits, 0b0100, 4); // Byte mode
    push_bits(&mut bits, bytes.len() as u32, len_bits);
    for &b in bytes {
        push_bits(&mut bits, b as u32, 8);
    }
    // Terminator (up to 4 zero bits)
    let term = (data_cap * 8).saturating_sub(bits.len()).min(4);
    push_bits(&mut bits, 0, term);
    while bits.len() % 8 != 0 {
        bits.push(false);
    }
    let mut data_cw: Vec<u8> = bits
        .chunks(8)
        .map(|ch| ch.iter().fold(0u8, |acc, &bit| (acc << 1) | u8::from(bit)))
        .collect();
    let pad_bytes = [0xECu8, 0x11u8];
    let mut pad_idx = 0;
    while data_cw.len() < data_cap {
        data_cw.push(pad_bytes[pad_idx % 2]);
        pad_idx += 1;
    }

    // 2. Split into Group 1 + Group 2 blocks + Reed-Solomon ECC + interleave
    let mut data_blocks = Vec::with_capacity(g1_blocks + g2_blocks);
    let mut ec_blocks = Vec::with_capacity(g1_blocks + g2_blocks);
    let poly = rs_generator(ec_per_block);
    let mut offset = 0usize;
    for _ in 0..g1_blocks {
        let slice = &data_cw[offset..offset + g1_data_cw];
        offset += g1_data_cw;
        data_blocks.push(slice.to_vec());
        ec_blocks.push(rs_remainder(slice, &poly));
    }
    for _ in 0..g2_blocks {
        let slice = &data_cw[offset..offset + g2_data_cw];
        offset += g2_data_cw;
        data_blocks.push(slice.to_vec());
        ec_blocks.push(rs_remainder(slice, &poly));
    }
    let max_data_len = g1_data_cw.max(g2_data_cw);
    let mut final_cw = Vec::with_capacity(total_cw);
    for i in 0..max_data_len {
        for blk in &data_blocks {
            if i < blk.len() {
                final_cw.push(blk[i]);
            }
        }
    }
    for i in 0..ec_per_block {
        for blk in &ec_blocks {
            final_cw.push(blk[i]);
        }
    }

    // 3. Place function patterns on matrix
    let mut modules = vec![vec![false; size]; size];
    let mut is_func = vec![vec![false; size]; size];
    let set_fn = |m: &mut [Vec<bool>], f: &mut [Vec<bool>], r: usize, c: usize, val: bool| {
        m[r][c] = val;
        f[r][c] = true;
    };

    // Finder patterns + separators (top-left, top-right, bottom-left)
    for &(fr, fc) in &[(0usize, 0usize), (0, size - 7), (size - 7, 0)] {
        for dr in -1isize..=7 {
            for dc in -1isize..=7 {
                let r = fr as isize + dr;
                let c = fc as isize + dc;
                if r < 0 || c < 0 || r >= size as isize || c >= size as isize {
                    continue;
                }
                let dist = (dr - 3).abs().max((dc - 3).abs());
                let dark = dist != 2 && dist != 4;
                set_fn(&mut modules, &mut is_func, r as usize, c as usize, dark);
            }
        }
    }

    // Alignment patterns
    for &ar in align {
        for &ac in align {
            let near_finder = (ar == 6 && ac == 6)
                || (ar == 6 && ac == size - 7)
                || (ar == size - 7 && ac == 6);
            if near_finder {
                continue;
            }
            for dr in -2isize..=2 {
                for dc in -2isize..=2 {
                    let dist = dr.abs().max(dc.abs());
                    let dark = dist != 1;
                    set_fn(
                        &mut modules,
                        &mut is_func,
                        (ar as isize + dr) as usize,
                        (ac as isize + dc) as usize,
                        dark,
                    );
                }
            }
        }
    }

    // Timing patterns
    for i in 8..size - 8 {
        let dark = i % 2 == 0;
        set_fn(&mut modules, &mut is_func, 6, i, dark);
        set_fn(&mut modules, &mut is_func, i, 6, dark);
    }

    // Reserve format info strips + dark module
    for i in 0..9 {
        if i != 6 {
            set_fn(&mut modules, &mut is_func, 8, i, false);
            set_fn(&mut modules, &mut is_func, i, 8, false);
        }
    }
    for i in 0..8 {
        set_fn(&mut modules, &mut is_func, 8, size - 1 - i, false);
        set_fn(&mut modules, &mut is_func, size - 1 - i, 8, false);
    }
    set_fn(&mut modules, &mut is_func, size - 8, 8, true);

    // Version info for version >= 7
    if version >= 7 {
        let v_bits = qr_version_bits(version);
        for i in 0..18 {
            let dark = ((v_bits >> i) & 1) != 0;
            let r = i / 3;
            let c = size - 11 + (i % 3);
            set_fn(&mut modules, &mut is_func, r, c, dark);
            set_fn(&mut modules, &mut is_func, c, r, dark);
        }
    }

    // 4. Zig-zag place codewords + apply mask 0 ((r + c) % 2 == 0)
    let mut bit_idx = 0usize;
    let total_bits = final_cw.len() * 8;
    let mut col = size as isize - 1;
    let mut upward = true;
    while col > 0 {
        if col == 6 {
            col -= 1;
        }
        for step in 0..size {
            let r = if upward { size - 1 - step } else { step };
            for dx in 0..2 {
                let c = (col - dx) as usize;
                if !is_func[r][c] {
                    let bit = if bit_idx < total_bits {
                        ((final_cw[bit_idx / 8] >> (7 - (bit_idx % 8))) & 1) != 0
                    } else {
                        false
                    };
                    bit_idx += 1;
                    let mask = (r + c) % 2 == 0;
                    modules[r][c] = bit ^ mask;
                }
            }
        }
        col -= 2;
        upward = !upward;
    }

    // 5. Write format info for ECC-L (01) + Mask 0 (000) -> 0b01000 -> BCH+mask = 0x77C4
    let fmt: u32 = 0x77C4;
    let fmt_coords_a: [(usize, usize); 15] = [
        (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
        (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8),
    ];
    let fmt_coords_b: [(usize, usize); 15] = [
        (size - 1, 8), (size - 2, 8), (size - 3, 8), (size - 4, 8),
        (size - 5, 8), (size - 6, 8), (size - 7, 8), (8, size - 8),
        (8, size - 7), (8, size - 6), (8, size - 5), (8, size - 4),
        (8, size - 3), (8, size - 2), (8, size - 1),
    ];
    for i in 0..15 {
        let dark = ((fmt >> (14 - i)) & 1) != 0;
        let (ra, ca) = fmt_coords_a[i];
        let (rb, cb) = fmt_coords_b[i];
        modules[ra][ca] = dark;
        modules[rb][cb] = dark;
    }

    let quiet = 4;
    let mut padded = vec![vec![false; size + 2 * quiet]; size + 2 * quiet];
    for (i, row) in modules.iter().enumerate() {
        padded[i + quiet][quiet..quiet + size].copy_from_slice(row);
    }
    Some(padded)
}

/// Empty when the address needs a larger code than this encoder supports.
pub fn render_qr_svg(data: &str) -> String {
    let Some(modules) = pairing_modules(data) else {
        return String::new();
    };
    let vb = modules.len();
    let mut path = String::with_capacity(vb * vb * 4);
    for (r, row) in modules.iter().enumerate() {
        for (c, &dark) in row.iter().enumerate() {
            if dark {
                path.push_str(&format!("M{c},{r}h1v1h-1z"));
            }
        }
    }
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {vb} {vb}\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"Mobile pairing QR code\"><rect width=\"100%\" height=\"100%\" fill=\"#ffffff\"/><path d=\"{path}\" fill=\"#111318\"/></svg>"
    )
}

fn gf_mul(mut x: u8, mut y: u8) -> u8 {
    let mut z = 0u8;
    for _ in 0..8 {
        if (y & 1) != 0 {
            z ^= x;
        }
        let hi = (x & 0x80) != 0;
        x <<= 1;
        if hi {
            x ^= 0x1D;
        }
        y >>= 1;
    }
    z
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut poly = vec![1u8];
    let mut root = 1u8;
    for _ in 0..degree {
        let mut next = vec![0u8; poly.len() + 1];
        for (i, &coef) in poly.iter().enumerate() {
            next[i] ^= coef;
            next[i + 1] ^= gf_mul(coef, root);
        }
        poly = next;
        root = gf_mul(root, 2);
    }
    poly
}

fn rs_remainder(data: &[u8], poly: &[u8]) -> Vec<u8> {
    let deg = poly.len() - 1;
    let mut rem = vec![0u8; deg];
    for &b in data {
        let factor = b ^ rem[0];
        rem.rotate_left(1);
        rem[deg - 1] = 0;
        for i in 0..deg {
            rem[i] ^= gf_mul(poly[i + 1], factor);
        }
    }
    rem
}

fn qr_version_bits(version: usize) -> u32 {
    let mut rem = version as u32;
    for _ in 0..12 {
        rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
    }
    ((version as u32) << 12) | rem
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, SocketAddrV4};

    #[test]
    fn remote_auth_enforces_non_loopback_and_accepts_qr_pairing_cookie() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("wisp_auth_{}", ulid::Ulid::new()));
        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 7420));
        let auth = RemoteAuth::load_or_create(&dir, addr, None, Some("https://wisp.tailnet.ts.net".into()), false)?;

        let loopback: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let remote: IpAddr = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 5));
        let empty = HeaderMap::new();

        // Loopback allowed without token; remote rejected
        assert!(auth.is_authorized(loopback, &empty));
        assert!(!auth.is_authorized(remote, &empty));

        // Reverse-proxied loopback with X-Forwarded-For treated as remote & rejected
        let mut proxied = HeaderMap::new();
        proxied.insert("x-forwarded-for", "203.0.113.42".parse().unwrap());
        assert!(!auth.is_authorized(loopback, &proxied));

        // Bearer token authorizes remote
        let mut bearer = HeaderMap::new();
        bearer.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {}", auth.bearer_token()).parse().unwrap(),
        );
        assert!(auth.is_authorized(remote, &bearer));

        // Mobile pairing link mints valid scannable SVG QR + one-time code
        let link = auth.mint_mobile_pair_link("http://127.0.0.1:7420");
        assert!(link.pair_url.starts_with("https://wisp.tailnet.ts.net/pair-client?code="));
        assert!(link.qr_svg.starts_with("<svg ") && link.qr_svg.contains("<path d="));
        let code = link.pair_url.split("code=").nth(1).unwrap();
        assert!(auth.consume_mobile_code(code));
        assert!(!auth.consume_mobile_code(code), "pairing code must be single-use");

        // Signed v2 per-client session cookie authorizes remote and can be individually revoked
        let client = auth.register_paired_client(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
            remote,
        );
        assert_eq!(client.label, "iPhone · Safari");
        assert_eq!(auth.list_paired_clients().len(), 1);

        let set_v2 = auth.issue_client_cookie_header(&client.client_id, false);
        let v2_pair = set_v2.split(';').next().unwrap();
        let mut v2_hdrs = HeaderMap::new();
        v2_hdrs.insert(axum::http::header::COOKIE, v2_pair.parse().unwrap());
        assert!(auth.is_authorized(remote, &v2_hdrs));

        assert!(auth.revoke_cookie_client(&v2_hdrs));
        assert!(
            !auth.is_authorized(remote, &v2_hdrs),
            "revoked client cookie must be immediately rejected"
        );
        assert!(auth.list_paired_clients().is_empty());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn pairing_codes_never_silently_shorten_an_address() {
        let grid = pairing_modules(&"x".repeat(458)).unwrap();
        assert_eq!(grid.len(), 81);
        for (r, row) in grid.iter().enumerate() {
            for (c, &dark) in row.iter().enumerate() {
                if !(4..77).contains(&r) || !(4..77).contains(&c) {
                    assert!(!dark);
                }
            }
        }
        assert!(render_qr_svg(&"x".repeat(459)).is_empty());
        assert!(pairing_modules(&"é".repeat(230)).is_none());
    }

    #[test]
    fn qr_svg_handles_v10_plus_browser_iroh_join_urls() {
        let long_url = format!(
            "https://app.wisp.binal.pub/#join=wisp2_{}",
            "A".repeat(230)
        );
        let svg = render_qr_svg(&long_url);
        assert!(svg.starts_with("<svg "), "expected SVG output");
        assert!(svg.contains("<path d=\"M"), "expected dark QR modules");
        // V10 has 57 modules (+8 quiet = 65); V11 has 61 (+8 = 69)
        assert!(
            svg.contains("viewBox=\"0 0 65 65\"") || svg.contains("viewBox=\"0 0 69 69\""),
            "expected V10/V11 viewBox for 269-byte URL, got: {}",
            &svg[..svg.len().min(140)]
        );
    }
}

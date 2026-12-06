use super::{MaybePeerIp, api_err, request_peer_ip};
use crate::Supervisor;
use axum::Json;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Redirect, Response};
use serde::Deserialize;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;

fn infer_request_origin(headers: &HeaderMap, fallback_bind: &str) -> String {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("http");
    if let Some(host) = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
    {
        return format!("{proto}://{host}");
    }
    format!("http://{fallback_bind}")
}

pub(super) async fn auth_status(State(sup): State<Arc<Supervisor>>, req: Request) -> Response {
    let authed = if let Some(auth) = sup.remote_auth().await {
        request_peer_ip(&req)
            .map(|ip| auth.is_authorized(ip, req.headers()))
            .unwrap_or(false)
    } else {
        true
    };
    Json(sup.remote_auth_status(authed).await).into_response()
}

pub(super) async fn enable_remote_access(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.enable_remote_http_listeners().await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn disable_remote_access(State(sup): State<Arc<Supervisor>>) -> Response {
    match sup.disable_remote_http_listeners().await {
        Ok(status) => Json(status).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e),
    }
}

pub(super) async fn revoke_paired_client(
    State(sup): State<Arc<Supervisor>>,
    Path(client_id): Path<String>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return api_err(StatusCode::BAD_REQUEST, "remote auth not initialized");
    };
    if auth.revoke_paired_client(&client_id) {
        Json(sup.remote_auth_status(true).await).into_response()
    } else {
        api_err(
            StatusCode::NOT_FOUND,
            format!("paired client '{client_id}' not found"),
        )
    }
}

#[derive(Deserialize)]
pub(super) struct LoginRequest {
    token: String,
}

pub(super) async fn auth_login(
    State(sup): State<Arc<Supervisor>>,
    MaybePeerIp(peer_ip): MaybePeerIp,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return StatusCode::OK.into_response();
    };
    if !auth.verify_bearer(&req.token) {
        return api_err(StatusCode::UNAUTHORIZED, "invalid access token");
    }
    let is_https = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|p| p.eq_ignore_ascii_case("https"))
        .unwrap_or(false);
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ip = peer_ip.unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let client = auth.register_paired_client(ua, ip);
    let cookie = auth.issue_client_cookie_header(&client.client_id, is_https);
    sup.emit_client_paired(client);
    let mut resp = Json(sup.remote_auth_status(true).await).into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    resp
}

pub(super) async fn auth_logout(
    State(sup): State<Arc<Supervisor>>,
    headers: HeaderMap,
) -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if let Some(auth) = sup.remote_auth().await {
        // Server-side revoke the paired client bound to this cookie before clearing it.
        let _ = auth.revoke_cookie_client(&headers);
        if let Ok(hv) = HeaderValue::from_str(&auth.clear_cookie_header()) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
    }
    resp
}

#[derive(Deserialize, Default)]
pub(super) struct MobileLinkRequest {
    #[serde(default)]
    origin: Option<String>,
}

pub(super) async fn create_mobile_pair_link(
    State(sup): State<Arc<Supervisor>>,
    headers: HeaderMap,
    body: Option<Json<MobileLinkRequest>>,
) -> Response {
    let Some(auth) = sup.remote_auth().await else {
        return api_err(StatusCode::BAD_REQUEST, "remote auth not initialized");
    };
    let custom_origin = body
        .and_then(|Json(r)| r.origin)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let chosen_origin = if let Some(custom) = custom_origin {
        custom
    } else if let Some(ref pub_url) = auth.public_url {
        pub_url.clone()
    } else if auth.is_non_loopback_bind() || auth.is_lan_listener_active() {
        let detected = sup.detect_reachable_origins().await;
        if let Some(best) = detected
            .iter()
            .find(|o| o.recommended)
            .or_else(|| detected.first())
        {
            best.url.clone()
        } else {
            infer_request_origin(&headers, &auth.bind_addr.to_string())
        }
    } else {
        let detected = sup.detect_reachable_origins().await;
        if let Some(https_proxy) = detected
            .iter()
            .find(|o| o.kind == "tailscale" && o.url.starts_with("https://"))
        {
            https_proxy.url.clone()
        } else {
            infer_request_origin(&headers, &auth.bind_addr.to_string())
        }
    };
    Json(auth.mint_mobile_pair_link(&chosen_origin)).into_response()
}

pub(super) async fn pair_client_redirect(
    State(sup): State<Arc<Supervisor>>,
    req: Request,
) -> Response {
    let query_str = req.uri().query().unwrap_or("");
    let code = query_str
        .split('&')
        .find_map(|kv| kv.strip_prefix("code="))
        .unwrap_or("")
        .to_string();
    let Some(auth) = sup.remote_auth().await else {
        return Redirect::temporary("/").into_response();
    };
    if code.is_empty() || !auth.consume_mobile_code(&code) {
        return (
            StatusCode::UNAUTHORIZED,
            Html(
                "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><style>body{font-family:system-ui,-apple-system,sans-serif;padding:32px;background:#f5f6f8;color:#111318}@media(prefers-color-scheme:dark){body{background:#121418;color:#eceef2}a{color:#60a5fa}}a{color:#2563eb}</style></head><body><h3>Pairing link expired or already used</h3><p>Generate a fresh QR code from Connect on your desktop.</p><p><a href='/'>Go to sign in</a></p></body></html>",
            ),
        )
            .into_response();
    }
    let headers = req.headers();
    let peer_ip = request_peer_ip(&req).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let is_https = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|p| p.eq_ignore_ascii_case("https"))
        .unwrap_or(false);
    let client = auth.register_paired_client(ua, peer_ip);
    let cookie = auth.issue_client_cookie_header(&client.client_id, is_https);
    sup.emit_client_paired(client);
    let mut resp = Redirect::temporary("/").into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    resp
}

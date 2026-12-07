mod api;
mod auth;
mod preview;
mod ws;

use crate::Supervisor;
use axum::extract::{ConnectInfo, FromRequestParts, Path, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{any, delete, get, patch, post};
use axum::{Json, Router};
use serde::Serialize;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

const INDEX_HTML: &str = include_str!("../../../../web/index.html");
const STYLES_CSS: &str = include_str!("../../../../web/styles.css");
const APP_JS: &str = include_str!("../../../../web/app.js");
const JS_STATE: &str = include_str!("../../../../web/js/state.js");
const JS_MARKDOWN: &str = include_str!("../../../../web/js/markdown.js");
const JS_TERMINAL: &str = include_str!("../../../../web/js/terminal.js");
const JS_TIMELINE: &str = include_str!("../../../../web/js/timeline.js");
const JS_APPROVALS: &str = include_str!("../../../../web/js/approvals.js");
const JS_WORKBENCH: &str = include_str!("../../../../web/js/workbench.js");
const JS_CONNECT: &str = include_str!("../../../../web/js/connect.js");
const JS_COMPOSER: &str = include_str!("../../../../web/js/composer.js");
const JS_SESSIONS: &str = include_str!("../../../../web/js/sessions.js");
const JS_PALETTE: &str = include_str!("../../../../web/js/palette.js");
const JS_WS: &str = include_str!("../../../../web/js/ws.js");
const MANIFEST_JSON: &str = include_str!("../../../../web/manifest.webmanifest");
const SW_JS: &str = include_str!("../../../../web/sw.js");
const ICON_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111318"/><circle cx="22" cy="32" r="7" fill="#eceef2"/><circle cx="42" cy="22" r="5" fill="#60a5fa"/><circle cx="42" cy="42" r="5" fill="#34d399"/><path d="M28 29l9-5M28 35l9 5" stroke="#6c7385" stroke-width="2.5" stroke-linecap="round"/></svg>"##;

pub fn build_router(supervisor: Arc<Supervisor>) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_css))
        .route("/app.js", get(serve_js))
        .route("/js/{file}", get(serve_js_module))
        .route("/manifest.webmanifest", get(serve_manifest))
        .route("/sw.js", get(serve_sw))
        .route("/icon.svg", get(serve_icon))
        .route("/pair-client", get(auth::pair_client_redirect))
        .route("/api/auth/status", get(auth::auth_status))
        .route("/api/auth/login", post(auth::auth_login))
        .route("/api/auth/logout", post(auth::auth_logout))
        .route("/api/auth/mobile-link", post(auth::create_mobile_pair_link))
        .route("/api/auth/enable-remote", post(auth::enable_remote_access))
        .route(
            "/api/auth/disable-remote",
            post(auth::disable_remote_access),
        )
        .route(
            "/api/auth/clients/{client_id}/revoke",
            post(auth::revoke_paired_client),
        )
        .route("/api/info", get(api::get_info))
        .route("/api/drivers/refresh", post(api::refresh_drivers))
        .route(
            "/api/drivers/updates",
            get(api::get_driver_updates).post(api::check_driver_updates),
        )
        .route("/api/peers", get(api::list_peers))
        .route("/api/pair", post(api::create_pair_ticket))
        .route("/api/join", post(api::join_pair_ticket))
        .route("/api/lan/peers", get(api::list_lan_peers))
        .route("/api/lan/pair", post(api::propose_lan_pair))
        .route("/api/lan/pair/{id}/approve", post(api::approve_lan_pair))
        .route("/api/lan/pair/{id}/decline", post(api::decline_lan_pair))
        .route("/api/sessions", get(api::list_sessions).post(api::create_session))
        .route(
            "/api/sessions/{id}",
            patch(api::rename_session).delete(api::delete_session),
        )
        .route("/api/sessions/{id}/config", patch(api::update_session_config))
        .route("/api/sessions/{id}/events", get(api::list_events))
        .route("/api/sessions/{id}/prompt", post(api::send_prompt))
        .route("/api/sessions/{id}/interrupt", post(api::interrupt_session))
        .route("/api/sessions/{id}/hibernate", post(api::hibernate_session))
        .route("/api/sessions/{id}/fork", post(api::fork_session))
        .route("/api/sessions/{id}/move", post(api::move_session))
        .route("/api/sessions/{id}/diff", get(api::session_workspace_diff))
        .route("/api/sessions/{id}/files", get(api::session_workspace_files))
        .route(
            "/api/sessions/{id}/commit",
            post(api::session_workspace_commit),
        )
        .route("/api/sessions/{id}/push", post(api::session_workspace_push))
        .route("/api/sessions/{id}/pr", post(api::session_workspace_pr))
        .route(
            "/api/sessions/{id}/revert",
            post(api::session_workspace_revert),
        )
        .route(
            "/api/sessions/{id}/pull-back",
            post(api::session_workspace_pull),
        )
        .route("/api/drain", post(api::drain_local_sessions))
        .route("/api/sessions/{id}/artifacts", post(api::publish_artifact))
        .route("/api/sessions/{id}/approvals", get(api::list_approvals))
        .route(
            "/api/sessions/{id}/approvals/{approval_id}",
            post(api::resolve_approval),
        )
        .route("/api/envelopes", post(api::send_envelope))
        .route("/api/blobs/{hash}", get(api::get_blob))
        .route("/api/tunnels", get(api::list_tunnels).post(api::open_tunnel))
        .route("/api/tunnels/{id}", delete(api::close_tunnel))
        .route("/preview/{node}/{port}", any(preview::proxy_preview_root))
        .route("/preview/{node}/{port}/", any(preview::proxy_preview_root))
        .route(
            "/preview/{node}/{port}/{*rest}",
            any(preview::proxy_preview_subpath),
        )
        .route("/api/mcp/call", post(api::call_mcp_tool))
        .route("/ws", get(ws::ws_handler))
        .route("/ws/terminal/{id}", get(ws::ws_terminal_handler))
        .route("/ws/setup-shell", get(ws::ws_setup_shell_handler))
        .layer(middleware::from_fn_with_state(
            supervisor.clone(),
            remote_auth_middleware,
        ))
        .with_state(supervisor)
}

pub(super) struct MaybePeerIp(pub Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for MaybePeerIp {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|ci| ci.0.ip()),
        ))
    }
}

pub(super) fn request_peer_ip(req: &Request) -> Option<IpAddr> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip())
}

fn origin_authority(origin: &str) -> Option<String> {
    let trimmed = origin.trim();
    let (default_port, rest) = if let Some(r) = trimmed.strip_prefix("http://") {
        (80u16, r)
    } else if let Some(r) = trimmed.strip_prefix("https://") {
        (443u16, r)
    } else {
        return None;
    };
    let authority = rest.split('/').next()?.trim();
    if authority.is_empty() {
        return None;
    }
    Some(normalize_authority(authority, default_port))
}

fn normalize_authority(raw: &str, default_port: u16) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let suffix = format!(":{default_port}");
    if let Some(stripped) = lower.strip_suffix(&suffix) {
        // Avoid stripping inside a bare IPv6 literal without brackets
        if !stripped.contains(':') || stripped.starts_with('[') {
            return stripped.to_string();
        }
    }
    lower
}

fn is_cross_origin_blocked(
    headers: &HeaderMap,
    method: &Method,
    path: &str,
    public_url: Option<&str>,
) -> Option<(StatusCode, &'static str)> {
    let is_ws_upgrade = headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    let is_mutating = matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );

    if !is_ws_upgrade && !is_mutating {
        return None;
    }

    // Block cross-site browser requests explicitly marked by Fetch Metadata headers.
    if let Some(sfs) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
    {
        if sfs.eq_ignore_ascii_case("cross-site") {
            return Some((StatusCode::FORBIDDEN, "cross-site request blocked"));
        }
    }

    // Validate Origin header whenever present (defends localhost & remote against CSWSH and CSRF).
    if let Some(origin_raw) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let Some(origin_auth) = origin_authority(origin_raw) else {
            return Some((StatusCode::FORBIDDEN, "invalid origin header"));
        };
        let host_auth = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(|h| {
                let default_port = if origin_raw.trim().starts_with("https://") {
                    443
                } else {
                    80
                };
                normalize_authority(h, default_port)
            });
        let public_auth = public_url.and_then(origin_authority);

        let matches_host = host_auth.as_deref() == Some(origin_auth.as_str());
        let matches_public = public_auth.as_deref() == Some(origin_auth.as_str());
        if !matches_host && !matches_public {
            return Some((
                StatusCode::FORBIDDEN,
                "origin mismatch: cross-origin request blocked",
            ));
        }
    }

    // Reject HTML <form> simple content-types on mutating /api/* endpoints to block CSRF form posts.
    if is_mutating && path.starts_with("/api/") {
        if let Some(ct) = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        {
            let media = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            if matches!(
                media.as_str(),
                "application/x-www-form-urlencoded" | "multipart/form-data" | "text/plain"
            ) {
                return Some((
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "JSON content type required for API mutations",
                ));
            }
        }
    }

    None
}

async fn remote_auth_middleware(
    State(sup): State<Arc<Supervisor>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let remote_auth = sup.remote_auth().await;
    let public_url = remote_auth.as_ref().and_then(|a| a.public_url.as_deref());

    // CSWSH & CSRF Origin/Fetch-Metadata defense runs on ALL mutating & WebSocket requests,
    // including loopback requests where cookie/bearer auth is bypassed.
    if let Some((status, msg)) =
        is_cross_origin_blocked(req.headers(), req.method(), &path, public_url)
    {
        return api_err(status, msg);
    }

    // Static UI shell, PWA files, auth endpoints, and per-session MCP bridge handle their own auth
    let exempt = matches!(
        path.as_str(),
        "/" | "/styles.css"
            | "/app.js"
            | "/manifest.webmanifest"
            | "/sw.js"
            | "/icon.svg"
            | "/pair-client"
            | "/api/auth/status"
            | "/api/auth/login"
            | "/api/auth/logout"
            | "/api/mcp/call"
    ) || path.starts_with("/js/");

    if exempt {
        return next.run(req).await;
    }

    if let Some(auth) = remote_auth {
        // Fail closed when peer socket metadata is absent (never default to 127.0.0.1).
        let Some(peer_ip) = request_peer_ip(&req) else {
            return api_err(
                StatusCode::UNAUTHORIZED,
                "remote authentication required — peer address unavailable",
            );
        };
        if !auth.is_authorized(peer_ip, req.headers()) {
            return api_err(
                StatusCode::UNAUTHORIZED,
                "remote authentication required — sign in or scan a mobile pairing QR",
            );
        }
    }

    next.run(req).await
}

async fn serve_index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn serve_css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLES_CSS)
}

async fn serve_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        APP_JS,
    )
}

async fn serve_js_module(Path(file): Path<String>) -> Response {
    let body = match file.as_str() {
        "state.js" => JS_STATE,
        "markdown.js" => JS_MARKDOWN,
        "terminal.js" => JS_TERMINAL,
        "timeline.js" => JS_TIMELINE,
        "approvals.js" => JS_APPROVALS,
        "workbench.js" => JS_WORKBENCH,
        "connect.js" => JS_CONNECT,
        "composer.js" => JS_COMPOSER,
        "sessions.js" => JS_SESSIONS,
        "palette.js" => JS_PALETTE,
        "ws.js" => JS_WS,
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        body,
    )
        .into_response()
}

async fn serve_manifest() -> impl IntoResponse {
    (
        [(
            header::CONTENT_TYPE,
            "application/manifest+json; charset=utf-8",
        )],
        MANIFEST_JSON,
    )
}

async fn serve_sw() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        SW_JS,
    )
}

async fn serve_icon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], ICON_SVG)
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

pub(super) fn api_err(status: StatusCode, err: impl std::fmt::Display) -> Response {
    (
        status,
        Json(ErrorBody {
            error: err.to_string(),
        }),
    )
        .into_response()
}

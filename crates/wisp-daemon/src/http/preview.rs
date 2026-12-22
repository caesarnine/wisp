use super::api_err;
use crate::Supervisor;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Path, Request, State};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message as TungMsg;

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub(super) async fn proxy_preview_root(
    State(sup): State<Arc<Supervisor>>,
    Path((node, port)): Path<(String, u16)>,
    req: Request,
) -> Response {
    proxy_preview_impl(sup, node, port, String::new(), req).await
}

pub(super) async fn proxy_preview_subpath(
    State(sup): State<Arc<Supervisor>>,
    Path((node, port, rest)): Path<(String, u16, String)>,
    req: Request,
) -> Response {
    proxy_preview_impl(sup, node, port, rest, req).await
}

async fn proxy_preview_impl(
    sup: Arc<Supervisor>,
    node: String,
    port: u16,
    rest: String,
    req: Request,
) -> Response {
    let tunnel = match sup
        .open_port_tunnel(Some(&node), port, None, Some("web-preview".into()))
        .await
    {
        Ok(t) => t,
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, e),
    };

    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let trimmed_rest = rest.trim_start_matches('/').to_string();

    // Handle WebSocket upgrades (Vite HMR, Next.js Fast Refresh, live apps) directly over the tunnel.
    let is_ws_upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    if is_ws_upgrade {
        let (mut parts, _body) = req.into_parts();
        let protocols: Vec<String> = parts
            .headers
            .get(header::SEC_WEBSOCKET_PROTOCOL)
            .and_then(|v| v.to_str().ok())
            .map(|s| {
                s.split(',')
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        match WebSocketUpgrade::from_request_parts(&mut parts, &sup).await {
            Ok(ws_upgrade) => {
                let upstream_ws_url = format!(
                    "ws://127.0.0.1:{}/{trimmed_rest}{query}",
                    tunnel.local_port
                );
                let ws_upgrade = if !protocols.is_empty() {
                    ws_upgrade.protocols(protocols.clone())
                } else {
                    ws_upgrade
                };
                return ws_upgrade
                    .on_upgrade(move |client_ws| {
                        bridge_preview_websocket(client_ws, upstream_ws_url, protocols)
                    })
                    .into_response();
            }
            Err(rejection) => return rejection.into_response(),
        }
    }

    let upstream_url = format!(
        "http://127.0.0.1:{}/{trimmed_rest}{query}",
        tunnel.local_port
    );

    let method = req.method().clone();
    let req_headers = req.headers().clone();
    let body_bytes = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e),
    };

    let req_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e),
    };

    let mut builder = sup
        .proxy_http_client
        .request(req_method, &upstream_url)
        .timeout(Duration::from_secs(15));
    for (k, v) in &req_headers {
        let lower = k.as_str().to_ascii_lowercase();
        // Never leak wisp credentials/cookies or hop-by-hop headers to proxied dev servers.
        if matches!(
            lower.as_str(),
            "host"
                | "connection"
                | "content-length"
                | "transfer-encoding"
                | "accept-encoding"
                | "cookie"
                | "authorization"
                | "proxy-authorization"
        ) || lower.starts_with("x-wisp-")
        {
            continue;
        }
        if let Ok(val) = v.to_str() {
            builder = builder.header(k.as_str(), val);
        }
    }
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes.to_vec());
    }

    let upstream_resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            let safe_node = escape_html(&tunnel.node_name);
            let safe_err = escape_html(&e.to_string());
            return (
                StatusCode::BAD_GATEWAY,
                Html(format!(
                    "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><style>body{{font-family:system-ui,-apple-system,sans-serif;padding:28px;background:#f5f6f8;color:#111318;line-height:1.5}}code{{background:#e6e8ee;padding:2px 6px;border-radius:4px;font-family:ui-monospace,monospace}}details{{margin-top:16px;color:#5c6375;font-size:13px}}@media(prefers-color-scheme:dark){{body{{background:#121418;color:#eceef2}}code{{background:#1c2028}}details{{color:#8890a4}}}}</style></head><body><h3>Nothing responded on @{safe_node}:{port}</h3><p>Start a dev server on port <code>{port}</code> on <code>@{safe_node}</code>, then reload this preview.</p><details><summary>Error details</summary><pre>{safe_err}</pre></details></body></html>"
                )),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_headers = upstream_resp.headers().clone();
    let content_type = resp_headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut payload = match upstream_resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, e),
    };

    // Inject <base href> + rewrite root-absolute asset attributes (`src="/..."`, `href="/..."`)
    // so Vite/Next.js SPAs work inside `/preview/{node}/{port}/`.
    let prefix = format!("/preview/{}/{port}/", tunnel.node_id);
    if content_type.to_ascii_lowercase().contains("text/html") {
        if let Ok(html) = String::from_utf8(payload.clone()) {
            let rewritten = rewrite_preview_html(&html, &prefix);
            payload = rewritten.into_bytes();
        }
    }

    let mut response = Response::builder().status(status);
    for (k, v) in &resp_headers {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-length"
                | "transfer-encoding"
                | "connection"
                | "x-frame-options"
                | "set-cookie"
                | "clear-site-data"
                | "service-worker-allowed"
                | "content-security-policy"
        ) {
            continue;
        }
        if lower == "location" {
            if let Ok(loc) = v.to_str() {
                if loc.starts_with('/') && !loc.starts_with("//") {
                    let rewritten_loc = format!("{}{}", prefix.trim_end_matches('/'), loc);
                    if let Ok(hv) = HeaderValue::from_str(&rewritten_loc) {
                        response = response.header(header::LOCATION, hv);
                        continue;
                    }
                }
            }
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_str().as_bytes()),
            HeaderValue::from_bytes(v.as_bytes()),
        ) {
            response = response.header(hn, hv);
        }
    }

    // A proxied app must not inherit Wisp's origin, cookies or storage,
    // including when the preview URL is opened as its own document.
    response
        .header(
            header::CONTENT_SECURITY_POLICY,
            "sandbox allow-scripts allow-forms",
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(payload))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn rewrite_preview_html(html: &str, prefix_with_slash: &str) -> String {
    let prefix_no_slash = prefix_with_slash.trim_end_matches('/');
    let mut out = html.to_string();

    for attr in ["src=\"/", "href=\"/", "action=\"/", "src='/", "href='/", "action='/"] {
        let quote = &attr[attr.len() - 2..attr.len() - 1];
        let name = &attr[..attr.len() - 2];
        let mut rebuilt = String::with_capacity(out.len() + 64);
        let mut rest = out.as_str();
        while let Some(pos) = rest.find(attr) {
            rebuilt.push_str(&rest[..pos]);
            let after_slash = &rest[pos + attr.len()..];
            if after_slash.starts_with('/') || after_slash.starts_with("preview/") {
                rebuilt.push_str(attr);
            } else {
                rebuilt.push_str(name);
                rebuilt.push_str(quote);
                rebuilt.push_str(prefix_no_slash);
                rebuilt.push('/');
            }
            rest = after_slash;
        }
        rebuilt.push_str(rest);
        out = rebuilt;
    }

    let lower = out.to_ascii_lowercase();
    if !lower.contains("<base ") {
        let shim = format!(
            "<base href=\"{prefix_with_slash}\"><script>(function(){{const P={prefix_json};const origWS=window.WebSocket;if(origWS){{window.WebSocket=function(u,p){{try{{const url=new URL(u,location.href);if(url.origin===location.origin&&!url.pathname.startsWith(P)){{url.pathname=P.replace(/\\/$/,'')+url.pathname;u=url.toString();}}}}catch{{}}return p!==undefined?new origWS(u,p):new origWS(u);}};window.WebSocket.prototype=origWS.prototype;}}}})();</script>",
            prefix_json = serde_json::to_string(prefix_with_slash).unwrap_or_else(|_| "\"/\"".into())
        );
        if let Some(idx) = lower.find("<head>") {
            out = format!("{}{shim}{}", &out[..idx + 6], &out[idx + 6..]);
        } else {
            out = format!("{shim}{out}");
        }
    }
    out
}

async fn bridge_preview_websocket(
    client_ws: WebSocket,
    upstream_url: String,
    protocols: Vec<String>,
) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let Ok(mut req) = upstream_url.into_client_request() else {
        return;
    };
    if !protocols.is_empty() {
        if let Ok(hv) = HeaderValue::from_str(&protocols.join(", ")) {
            req.headers_mut().insert(header::SEC_WEBSOCKET_PROTOCOL, hv);
        }
    }
    let Ok((upstream_ws, _)) = tokio_tungstenite::connect_async(req).await else {
        return;
    };

    let (mut c_tx, mut c_rx) = client_ws.split();
    let (mut u_tx, mut u_rx) = upstream_ws.split();

    let client_to_upstream = async {
        while let Some(Ok(msg)) = c_rx.next().await {
            let mapped = match msg {
                Message::Text(t) => Some(TungMsg::Text(t.to_string().into())),
                Message::Binary(b) => Some(TungMsg::Binary(b.to_vec().into())),
                Message::Ping(p) => Some(TungMsg::Ping(p.to_vec().into())),
                Message::Pong(p) => Some(TungMsg::Pong(p.to_vec().into())),
                Message::Close(_) => {
                    let _ = u_tx.send(TungMsg::Close(None)).await;
                    break;
                }
            };
            if let Some(m) = mapped {
                if u_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    let upstream_to_client = async {
        while let Some(Ok(msg)) = u_rx.next().await {
            let mapped = match msg {
                TungMsg::Text(t) => Some(Message::Text(t.to_string().into())),
                TungMsg::Binary(b) => Some(Message::Binary(b.to_vec().into())),
                TungMsg::Ping(p) => Some(Message::Ping(p.to_vec().into())),
                TungMsg::Pong(p) => Some(Message::Pong(p.to_vec().into())),
                TungMsg::Close(_) => {
                    let _ = c_tx.send(Message::Close(None)).await;
                    break;
                }
                TungMsg::Frame(_) => None,
            };
            if let Some(m) = mapped {
                if c_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    tokio::select! {
        _ = client_to_upstream => {}
        _ = upstream_to_client => {}
    }
}

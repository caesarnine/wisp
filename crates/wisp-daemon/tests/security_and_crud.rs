mod common;

use anyhow::Result;
use axum::Router;
use axum::http::HeaderMap;
use axum::routing::get;
use common::{TempDirGuard, spawn_test_node};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, ORIGIN};
use wisp_proto::SessionSummary;

#[tokio::test]
async fn cswsh_csrf_preview_scrubbing_artifact_confinement_logout_and_session_crud() -> Result<()> {
    let tmp = TempDirGuard::new("security")?;
    let (base_url, sup) =
        spawn_test_node("sec-node", tmp.path(), Some("secret-tok-123".into()), false).await?;
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;

    // 1. Embedded ES modules served cleanly, path traversal returns 404
    let js_res = http.get(format!("{base_url}/js/state.js")).send().await?;
    assert_eq!(js_res.status(), reqwest::StatusCode::OK);
    assert!(
        js_res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("javascript")
    );
    let bad_js = http.get(format!("{base_url}/js/nonexistent.js")).send().await?;
    assert_eq!(bad_js.status(), reqwest::StatusCode::NOT_FOUND);

    // 2. CSWSH protection: mismatched Origin on /ws is rejected with 403 even from loopback!
    let ws_url = base_url.replacen("http://", "ws://", 1) + "/ws";
    let mut bad_ws_req = ws_url.as_str().into_client_request()?;
    bad_ws_req
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    let ws_err = tokio_tungstenite::connect_async(bad_ws_req).await;
    assert!(ws_err.is_err(), "cross-origin WS upgrade must be rejected");
    let err_str = ws_err.unwrap_err().to_string();
    assert!(
        err_str.contains("403"),
        "expected HTTP 403 for CSWSH attempt, got: {err_str}"
    );

    // Same-origin WS upgrade succeeds cleanly
    let mut good_ws_req = ws_url.as_str().into_client_request()?;
    good_ws_req
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_str(&base_url)?);
    let (good_ws, _) = tokio_tungstenite::connect_async(good_ws_req).await?;
    drop(good_ws);

    // 3. CSRF protection: cross-origin POST, Sec-Fetch-Site: cross-site, and form posts rejected
    let ws_dir = tmp.path().join("ws");
    std::fs::create_dir_all(&ws_dir)?;
    std::fs::write(ws_dir.join("inside.txt"), "ok")?;
    let outside_file = tmp.path().join("outside.txt");
    std::fs::write(&outside_file, "secret")?;

    let csrf_origin = http
        .post(format!("{base_url}/api/sessions"))
        .header("Origin", "https://evil.example")
        .json(&json!({"driver": "mock", "workspace": {"path": ws_dir.display().to_string()}}))
        .send()
        .await?;
    assert_eq!(csrf_origin.status(), reqwest::StatusCode::FORBIDDEN);

    let csrf_sfs = http
        .post(format!("{base_url}/api/sessions"))
        .header("Sec-Fetch-Site", "cross-site")
        .json(&json!({"driver": "mock", "workspace": {"path": ws_dir.display().to_string()}}))
        .send()
        .await?;
    assert_eq!(csrf_sfs.status(), reqwest::StatusCode::FORBIDDEN);

    let csrf_form = http
        .post(format!("{base_url}/api/sessions"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("driver=mock")
        .send()
        .await?;
    assert_eq!(
        csrf_form.status(),
        reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE
    );

    // 4. Session create, workspace artifact confinement, rename, and delete
    let created: SessionSummary = http
        .post(format!("{base_url}/api/sessions"))
        .json(&json!({
            "title": "Security Test",
            "driver": "mock",
            "workspace": {"path": ws_dir.display().to_string()}
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    // Artifact outside session workspace is forbidden
    let outside_res = http
        .post(format!(
            "{base_url}/api/sessions/{}/artifacts",
            created.session_id
        ))
        .json(&json!({"path": outside_file.display().to_string()}))
        .send()
        .await?;
    assert_eq!(outside_res.status(), reqwest::StatusCode::BAD_REQUEST);

    // Artifact inside session workspace succeeds
    let inside_res = http
        .post(format!(
            "{base_url}/api/sessions/{}/artifacts",
            created.session_id
        ))
        .json(&json!({"path": "inside.txt"}))
        .send()
        .await?;
    assert_eq!(inside_res.status(), reqwest::StatusCode::CREATED);

    // Rename & Delete session
    let renamed: SessionSummary = http
        .patch(format!("{base_url}/api/sessions/{}", created.session_id))
        .json(&json!({"title": "Renamed Over HTTP"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(renamed.title, "Renamed Over HTTP");

    let del_res = http
        .delete(format!("{base_url}/api/sessions/{}", created.session_id))
        .send()
        .await?;
    assert_eq!(del_res.status(), reqwest::StatusCode::NO_CONTENT);

    let sessions_after: Vec<SessionSummary> = http
        .get(format!("{base_url}/api/sessions"))
        .send()
        .await?
        .json()
        .await?;
    assert!(
        sessions_after
            .iter()
            .all(|s| s.session_id != created.session_id)
    );

    // 5. Preview proxy strips Cookie, Authorization, and X-Wisp-* headers
    let echo_app = Router::new().route(
        "/echo-headers",
        get(|headers: HeaderMap| async move {
            let has_cookie = headers.contains_key("cookie");
            let has_auth = headers.contains_key("authorization");
            let has_wisp = headers
                .keys()
                .any(|k| k.as_str().to_ascii_lowercase().starts_with("x-wisp-"));
            axum::Json(json!({
                "cookie": has_cookie,
                "authorization": has_auth,
                "x_wisp": has_wisp,
            }))
        }),
    );
    let echo_listener = TcpListener::bind("127.0.0.1:0").await?;
    let echo_port = echo_listener.local_addr()?.port();
    let echo_task = tokio::spawn(async move {
        let _ = axum::serve(echo_listener, echo_app).await;
    });

    let preview_resp: Value = http
        .get(format!(
            "{base_url}/preview/{}/{echo_port}/echo-headers",
            sup.node_id
        ))
        .header("Cookie", "wisp_session=v2.client.sig")
        .header("Authorization", "Bearer secret-tok-123")
        .header("X-Wisp-Mcp-Token", "mcp-secret")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(preview_resp["cookie"], json!(false));
    assert_eq!(preview_resp["authorization"], json!(false));
    assert_eq!(preview_resp["x_wisp"], json!(false));
    echo_task.abort();

    // 6. Auth status hides origins/clients when unauthenticated, and logout revokes v2 cookie server-side
    let (strict_url, strict_sup) =
        spawn_test_node("strict-node", tmp.path(), Some("strict-tok".into()), true).await?;

    let unauthed_status: Value = http
        .get(format!("{strict_url}/api/auth/status"))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(unauthed_status["authenticated"], json!(false));
    assert!(
        unauthed_status["detected_origins"]
            .as_array()
            .unwrap()
            .is_empty(),
        "unauthenticated status must not leak LAN/Tailscale origins"
    );
    assert!(
        unauthed_status["paired_clients"]
            .as_array()
            .unwrap()
            .is_empty(),
        "unauthenticated status must not leak paired clients"
    );

    let login_res = http
        .post(format!("{strict_url}/api/auth/login"))
        .json(&json!({"token": "strict-tok"}))
        .send()
        .await?;
    assert_eq!(login_res.status(), reqwest::StatusCode::OK);
    let set_cookie = login_res
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .expect("login must set session cookie")
        .to_string();
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();
    assert!(cookie_pair.contains("wisp_session=v2."));

    // Cookie grants access
    let ok_res = http
        .get(format!("{strict_url}/api/info"))
        .header("Cookie", &cookie_pair)
        .send()
        .await?;
    assert_eq!(ok_res.status(), reqwest::StatusCode::OK);

    // Logout revokes cookie server-side
    let logout_res = http
        .post(format!("{strict_url}/api/auth/logout"))
        .header("Cookie", &cookie_pair)
        .send()
        .await?;
    assert_eq!(logout_res.status(), reqwest::StatusCode::NO_CONTENT);

    // Replaying revoked cookie must return 401
    let revoked_res = http
        .get(format!("{strict_url}/api/info"))
        .header("Cookie", &cookie_pair)
        .send()
        .await?;
    assert_eq!(revoked_res.status(), reqwest::StatusCode::UNAUTHORIZED);

    sup.shutdown().await;
    strict_sup.shutdown().await;
    Ok(())
}

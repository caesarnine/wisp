//! Tab-specific working context for `wisp` when a daemon is already running.
//! Never accept a workspace path from a deep link or change the daemon's cwd.
use super::{MaybePeerIp, api_err};
use axum::{
    Extension, Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default, Clone)]
pub(super) struct Launches(Arc<Mutex<BTreeMap<String, (Instant, PathBuf)>>>);

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(super) enum Request {
    Offer { path: PathBuf },
    Lookup { id: String },
}

pub(super) async fn context(
    MaybePeerIp(ip): MaybePeerIp,
    Extension(launches): Extension<Launches>,
    Json(request): Json<Request>,
) -> Response {
    if !ip.is_some_and(|ip| ip.is_loopback()) {
        return api_err(
            StatusCode::FORBIDDEN,
            "Open a checkout from the local machine.",
        );
    }
    match request {
        Request::Offer { path } => {
            if !path.is_absolute()
                || path.as_os_str().len() > 4096
                || !tokio::fs::try_exists(path.join(".git"))
                    .await
                    .unwrap_or(false)
            {
                return api_err(
                    StatusCode::BAD_REQUEST,
                    "Choose the root of a Git checkout.",
                );
            }
            let mut entries = launches.0.lock().unwrap_or_else(|e| e.into_inner());
            entries.retain(|_, (t, _)| t.elapsed() < Duration::from_secs(300));
            if entries.len() >= 64 {
                entries.pop_first();
            }
            let id = ulid::Ulid::new().to_string();
            entries.insert(id.clone(), (Instant::now(), path));
            Json(json!({"id":id})).into_response()
        }
        Request::Lookup { id } => {
            let path = launches
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&id)
                .filter(|(time, _)| time.elapsed() < Duration::from_secs(300))
                .map(|(_, path)| path.clone());
            let Some(path) = path else {
                return api_err(
                    StatusCode::GONE,
                    "This launch link expired. Choose a workspace again.",
                );
            };
            if !tokio::fs::try_exists(path.join(".git"))
                .await
                .unwrap_or(false)
            {
                return api_err(
                    StatusCode::GONE,
                    "This checkout moved. Choose a workspace again.",
                );
            }
            Json(json!({"path":path})).into_response()
        }
    }
}

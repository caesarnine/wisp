use anyhow::{Context, Result, anyhow};
use reqwest::header::{AUTHORIZATION, HeaderValue};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use wisp_proto::NodeInfo;

#[derive(Clone)]
pub struct DaemonClient {
    pub base: String,
    http: reqwest::Client,
    auth_token: Option<String>,
}

impl DaemonClient {
    pub fn new(base: String, auth_token: Option<String>) -> Self {
        let token = auth_token
            .or_else(|| std::env::var("WISP_AUTH_TOKEN").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            base: base.trim_end_matches('/').to_string(),
            http: reqwest::Client::new(),
            auth_token: token,
        }
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(ref token) = self.auth_token {
            req.bearer_auth(token)
        } else {
            req
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    fn connect_err(&self, err: reqwest::Error) -> anyhow::Error {
        if err.is_connect() {
            anyhow!(
                "wisp isn't running at {} — start it with `wisp`",
                self.base
            )
        } else {
            anyhow!("request to {} failed: {err}", self.base)
        }
    }

    pub async fn get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let resp = self
            .apply_auth(self.http.get(self.url(path)))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        let ok = check_response(resp).await?;
        ok.json::<T>().await.context("invalid JSON response from wisp")
    }

    pub async fn post_json<B: Serialize + ?Sized, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        let resp = self
            .apply_auth(self.http.post(self.url(path)).json(body))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        let ok = check_response(resp).await?;
        ok.json::<T>().await.context("invalid JSON response from wisp")
    }

    pub async fn post_empty_json<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let resp = self
            .apply_auth(self.http.post(self.url(path)))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        let ok = check_response(resp).await?;
        ok.json::<T>().await.context("invalid JSON response from wisp")
    }

    pub async fn post_json_no_content<B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<()> {
        let resp = self
            .apply_auth(self.http.post(self.url(path)).json(body))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        check_response(resp).await?;
        Ok(())
    }

    pub async fn put_json<B: Serialize + ?Sized, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        let resp = self
            .apply_auth(self.http.put(self.url(path)).json(body))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        let ok = check_response(resp).await?;
        ok.json::<T>()
            .await
            .context("invalid JSON response from wisp")
    }

    pub async fn patch_json<B: Serialize + ?Sized, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        let resp = self
            .apply_auth(self.http.patch(self.url(path)).json(body))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        let ok = check_response(resp).await?;
        ok.json::<T>().await.context("invalid JSON response from wisp")
    }

    pub async fn delete(&self, path: &str) -> Result<()> {
        let resp = self
            .apply_auth(self.http.delete(self.url(path)))
            .send()
            .await
            .map_err(|e| self.connect_err(e))?;
        check_response(resp).await?;
        Ok(())
    }

    /// Quick 800ms liveness probe against `/api/info` (or an explicit base URL).
    pub async fn probe_info(&self, override_base: Option<&str>) -> Option<NodeInfo> {
        let base = override_base.unwrap_or(&self.base).trim_end_matches('/');
        let req = self
            .apply_auth(self.http.get(format!("{base}/api/info")))
            .timeout(Duration::from_millis(800));
        let resp = req.send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.json::<NodeInfo>().await.ok()
    }

    pub async fn connect_ws(
        &self,
        path: &str,
    ) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>> {
        let ws_url = self
            .base
            .replacen("http://", "ws://", 1)
            .replacen("https://", "wss://", 1)
            + path;
        let mut req = ws_url
            .into_client_request()
            .context("invalid WebSocket URL")?;
        if let Some(ref token) = self.auth_token {
            if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {token}")) {
                req.headers_mut().insert(AUTHORIZATION, hv);
            }
        }
        let (stream, _) = tokio_tungstenite::connect_async(req)
            .await
            .with_context(|| format!("could not open live stream to {}", self.base))?;
        Ok(stream)
    }
}

pub fn extract_api_error(status: reqwest::StatusCode, body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(msg) = val.get("error").and_then(|v| v.as_str()) {
            if !msg.trim().is_empty() {
                return msg.trim().to_string();
            }
        }
    }
    let trimmed = body.trim();
    if !trimmed.is_empty() && trimmed.len() < 300 {
        format!("HTTP {} — {}", status.as_u16(), trimmed)
    } else {
        format!("HTTP {}", status)
    }
}

async fn check_response(resp: reqwest::Response) -> Result<reqwest::Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let body = resp.text().await.unwrap_or_default();
    Err(anyhow!("{}", extract_api_error(status, &body)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_api_error_parses_json_error_field() {
        let msg = extract_api_error(
            reqwest::StatusCode::BAD_REQUEST,
            r#"{"error":"session title cannot be empty"}"#,
        );
        assert_eq!(msg, "session title cannot be empty");
    }

    #[test]
    fn extract_api_error_falls_back_gracefully_for_plain_text() {
        let msg = extract_api_error(reqwest::StatusCode::UNAUTHORIZED, "unauthorized");
        assert_eq!(msg, "HTTP 401 — unauthorized");
    }
}

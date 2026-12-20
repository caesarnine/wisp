use super::*;
use base64::engine::general_purpose::STANDARD;
use reqwest::{Client, Method, Url, header};
use wisp_proto::portal::AppRequest;

const MAX_REQUEST: usize = 1024 * 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;

pub(super) struct Preview {
    pub port: u16,
    pub(super) origin: Url,
    client: Client,
    pub(super) stop: watch::Sender<()>,
    pub(super) sockets: HashMap<String, socket::AppConnection>,
}

pub(super) fn app_url(origin: &Url, path: &str) -> Result<Url> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['\\', '#'])
        || path.len() > 8192
        || path.chars().any(char::is_control)
    {
        bail!("invalid preview path")
    }
    let url = origin.join(path)?;
    if url.origin() != origin.origin() || !url.username().is_empty() || url.password().is_some() {
        bail!("preview request must stay on the selected app")
    }
    Ok(url)
}

impl Supervisor {
    pub(super) async fn check_app_port(&self, port: u16) -> Result<()> {
        self.check_loopback_port(port).await?;
        if self
            .tunnels
            .read()
            .await
            .values()
            .any(|t| t.info.local_port == port)
        {
            bail!("a forwarded service cannot be used as an app preview")
        }
        Ok(())
    }

    pub(super) async fn preview(&self, port: u16) -> Result<Preview> {
        self.check_app_port(port).await?;
        let host = if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            "127.0.0.1"
        } else {
            TcpStream::connect(("::1", port))
                .await
                .with_context(|| format!("start the app on localhost:{port} first"))?;
            "[::1]"
        };
        Ok(Preview {
            port,
            origin: Url::parse(&format!("http://{host}:{port}/"))?,
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(20))
                .build()?,
            stop: watch::channel(()).0,
            sockets: HashMap::new(),
        })
    }

    pub(super) async fn fetch_app(
        &self,
        id: &str,
        version: u64,
        actor: &str,
        view_id: Option<&str>,
        request: AppRequest,
    ) -> Result<Value> {
        let (client, origin, port, mut stop) = {
            let portals = self.portals.live();
            let portal = portals
                .get(id)
                .filter(|p| p.visible(actor, None))
                .context("portal closed")?;
            let preview = portal.preview(version)?;
            (
                preview.client.clone(),
                preview.origin.clone(),
                preview.port,
                preview.stop.subscribe(),
            )
        };
        let method = match request.method.as_str() {
            "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" => {
                Method::from_bytes(request.method.as_bytes())?
            }
            _ => bail!("unsupported preview method"),
        };
        let url = app_url(&origin, &request.path)?;
        if request.body.len() > MAX_REQUEST.div_ceil(3) * 4 {
            bail!("preview request exceeds 1 MiB")
        }
        let body = STANDARD.decode(request.body)?;
        if body.len() > MAX_REQUEST
            || (!body.is_empty() && matches!(method, Method::GET | Method::HEAD))
        {
            bail!("invalid preview request body")
        }
        let mut builder = client
            .request(method.clone(), url.clone())
            .header(header::ACCEPT_ENCODING, "identity");
        for (key, value) in [
            (header::CONTENT_TYPE, request.content_type),
            (header::ACCEPT, request.accept),
        ] {
            if let Some(v) = value {
                if v.len() > 512 {
                    bail!("invalid preview header")
                }
                builder = builder.header(key, header::HeaderValue::from_str(&v)?);
            }
        }
        if !body.is_empty() {
            builder = builder.body(body);
        }

        let start = Instant::now();
        let fetch = async {
            let _slot = self.portals.slots.acquire().await?;
            self.check_app_port(port).await?;
            let mut res = builder
                .send()
                .await
                .map_err(|_| anyhow!("the app did not respond"))?;
            let status = res.status().as_u16();
            let mime = res
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            // Return same-app redirects as paths. Never follow them on behalf of the client.
            let location = if res.status().is_redirection() {
                res.headers()
                    .get(header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| url.join(v).ok())
                    .filter(|v| v.origin() == origin.origin())
                    .map(|v| {
                        v.as_str()
                            .strip_prefix(origin.as_str().trim_end_matches('/'))
                            .unwrap_or("/")
                            .to_owned()
                    })
            } else {
                None
            };
            if res
                .content_length()
                .is_some_and(|n| n > MAX_RESPONSE as u64)
            {
                bail!("preview response exceeds 8 MiB")
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = res
                .chunk()
                .await
                .map_err(|_| anyhow!("incomplete app response"))?
            {
                if bytes.len() + chunk.len() > MAX_RESPONSE {
                    bail!("preview response exceeds 8 MiB")
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok::<_, anyhow::Error>(json!({"status":status, "content_type":mime,
                "location":location, "body":STANDARD.encode(bytes)}))
        };
        let result = tokio::select! {
            biased;
            _ = stop.changed() => bail!("preview closed"),
            result = fetch => result,
        };
        let mut portals = self.portals.live();
        let portal = portals.get_mut(id).context("portal closed")?;
        portal.preview(version)?;
        // Never retain bodies, query strings, headers, URLs or user input.
        if !request.asset {
            portal.requests += 1;
            portal.trace = Some(json!({
                "number":portal.requests, "at_ms":now_ms(), "latency_ms":start.elapsed().as_millis(),
                "method":method.as_str(), "status":result.as_ref().ok().map(|r| &r["status"]),
            }));
            if let Some(id) = view_id {
                if let Some(view) = portal
                    .views
                    .iter_mut()
                    .find(|v| v.view_id == id && v.actor == actor)
                {
                    view.trace = portal.trace.clone();
                }
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_cannot_retarget_a_request() {
        let origin = Url::parse("http://127.0.0.1:3000/").unwrap();
        for invalid in [
            "//other",
            "http://host",
            "/\\host",
            "/#frag",
            "/\t/host",
            "/\n",
        ] {
            assert!(app_url(&origin, invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            app_url(&origin, "/app?q=//other").unwrap().as_str(),
            "http://127.0.0.1:3000/app?q=//other"
        );
    }
}

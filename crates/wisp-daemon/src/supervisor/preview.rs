//! A single, explicit loopback visit for clients without local tunnels.
//! No user URL, shell, cookies, browser profile or new listening socket.
use super::*;
use tokio::process::Command;

pub(super) fn browser() -> Option<PathBuf> {
    let configured = std::env::var_os("WISP_PREVIEW_BROWSER").map(PathBuf::from);
    let defaults = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/local/bin/chromium",
    ];
    configured
        .into_iter()
        .chain(defaults.into_iter().map(PathBuf::from))
        .find(|path| path.is_absolute() && path.is_file())
}

pub(super) struct Snapshot {
    directory: PathBuf,
    browser: PathBuf,
    url: String,
    size: &'static str,
}

impl Snapshot {
    pub(super) async fn new(port: u16, desktop: bool) -> Result<Self> {
        if port == 0 {
            bail!("Choose a local development port.");
        }
        let browser =
            browser().context("Install Chrome or Chromium on the host for screenshots.")?;
        // Chrome can exit successfully after rendering its own error page.
        // Detect an unreachable service before creating an artifact.
        tokio::time::timeout(
            Duration::from_secs(2),
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)),
        )
        .await
        .context("The service did not respond.")?
        .context("No service is listening on that port. Check the host logs.")?;
        let directory = std::env::temp_dir()
            .canonicalize()?
            .join(format!("wisp-preview-{}", ulid::Ulid::new()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&directory)?;
        Ok(Self {
            directory,
            browser,
            url: format!("http://127.0.0.1:{port}/"),
            size: if desktop { "1366,900" } else { "390,844" },
        })
    }

    pub(super) fn description(&self) -> String {
        format!(
            "Chrome --headless --screenshot --window-size={} {}",
            self.size, self.url
        )
    }

    pub(super) fn directory(&self) -> PathBuf {
        self.directory.clone()
    }

    pub(super) fn command(&self) -> Command {
        let mut cmd = Command::new(&self.browser);
        cmd.current_dir(&self.directory)
            .env_clear()
            .env("HOME", &self.directory)
            .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
            .env("TMPDIR", &self.directory)
            .args([
                "--headless",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-extensions",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-component-update",
                "--disable-breakpad",
                "--use-mock-keychain",
                "--password-store=basic",
                "--no-proxy-server",
                "--timeout=9000",
                "--virtual-time-budget=1500",
                "--screenshot",
            ])
            .arg(format!(
                "--user-data-dir={}",
                self.directory.join("profile").display()
            ))
            .arg(format!("--window-size={}", self.size))
            .arg(&self.url);
        cmd
    }
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        // Only this unique, private directory was created for this visit.
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

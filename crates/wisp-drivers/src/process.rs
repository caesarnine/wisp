use anyhow::{Result, bail};
use std::path::{Component, Path};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStderr};
use tokio::sync::Mutex;

/// Validate a single safe filename with no directory separators, traversal (`..`), or NUL bytes.
pub fn validate_safe_filename(raw: &str) -> Result<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed == "."
        || trimmed == ".."
    {
        bail!("unsafe filename '{raw}'");
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed),
        _ => bail!("unsafe filename '{raw}'"),
    }
}

/// Continuously drain a child process's piped stderr into a bounded tail ring buffer so the child
/// can never deadlock on a full OS pipe buffer.
pub fn spawn_stderr_tail(stderr: ChildStderr, max_lines: usize) -> Arc<Mutex<Vec<String>>> {
    let tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let tail_clone = Arc::clone(&tail);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let mut guard = tail_clone.lock().await;
            if guard.len() >= max_lines {
                guard.remove(0);
            }
            guard.push(trimmed.to_string());
        }
    });
    tail
}

/// Wait briefly for a subprocess to exit after stdout closes, returning `(optional_error_msg, exit_reason)`.
pub async fn reap_child_exit(
    child: &Arc<Mutex<Child>>,
    stderr_tail: &Arc<Mutex<Vec<String>>>,
    driver_name: &str,
) -> (Option<String>, String) {
    let status = {
        let mut guard = child.lock().await;
        tokio::time::timeout(std::time::Duration::from_secs(2), guard.wait())
            .await
            .ok()
            .and_then(|r| r.ok())
    };
    let tail = {
        let guard = stderr_tail.lock().await;
        guard.join(" | ")
    };
    match status {
        Some(st) if !st.success() => {
            let code = st
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "signal".into());
            let detail = if tail.is_empty() {
                format!("{driver_name} exited with status {code}")
            } else {
                format!("{driver_name} exited with status {code}: {tail}")
            };
            (Some(detail), format!("exit_status_{code}"))
        }
        Some(_) => (None, "stdout_closed".into()),
        None => {
            if tail.is_empty() {
                (None, "stdout_closed".into())
            } else {
                (Some(format!("{driver_name} stderr: {tail}")), "stdout_closed".into())
            }
        }
    }
}

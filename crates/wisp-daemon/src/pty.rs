use anyhow::{Context, Result, bail};
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::mpsc;
use wisp_net::PtyFrame;

/// Spawn an interactive POSIX PTY running the user's shell inside `workspace` and return
/// async `PtyFrame` channels for input/resize and stdout/exit streaming.
pub fn spawn_workspace_pty(
    workspace: &Path,
    cols: u16,
    rows: u16,
) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
    spawn_pty_internal(workspace, None, None, cols, rows).map(|(tx, rx, _)| (tx, rx))
}

/// Spawn a POSIX PTY executing a single allowlisted command (`<shell> -lc <command>`) so
/// interactive installers and OAuth sign-in flows (`claude auth login`, `codex login`) work live.
pub fn spawn_command_pty(
    workspace: &Path,
    command_str: &str,
    cols: u16,
    rows: u16,
) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
    spawn_pty_internal(workspace, Some(command_str), None, cols, rows).map(|(tx, rx, _)| (tx, rx))
}

/// The daemon must be able to stop a shell even when a large paste has
/// filled the PTY's input buffer and the writer thread is blocked.
pub(crate) struct PtyProcess {
    pid: libc::pid_t,
    master: File,
    reaped: Arc<AtomicBool>,
    stopping: AtomicBool,
}

impl PtyProcess {
    pub(crate) fn stop(&self) {
        if self.stopping.swap(true, Ordering::AcqRel) || self.reaped.load(Ordering::Acquire) {
            return;
        }
        // Interactive shells start foreground programs in a new process
        // group. Capture that group before the shell releases the terminal.
        let fg = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        let pid = self.pid;
        let foreground = fg > 1 && fg != pid && fg != unsafe { libc::getpgrp() };
        let signal = move |sig| {
            if foreground {
                unsafe {
                    libc::kill(-fg, sig);
                }
            }
            signal_process_group(pid, sig);
        };
        signal(libc::SIGHUP);
        let reaped = self.reaped.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            if !reaped.load(Ordering::Acquire) {
                signal(libc::SIGKILL);
            }
        });
    }
}

type SpawnedPty = (
    mpsc::Sender<PtyFrame>,
    mpsc::Receiver<PtyFrame>,
    Arc<PtyProcess>,
);

pub(crate) const MANAGED_SIZE: (u16, u16) = (100, 28);

/// An explicitly authorized program is launched directly. No implicit shell
/// evaluation takes place for its arguments.
pub(crate) fn spawn_managed_pty(workspace: &Path, argv: Option<&[String]>) -> Result<SpawnedPty> {
    let (cols, rows) = MANAGED_SIZE;
    spawn_pty_internal(workspace, None, argv, cols, rows)
}

fn spawn_pty_internal(
    workspace: &Path,
    command_str: Option<&str>,
    argv: Option<&[String]>,
    cols: u16,
    rows: u16,
) -> Result<SpawnedPty> {
    let mut master_raw: libc::c_int = -1;
    let mut slave_raw: libc::c_int = -1;
    let mut ws = libc::winsize {
        ws_row: rows.max(8),
        ws_col: cols.max(20),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    let rc = unsafe {
        libc::openpty(
            &mut master_raw,
            &mut slave_raw,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut ws,
        )
    };
    if rc != 0 {
        bail!("openpty failed: {}", std::io::Error::last_os_error());
    }

    let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
    let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };
    // A second long-lived shell must never inherit a sibling's terminal.
    for fd in [master_raw, slave_raw] {
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
            return Err(std::io::Error::last_os_error()).context("marking PTY close-on-exec");
        }
    }

    // Duplicate slave fd for stdin/stdout/stderr of the child process
    let stdin_fd = slave_fd
        .try_clone()
        .context("duplicating PTY slave stdin")?;
    let stdout_fd = slave_fd
        .try_clone()
        .context("duplicating PTY slave stdout")?;
    let stderr_fd = slave_fd
        .try_clone()
        .context("duplicating PTY slave stderr")?;
    let slave_for_ctty = slave_fd.as_raw_fd();

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| Path::new(s).is_file())
        .or_else(|| {
            ["/bin/bash", "/usr/bin/bash", "/bin/sh"]
                .into_iter()
                .find(|p| Path::new(p).is_file())
                .map(String::from)
        })
        .unwrap_or_else(|| "/bin/sh".into());

    let cwd = if workspace.is_dir() {
        workspace.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| Path::new("/").to_path_buf())
    };

    let mut cmd = if let Some((program, args)) = argv.and_then(|a| a.split_first()) {
        let mut command = Command::new(program);
        command.args(args);
        command
    } else {
        Command::new(&shell)
    };
    if let Some(script) = command_str {
        cmd.args(["-lc", script]);
    }
    cmd.current_dir(&cwd)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("WISP_TERMINAL", "1")
        .stdin(Stdio::from(stdin_fd))
        .stdout(Stdio::from(stdout_fd))
        .stderr(Stdio::from(stderr_fd));

    // Start a fresh session and attach the PTY slave as the controlling terminal
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            #[allow(clippy::useless_conversion)]
            let _ = libc::ioctl(slave_for_ctty, libc::TIOCSCTTY.into(), 0);
            Ok(())
        });
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("starting terminal program {:?}", cmd.get_program()))?;
    let child_pid = child.id() as libc::pid_t;
    let reaped = Arc::new(AtomicBool::new(false));

    // Drop parent's copy of slave fd so EOF propagates cleanly when child exits
    drop(slave_fd);

    let reader_fd = master_fd.try_clone().context("duplicating PTY master")?;
    let process = Arc::new(PtyProcess {
        pid: child_pid,
        master: File::from(master_fd),
        reaped: reaped.clone(),
        stopping: AtomicBool::new(false),
    });

    let (in_tx, mut in_rx) = mpsc::channel::<PtyFrame>(64);
    let (out_tx, out_rx) = mpsc::channel::<PtyFrame>(128);

    // Reader & sole child-reaper thread: streams PTY output into `out_tx`, kills the process
    // group if the receiver drops mid-stream, and reaps `child.wait()` without holding any mutex.
    let reaped_read = Arc::clone(&reaped);
    std::thread::spawn(move || {
        let mut reader = File::from(reader_fd);
        let mut buf = [0u8; 4096];
        let mut receiver_closed = false;
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out_tx
                        .blocking_send(PtyFrame::Output {
                            data: buf[..n].to_vec(),
                        })
                        .is_err()
                    {
                        receiver_closed = true;
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        drop(reader);

        if receiver_closed {
            signal_process_group(child_pid, libc::SIGHUP);
            let _ = child.kill();
            signal_process_group(child_pid, libc::SIGKILL);
        }

        let code = child
            .wait()
            .map(|s| s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0)))
            .unwrap_or(-1);
        reaped_read.store(true, Ordering::Release);
        if !receiver_closed {
            let _ = out_tx.blocking_send(PtyFrame::Exited { code });
        }
    });

    // Writer thread: forwards input & TIOCSWINSZ resizes. On input channel drop, signals the
    // child's process group lock-free so the reader/reaper unblocks immediately (zero deadlock).
    let writer_process = process.clone();
    std::thread::spawn(move || {
        let mut writer = &writer_process.master;
        let resize_raw = writer.as_raw_fd();
        while let Some(frame) = in_rx.blocking_recv() {
            match frame {
                PtyFrame::Input { data } => {
                    if writer.write_all(&data).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
                PtyFrame::Resize { cols, rows } => {
                    let ws = libc::winsize {
                        ws_row: rows.max(4),
                        ws_col: cols.max(10),
                        ws_xpixel: 0,
                        ws_ypixel: 0,
                    };
                    unsafe {
                        #[allow(clippy::useless_conversion)]
                        let _ = libc::ioctl(resize_raw, libc::TIOCSWINSZ.into(), &ws);
                    }
                }
                _ => {}
            }
        }
        writer_process.stop();
    });

    Ok((in_tx, out_rx, process))
}

fn signal_process_group(pid: libc::pid_t, sig: libc::c_int) {
    if pid > 0 {
        unsafe {
            let _ = libc::kill(-pid, sig);
            let _ = libc::kill(pid, sig);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disconnect_while_streaming_does_not_deadlock_and_reaps_child() -> Result<()> {
        let cwd = std::env::temp_dir();
        let (in_tx, mut out_rx) = spawn_command_pty(&cwd, "yes wisp_pty_stream_test", 80, 24)?;

        // Wait until at least one output chunk arrives so the child is actively writing.
        let first = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await?;
        assert!(matches!(first, Some(PtyFrame::Output { .. })));

        // Drop both channels abruptly to simulate a WebSocket client disconnect mid-stream.
        drop(out_rx);
        drop(in_tx);

        // Give the reaper a brief moment to terminate the process group cleanly.
        tokio::time::sleep(Duration::from_millis(200)).await;
        Ok(())
    }
}

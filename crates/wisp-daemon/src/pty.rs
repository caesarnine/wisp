use anyhow::{Context, Result, bail};
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use tokio::sync::mpsc;
use wisp_net::PtyFrame;

/// Spawn an interactive POSIX PTY running the user's shell inside `workspace` and return
/// async `PtyFrame` channels for input/resize and stdout/exit streaming.
pub fn spawn_workspace_pty(
    workspace: &Path,
    cols: u16,
    rows: u16,
) -> Result<(mpsc::Sender<PtyFrame>, mpsc::Receiver<PtyFrame>)> {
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
        bail!(
            "openpty failed: {}",
            std::io::Error::last_os_error()
        );
    }

    let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
    let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };

    // Duplicate slave fd for stdin/stdout/stderr of the child process
    let stdin_fd = slave_fd.try_clone().context("duplicating PTY slave stdin")?;
    let stdout_fd = slave_fd.try_clone().context("duplicating PTY slave stdout")?;
    let stderr_fd = slave_fd.try_clone().context("duplicating PTY slave stderr")?;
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

    let mut cmd = Command::new(&shell);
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
        .with_context(|| format!("spawning interactive shell '{shell}'"))?;

    // Drop parent's copy of slave fd so EOF propagates cleanly when child exits
    drop(slave_fd);

    let reader_fd = master_fd.try_clone().context("duplicating PTY master")?;
    let writer_fd = master_fd;
    let resize_raw = writer_fd.as_raw_fd();

    let (in_tx, mut in_rx) = mpsc::channel::<PtyFrame>(64);
    let (out_tx, out_rx) = mpsc::channel::<PtyFrame>(128);

    // Blocking reader thread: streams PTY output into async `out_tx`
    let out_tx_read = out_tx.clone();
    std::thread::spawn(move || {
        let mut reader = File::from(reader_fd);
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out_tx_read
                        .blocking_send(PtyFrame::Output {
                            data: buf[..n].to_vec(),
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Writer + lifecycle thread: writes input, applies TIOCSWINSZ resize, kills shell on channel drop
    std::thread::spawn(move || {
        let mut writer = File::from(writer_fd);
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
        let _ = child.kill();
        let code = child
            .wait()
            .ok()
            .and_then(|s| s.code())
            .unwrap_or(-1);
        let _ = out_tx.blocking_send(PtyFrame::Exited { code });
    });

    Ok((in_tx, out_rx))
}

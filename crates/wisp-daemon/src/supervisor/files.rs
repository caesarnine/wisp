//! Small edits only. Directory handles keep every operation relative to the
//! selected checkout, even if an agent replaces a parent with a symlink.
use super::*;
use rustix::fs::{self, AtFlags, Mode, OFlags};
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use wisp_proto::work::FileOp;

const MAX_BYTES: usize = 1024 * 1024;
const EDIT_BYTES: usize = 256 * 1024;

struct Entry<'a> {
    parent: OwnedFd,
    name: &'a str,
}

impl<'a> Entry<'a> {
    fn open(root: &Path, path: &'a str) -> Result<Self> {
        if path.len() > 4096
            || path.contains(['\\', '\0'])
            || path
                .split('/')
                .any(|s| s.is_empty() || matches!(s, "." | "..") || s.eq_ignore_ascii_case(".git"))
        {
            bail!("Select a relative file path inside this workspace");
        }
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::DIRECTORY;
        let mut parent = fs::open(root, flags, Mode::empty())?;
        let mut parts = path.split('/');
        let name = parts.next_back().context("Missing file name")?;
        for part in parts {
            parent = fs::openat(&parent, part, flags, Mode::empty())
                .context("Folder unavailable or symbolic link")?;
        }
        if root.ancestors().any(|d| d.join(".git").exists()) {
            let out = std::process::Command::new("git")
                .current_dir(root)
                .args([
                    "--literal-pathspecs",
                    "ls-files",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                    "-z",
                    "--",
                    path,
                ])
                .output()?;
            if !out.status.success() || !out.stdout.split(|&b| b == 0).any(|p| p == path.as_bytes())
            {
                bail!("File is ignored or no longer available in this checkout");
            }
        }
        Ok(Self { parent, name })
    }

    fn read(&self) -> Result<(String, std::fs::Metadata)> {
        let file = File::from(
            fs::openat(
                &self.parent,
                self.name,
                OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
                Mode::empty(),
            )
            .context("File is unavailable or a symbolic link")?,
        );
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
            bail!("Choose a text file up to 1 MiB");
        }
        let mut text = String::new();
        file.take(MAX_BYTES as u64 + 1)
            .read_to_string(&mut text)
            .context("Only UTF-8 text files can be opened")?;
        if text.len() > MAX_BYTES || text.contains('\0') {
            bail!("Choose a UTF-8 text file up to 1 MiB");
        }
        Ok((text, meta))
    }

    fn replace(&self, expected: &str, text: &str) -> Result<()> {
        if text.len() > EDIT_BYTES || text.contains('\0') {
            bail!("Small edits support up to 256 KiB of text");
        }
        let temp = format!(".wisp-{}.tmp", ulid::Ulid::new());
        let mut file = File::from(fs::openat(
            &self.parent,
            temp.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::RUSR | Mode::WUSR,
        )?);
        let result = (|| -> Result<()> {
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
            // Read again immediately before replacement. All Wisp edits to this
            // directory are serialized, including edits from different tasks.
            let (current, meta) = self.read()?;
            if stamp(&current) != expected {
                bail!(
                    "File changed on the host. Your edit is still here. Compare with the latest version."
                );
            }
            if !editable(&meta) {
                bail!("This file cannot be edited here");
            }
            fs::fchmod(&file, Mode::from_bits_truncate((meta.mode() & 0o777) as _))?;
            fs::renameat(&self.parent, temp.as_str(), &self.parent, self.name)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::unlinkat(&self.parent, temp.as_str(), AtFlags::empty());
        }
        result
    }
}

fn editable(meta: &std::fs::Metadata) -> bool {
    meta.len() <= EDIT_BYTES as u64 && !meta.permissions().readonly() && meta.nlink() == 1
}
fn stamp(text: &str) -> String {
    blake3::hash(text.as_bytes()).to_hex().to_string()
}

pub(super) fn operate(dir: &Path, op: FileOp) -> Result<Value> {
    match op {
        FileOp::List { query } => {
            if query.as_ref().is_some_and(|s| s.len() > 256) {
                bail!("Shorten the search");
            }
            Ok(json!(list_workspace_files(dir, query.as_deref())?))
        }
        FileOp::Read { path } => {
            let (text, meta) = Entry::open(dir, &path)?.read()?;
            Ok(json!({"path":path,"text":text,"version":stamp(&text),"editable":editable(&meta)}))
        }
        FileOp::Save {
            path,
            expected,
            text,
        } => {
            Entry::open(dir, &path)?.replace(&expected, &text)?;
            Ok(json!({"path":path,"version":stamp(&text)}))
        }
    }
}

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

/// Portable Tier-1 native session state envelope stored as a content-addressed BLAKE3 blob
/// and streamed over `/wisp/blob/1` during `wisp move`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tier1StateEnvelope {
    pub version: u32,
    pub driver: String,
    pub native_id: String,
    pub filename: String,
    pub old_workspace: String,
    pub jsonl: String,
}

impl Tier1StateEnvelope {
    pub fn encode(&self) -> Result<Vec<u8>> {
        serde_json::to_vec(self).context("serializing Tier-1 native state envelope")
    }

    pub fn decode(data: &[u8]) -> Result<Self> {
        serde_json::from_slice(data).context("deserializing Tier-1 native state envelope")
    }
}

/// Safely rewrite every occurrence of `old_workspace` (both raw and canonicalized forms) inside
/// a JSONL session transcript to `new_workspace`, preserving valid JSON escaping on every line.
pub fn remap_workspace_in_jsonl(jsonl: &str, old_ws: &Path, new_ws: &Path) -> String {
    let new_str = normalize_path_str(new_ws);
    let mut old_variants = Vec::new();
    let raw_old = normalize_path_str(old_ws);
    if !raw_old.is_empty() {
        old_variants.push(raw_old.clone());
    }
    if let Ok(canon) = fs::canonicalize(old_ws) {
        let canon_str = normalize_path_str(&canon);
        if !canon_str.is_empty() && !old_variants.contains(&canon_str) {
            old_variants.push(canon_str);
        }
    }
    if old_variants.is_empty() || old_variants.iter().all(|v| v == &new_str) {
        return jsonl.to_string();
    }

    let mut out_lines = Vec::new();
    for line in jsonl.lines() {
        if line.trim().is_empty() {
            out_lines.push(String::new());
            continue;
        }
        if let Ok(mut val) = serde_json::from_str::<Value>(line) {
            rewrite_json_strings(&mut val, &old_variants, &new_str);
            if let Ok(reencoded) = serde_json::to_string(&val) {
                out_lines.push(reencoded);
                continue;
            }
        }
        let mut replaced = line.to_string();
        for old in &old_variants {
            replaced = replaced.replace(old, &new_str);
        }
        out_lines.push(replaced);
    }

    let mut joined = out_lines.join("\n");
    if jsonl.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

fn rewrite_json_strings(val: &mut Value, old_variants: &[String], new_str: &str) {
    match val {
        Value::String(s) => {
            for old in old_variants {
                if s.contains(old.as_str()) {
                    *s = s.replace(old.as_str(), new_str);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                rewrite_json_strings(item, old_variants, new_str);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                rewrite_json_strings(v, old_variants, new_str);
            }
        }
        _ => {}
    }
}

pub fn normalize_path_str(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if s.len() > 1 {
        s.trim_end_matches('/').to_string()
    } else {
        s
    }
}

/// Claude Code project directory encoding: `/home/user/repo` -> `-home-user-repo`.
pub fn encode_claude_project_dir(workspace: &Path) -> String {
    let canon = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let s = normalize_path_str(&canon);
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// Pi session directory encoding observed in Pi 0.73+: `/home/user/repo` -> `--home-user-repo--`.
pub fn encode_pi_session_dir(workspace: &Path) -> String {
    let canon = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let s = normalize_path_str(&canon);
    let trimmed = s.trim_start_matches('/');
    let encoded: String = trimmed
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c == ':' {
                '-'
            } else {
                c
            }
        })
        .collect();
    format!("--{encoded}--")
}

/// Recursively locate the first file matching `predicate` under `root`.
pub fn find_file_recursive<F>(root: &Path, predicate: &F) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_file_recursive(&path, predicate) {
                return Some(found);
            }
        } else if path.is_file() && predicate(&path) {
            return Some(path);
        }
    }
    None
}

pub fn home_dir() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

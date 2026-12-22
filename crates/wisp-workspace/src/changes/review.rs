use super::*;
use wisp_proto::work::LineComment;

/// Validate against the exact diff the user saw, including old-side lines and
/// index-only changes. Never trust a snippet supplied by a browser or agent.
pub fn review_lines(
    root: &Path,
    scope: GitScope,
    base: Option<&str>,
    notes: &mut [LineComment],
) -> Result<Summary> {
    if notes.is_empty() || notes.len() > 32 {
        bail!("Choose between 1 and 32 notes.")
    }
    let mut files: BTreeMap<(String, String), Vec<_>> = BTreeMap::new();
    for n in notes.iter_mut() {
        let first = n.start.unwrap_or(n.line);
        if first == 0
            || first > n.line
            || n.line - first >= 80
            || !matches!(n.side.as_str(), "old" | "new")
        {
            bail!("Choose up to 80 consecutive lines on one side of a diff.")
        }
        n.snippet.clear();
        files
            .entry((n.file.clone(), n.version.clone()))
            .or_default()
            .push((n, 0u32));
    }
    for ((file, version), mut items) in files {
        patch_with(root, scope, base, &file, &version, 0, |old, new, row| {
            let Some(prefix) = row.as_bytes().first() else {
                return;
            };
            if !matches!(prefix, b'+' | b'-' | b' ') {
                return;
            }
            for (note, count) in &mut items {
                let num = match (note.side.as_str(), prefix) {
                    ("old", b'+') | ("new", b'-') => continue,
                    ("old", _) => old,
                    _ => new,
                };
                if num < note.start.unwrap_or(note.line) as usize || num > note.line as usize {
                    continue;
                }
                *count += 1;
                if note.snippet.len() > 8192 {
                    continue;
                }
                if *count > 1 {
                    note.snippet.push('\n')
                }
                let text = row[1..].trim_end_matches(['\r', '\n']);
                let mut chars = text.chars();
                note.snippet.extend(chars.by_ref().take(500));
                if chars.next().is_some() {
                    note.snippet.push('…')
                }
            }
        })?;
        for (note, count) in items {
            if count != note.line - note.start.unwrap_or(note.line) + 1 {
                bail!(
                    "The range on {file} includes lines outside this diff. Choose a visible range or prepare feedback instead."
                )
            }
            if note.snippet.len() > 8192 {
                bail!("Choose a shorter range for this discussion.")
            }
        }
    }
    // All selected files must still match one checkout snapshot, even if
    // a different file was edited while Git was producing a long diff.
    let summary = inspect(root, scope, base)?;
    for note in notes {
        if summary.file(&note.file)?.version != note.version {
            bail!("The file changed while preparing this discussion. Review the latest diff.")
        }
    }
    Ok(summary)
}

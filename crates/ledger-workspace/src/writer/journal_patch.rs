use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use super::FileChange;

/// A reversible byte edit. Common journal records are shared with the version on disk.
#[derive(Debug)]
pub(crate) struct JournalPatch {
    pub(super) rel_path: String,
    before_hash: Option<String>,
    after_hash: Option<String>,
    contents: JournalContents,
}

#[derive(Debug)]
enum JournalContents {
    OneVersion(Arc<Vec<u8>>),
    Sparse {
        before_len: usize,
        after_len: usize,
        edits: Vec<JournalEdit>,
    },
}

#[derive(Debug)]
struct JournalEdit {
    before_offset: usize,
    after_offset: usize,
    before: Box<[u8]>,
    after: Box<[u8]>,
}

impl JournalPatch {
    pub(crate) fn from_change(change: FileChange) -> Self {
        let contents = match (change.before_content, change.after_content) {
            (Some(before), Some(after)) => Self::sparse_contents(&before, &after),
            (before, after) => JournalContents::OneVersion(before.or(after).unwrap_or_default()),
        };
        Self {
            rel_path: change.rel_path,
            before_hash: change.before_hash,
            after_hash: change.after_hash,
            contents,
        }
    }

    fn sparse_contents(before: &[u8], after: &[u8]) -> JournalContents {
        let after_anchors: HashMap<_, _> = record_anchors(after).collect();
        let mut edits = Vec::new();
        let (mut before_pos, mut after_pos) = (0, 0);
        for (id, before_anchor) in record_anchors(before) {
            let Some(after_anchor) = after_anchors.get(id) else {
                continue;
            };
            if after_anchor.start < after_pos {
                continue;
            }
            push_edit(
                &mut edits,
                before,
                before_pos..before_anchor.start,
                after,
                after_pos..after_anchor.start,
            );
            before_pos = before_anchor.end;
            after_pos = after_anchor.end;
        }
        push_edit(
            &mut edits,
            before,
            before_pos..before.len(),
            after,
            after_pos..after.len(),
        );
        JournalContents::Sparse {
            before_len: before.len(),
            after_len: after.len(),
            edits,
        }
    }

    pub(super) fn source_hash(&self, undo: bool) -> &Option<String> {
        if undo {
            &self.after_hash
        } else {
            &self.before_hash
        }
    }

    /// The writer verifies the source hash before applying any offsets.
    pub(super) fn apply(&self, source: Option<&[u8]>, undo: bool) -> Option<Arc<Vec<u8>>> {
        self.source_hash(!undo).as_ref()?;
        let (edits, target_len) = match &self.contents {
            JournalContents::OneVersion(bytes) => return Some(Arc::clone(bytes)),
            JournalContents::Sparse {
                before_len,
                after_len,
                edits,
            } => (edits, if undo { *before_len } else { *after_len }),
        };
        let source = source.unwrap_or_default();
        let mut out = Vec::with_capacity(target_len);
        let mut pos = 0;
        for edit in edits {
            let (offset, removed, added) = if undo {
                (edit.after_offset, &edit.after, &edit.before)
            } else {
                (edit.before_offset, &edit.before, &edit.after)
            };
            out.extend_from_slice(&source[pos..offset]);
            out.extend_from_slice(added);
            pos = offset + removed.len();
        }
        out.extend_from_slice(&source[pos..]);
        Some(Arc::new(out))
    }
}

// An anchor only skips a line whose bytes match exactly in both versions.
// Everything else, including comments and noncanonical formatting, is preserved by edits.
fn record_anchors(contents: &[u8]) -> impl Iterator<Item = (&[u8], Range<usize>)> {
    let mut offset = 0;
    contents
        .split_inclusive(|&b| b == b'\n')
        .filter_map(move |line| {
            let start = offset;
            offset += line.len();
            line.starts_with(b"id = ").then_some((line, start..offset))
        })
}

fn push_edit(
    edits: &mut Vec<JournalEdit>,
    before: &[u8],
    before_range: Range<usize>,
    after: &[u8],
    after_range: Range<usize>,
) {
    let old = &before[before_range.clone()];
    let new = &after[after_range.clone()];
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let (old, new) = (&old[prefix..], &new[prefix..]);
    if old.is_empty() && new.is_empty() {
        return;
    }
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    edits.push(JournalEdit {
        before_offset: before_range.start + prefix,
        after_offset: after_range.start + prefix,
        before: old[..old.len() - suffix].into(),
        after: new[..new.len() - suffix].into(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_changed_bytes_between_unchanged_records() {
        let middle = format!("[[tx]]\nid = 2\nmemo = \"{}\"\n", "unchanged".repeat(1000));
        let before = format!("# comment\n[[tx]]\nid = 1\nmemo = \"old\"\n{middle}[[tx]]\nid = 3\n");
        let after =
            format!("[[tx]]\nid = 1\nmemo = \"new\"\n{middle}[[tx]]\nid = 3\n[[tx]]\nid = 4\n");
        let patch = JournalPatch::from_change(FileChange {
            rel_path: "journals/2026-01.toml".into(),
            before_hash: Some(crate::sha256_bytes(before.as_bytes())),
            after_hash: Some(crate::sha256_bytes(after.as_bytes())),
            before_content: Some(Arc::new(before.as_bytes().to_vec())),
            after_content: Some(Arc::new(after.as_bytes().to_vec())),
        });
        let JournalContents::Sparse { edits, .. } = &patch.contents else {
            panic!("an existing journal should use sparse history");
        };
        let stored: usize = edits.iter().map(|e| e.before.len() + e.after.len()).sum();
        assert!(stored < 100);
        let redone = patch.apply(Some(before.as_bytes()), false).unwrap();
        assert_eq!(redone.as_slice(), after.as_bytes());
        let undone = patch.apply(Some(after.as_bytes()), true).unwrap();
        assert_eq!(undone.as_slice(), before.as_bytes());
    }
}

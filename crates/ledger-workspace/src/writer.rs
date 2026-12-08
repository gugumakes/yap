use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::atomic::{
    atomic_replace_without_dir_sync, generate_tx_id, sha256_bytes, sha256_file, sync_dir,
};
use crate::conflict::{resolve_contained_path, validate_managed_rel_path};
use crate::error::{WorkspaceError, WorkspaceResult};

mod journal_patch;
pub(crate) use journal_patch::JournalPatch;

/// A single target file mutation inside a direct atomic write plan.
#[derive(Debug, Clone)]
pub struct FileWriteOp {
    /// Relative path inside workspace root (e.g. `journals/2026-05.toml`).
    pub rel_path: String,
    /// `Some(bytes)` to create or replace the file; `None` to delete the file.
    pub new_content: Option<Arc<Vec<u8>>>,
    /// Optional strict precondition hash required on disk before writing may proceed.
    /// `Some(None)` requires the file not to exist; `Some(Some(h))` requires exact SHA-256 `h`.
    /// `None` accepts whatever content is currently on disk at the start of `WritePlan::apply`.
    pub required_before_hash: Option<Option<String>>,

    journal_patch: Option<(Arc<JournalPatch>, bool)>,
    // Internal execution state populated during `WritePlan::apply`.
    before_bytes: Option<Vec<u8>>,
    before_hash: Option<String>,
    after_hash: Option<String>,
    has_written: bool,
}

/// Ordered set of managed file mutations applied directly via atomic temp-file writes.
#[derive(Debug, Clone, Default)]
pub struct WritePlan {
    pub ops: Vec<FileWriteOp>,
}

impl WritePlan {
    pub fn new() -> Self {
        Self { ops: Vec::new() }
    }

    pub fn write_file(
        self,
        rel_path: impl Into<String>,
        new_content: Vec<u8>,
        required_before_hash: Option<Option<String>>,
    ) -> Self {
        self.set_file(rel_path, Some(Arc::new(new_content)), required_before_hash)
    }

    pub fn delete_file(
        self,
        rel_path: impl Into<String>,
        required_before_hash: Option<Option<String>>,
    ) -> Self {
        self.set_file(rel_path, None, required_before_hash)
    }

    pub(crate) fn set_file(
        mut self,
        rel_path: impl Into<String>,
        new_content: Option<Arc<Vec<u8>>>,
        required_before_hash: Option<Option<String>>,
    ) -> Self {
        self.ops.push(FileWriteOp {
            rel_path: rel_path.into(),
            new_content,
            required_before_hash,
            journal_patch: None,
            before_bytes: None,
            before_hash: None,
            after_hash: None,
            has_written: false,
        });
        self
    }

    pub(crate) fn patch_journal(self, patch: &Arc<JournalPatch>, undo: bool) -> Self {
        let mut plan = self.set_file(&patch.rel_path, None, Some(patch.source_hash(undo).clone()));
        plan.ops
            .last_mut()
            .expect("added journal operation")
            .journal_patch = Some((Arc::clone(patch), undo));
        plan
    }

    /// Validate path containment, check all SHA-256 preconditions before touching disk, and apply each
    /// file write/delete directly using atomic temp-file replacement / `fs::remove_file` + `sync_dir`.
    ///
    /// All writer internals remain encapsulated inside this module: if a multi-file plan fails
    /// partway through, best-effort rollback restores earlier on-disk file mutations before
    /// returning `WorkspaceError`.
    pub fn apply(self, workspace_root: &Path) -> WorkspaceResult<WriteReceipt> {
        apply_write_plan_inner(workspace_root, self, |_, _| {})
    }
}

/// Original and committed contents and hashes of one normalized workspace path.
/// An absent version denotes a file that did not exist.
#[derive(Debug, Clone)]
pub struct FileChange {
    pub rel_path: String,
    pub before_hash: Option<String>,
    pub before_content: Option<Arc<Vec<u8>>>,
    pub after_hash: Option<String>,
    pub after_content: Option<Arc<Vec<u8>>>,
}

/// Receipt returned after all operations in a `WritePlan` have been durably applied to disk.
#[derive(Debug, Clone)]
pub struct WriteReceipt {
    pub tx_id: String,
    /// One record per affected file, ordered by normalized path.
    pub files: Vec<FileChange>,
}

fn apply_write_plan_inner<F>(
    workspace_root: &Path,
    mut plan: WritePlan,
    mut before_commit_check_hook: F,
) -> WorkspaceResult<WriteReceipt>
where
    F: FnMut(&str, &Path),
{
    let tx_id = generate_tx_id();
    // 1. Preflight all ops in-place before modifying any file on disk:
    //    normalize paths, reject case-insensitive duplicates (prevents collisions on
    //    macOS/Windows case-insensitive volumes), verify containment (no traversal or symlinks),
    //    read originals, and check all SHA-256 preconditions.
    let mut seen_ci = BTreeSet::new();
    for op in &mut plan.ops {
        let norm = validate_managed_rel_path(&op.rel_path, None)?;
        if !seen_ci.insert(norm.to_lowercase()) {
            return Err(WorkspaceError::SchemaValidation {
                file: norm,
                message: "duplicate target file in write plan".to_string(),
            });
        }
        let target_path = resolve_contained_path(workspace_root, &norm, None)?;
        let before_bytes = match fs::read(&target_path) {
            Ok(b) => Some(b),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(WorkspaceError::io(&target_path, e)),
        };
        let before_hash = before_bytes.as_deref().map(sha256_bytes);

        if let Some(ref req) = op.required_before_hash {
            if req != &before_hash {
                return Err(WorkspaceError::PreconditionMismatch {
                    rel_path: norm,
                    expected: req.clone(),
                    actual: before_hash,
                });
            }
        }

        if let Some((patch, undo)) = op.journal_patch.take() {
            op.new_content = patch.apply(before_bytes.as_deref(), undo);
        }
        op.rel_path = norm;
        op.after_hash = op.new_content.as_ref().map(|bytes| sha256_bytes(bytes));
        op.before_bytes = before_bytes;
        op.before_hash = before_hash;
        op.has_written = false;
    }
    plan.ops.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    // 2. Apply each operation directly with atomic temp-file replacement or synced unlink.
    //    For writes, prepare (create/write/flush/sync) the replacement temp file FIRST, then
    //    recheck containment & SHA-256 precondition IMMEDIATELY before `fs::rename`.
    //    If a later op fails after earlier ops mutated disk, revert the already-updated files.
    for idx in 0..plan.ops.len() {
        let parent_to_sync = match mutate_single_op_without_dir_sync(
            workspace_root,
            &plan.ops[idx],
            &mut before_commit_check_hook,
        ) {
            Ok(parent_opt) => parent_opt,
            Err(error) => {
                revert_applied_ops(workspace_root, &plan.ops);
                return Err(error);
            }
        };

        // Mark `has_written` IMMEDIATELY once `fs::rename` or `fs::remove_file` succeeds,
        // BEFORE `sync_dir(parent)`, so a directory-sync error also reverts already-updated files.
        plan.ops[idx].has_written = true;

        if let Some(parent) = parent_to_sync {
            if let Err(error) = sync_dir(&parent) {
                revert_applied_ops(workspace_root, &plan.ops);
                return Err(error);
            }
        }
    }

    let files = plan
        .ops
        .into_iter()
        .map(|op| FileChange {
            rel_path: op.rel_path,
            before_hash: op.before_hash,
            before_content: op.before_bytes.map(Arc::new),
            after_hash: op.after_hash,
            after_content: op.new_content,
        })
        .collect();
    Ok(WriteReceipt { tx_id, files })
}

fn mutate_single_op_without_dir_sync<F>(
    workspace_root: &Path,
    op: &FileWriteOp,
    before_commit_check_hook: &mut F,
) -> WorkspaceResult<Option<PathBuf>>
where
    F: FnMut(&str, &Path),
{
    let target_path = resolve_contained_path(workspace_root, &op.rel_path, None)?;

    if let Some(ref new_bytes) = op.new_content {
        let parent = atomic_replace_without_dir_sync(&target_path, new_bytes, || {
            before_commit_check_hook(&op.rel_path, &target_path);
            let rechecked = resolve_contained_path(workspace_root, &op.rel_path, None)?;
            if rechecked != target_path {
                return Err(WorkspaceError::UnsafePath {
                    path: op.rel_path.clone(),
                    reason: "target path resolution changed before rename".to_string(),
                });
            }
            let current_hash = sha256_file(&rechecked)?;
            if current_hash != op.before_hash {
                return Err(WorkspaceError::ExternalConflict {
                    rel_path: op.rel_path.clone(),
                    expected: op.before_hash.clone(),
                    actual: current_hash,
                });
            }
            Ok(())
        })?;
        Ok(Some(parent))
    } else {
        before_commit_check_hook(&op.rel_path, &target_path);
        let rechecked = resolve_contained_path(workspace_root, &op.rel_path, None)?;
        let current_hash = sha256_file(&rechecked)?;
        if current_hash != op.before_hash {
            return Err(WorkspaceError::ExternalConflict {
                rel_path: op.rel_path.clone(),
                expected: op.before_hash.clone(),
                actual: current_hash,
            });
        }
        match fs::remove_file(&rechecked) {
            Ok(()) => {
                let parent = match rechecked.parent() {
                    Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
                    _ => PathBuf::from("."),
                };
                Ok(Some(parent))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(WorkspaceError::io(&rechecked, e)),
        }
    }
}

/// Best-effort rollback of already-applied on-disk operations in reverse order.
/// Only reverts a file if its on-disk hash still matches `after_hash` so concurrent external edits
/// are never blindly overwritten.
fn revert_applied_ops(workspace_root: &Path, ops: &[FileWriteOp]) {
    for op in ops.iter().rev().filter(|op| op.has_written) {
        let Ok(target_path) = resolve_contained_path(workspace_root, &op.rel_path, None) else {
            continue;
        };

        let revert_res: WorkspaceResult<Option<PathBuf>> =
            if let Some(ref orig_bytes) = op.before_bytes {
                atomic_replace_without_dir_sync(&target_path, orig_bytes, || {
                    let rechecked = resolve_contained_path(workspace_root, &op.rel_path, None)?;
                    if rechecked != target_path {
                        return Err(WorkspaceError::UnsafePath {
                            path: op.rel_path.clone(),
                            reason: "target path resolution changed before revert rename"
                                .to_string(),
                        });
                    }
                    let current_hash = sha256_file(&rechecked)?;
                    if current_hash != op.after_hash {
                        return Err(WorkspaceError::ExternalConflict {
                            rel_path: op.rel_path.clone(),
                            expected: op.after_hash.clone(),
                            actual: current_hash,
                        });
                    }
                    Ok(())
                })
                .map(Some)
            } else {
                (|| -> WorkspaceResult<Option<PathBuf>> {
                    let rechecked = resolve_contained_path(workspace_root, &op.rel_path, None)?;
                    let current_hash = sha256_file(&rechecked)?;
                    if current_hash != op.after_hash {
                        return Err(WorkspaceError::ExternalConflict {
                            rel_path: op.rel_path.clone(),
                            expected: op.after_hash.clone(),
                            actual: current_hash,
                        });
                    }
                    match fs::remove_file(&rechecked) {
                        Ok(()) => {
                            let parent = match rechecked.parent() {
                                Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
                                _ => PathBuf::from("."),
                            };
                            Ok(Some(parent))
                        }
                        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                        Err(e) => Err(WorkspaceError::io(&rechecked, e)),
                    }
                })()
            };

        if let Ok(Some(parent)) = revert_res {
            // Best-effort directory sync: the file itself has already been restored/removed
            // on disk (even if `parent` is mode `0300` where `sync_dir` fails with EACCES).
            let _ = sync_dir(&parent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rejects_case_insensitive_duplicate_targets_before_touching_disk() {
        let dir = TempDir::new().unwrap();
        let plan = WritePlan::new()
            .write_file("ALPHA.toml", b"first".to_vec(), Some(None))
            .write_file("alpha.toml", b"second".to_vec(), Some(None));

        let err = plan.apply(dir.path()).unwrap_err();
        assert!(matches!(err, WorkspaceError::SchemaValidation { .. }));

        let entries: Vec<_> = fs::read_dir(dir.path()).unwrap().collect();
        assert!(
            entries.is_empty(),
            "zero files may be created on duplicate-target rejection"
        );
    }

    #[test]
    fn detects_external_edit_right_before_rename_and_cleans_temp_file() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("journals/2026-05.toml");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, b"original-content").unwrap();

        let plan = WritePlan::new().write_file(
            "journals/2026-05.toml",
            b"new-in-app-content".to_vec(),
            Some(Some(sha256_bytes(b"original-content"))),
        );

        let mut saw_temp_file = false;
        let err = apply_write_plan_inner(dir.path(), plan, |rel, path| {
            assert_eq!(rel, "journals/2026-05.toml");
            // Prove the replacement temp file was ALREADY created & synced before the check runs!
            let tmp_exists = fs::read_dir(path.parent().unwrap())
                .unwrap()
                .filter_map(Result::ok)
                .any(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    name.starts_with(".2026-05.toml.") && name.ends_with(".tmp")
                });
            saw_temp_file = tmp_exists;
            // Simulate an external process saving while temp file was being prepared!
            fs::write(path, b"external-concurrent-edit").unwrap();
        })
        .unwrap_err();

        assert!(
            saw_temp_file,
            "before_rename check must execute AFTER temp file preparation"
        );
        assert!(matches!(
            err,
            WorkspaceError::ExternalConflict { ref rel_path, .. } if rel_path == "journals/2026-05.toml"
        ));
        assert_eq!(
            fs::read(&target).unwrap(),
            b"external-concurrent-edit",
            "external save during temp-file preparation must NOT be overwritten"
        );

        // Temp file MUST be cleaned up!
        let remaining: Vec<String> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(remaining, vec!["2026-05.toml".to_string()]);
    }

    #[test]
    fn detects_external_edit_right_before_unlink() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("journals/2026-05.toml");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, b"original-content").unwrap();

        let plan = WritePlan::new().delete_file(
            "journals/2026-05.toml",
            Some(Some(sha256_bytes(b"original-content"))),
        );

        let err = apply_write_plan_inner(dir.path(), plan, |_rel, path| {
            fs::write(path, b"external-edit-before-delete").unwrap();
        })
        .unwrap_err();

        assert!(matches!(
            err,
            WorkspaceError::ExternalConflict { ref rel_path, .. } if rel_path == "journals/2026-05.toml"
        ));
        assert_eq!(
            fs::read(&target).unwrap(),
            b"external-edit-before-delete",
            "external edit before unlink must NOT be deleted"
        );
    }

    #[test]
    fn mid_plan_failure_reverts_earlier_created_modified_and_deleted_files() {
        let dir = TempDir::new().unwrap();
        let existing = dir.path().join("a_existing.toml");
        fs::write(&existing, b"orig-a").unwrap();
        let to_delete = dir.path().join("b_deleted.toml");
        fs::write(&to_delete, b"orig-b-deleted").unwrap();
        let second_target = dir.path().join("d_second.toml");
        fs::write(&second_target, b"orig-d").unwrap();

        let plan = WritePlan::new()
            .write_file(
                "a_existing.toml",
                b"updated-a".to_vec(),
                Some(Some(sha256_bytes(b"orig-a"))),
            )
            .delete_file("b_deleted.toml", Some(Some(sha256_bytes(b"orig-b-deleted"))))
            .write_file("c_created.toml", b"created-c".to_vec(), Some(None))
            .write_file(
                "d_second.toml",
                b"updated-d".to_vec(),
                Some(Some(sha256_bytes(b"orig-d"))),
            );

        let existing_clone = existing.clone();
        let to_delete_clone = to_delete.clone();
        let created_path = dir.path().join("c_created.toml");
        let mut earlier_ops_landed = false;

        // Fail on op 3 (`d_second.toml`) via an external modification right before rename!
        let err = apply_write_plan_inner(dir.path(), plan, |rel, path| {
            if rel == "d_second.toml" {
                earlier_ops_landed = fs::read(&existing_clone).ok().as_deref() == Some(b"updated-a")
                    && !to_delete_clone.exists()
                    && created_path.exists();
                fs::write(path, b"external-d").unwrap();
            }
        })
        .unwrap_err();

        assert!(
            earlier_ops_landed,
            "earlier ops should have landed on disk before final op failed"
        );
        assert!(matches!(
            err,
            WorkspaceError::ExternalConflict { ref rel_path, .. } if rel_path == "d_second.toml"
        ));

        // Earlier ops MUST be reverted cleanly on disk!
        assert_eq!(fs::read(&existing).unwrap(), b"orig-a");
        assert_eq!(fs::read(&to_delete).unwrap(), b"orig-b-deleted");
        assert!(!dir.path().join("c_created.toml").exists());
        assert_eq!(fs::read(&second_target).unwrap(), b"external-d");
    }

    #[test]
    fn mid_plan_revert_preserves_external_edit_on_earlier_file() {
        let dir = TempDir::new().unwrap();
        let first = dir.path().join("a_first.toml");
        let second = dir.path().join("b_second.toml");
        fs::write(&first, b"orig-a").unwrap();
        fs::write(&second, b"orig-b").unwrap();

        let plan = WritePlan::new()
            .write_file(
                "a_first.toml",
                b"updated-a".to_vec(),
                Some(Some(sha256_bytes(b"orig-a"))),
            )
            .write_file(
                "b_second.toml",
                b"updated-b".to_vec(),
                Some(Some(sha256_bytes(b"orig-b"))),
            );

        let first_clone = first.clone();
        let err = apply_write_plan_inner(dir.path(), plan, |rel, path| {
            if rel == "b_second.toml" {
                // External actor edited BOTH files after a_first.toml landed!
                fs::write(&first_clone, b"external-a").unwrap();
                fs::write(path, b"external-b").unwrap();
            }
        })
        .unwrap_err();

        assert!(matches!(
            err,
            WorkspaceError::ExternalConflict { ref rel_path, .. } if rel_path == "b_second.toml"
        ));
        assert_eq!(fs::read(&first).unwrap(), b"external-a");
        assert_eq!(fs::read(&second).unwrap(), b"external-b");
    }
}

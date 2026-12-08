use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::error::{SyncConflictKind, SyncConflictWarning, WorkspaceError, WorkspaceResult};

/// Classify a filename if it matches known cloud-sync conflict artifact patterns:
/// - `*sync-conflict*` (Syncthing)
/// - `*conflicted copy*` (Dropbox / Nextcloud / OneDrive)
/// - `*.icloud` (macOS iCloud placeholder)
pub fn classify_sync_conflict_name(file_name: &str) -> Option<SyncConflictKind> {
    let lower = file_name.to_ascii_lowercase();
    if lower.contains("sync-conflict") {
        Some(SyncConflictKind::Syncthing)
    } else if lower.contains("conflicted copy") {
        Some(SyncConflictKind::ConflictedCopy)
    } else if lower.ends_with(".icloud") {
        Some(SyncConflictKind::ICloudPlaceholder)
    } else {
        None
    }
}

/// Validate a relative path listed in `workspace.toml` (e.g. `journals/2026-05.toml`).
/// Rejects path traversal (`..`), `.` segments, absolute paths, backslashes, and sync-conflict filenames.
pub fn validate_managed_rel_path(rel_path: &str, required_prefix: Option<&str>) -> WorkspaceResult<String> {
    if rel_path.is_empty() {
        return Err(WorkspaceError::UnsafePath {
            path: rel_path.to_string(),
            reason: "path must not be empty".to_string(),
        });
    }
    if rel_path.contains('\\') {
        return Err(WorkspaceError::UnsafePath {
            path: rel_path.to_string(),
            reason: "use forward slashes '/' in workspace manifest paths".to_string(),
        });
    }
    if rel_path.starts_with('/')
        || rel_path.ends_with('/')
        || rel_path
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(WorkspaceError::UnsafePath {
            path: rel_path.to_string(),
            reason: "path must not contain empty, '.', '..', or leading/trailing '/' segments"
                .to_string(),
        });
    }

    let p = Path::new(rel_path);
    if p.is_absolute() {
        return Err(WorkspaceError::UnsafePath {
            path: rel_path.to_string(),
            reason: "managed path must be relative to workspace root".to_string(),
        });
    }

    let mut normalized_parts = Vec::new();
    for comp in p.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_str().ok_or_else(|| WorkspaceError::UnsafePath {
                    path: rel_path.to_string(),
                    reason: "non-UTF-8 path component".to_string(),
                })?;
                if classify_sync_conflict_name(s).is_some() {
                    return Err(WorkspaceError::UnsafePath {
                        path: rel_path.to_string(),
                        reason: "sync-conflict artifact cannot be listed as a managed file".to_string(),
                    });
                }
                normalized_parts.push(s);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) | Component::CurDir => {
                return Err(WorkspaceError::UnsafePath {
                    path: rel_path.to_string(),
                    reason: "path traversal, '.' segment, or root prefix is forbidden".to_string(),
                });
            }
        }
    }

    if normalized_parts.is_empty() {
        return Err(WorkspaceError::UnsafePath {
            path: rel_path.to_string(),
            reason: "path resolved to empty".to_string(),
        });
    }

    let normalized = normalized_parts.join("/");
    if let Some(prefix) = required_prefix {
        if !normalized.starts_with(prefix) {
            return Err(WorkspaceError::UnsafePath {
                path: rel_path.to_string(),
                reason: format!("path must reside under `{prefix}`"),
            });
        }
    }

    Ok(normalized)
}

/// Resolve `rel_path` strictly inside `base_root`, rejecting:
/// - path traversal / unsafe relative paths
/// - any symlink component along the path (whether directory or leaf file)
/// - any canonicalized existing prefix escaping `base_root`
pub fn resolve_contained_path(
    base_root: &Path,
    rel_path: &str,
    required_prefix: Option<&str>,
) -> WorkspaceResult<PathBuf> {
    let normalized = validate_managed_rel_path(rel_path, required_prefix)?;
    let canonical_root = fs::canonicalize(base_root).map_err(|e| WorkspaceError::io(base_root, e))?;

    let mut cur = canonical_root.clone();
    for part in normalized.split('/') {
        cur.push(part);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(WorkspaceError::UnsafePath {
                        path: rel_path.to_string(),
                        reason: format!("symlink `{}` is forbidden inside workspace", cur.display()),
                    });
                }
                let canonical_cur =
                    fs::canonicalize(&cur).map_err(|e| WorkspaceError::io(&cur, e))?;
                if !canonical_cur.starts_with(&canonical_root) {
                    return Err(WorkspaceError::UnsafePath {
                        path: rel_path.to_string(),
                        reason: "resolved path escapes workspace root".to_string(),
                    });
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                // Non-existent suffix is safe because every existing ancestor was verified non-symlink
                // inside `canonical_root`, and remaining segments are validated `Component::Normal`.
            }
            Err(e) => return Err(WorkspaceError::io(&cur, e)),
        }
    }

    Ok(cur)
}

/// Verify that every path component from `base_root` down to `candidate` is NOT a symlink
/// (checking every existing ancestor including dangling symlinks) and stays strictly inside `base_root`.
pub fn ensure_contained_existing_path(base_root: &Path, candidate: &Path) -> WorkspaceResult<PathBuf> {
    let canonical_root = fs::canonicalize(base_root).map_err(|e| WorkspaceError::io(base_root, e))?;
    let rel = candidate
        .strip_prefix(base_root)
        .or_else(|_| candidate.strip_prefix(&canonical_root))
        .map_err(|_| WorkspaceError::UnsafePath {
            path: candidate.display().to_string(),
            reason: "state path is not under workspace root".to_string(),
        })?;

    let mut cur = canonical_root.clone();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            return Err(WorkspaceError::UnsafePath {
                                path: cur.display().to_string(),
                                reason: "symlink is forbidden in workspace state path".to_string(),
                            });
                        }
                        let canonical =
                            fs::canonicalize(&cur).map_err(|e| WorkspaceError::io(&cur, e))?;
                        if !canonical.starts_with(&canonical_root) {
                            return Err(WorkspaceError::UnsafePath {
                                path: cur.display().to_string(),
                                reason: "path escapes workspace root".to_string(),
                            });
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(WorkspaceError::io(&cur, e)),
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(WorkspaceError::UnsafePath {
                    path: candidate.display().to_string(),
                    reason: "traversal forbidden in workspace state path".to_string(),
                });
            }
        }
    }

    Ok(cur)
}

/// Recursively scan a workspace directory for sync-conflict copies, skipping `.ledger-state/`, `.git/`,
/// and never following symlinks. Results are returned in deterministic sorted order by `rel_path`.
pub fn scan_sync_conflicts(workspace_root: &Path) -> WorkspaceResult<Vec<SyncConflictWarning>> {
    let mut warnings = Vec::new();
    match fs::symlink_metadata(workspace_root) {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(warnings),
        Err(e) => return Err(WorkspaceError::io(workspace_root, e)),
    }
    scan_dir_recursive(workspace_root, workspace_root, &mut warnings)?;
    warnings.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(warnings)
}

fn scan_dir_recursive(
    root: &Path,
    dir: &Path,
    out: &mut Vec<SyncConflictWarning>,
) -> WorkspaceResult<()> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(WorkspaceError::io(dir, e)),
    };

    for entry_res in entries {
        let entry = entry_res.map_err(|e| WorkspaceError::io(dir, e))?;
        let path = entry.path();
        let file_name = entry.file_name();
        let name_str = file_name.to_string_lossy();

        // Skip internal runtime/VCS state directories.
        if name_str == ".ledger-state" || name_str == ".git" {
            continue;
        }

        let rel_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        if let Some(kind) = classify_sync_conflict_name(&name_str) {
            let message = format!(
                "Detected cloud sync conflict file `{rel_path}` ({kind:?}); excluded from ledger calculations. Please inspect and resolve manually."
            );
            out.push(SyncConflictWarning {
                rel_path,
                kind,
                message,
            });
            continue;
        }

        let file_type = entry.file_type().map_err(|e| WorkspaceError::io(&path, e))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            scan_dir_recursive(root, &path, out)?;
        }
    }

    Ok(())
}

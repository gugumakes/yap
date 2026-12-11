use std::path::PathBuf;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Kind of cloud-sync conflict artifact detected in the workspace directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncConflictKind {
    /// Syncthing conflict file (`*sync-conflict*`).
    Syncthing,
    /// Dropbox / Nextcloud / OneDrive conflicted copy (`*conflicted copy*`).
    ConflictedCopy,
    /// macOS iCloud placeholder file (`*.icloud`).
    ICloudPlaceholder,
}

/// High-priority warning emitted when a sync-conflict copy is detected on disk.
/// Conflict files are NEVER automatically loaded into ledger accounting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncConflictWarning {
    pub rel_path: String,
    pub kind: SyncConflictKind,
    pub message: String,
}

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("I/O error at {path:?}: {source}")]
    Io {
        path: Option<PathBuf>,
        #[source]
        source: std::io::Error,
    },

    #[error("Workspace is already locked by another process: {0}")]
    AlreadyLocked(PathBuf),

    #[error("TOML parse error in {file}: {message}")]
    TomlParse { file: String, message: String },

    #[error("Schema validation error in {file}: {message}")]
    SchemaValidation { file: String, message: String },

    #[error("Unsafe or disallowed managed path `{path}`: {reason}")]
    UnsafePath { path: String, reason: String },

    #[error("Precondition hash mismatch on `{rel_path}`: expected {expected:?}, found {actual:?}")]
    PreconditionMismatch {
        rel_path: String,
        expected: Option<String>,
        actual: Option<String>,
    },

    #[error("External file conflict during commit on `{rel_path}`: expected {expected:?}, found {actual:?}")]
    ExternalConflict {
        rel_path: String,
        expected: Option<String>,
        actual: Option<String>,
    },

    #[error("Cannot mutate workspace while in Invalid state ({diagnostic_count} diagnostics); resolve errors first")]
    WorkspaceInvalid { diagnostic_count: usize },

    #[error("Workspace opened in read-only mode (acquire_lock = false); mutations are forbidden")]
    ReadOnlyMode,

    #[error("{0}")]
    ExternalWriteLocked(String),

    #[error("Undo/Redo refused because `{rel_path}` changed externally (expected hash {expected:?}, actual {actual:?})")]
    UndoPreconditionFailed {
        rel_path: String,
        expected: Option<String>,
        actual: Option<String>,
    },

    #[error("Precondition failed: {0}")]
    PreconditionFailed(String),

    #[error("Nothing to undo")]
    NothingToUndo,

    #[error("Nothing to redo")]
    NothingToRedo,

    #[error("Ledger validation failed: {0}")]
    ValidationFailed(String),

    #[error("Entity not found: {0}")]
    NotFound(String),

    #[error("Watcher error: {0}")]
    Watcher(String),
}

impl WorkspaceError {
    pub fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            path: Some(path.into()),
            source,
        }
    }

    pub fn io_plain(source: std::io::Error) -> Self {
        Self::Io { path: None, source }
    }
}

pub type WorkspaceResult<T> = Result<T, WorkspaceError>;

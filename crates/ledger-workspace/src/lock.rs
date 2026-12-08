use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use fs2::FileExt;

use crate::atomic::ensure_private_dir_synced;
use crate::conflict::ensure_contained_existing_path;
use crate::error::{WorkspaceError, WorkspaceResult};

/// Exclusive multi-instance OS file lock stored at `<workspace>/.ledger-state/app.lock`.
/// Dropping `WorkspaceFileLock` releases the OS lock automatically.
#[derive(Debug)]
pub struct WorkspaceFileLock {
    lock_path: PathBuf,
    file: File,
}

impl WorkspaceFileLock {
    /// Acquire a non-blocking exclusive lock on `<workspace_root>/.ledger-state/app.lock`.
    /// Rejects symlinks on `.ledger-state` and `app.lock` (using `O_NOFOLLOW` on Unix).
    /// Returns `WorkspaceError::AlreadyLocked` if another process holds the lock.
    pub fn acquire(workspace_root: &Path) -> WorkspaceResult<Self> {
        let state_dir = workspace_root.join(".ledger-state");
        ensure_contained_existing_path(workspace_root, &state_dir)?;
        ensure_private_dir_synced(&state_dir)?;

        let lock_path = state_dir.join("app.lock");
        ensure_contained_existing_path(workspace_root, &lock_path)?;

        let mut opts = OpenOptions::new();
        opts.create(true).truncate(false).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = opts.open(&lock_path).map_err(|e| {
            #[cfg(unix)]
            if e.raw_os_error() == Some(libc::ELOOP) {
                return WorkspaceError::UnsafePath {
                    path: lock_path.display().to_string(),
                    reason: "app.lock must not be a symlink".to_string(),
                };
            }
            WorkspaceError::io(&lock_path, e)
        })?;

        file.try_lock_exclusive().map_err(|e| {
            // fs2 returns WouldBlock (Unix EWOULDBLOCK/EAGAIN, Windows ERROR_LOCK_VIOLATION)
            // when another process/handle already holds the exclusive lock.
            if e.kind() == std::io::ErrorKind::WouldBlock
                || e.raw_os_error() == Some(33) // ERROR_LOCK_VIOLATION on Windows
                || e.raw_os_error() == Some(35) // EAGAIN on macOS
                || e.raw_os_error() == Some(11) // EAGAIN on Linux
            {
                WorkspaceError::AlreadyLocked(lock_path.clone())
            } else {
                WorkspaceError::io(&lock_path, e)
            }
        })?;

        // Record owning PID for diagnostics (best-effort).
        let _ = file.set_len(0);
        let _ = writeln!(file, "pid={}", std::process::id());
        let _ = file.flush();

        Ok(Self { lock_path, file })
    }

    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }
}

impl Drop for WorkspaceFileLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

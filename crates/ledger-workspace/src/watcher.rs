use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::event::AccessKind;
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use crate::error::{WorkspaceError, WorkspaceResult};
use crate::manager::WorkspaceStatus;

/// Outcome of a lock-coordinated quiescent watcher check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatcherReloadOutcome {
    /// On-disk managed file hashes and sync-conflict list matched our published state (self-write).
    IgnoredSelfWrite,
    /// External change detected and reloaded into a new `Valid` snapshot version.
    ReloadedValid { version: u64, conflict_count: usize },
    /// External change detected and workspace transitioned to `Invalid` (LKG preserved).
    ReloadedInvalid { version: u64, diagnostic_count: usize, conflict_count: usize },
}

/// Event emitted to UI/subscribers whenever the workspace state changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceEvent {
    SnapshotPublished {
        version: u64,
    },
    ValidityChanged {
        version: u64,
        status: WorkspaceStatus,
    },
}

/// Quiescent `notify`-based filesystem watcher that ignores `.ledger-state/` and `.git/`,
/// coalesces bursts of OS file events until `quiescence` elapses without new events,
/// and invokes a lock-coordinated reload callback.
pub struct WorkspaceWatcher {
    _watcher: RecommendedWatcher,
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl WorkspaceWatcher {
    /// Start watching `workspace_root` recursively.
    /// `on_quiescent` is invoked on a dedicated background thread after `quiescence` of silence
    /// following any relevant filesystem event outside `.ledger-state/` and `.git/`.
    pub fn start<F>(
        workspace_root: &Path,
        quiescence: Duration,
        mut on_quiescent: F,
    ) -> WorkspaceResult<Self>
    where
        F: FnMut() -> WatcherReloadOutcome + Send + 'static,
    {
        let root_canonical = workspace_root
            .canonicalize()
            .unwrap_or_else(|_| workspace_root.to_path_buf());
        let root_raw = workspace_root.to_path_buf();

        let (tx, rx) = mpsc::channel();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);

        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                // Filter before queuing so a stream of reads cannot delay a pending reload.
                if let Ok(event) = res {
                    if !is_relevant_event(&event, &root_raw, &root_canonical) {
                        return;
                    }
                }
                // Backend errors also trigger a safe re-check after quiescence.
                let _ = tx.send(());
            },
            Config::default(),
        )
        .map_err(|e| WorkspaceError::Watcher(e.to_string()))?;

        watcher
            .watch(workspace_root, RecursiveMode::Recursive)
            .map_err(|e| WorkspaceError::Watcher(e.to_string()))?;

        let worker = thread::Builder::new()
            .name("ledger-workspace-watcher".to_string())
            .spawn(move || {
                let poll_step = Duration::from_millis(20).min(quiescence.max(Duration::from_millis(5)));
                let mut dirty_since: Option<Instant> = None;

                while !stop_clone.load(Ordering::Acquire) {
                    match rx.recv_timeout(poll_step) {
                        Ok(()) => dirty_since = Some(Instant::now()),
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if let Some(last) = dirty_since {
                                if last.elapsed() >= quiescence {
                                    dirty_since = None;
                                    let _ = on_quiescent();
                                }
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .map_err(|e| WorkspaceError::Watcher(e.to_string()))?;

        Ok(Self {
            _watcher: watcher,
            stop_flag,
            worker: Some(worker),
        })
    }

    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

fn is_relevant_event(event: &Event, root_raw: &PathBuf, root_canonical: &PathBuf) -> bool {
    if event.need_rescan() {
        return true;
    }
    // On Linux, hashing the workspace emits Open(Any) for every file. Treating
    // these as changes would schedule another check after every check.
    if matches!(event.kind, EventKind::Access(AccessKind::Open(_))) {
        return false;
    }
    if event.paths.is_empty() {
        return true;
    }
    event.paths.iter().any(|p| {
        let rel = p
            .strip_prefix(root_canonical)
            .or_else(|_| p.strip_prefix(root_raw))
            .unwrap_or(p);

        for comp in rel.components() {
            let s = comp.as_os_str().to_string_lossy();
            if s == ".ledger-state" || s == ".git" {
                return false;
            }
            // Ignore our own atomic temp files while being written.
            if s.starts_with('.') && s.ends_with(".tmp") {
                return false;
            }
        }
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessMode, Flag};

    #[test]
    fn ignore_plain_opens_but_keep_rescans_and_write_closes() {
        let root = PathBuf::from("workspace");
        let path = root.join("workspace.toml");
        let relevant = |event: &Event| is_relevant_event(event, &root, &root);

        for mode in [AccessMode::Any, AccessMode::Read] {
            let open = Event::new(EventKind::Access(AccessKind::Open(mode))).add_path(path.clone());
            assert!(!relevant(&open));
            assert!(relevant(&open.set_flag(Flag::Rescan)));
        }
        let close = Event::new(EventKind::Access(AccessKind::Close(AccessMode::Write)));
        assert!(relevant(&close.add_path(path)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reading_files_during_a_check_does_not_schedule_another_check() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace.toml");
        std::fs::write(&path, "before").unwrap();
        let (tx, rx) = mpsc::channel();
        let watched = path.clone();
        let _watcher = WorkspaceWatcher::start(dir.path(), Duration::from_millis(50), move || {
            tx.send(std::fs::read_to_string(&watched).unwrap()).unwrap();
            WatcherReloadOutcome::IgnoredSelfWrite
        })
        .unwrap();

        std::fs::write(path, "after").unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap(), "after");
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(300)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
    }
}

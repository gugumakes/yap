pub mod cli;
pub mod external;

use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use chrono::Local;
use ledger_workspace::{
    atomic_write_file, compute_managed_file_hashes, ensure_private_dir_synced, OpenOptions,
    WorkspaceManager, WorkspaceStatus,
};
use serde::{Deserialize, Serialize};

use crate::dto::{
    GitBackupPhaseDto, GitBackupSettingsDto, GitBackupStatusDto, GitConflictKindDto,
    GitDivergenceInfoDto, GitResolutionActionDto,
};
use crate::git_backup::cli::{
    detect_repo_topology_fs, ensure_gitignore, DryRunMergeOutcome, GitCliError, GitRunner,
    RepoInspection,
};

const SETTINGS_REL_DIR: &str = ".ledger-state";
const SETTINGS_FILE_NAME: &str = "git-backup.json";
const MAX_SUPPRESSED_VERSIONS: usize = 32;

pub const LOCK_MSG_MERGEABLE: &str = "Ledger edits are locked: Git history diverged from remote (clean merge available). Open Git Backup & Sync to merge or choose a side.";
pub const LOCK_MSG_CONFLICT: &str =
    "Ledger edits are locked: Git sync conflict detected. Open Git Backup & Sync to resolve.";
pub const LOCK_MSG_GENERIC: &str = "Ledger edits are locked until Git divergence is resolved.";

fn lock_reason_for_phase(phase: GitBackupPhaseDto) -> String {
    match phase {
        GitBackupPhaseDto::DivergedMergeable => LOCK_MSG_MERGEABLE.to_string(),
        GitBackupPhaseDto::DivergedConflict => LOCK_MSG_CONFLICT.to_string(),
        _ => LOCK_MSG_GENERIC.to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedGitBackupConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_debounce_seconds")]
    pub auto_commit_debounce_seconds: u32,
    #[serde(default = "default_sync_interval_minutes")]
    pub auto_sync_interval_minutes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_branch: Option<String>,
}

fn default_debounce_seconds() -> u32 {
    30
}

fn default_sync_interval_minutes() -> u32 {
    10
}

impl Default for PersistedGitBackupConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_commit_debounce_seconds: default_debounce_seconds(),
            auto_sync_interval_minutes: default_sync_interval_minutes(),
            last_sync_at: None,
            last_backup_branch: None,
        }
    }
}

pub fn validate_git_backup_settings(settings: &GitBackupSettingsDto) -> Result<(), String> {
    let d = settings.auto_commit_debounce_seconds;
    if d != 0 && !(5..=3600).contains(&d) {
        return Err(
            "autoCommitDebounceSeconds must be 0 (off) or between 5 and 3600 seconds.".to_string(),
        );
    }
    let m = settings.auto_sync_interval_minutes;
    if m != 0 && !(1..=1440).contains(&m) {
        return Err(
            "autoSyncIntervalMinutes must be 0 (off) or between 1 and 1440 minutes.".to_string(),
        );
    }
    Ok(())
}

fn settings_file_path(root: &Path) -> PathBuf {
    root.join(SETTINGS_REL_DIR).join(SETTINGS_FILE_NAME)
}

fn load_persisted_config(root: &Path) -> PersistedGitBackupConfig {
    let path = settings_file_path(root);
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(_) => return PersistedGitBackupConfig::default(),
    };
    let mut parsed: PersistedGitBackupConfig =
        serde_json::from_slice(&bytes).unwrap_or_default();
    if parsed.auto_commit_debounce_seconds != 0
        && !(5..=3600).contains(&parsed.auto_commit_debounce_seconds)
    {
        parsed.auto_commit_debounce_seconds = default_debounce_seconds();
    }
    if parsed.auto_sync_interval_minutes != 0
        && !(1..=1440).contains(&parsed.auto_sync_interval_minutes)
    {
        parsed.auto_sync_interval_minutes = default_sync_interval_minutes();
    }
    parsed
}

fn save_persisted_config(root: &Path, cfg: &PersistedGitBackupConfig) -> Result<(), String> {
    let dir = root.join(SETTINGS_REL_DIR);
    ensure_private_dir_synced(&dir)
        .map_err(|e| format!("failed to prepare .ledger-state directory: {e}"))?;
    let bytes = serde_json::to_vec_pretty(cfg)
        .map_err(|e| format!("failed to serialize git backup settings: {e}"))?;
    atomic_write_file(&dir.join(SETTINGS_FILE_NAME), &bytes)
        .map_err(|e| format!("failed to write git-backup.json: {e}"))
}

fn initial_placeholder_status(cfg: &PersistedGitBackupConfig) -> GitBackupStatusDto {
    GitBackupStatusDto {
        status_version: 1,
        phase: if cfg.enabled {
            GitBackupPhaseDto::Idle
        } else {
            GitBackupPhaseDto::Disabled
        },
        mutations_locked: false,
        settings: GitBackupSettingsDto {
            enabled: cfg.enabled,
            auto_commit_debounce_seconds: cfg.auto_commit_debounce_seconds,
            auto_sync_interval_minutes: cfg.auto_sync_interval_minutes,
        },
        git_available: false,
        git_version: None,
        repo_initialized: false,
        nested_in_parent_repo: false,
        parent_repo_root: None,
        branch: None,
        remote_name: None,
        remote_url: None,
        upstream_ref: None,
        identity_configured: false,
        user_name: None,
        user_email: None,
        has_uncommitted_changes: false,
        ahead: 0,
        behind: 0,
        last_commit_at: None,
        last_sync_at: cfg.last_sync_at.clone(),
        last_error: None,
        last_backup_branch: cfg.last_backup_branch.clone(),
        divergence: None,
    }
}

fn status_payload_eq(a: &GitBackupStatusDto, b: &GitBackupStatusDto) -> bool {
    let mut b_norm = b.clone();
    b_norm.status_version = a.status_version;
    *a == b_norm
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncTrigger {
    Manual,
    DebouncedCommit,
    Periodic,
}

enum WorkerCommand {
    DebounceReset,
    SettingsChanged,
    Stop,
}

enum FastForwardStep {
    Pulled { prev_head: String },
    BecameDiverged,
}

enum MergeStepError {
    Refused(String),
    RolledBack(String),
    RollbackFailed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReviewedDivergenceTips {
    head_oid: Option<String>,
    upstream_oid: Option<String>,
    in_progress_op: bool,
    merge_head_oid: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StickyRollbackLock {
    reason: String,
    head_oid: Option<String>,
}

type StatusListener = Arc<dyn Fn(GitBackupStatusDto) + Send + Sync>;

struct WorkerState {
    tx: Option<mpsc::Sender<WorkerCommand>>,
    handle: Option<JoinHandle<()>>,
}

struct ControllerInner {
    manager: WorkspaceManager,
    /// Serializes all Git inspection/commit/sync/resolution cycles for this workspace.
    op_lock: Mutex<()>,
    persisted: RwLock<PersistedGitBackupConfig>,
    status: RwLock<GitBackupStatusDto>,
    next_status_version: AtomicU64,
    last_commit_at: Mutex<Option<String>>,
    reviewed_divergence: Mutex<Option<ReviewedDivergenceTips>>,
    sticky_rollback_lock: Mutex<Option<StickyRollbackLock>>,
    suppressed_versions: Mutex<VecDeque<u64>>,
    stopping: Arc<AtomicBool>,
    next_listener_id: AtomicU64,
    listeners: Mutex<Vec<(u64, StatusListener)>>,
    worker: Mutex<WorkerState>,
}

/// Per-workspace Git backup & sync controller owned by `AppState`.
pub struct GitBackupController {
    inner: Arc<ControllerInner>,
}

impl Drop for GitBackupController {
    fn drop(&mut self) {
        self.stop();
    }
}

impl GitBackupController {
    pub fn new(manager: WorkspaceManager) -> Self {
        let cfg = load_persisted_config(manager.root());
        let initial_status = initial_placeholder_status(&cfg);
        let enabled = cfg.enabled;

        let controller = Self {
            inner: Arc::new(ControllerInner {
                manager,
                op_lock: Mutex::new(()),
                persisted: RwLock::new(cfg),
                status: RwLock::new(initial_status),
                next_status_version: AtomicU64::new(2),
                last_commit_at: Mutex::new(None),
                reviewed_divergence: Mutex::new(None),
                sticky_rollback_lock: Mutex::new(None),
                suppressed_versions: Mutex::new(VecDeque::new()),
                stopping: Arc::new(AtomicBool::new(false)),
                next_listener_id: AtomicU64::new(1),
                listeners: Mutex::new(Vec::new()),
                worker: Mutex::new(WorkerState {
                    tx: None,
                    handle: None,
                }),
            }),
        };

        // When Git Backup is already enabled for this workspace, inspect on open so any
        // pre-existing divergence or in-progress merge locks mutations immediately.
        if enabled {
            let _ = controller.refresh_status();
        }

        controller
    }

    /// Start the background debounce & periodic sync worker thread if not already running.
    pub fn start(&self) {
        let mut guard = self.inner.worker.lock().expect("git worker poisoned");
        if guard.handle.is_some() {
            return;
        }
        self.inner.stopping.store(false, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel::<WorkerCommand>();
        let weak = Arc::downgrade(&self.inner);

        if let Ok(handle) = thread::Builder::new()
            .name("yap-git-backup-worker".to_string())
            .spawn(move || run_worker_loop(weak, rx))
        {
            guard.tx = Some(tx);
            guard.handle = Some(handle);
        }
    }

    /// Stop and join the background worker thread before `WorkspaceManager` drops.
    pub fn stop(&self) {
        self.inner.stopping.store(true, Ordering::SeqCst);
        let handle = {
            let mut guard = self.inner.worker.lock().expect("git worker poisoned");
            if let Some(tx) = guard.tx.take() {
                let _ = tx.send(WorkerCommand::Stop);
            }
            guard.handle.take()
        };
        if let Some(h) = handle {
            let _ = h.join();
        }
    }

    pub fn clear_listeners(&self) {
        if let Ok(mut listeners) = self.inner.listeners.lock() {
            listeners.clear();
        }
    }

    pub fn subscribe<F>(&self, listener: F) -> u64
    where
        F: Fn(GitBackupStatusDto) + Send + Sync + 'static,
    {
        let id = self.inner.next_listener_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .listeners
            .lock()
            .expect("git listeners poisoned")
            .push((id, Arc::new(listener)));
        id
    }

    /// Return the latest cached status snapshot without spawning subprocesses.
    pub fn cached_status(&self) -> GitBackupStatusDto {
        self.inner
            .status
            .read()
            .expect("git status poisoned")
            .clone()
    }

    /// Fast-fail check before network I/O (e.g. `sync_latest_fx_rates`); authoritative serialization
    /// is enforced inside `WorkspaceManager`'s `io_lock` via `set_external_write_lock`.
    pub fn ensure_writable(&self) -> Result<(), String> {
        let st = self.inner.status.read().expect("git status poisoned");
        if !st.mutations_locked {
            return Ok(());
        }
        Err(lock_reason_for_phase(st.phase))
    }

    /// Invoked whenever `WorkspaceManager` publishes a new snapshot `version`.
    /// Suppresses ONLY exact snapshot versions generated by `GitBackupController`'s own reloads.
    pub fn notify_ledger_snapshot(&self, version: u64) {
        {
            let mut suppressed = self
                .inner
                .suppressed_versions
                .lock()
                .expect("suppressed_versions poisoned");
            if let Some(pos) = suppressed.iter().position(|&v| v == version) {
                suppressed.remove(pos);
                return;
            }
        }
        self.arm_debounce_if_enabled();
    }

    fn arm_debounce_if_enabled(&self) {
        let should_arm = {
            let cfg = self.inner.persisted.read().expect("persisted poisoned");
            cfg.enabled && cfg.auto_commit_debounce_seconds > 0
        };
        if !should_arm {
            return;
        }
        if let Ok(guard) = self.inner.worker.lock() {
            if let Some(ref tx) = guard.tx {
                let _ = tx.send(WorkerCommand::DebounceReset);
            }
        }
    }

    /// Inspect local Git state (read-only; never runs network `fetch` or `push`) and publish status.
    pub fn refresh_status(&self) -> GitBackupStatusDto {
        let _op = self.inner.op_lock.lock().expect("git op_lock poisoned");
        refresh_status_locked(&self.inner, None, false)
    }

    /// Opt-in Git initialization: checks parent repo nesting, initializes `.git` if absent,
    /// writes `.gitignore` ignoring `.ledger-state/`, persists settings FIRST, then enables Git backup.
    pub fn init_backup(&self, allow_nested: bool) -> Result<GitBackupStatusDto, String> {
        let _op = self.inner.op_lock.lock().expect("git op_lock poisoned");
        let root = self.inner.manager.root();

        let runner = match GitRunner::resolve() {
            Ok(r) => r,
            Err(_) => {
                let _ = refresh_status_locked(&self.inner, None, false);
                return Err(
                    "System git binary was not found on PATH. Install Git and try again."
                        .to_string(),
                );
            }
        };

        let topology = runner
            .detect_repo_topology(root)
            .map_err(|e| e.to_string())?;

        if !topology.repo_initialized && topology.nested_in_parent_repo && !allow_nested {
            let parent = topology
                .parent_repo_root
                .as_deref()
                .unwrap_or("a parent folder");
            return Err(format!(
                "Workspace is nested inside an existing Git repository at {parent}. Confirm nested initialization (allowNested) to create a standalone repository for this workspace."
            ));
        }

        self.inner
            .manager
            .with_io_lock(|| -> Result<(), GitCliError> {
                if !topology.repo_initialized {
                    runner.init_repo(root)?;
                } else {
                    ensure_gitignore(root, true)?;
                }
                Ok(())
            })
            .map_err(|e| e.to_string())?;

        let mut candidate = self
            .inner
            .persisted
            .read()
            .expect("persisted poisoned")
            .clone();
        candidate.enabled = true;
        save_persisted_config(root, &candidate)?;
        *self.inner.persisted.write().expect("persisted poisoned") = candidate;

        let status = refresh_status_locked(&self.inner, None, true);
        self.wake_worker_settings_changed();
        if status.has_uncommitted_changes
            && status.settings.auto_commit_debounce_seconds > 0
            && !status.mutations_locked
        {
            self.arm_debounce_if_enabled();
        }
        Ok(status)
    }

    /// Validate and persist adjustable settings (`enabled`, debounce seconds, sync interval minutes)
    /// to disk BEFORE mutating in-memory config or waking the worker.
    pub fn update_settings(
        &self,
        settings: GitBackupSettingsDto,
    ) -> Result<GitBackupStatusDto, String> {
        validate_git_backup_settings(&settings)?;
        let _op = self.inner.op_lock.lock().expect("git op_lock poisoned");
        let root = self.inner.manager.root();

        let mut candidate = self
            .inner
            .persisted
            .read()
            .expect("persisted poisoned")
            .clone();
        candidate.enabled = settings.enabled;
        candidate.auto_commit_debounce_seconds = settings.auto_commit_debounce_seconds;
        candidate.auto_sync_interval_minutes = settings.auto_sync_interval_minutes;
        save_persisted_config(root, &candidate)?;
        *self.inner.persisted.write().expect("persisted poisoned") = candidate;

        let status = refresh_status_locked(&self.inner, None, true);
        self.wake_worker_settings_changed();
        if status.settings.enabled
            && status.has_uncommitted_changes
            && status.settings.auto_commit_debounce_seconds > 0
            && !status.mutations_locked
        {
            self.arm_debounce_if_enabled();
        }
        Ok(status)
    }

    /// Run a full commit + fetch + fast-forward / push / divergence check immediately.
    pub fn sync_now(&self) -> Result<GitBackupStatusDto, String> {
        run_sync_cycle_on_inner(&self.inner, SyncTrigger::Manual)
    }

    /// Resolve a paused divergence using a lossless action (`Merge`, `KeepLocal`, or `UseRemote`).
    pub fn resolve_conflict(
        &self,
        action: GitResolutionActionDto,
    ) -> Result<GitBackupStatusDto, String> {
        resolve_conflict_on_inner(&self.inner, action)
    }

    fn wake_worker_settings_changed(&self) {
        if let Ok(guard) = self.inner.worker.lock() {
            if let Some(ref tx) = guard.tx {
                let _ = tx.send(WorkerCommand::SettingsChanged);
            }
        }
    }
}

fn apply_worker_command(
    cmd: WorkerCommand,
    inner: &ControllerInner,
    debounce_deadline: &mut Option<Instant>,
    periodic_deadline: &mut Option<Instant>,
) -> bool {
    match cmd {
        WorkerCommand::Stop => true,
        WorkerCommand::DebounceReset => {
            let cfg = inner.persisted.read().expect("persisted poisoned").clone();
            if cfg.enabled && cfg.auto_commit_debounce_seconds > 0 {
                *debounce_deadline = Some(
                    Instant::now() + Duration::from_secs(cfg.auto_commit_debounce_seconds as u64),
                );
            } else {
                *debounce_deadline = None;
            }
            false
        }
        WorkerCommand::SettingsChanged => {
            let cfg = inner.persisted.read().expect("persisted poisoned").clone();
            if !cfg.enabled || cfg.auto_commit_debounce_seconds == 0 {
                *debounce_deadline = None;
            } else if let Some(existing) = *debounce_deadline {
                let capped =
                    Instant::now() + Duration::from_secs(cfg.auto_commit_debounce_seconds as u64);
                *debounce_deadline = Some(existing.min(capped));
            }
            *periodic_deadline = periodic_interval_from_cfg(&cfg).map(|d| Instant::now() + d);
            false
        }
    }
}

fn run_worker_loop(weak: Weak<ControllerInner>, rx: mpsc::Receiver<WorkerCommand>) {
    let (mut debounce_deadline, mut periodic_deadline) = match weak.upgrade() {
        Some(inner) => {
            let cfg = inner.persisted.read().expect("persisted poisoned").clone();
            let st = inner.status.read().expect("git status poisoned").clone();
            let initial_debounce = if cfg.enabled
                && cfg.auto_commit_debounce_seconds > 0
                && st.has_uncommitted_changes
                && !st.mutations_locked
            {
                Some(Instant::now() + Duration::from_secs(cfg.auto_commit_debounce_seconds as u64))
            } else {
                None
            };
            let initial_periodic = periodic_interval_from_cfg(&cfg).map(|d| Instant::now() + d);
            (initial_debounce, initial_periodic)
        }
        None => return,
    };

    loop {
        let Some(inner) = weak.upgrade() else {
            break;
        };
        if inner.stopping.load(Ordering::Relaxed) {
            break;
        }

        // Always prioritize pending commands (especially `Stop`) BEFORE servicing expired deadlines.
        loop {
            match rx.try_recv() {
                Ok(cmd) => {
                    if apply_worker_command(
                        cmd,
                        &inner,
                        &mut debounce_deadline,
                        &mut periodic_deadline,
                    ) {
                        return;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return,
            }
        }

        if inner.stopping.load(Ordering::Relaxed) {
            break;
        }

        let next_deadline = match (debounce_deadline, periodic_deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        let now = Instant::now();
        if let Some(target) = next_deadline {
            if target <= now {
                let debounce_due = debounce_deadline.is_some_and(|d| d <= now);
                let periodic_due = periodic_deadline.is_some_and(|d| d <= now);

                if debounce_due {
                    debounce_deadline = None;
                }

                let locked = inner
                    .status
                    .read()
                    .expect("git status poisoned")
                    .mutations_locked;
                if !locked && !inner.stopping.load(Ordering::Relaxed) {
                    if debounce_due {
                        let _ = run_sync_cycle_on_inner(&inner, SyncTrigger::DebouncedCommit);
                    } else if periodic_due {
                        let _ = run_sync_cycle_on_inner(&inner, SyncTrigger::Periodic);
                    }
                }

                // Reschedule next periodic sync AFTER the active cycle completes.
                if periodic_due || debounce_due {
                    periodic_deadline = periodic_interval_for(&inner).map(|d| Instant::now() + d);
                }
                continue;
            }
        }

        drop(inner);

        let cmd_res = match next_deadline {
            Some(target) => {
                let wait = target.saturating_duration_since(Instant::now());
                rx.recv_timeout(wait)
            }
            None => rx
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };

        match cmd_res {
            Ok(cmd) => {
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                if apply_worker_command(
                    cmd,
                    &inner,
                    &mut debounce_deadline,
                    &mut periodic_deadline,
                ) {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // Loop back to the top so `rx.try_recv()` checks for `Stop` before running the due cycle.
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn periodic_interval_for(inner: &ControllerInner) -> Option<Duration> {
    let cfg = inner.persisted.read().expect("persisted poisoned");
    periodic_interval_from_cfg(&cfg)
}

fn periodic_interval_from_cfg(cfg: &PersistedGitBackupConfig) -> Option<Duration> {
    if cfg.enabled && cfg.auto_sync_interval_minutes > 0 {
        Some(Duration::from_secs(
            cfg.auto_sync_interval_minutes as u64 * 60,
        ))
    } else {
        None
    }
}

fn sync_manager_write_lock(inner: &ControllerInner, status: &GitBackupStatusDto) {
    let desired = if status.mutations_locked {
        Some(lock_reason_for_phase(status.phase))
    } else {
        None
    };
    if inner.manager.external_write_lock() != desired {
        inner.manager.set_external_write_lock(desired);
    }
}

fn publish_status(
    inner: &ControllerInner,
    mut next: GitBackupStatusDto,
    force_emit: bool,
) -> GitBackupStatusDto {
    sync_manager_write_lock(inner, &next);

    let (published, should_emit) = {
        let mut guard = inner.status.write().expect("git status poisoned");
        let changed = !status_payload_eq(&guard, &next);
        if changed || force_emit {
            let ver = inner.next_status_version.fetch_add(1, Ordering::SeqCst);
            next.status_version = ver;
            *guard = next.clone();
            (next, true)
        } else {
            next.status_version = guard.status_version;
            (next, false)
        }
    };

    if should_emit {
        let listeners: Vec<StatusListener> = inner
            .listeners
            .lock()
            .expect("git listeners poisoned")
            .iter()
            .map(|(_, cb)| Arc::clone(cb))
            .collect();
        for cb in listeners {
            cb(published.clone());
        }
    }

    published
}

fn suppress_reloaded_version(inner: &ControllerInner, version: u64, status: &WorkspaceStatus) {
    if !status.is_valid {
        return;
    }
    let mut suppressed = inner
        .suppressed_versions
        .lock()
        .expect("suppressed_versions poisoned");
    if suppressed.len() >= MAX_SUPPRESSED_VERSIONS {
        suppressed.pop_front();
    }
    suppressed.push_back(version);
}

fn with_io_lock_reload_suppressed<T, E>(
    inner: &ControllerInner,
    f: impl FnOnce() -> Result<T, E>,
) -> (Result<T, E>, WorkspaceStatus) {
    inner
        .manager
        .with_io_lock_and_reload_hook(f, |version, status| {
            suppress_reloaded_version(inner, version, status);
        })
}

fn build_settings_dto(cfg: &PersistedGitBackupConfig) -> GitBackupSettingsDto {
    GitBackupSettingsDto {
        enabled: cfg.enabled,
        auto_commit_debounce_seconds: cfg.auto_commit_debounce_seconds,
        auto_sync_interval_minutes: cfg.auto_sync_interval_minutes,
    }
}

#[allow(clippy::too_many_arguments)]
fn preserve_or_report_inspection_error(
    inner: &ControllerInner,
    cfg: &PersistedGitBackupConfig,
    prev: &GitBackupStatusDto,
    fallback_phase: GitBackupPhaseDto,
    git_available: bool,
    git_version: Option<String>,
    repo_initialized: bool,
    nested_in_parent_repo: bool,
    parent_repo_root: Option<String>,
    err_msg: String,
) -> GitBackupStatusDto {
    let settings = build_settings_dto(cfg);
    let last_commit_at = inner
        .last_commit_at
        .lock()
        .expect("last_commit_at poisoned")
        .clone()
        .or_else(|| prev.last_commit_at.clone());

    if prev.mutations_locked {
        let locked_phase = match prev.phase {
            GitBackupPhaseDto::DivergedMergeable | GitBackupPhaseDto::DivergedConflict => {
                prev.phase
            }
            _ => GitBackupPhaseDto::DivergedConflict,
        };
        let next = GitBackupStatusDto {
            status_version: 0,
            phase: locked_phase,
            mutations_locked: true,
            settings,
            git_available,
            git_version,
            repo_initialized,
            nested_in_parent_repo,
            parent_repo_root,
            branch: prev.branch.clone(),
            remote_name: prev.remote_name.clone(),
            remote_url: prev.remote_url.clone(),
            upstream_ref: prev.upstream_ref.clone(),
            identity_configured: prev.identity_configured,
            user_name: prev.user_name.clone(),
            user_email: prev.user_email.clone(),
            has_uncommitted_changes: prev.has_uncommitted_changes,
            ahead: prev.ahead,
            behind: prev.behind,
            last_commit_at,
            last_sync_at: cfg.last_sync_at.clone(),
            last_error: Some(err_msg),
            last_backup_branch: cfg.last_backup_branch.clone(),
            divergence: prev.divergence.clone(),
        };
        return publish_status(inner, next, false);
    }

    let next = GitBackupStatusDto {
        status_version: 0,
        phase: fallback_phase,
        mutations_locked: false,
        settings,
        git_available,
        git_version,
        repo_initialized,
        nested_in_parent_repo,
        parent_repo_root,
        branch: None,
        remote_name: None,
        remote_url: None,
        upstream_ref: None,
        identity_configured: false,
        user_name: None,
        user_email: None,
        has_uncommitted_changes: false,
        ahead: 0,
        behind: 0,
        last_commit_at,
        last_sync_at: cfg.last_sync_at.clone(),
        last_error: Some(err_msg),
        last_backup_branch: cfg.last_backup_branch.clone(),
        divergence: None,
    };
    publish_status(inner, next, false)
}

/// Inspect local disk Git state while caller holds `inner.op_lock`.
fn refresh_status_locked(
    inner: &ControllerInner,
    override_phase_error: Option<(GitBackupPhaseDto, String)>,
    clear_error: bool,
) -> GitBackupStatusDto {
    let root = inner.manager.root();
    let cfg = inner.persisted.read().expect("persisted poisoned").clone();
    let prev = inner.status.read().expect("git status poisoned").clone();
    let settings = build_settings_dto(&cfg);
    let recorded_commit_at = inner
        .last_commit_at
        .lock()
        .expect("last_commit_at poisoned")
        .clone();

    // Finding 9: When disabled, NEVER run `inspect_repo` or repo-scoped Git commands inside `root`.
    // Probe `git --version` in `std::env::temp_dir()` and check `.git` existence via `fs::metadata` only.
    if !cfg.enabled {
        *inner
            .reviewed_divergence
            .lock()
            .expect("reviewed_divergence poisoned") = None;
        *inner
            .sticky_rollback_lock
            .lock()
            .expect("sticky_rollback_lock poisoned") = None;
        let temp_dir = std::env::temp_dir();
        let git_version = GitRunner::resolve()
            .ok()
            .and_then(|r| r.version(&temp_dir).ok());
        let git_available = git_version.is_some();
        let fs_topology = detect_repo_topology_fs(root);

        let next = GitBackupStatusDto {
            status_version: 0,
            phase: GitBackupPhaseDto::Disabled,
            mutations_locked: false,
            settings,
            git_available,
            git_version,
            repo_initialized: fs_topology.repo_initialized,
            nested_in_parent_repo: fs_topology.nested_in_parent_repo,
            parent_repo_root: fs_topology.parent_repo_root,
            branch: None,
            remote_name: None,
            remote_url: None,
            upstream_ref: None,
            identity_configured: false,
            user_name: None,
            user_email: None,
            has_uncommitted_changes: false,
            ahead: 0,
            behind: 0,
            last_commit_at: recorded_commit_at.or(prev.last_commit_at),
            last_sync_at: cfg.last_sync_at,
            last_error: None,
            last_backup_branch: cfg.last_backup_branch,
            divergence: None,
        };
        return publish_status(inner, next, false);
    }

    let runner = match GitRunner::resolve() {
        Ok(r) => r,
        Err(_) => {
            return preserve_or_report_inspection_error(
                inner,
                &cfg,
                &prev,
                GitBackupPhaseDto::GitMissing,
                false,
                None,
                false,
                false,
                None,
                "System git binary was not found on PATH.".to_string(),
            );
        }
    };

    let git_version = match runner.version(&std::env::temp_dir()) {
        Ok(v) => Some(v),
        Err(e) => {
            return preserve_or_report_inspection_error(
                inner,
                &cfg,
                &prev,
                GitBackupPhaseDto::GitMissing,
                false,
                None,
                false,
                false,
                None,
                format!("Failed to execute system git binary: {e}"),
            );
        }
    };

    let topology = match runner.detect_repo_topology(root) {
        Ok(t) => t,
        Err(e) => {
            return preserve_or_report_inspection_error(
                inner,
                &cfg,
                &prev,
                GitBackupPhaseDto::SyncError,
                true,
                git_version,
                prev.repo_initialized,
                prev.nested_in_parent_repo,
                prev.parent_repo_root.clone(),
                e.to_string(),
            );
        }
    };

    if !topology.repo_initialized {
        if prev.mutations_locked {
            return preserve_or_report_inspection_error(
                inner,
                &cfg,
                &prev,
                GitBackupPhaseDto::NotInitialized,
                true,
                git_version,
                false,
                topology.nested_in_parent_repo,
                topology.parent_repo_root,
                "Git repository at workspace root is no longer initialized while divergence lock was active."
                    .to_string(),
            );
        }
        *inner
            .reviewed_divergence
            .lock()
            .expect("reviewed_divergence poisoned") = None;
        let next = GitBackupStatusDto {
            status_version: 0,
            phase: GitBackupPhaseDto::NotInitialized,
            mutations_locked: false,
            settings,
            git_available: true,
            git_version,
            repo_initialized: false,
            nested_in_parent_repo: topology.nested_in_parent_repo,
            parent_repo_root: topology.parent_repo_root,
            branch: None,
            remote_name: None,
            remote_url: None,
            upstream_ref: None,
            identity_configured: false,
            user_name: None,
            user_email: None,
            has_uncommitted_changes: false,
            ahead: 0,
            behind: 0,
            last_commit_at: None,
            last_sync_at: cfg.last_sync_at,
            last_error: None,
            last_backup_branch: cfg.last_backup_branch,
            divergence: None,
        };
        return publish_status(inner, next, false);
    }

    let info = match runner.inspect_repo(root) {
        Ok(i) => i,
        Err(e) => {
            return preserve_or_report_inspection_error(
                inner,
                &cfg,
                &prev,
                GitBackupPhaseDto::SyncError,
                true,
                git_version,
                true,
                false,
                None,
                e.to_string(),
            );
        }
    };

    let last_commit_at = recorded_commit_at
        .or(prev.last_commit_at.clone())
        .or_else(|| info.head_commit_at.clone());

    let sticky_lock = inner
        .sticky_rollback_lock
        .lock()
        .expect("sticky_rollback_lock poisoned")
        .clone();
    let (phase, mutations_locked, divergence, last_error) = if let Some(sticky) = sticky_lock {
        let externally_repaired = !info.in_progress_op
            && !info.is_dirty
            && info.head_oid != sticky.head_oid
            && validate_live_disk_readonly(root).is_ok();
        if externally_repaired {
            *inner
                .sticky_rollback_lock
                .lock()
                .expect("sticky_rollback_lock poisoned") = None;
            classify_enabled_repo_state(
                &runner,
                root,
                git_version.as_deref(),
                &info,
                override_phase_error,
                if clear_error {
                    None
                } else {
                    prev.last_error.as_deref()
                },
                &prev,
            )
        } else {
            (
                GitBackupPhaseDto::DivergedConflict,
                true,
                prev.divergence.clone(),
                Some(sticky.reason),
            )
        }
    } else {
        classify_enabled_repo_state(
            &runner,
            root,
            git_version.as_deref(),
            &info,
            override_phase_error,
            if clear_error {
                None
            } else {
                prev.last_error.as_deref()
            },
            &prev,
        )
    };

    // Record exact reviewed divergence OIDs whenever a live divergence state is classified.
    if mutations_locked && info.ahead_behind_error.is_none() && info.upstream_lookup_error.is_none()
    {
        *inner
            .reviewed_divergence
            .lock()
            .expect("reviewed_divergence poisoned") = Some(ReviewedDivergenceTips {
            head_oid: info.head_oid.clone(),
            upstream_oid: info.upstream_oid.clone(),
            in_progress_op: info.in_progress_op,
            merge_head_oid: info.merge_head_oid.clone(),
        });
    } else if !mutations_locked {
        *inner
            .reviewed_divergence
            .lock()
            .expect("reviewed_divergence poisoned") = None;
    }

    let (ahead, behind) = match info.ahead_behind {
        Some((a, b)) => (a, b),
        None if mutations_locked => (prev.ahead, prev.behind),
        None => (0, 0),
    };

    let next = GitBackupStatusDto {
        status_version: 0,
        phase,
        mutations_locked,
        settings,
        git_available: true,
        git_version,
        repo_initialized: true,
        nested_in_parent_repo: false,
        parent_repo_root: None,
        branch: info.branch,
        remote_name: info.remote_name,
        remote_url: info.remote_url,
        upstream_ref: info.upstream_ref,
        identity_configured: info.identity_configured,
        user_name: info.user_name,
        user_email: info.user_email,
        has_uncommitted_changes: info.is_dirty,
        ahead,
        behind,
        last_commit_at,
        last_sync_at: cfg.last_sync_at,
        last_error,
        last_backup_branch: cfg.last_backup_branch,
        divergence,
    };
    publish_status(inner, next, false)
}

fn classify_enabled_repo_state(
    runner: &GitRunner,
    root: &Path,
    git_version: Option<&str>,
    info: &RepoInspection,
    override_phase_error: Option<(GitBackupPhaseDto, String)>,
    prev_error: Option<&str>,
    prev: &GitBackupStatusDto,
) -> (
    GitBackupPhaseDto,
    bool,
    Option<GitDivergenceInfoDto>,
    Option<String>,
) {
    let (ahead, behind) = info.ahead_behind.unwrap_or((0, 0));

    if info.in_progress_op {
        return (
            GitBackupPhaseDto::DivergedConflict,
            true,
            Some(GitDivergenceInfoDto {
                local_ahead: ahead,
                remote_behind: behind,
                local_commits: info.local_commits.clone(),
                remote_commits: info.remote_commits.clone(),
                can_auto_merge: false,
                conflict_kind: Some(GitConflictKindDto::InProgressMerge),
                conflicted_files: info.unmerged_files.clone(),
                validation_errors: Vec::new(),
            }),
            None,
        );
    }

    if let Some((ahead, behind)) = info.ahead_behind {
        if info.has_head && ahead > 0 && behind > 0 {
            let target_ref = info.upstream_oid.as_deref().unwrap_or("@{u}");
            match runner.dry_run_merge_and_validate(root, target_ref, git_version) {
                Ok(DryRunMergeOutcome::CleanAndValid) => {
                    return (
                        GitBackupPhaseDto::DivergedMergeable,
                        true,
                        Some(GitDivergenceInfoDto {
                            local_ahead: ahead,
                            remote_behind: behind,
                            local_commits: info.local_commits.clone(),
                            remote_commits: info.remote_commits.clone(),
                            can_auto_merge: true,
                            conflict_kind: None,
                            conflicted_files: Vec::new(),
                            validation_errors: Vec::new(),
                        }),
                        None,
                    );
                }
                Ok(DryRunMergeOutcome::GitConflict { files }) => {
                    return (
                        GitBackupPhaseDto::DivergedConflict,
                        true,
                        Some(GitDivergenceInfoDto {
                            local_ahead: ahead,
                            remote_behind: behind,
                            local_commits: info.local_commits.clone(),
                            remote_commits: info.remote_commits.clone(),
                            can_auto_merge: false,
                            conflict_kind: Some(GitConflictKindDto::GitConflict),
                            conflicted_files: files,
                            validation_errors: Vec::new(),
                        }),
                        None,
                    );
                }
                Ok(DryRunMergeOutcome::LedgerValidationFailed { errors }) => {
                    return (
                        GitBackupPhaseDto::DivergedConflict,
                        true,
                        Some(GitDivergenceInfoDto {
                            local_ahead: ahead,
                            remote_behind: behind,
                            local_commits: info.local_commits.clone(),
                            remote_commits: info.remote_commits.clone(),
                            can_auto_merge: false,
                            conflict_kind: Some(GitConflictKindDto::LedgerValidation),
                            conflicted_files: Vec::new(),
                            validation_errors: errors,
                        }),
                        None,
                    );
                }
                Ok(DryRunMergeOutcome::UnsupportedGit) => {
                    return (
                        GitBackupPhaseDto::DivergedConflict,
                        true,
                        Some(GitDivergenceInfoDto {
                            local_ahead: ahead,
                            remote_behind: behind,
                            local_commits: info.local_commits.clone(),
                            remote_commits: info.remote_commits.clone(),
                            can_auto_merge: false,
                            conflict_kind: Some(GitConflictKindDto::UnsupportedGit),
                            conflicted_files: Vec::new(),
                            validation_errors: vec![
                                "Git 2.38 or newer is required for automatic dry-run merge verification."
                                    .to_string(),
                            ],
                        }),
                        None,
                    );
                }
                Err(e) => {
                    return (
                        GitBackupPhaseDto::DivergedConflict,
                        true,
                        Some(GitDivergenceInfoDto {
                            local_ahead: ahead,
                            remote_behind: behind,
                            local_commits: info.local_commits.clone(),
                            remote_commits: info.remote_commits.clone(),
                            can_auto_merge: false,
                            conflict_kind: Some(GitConflictKindDto::GitConflict),
                            conflicted_files: Vec::new(),
                            validation_errors: vec![e.to_string()],
                        }),
                        Some(e.to_string()),
                    );
                }
            }
        }
    } else if let Some(ref lookup_err) = info.upstream_lookup_error {
        if prev.mutations_locked {
            let locked_phase = match prev.phase {
                GitBackupPhaseDto::DivergedMergeable | GitBackupPhaseDto::DivergedConflict => {
                    prev.phase
                }
                _ => GitBackupPhaseDto::DivergedConflict,
            };
            return (
                locked_phase,
                true,
                prev.divergence.clone(),
                Some(lookup_err.clone()),
            );
        }
        return (
            GitBackupPhaseDto::SyncError,
            false,
            None,
            Some(lookup_err.clone()),
        );
    } else if let Some(ref cmp_err) = info.ahead_behind_error {
        if prev.mutations_locked {
            let locked_phase = match prev.phase {
                GitBackupPhaseDto::DivergedMergeable | GitBackupPhaseDto::DivergedConflict => {
                    prev.phase
                }
                _ => GitBackupPhaseDto::DivergedConflict,
            };
            return (
                locked_phase,
                true,
                prev.divergence.clone(),
                Some(cmp_err.clone()),
            );
        }
        return (
            GitBackupPhaseDto::SyncError,
            false,
            None,
            Some(cmp_err.clone()),
        );
    }

    if let Err(e) = runner.ensure_ledger_state_untracked_in_index(root) {
        return (
            GitBackupPhaseDto::SyncError,
            false,
            None,
            Some(e.to_string()),
        );
    }
    if info.has_head {
        if let Err(e) = runner.ensure_ledger_state_untracked_in_ref(root, "HEAD") {
            return (
                GitBackupPhaseDto::SyncError,
                false,
                None,
                Some(e.to_string()),
            );
        }
    }
    if let Err(e) = runner.ensure_managed_files_not_ignored(root) {
        return (
            GitBackupPhaseDto::SyncError,
            false,
            None,
            Some(e.to_string()),
        );
    }

    if info.is_detached_head {
        return (
            GitBackupPhaseDto::SyncError,
            false,
            None,
            Some(
                "Repository is on a detached HEAD. Check out a branch in your terminal (e.g. `git switch main`) to resume Git backup commits and sync."
                    .to_string(),
            ),
        );
    }

    if let Some((err_phase, msg)) = override_phase_error {
        return (err_phase, false, None, Some(msg));
    }

    if !info.identity_configured {
        return (GitBackupPhaseDto::NeedsIdentity, false, None, None);
    }

    if info.remote_name.is_none() {
        return (GitBackupPhaseDto::LocalOnly, false, None, None);
    }

    if info.upstream_ref.is_none()
        || info.tracking_remote.is_none()
        || info.tracking_merge_ref.is_none()
    {
        return (GitBackupPhaseDto::NeedsUpstream, false, None, None);
    }

    if let Some(ref tr) = info.tracking_remote {
        if let Err(e) = runner.ensure_not_mirror_remote(root, tr) {
            return (
                GitBackupPhaseDto::SyncError,
                false,
                None,
                Some(e.to_string()),
            );
        }
    }

    if matches!(
        prev.phase,
        GitBackupPhaseDto::AuthRequired | GitBackupPhaseDto::SyncError
    ) {
        if let Some(err) = prev_error {
            return (prev.phase, false, None, Some(err.to_owned()));
        }
    }

    (GitBackupPhaseDto::Idle, false, None, None)
}

fn now_iso_timestamp() -> String {
    Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn mark_syncing(inner: &ControllerInner) {
    let mut next = inner.status.read().expect("git status poisoned").clone();
    next.phase = GitBackupPhaseDto::Syncing;
    let _ = publish_status(inner, next, false);
}

fn force_lock_after_failed_rollback(inner: &ControllerInner, err_msg: String) -> GitBackupStatusDto {
    let current_head = GitRunner::resolve()
        .ok()
        .and_then(|r| r.rev_parse_head(inner.manager.root()).ok());
    *inner
        .sticky_rollback_lock
        .lock()
        .expect("sticky_rollback_lock poisoned") = Some(StickyRollbackLock {
        reason: err_msg.clone(),
        head_oid: current_head,
    });
    let mut next = inner.status.read().expect("git status poisoned").clone();
    next.phase = GitBackupPhaseDto::DivergedConflict;
    next.mutations_locked = true;
    next.last_error = Some(err_msg);
    publish_status(inner, next, true)
}

fn record_last_commit(inner: &ControllerInner, ts: String) {
    *inner
        .last_commit_at
        .lock()
        .expect("last_commit_at poisoned") = Some(ts);
}

fn record_last_sync(inner: &ControllerInner, ts: String) {
    let root = inner.manager.root();
    let mut candidate = inner.persisted.read().expect("persisted poisoned").clone();
    candidate.last_sync_at = Some(ts);
    if save_persisted_config(root, &candidate).is_ok() {
        *inner.persisted.write().expect("persisted poisoned") = candidate;
    } else {
        inner
            .persisted
            .write()
            .expect("persisted poisoned")
            .last_sync_at = candidate.last_sync_at;
    }
}

fn record_backup_branch(inner: &ControllerInner, branch: String) {
    let root = inner.manager.root();
    let mut candidate = inner.persisted.read().expect("persisted poisoned").clone();
    candidate.last_backup_branch = Some(branch);
    if save_persisted_config(root, &candidate).is_ok() {
        *inner.persisted.write().expect("persisted poisoned") = candidate;
    } else {
        inner
            .persisted
            .write()
            .expect("persisted poisoned")
            .last_backup_branch = candidate.last_backup_branch;
    }
}

/// Validate live on-disk TOML files while the caller ALREADY holds `manager.io_lock`.
/// Fast-paths when disk SHA-256 hashes match the valid in-memory state; otherwise performs a
/// full read-only `WorkspaceManager::open_with_options` check so invalid external TOML edits
/// are never auto-committed.
fn validate_live_disk_for_commit(manager: &WorkspaceManager) -> Result<(), String> {
    if !manager.is_valid() {
        return Err(
            "Workspace has active ledger validation errors; refusing to commit invalid state."
                .to_string(),
        );
    }

    let root = manager.root();
    let disk_hashes = compute_managed_file_hashes(root)
        .map_err(|e| format!("Uncommitted disk workspace failed TOML validation: {e}"))?;
    let matches_in_memory =
        manager.with_state(|st| st.status.is_valid && st.file_hashes == disk_hashes);
    if matches_in_memory {
        return Ok(());
    }

    validate_live_disk_readonly(root)
}

fn validate_live_disk_readonly(root: &Path) -> Result<(), String> {
    match WorkspaceManager::open_with_options(
        root,
        OpenOptions {
            acquire_lock: false,
            max_undo_depth: 0,
        },
    ) {
        Ok(ro) => {
            let st = ro.status();
            if st.is_valid {
                Ok(())
            } else {
                let mut errors: Vec<String> = st
                    .errors()
                    .map(|d| match d.file.as_deref() {
                        Some(f) => format!("{f}: {}", d.message),
                        None => d.message.clone(),
                    })
                    .collect();
                if errors.is_empty() {
                    errors.push("Workspace failed YAP ledger validation.".to_string());
                }
                Err(format!(
                    "On-disk workspace failed YAP ledger validation ({})",
                    errors.join("; ")
                ))
            }
        }
        Err(e) => Err(format!("On-disk workspace failed validation: {e}")),
    }
}

fn run_sync_cycle_on_inner(
    inner: &ControllerInner,
    trigger: SyncTrigger,
) -> Result<GitBackupStatusDto, String> {
    let _op = inner.op_lock.lock().expect("git op_lock poisoned");
    if trigger != SyncTrigger::Manual && inner.stopping.load(Ordering::Relaxed) {
        return Ok(inner.status.read().expect("git status poisoned").clone());
    }

    let root = inner.manager.root();
    let cfg = inner.persisted.read().expect("persisted poisoned").clone();

    if !cfg.enabled {
        if trigger == SyncTrigger::Manual {
            return Err("Git backup is disabled. Enable or initialize Git backup first.".into());
        }
        return Ok(refresh_status_locked(inner, None, false));
    }

    let base_runner = match GitRunner::resolve() {
        Ok(r) => r,
        Err(_) => {
            let st = refresh_status_locked(inner, None, false);
            if trigger == SyncTrigger::Manual {
                return Err("System git binary was not found on PATH.".into());
            }
            return Ok(st);
        }
    };

    let runner = if trigger == SyncTrigger::Manual {
        base_runner
    } else {
        base_runner.with_cancel_token(Arc::clone(&inner.stopping))
    };

    let topology = match runner.detect_repo_topology(root) {
        Ok(t) => t,
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => return Err(e.to_string()),
    };
    if !topology.repo_initialized {
        let st = refresh_status_locked(inner, None, false);
        if trigger == SyncTrigger::Manual {
            return Err("Git repository is not initialized for this workspace.".into());
        }
        return Ok(st);
    }

    let pre_info = match runner.inspect_repo(root) {
        Ok(i) => i,
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => return Err(e.to_string()),
    };
    if pre_info.in_progress_op {
        return Ok(refresh_status_locked(inner, None, false));
    }
    if pre_info.is_detached_head {
        return Ok(refresh_status_locked(
            inner,
            Some((
                GitBackupPhaseDto::SyncError,
                "Repository is on a detached HEAD; refusing to create orphaned commits. Check out a branch in your terminal first."
                    .to_string(),
            )),
            true,
        ));
    }

    mark_syncing(inner);

    // Step 1: Auto-commit valid uncommitted changes under `WorkspaceManager::with_io_lock`,
    // verifying live disk validity first so invalid external TOML is never committed.
    if pre_info.is_dirty && pre_info.identity_configured {
        let commit_msg = match trigger {
            SyncTrigger::Manual => {
                format!(
                    "YAP manual backup {}",
                    Local::now().format("%Y-%m-%d %H:%M:%S")
                )
            }
            SyncTrigger::DebouncedCommit | SyncTrigger::Periodic => {
                format!(
                    "YAP auto-backup {}",
                    Local::now().format("%Y-%m-%d %H:%M:%S")
                )
            }
        };

        let committed = inner
            .manager
            .with_io_lock(|| -> Result<bool, String> {
                validate_live_disk_for_commit(&inner.manager)?;
                runner
                    .stage_and_commit(root, &commit_msg)
                    .map_err(|e| e.to_string())
            });
        match committed {
            Ok(true) => record_last_commit(inner, now_iso_timestamp()),
            Ok(false) => {}
            Err(msg) => {
                return Ok(refresh_status_locked(
                    inner,
                    Some((GitBackupPhaseDto::SyncError, msg)),
                    true,
                ));
            }
        }
    }

    if trigger != SyncTrigger::Manual && inner.stopping.load(Ordering::Relaxed) {
        return Ok(inner.status.read().expect("git status poisoned").clone());
    }

    // Step 2: Re-inspect local repo state.
    let info = match runner.inspect_repo(root) {
        Ok(i) => i,
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => return Err(e.to_string()),
    };

    if !info.identity_configured && info.is_dirty {
        return Ok(refresh_status_locked(
            inner,
            Some((
                GitBackupPhaseDto::NeedsIdentity,
                "Configure Git user.name and user.email in your terminal to commit workspace changes."
                    .to_string(),
            )),
            true,
        ));
    }

    // Respect user's `autoSyncIntervalMinutes == 0` ("Off"): debounced local auto-commits
    // must NOT trigger remote fetch or push when automatic remote sync is disabled.
    if trigger == SyncTrigger::DebouncedCommit && cfg.auto_sync_interval_minutes == 0 {
        return Ok(refresh_status_locked(inner, None, true));
    }

    if info.remote_name.is_none() {
        // Local-only commit mode: no remote configured, zero network calls or errors.
        return Ok(refresh_status_locked(inner, None, true));
    }

    let (Some(tracking_remote), Some(tracking_merge_ref)) = (
        info.tracking_remote.clone(),
        info.tracking_merge_ref.clone(),
    ) else {
        return Ok(refresh_status_locked(inner, None, true));
    };

    if info.upstream_ref.is_none() {
        return Ok(refresh_status_locked(inner, None, true));
    }

    // Step 3: Fetch the active branch's explicit tracking remote outside `io_lock`
    // (rejects `remote.<tracking_remote>.mirror=true`).
    if let Err(err) = runner.fetch(root, &tracking_remote) {
        if matches!(err, GitCliError::Cancelled { .. })
            || (trigger != SyncTrigger::Manual && inner.stopping.load(Ordering::Relaxed))
        {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        let phase = match err {
            GitCliError::AuthRequired(_) => GitBackupPhaseDto::AuthRequired,
            _ => GitBackupPhaseDto::SyncError,
        };
        return Ok(refresh_status_locked(
            inner,
            Some((phase, err.to_string())),
            true,
        ));
    }

    if trigger != SyncTrigger::Manual && inner.stopping.load(Ordering::Relaxed) {
        return Ok(inner.status.read().expect("git status poisoned").clone());
    }

    // Step 4: Inspect ahead/behind relative to `@{u}` and verify the active branch/upstream
    // did not switch externally while `fetch` was running.
    let post_fetch = match runner.inspect_repo(root) {
        Ok(i) => i,
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => return Err(e.to_string()),
    };
    if post_fetch.in_progress_op {
        return Ok(refresh_status_locked(inner, None, true));
    }

    if post_fetch.branch != info.branch
        || post_fetch.tracking_remote != info.tracking_remote
        || post_fetch.tracking_merge_ref != info.tracking_merge_ref
    {
        return Ok(refresh_status_locked(
            inner,
            Some((
                GitBackupPhaseDto::SyncError,
                "Active Git branch or upstream tracking target changed while fetching; sync aborted safely."
                    .to_string(),
            )),
            true,
        ));
    }

    let (Some(upstream_ref), Some(upstream_oid)) = (
        post_fetch.upstream_ref.clone(),
        post_fetch.upstream_oid.clone(),
    ) else {
        return Ok(refresh_status_locked(inner, None, true));
    };

    if !post_fetch.has_head {
        return Ok(refresh_status_locked(inner, None, true));
    }

    let Some((ahead, behind)) = post_fetch.ahead_behind else {
        let err_msg = post_fetch.ahead_behind_error.unwrap_or_else(|| {
            "Failed to compare local HEAD against upstream tracking branch.".to_string()
        });
        return Ok(refresh_status_locked(
            inner,
            Some((GitBackupPhaseDto::SyncError, err_msg)),
            true,
        ));
    };

    if ahead == 0 && behind == 0 {
        if inner.manager.is_valid() {
            record_last_sync(inner, now_iso_timestamp());
            return Ok(refresh_status_locked(inner, None, true));
        }
        return Ok(refresh_status_locked(
            inner,
            Some((
                GitBackupPhaseDto::SyncError,
                "Workspace currently has ledger validation errors.".to_string(),
            )),
            true,
        ));
    }

    // Fast-forward pull when strictly behind remote.
    if ahead == 0 && behind > 0 {
        let (ff_res, reloaded_status) =
            with_io_lock_reload_suppressed(inner, || -> Result<FastForwardStep, String> {
                if runner.is_dirty(root).map_err(|e| e.to_string())? {
                    if !post_fetch.is_detached_head && post_fetch.identity_configured {
                        validate_live_disk_for_commit(&inner.manager)?;
                        let msg = format!(
                            "YAP auto-backup {}",
                            Local::now().format("%Y-%m-%d %H:%M:%S")
                        );
                        if runner
                            .stage_and_commit(root, &msg)
                            .map_err(|e| e.to_string())?
                        {
                            record_last_commit(inner, now_iso_timestamp());
                            return Ok(FastForwardStep::BecameDiverged);
                        }
                    }
                    if runner.is_dirty(root).map_err(|e| e.to_string())? {
                        return Err(
                            "Workspace has uncommitted changes; skipping pull until committed."
                                .to_string(),
                        );
                    }
                }

                // Pre-validate incoming pinned upstream OID in temp before touching the live working tree.
                if let Err(errors) = runner
                    .validate_tree_ish_in_temp(root, &upstream_oid)
                    .map_err(|e| e.to_string())?
                {
                    return Err(format!(
                        "Incoming remote ledger ({upstream_ref}) failed YAP validation ({}); fast-forward pull aborted.",
                        errors.join("; ")
                    ));
                }

                let prev_head = runner.rev_parse_head(root).map_err(|e| e.to_string())?;
                runner
                    .merge_ff_only(root, &upstream_oid)
                    .map_err(|e| e.to_string())?;
                Ok(FastForwardStep::Pulled { prev_head })
            });

        match ff_res {
            Ok(FastForwardStep::Pulled { prev_head }) => {
                if !reloaded_status.is_valid {
                    let (rb_res, rb_status) = with_io_lock_reload_suppressed(inner, || {
                        runner.reset_hard(root, &prev_head)
                    });
                    return match rb_res {
                        Ok(()) if rb_status.is_valid => Ok(refresh_status_locked(
                            inner,
                            Some((
                                GitBackupPhaseDto::SyncError,
                                format!(
                                    "Fast-forward pull produced invalid workspace; rolled back to {prev_head}."
                                ),
                            )),
                            true,
                        )),
                        Ok(()) => Ok(force_lock_after_failed_rollback(
                            inner,
                            format!(
                                "Fast-forward pull produced invalid workspace and workspace remained invalid after rollback to {prev_head}. Ledger edits are locked."
                            ),
                        )),
                        Err(rb_err) => Ok(force_lock_after_failed_rollback(
                            inner,
                            format!(
                                "Fast-forward pull produced invalid workspace AND rollback to {prev_head} failed ({rb_err}). Ledger edits are locked."
                            ),
                        )),
                    };
                }
                record_last_sync(inner, now_iso_timestamp());
                return Ok(refresh_status_locked(inner, None, true));
            }
            Ok(FastForwardStep::BecameDiverged) => {
                // Local commit created while fetch was in flight -> classify divergence below.
                return Ok(refresh_status_locked(inner, None, true));
            }
            Err(msg) => {
                return Ok(refresh_status_locked(
                    inner,
                    Some((GitBackupPhaseDto::SyncError, msg)),
                    true,
                ));
            }
        }
    }

    // Strictly ahead of remote -> push exact validated `post_fetch.head_oid` with non-forcing refspec.
    if ahead > 0 && behind == 0 {
        let Some(head_oid) = post_fetch.head_oid.as_deref() else {
            return Ok(refresh_status_locked(
                inner,
                Some((
                    GitBackupPhaseDto::SyncError,
                    "Unable to resolve local HEAD OID for push.".to_string(),
                )),
                true,
            ));
        };
        return push_and_finalize(
            inner,
            &runner,
            root,
            &tracking_remote,
            head_oid,
            &tracking_merge_ref,
        );
    }

    // Both ahead > 0 and behind > 0 -> diverged! Commit any valid dirty changes first so HEAD is
    // complete, then `refresh_status_locked` runs dry-run merge + YAP ledger validation and locks mutations.
    if post_fetch.is_dirty && !post_fetch.is_detached_head && post_fetch.identity_configured {
        let msg = format!(
            "YAP auto-backup {}",
            Local::now().format("%Y-%m-%d %H:%M:%S")
        );
        if let Ok(true) = inner.manager.with_io_lock(|| -> Result<bool, String> {
            validate_live_disk_for_commit(&inner.manager)?;
            runner
                .stage_and_commit(root, &msg)
                .map_err(|e| e.to_string())
        }) {
            record_last_commit(inner, now_iso_timestamp());
        }
    }

    Ok(refresh_status_locked(inner, None, true))
}

fn push_and_finalize(
    inner: &ControllerInner,
    runner: &GitRunner,
    root: &Path,
    tracking_remote: &str,
    head_oid: &str,
    tracking_merge_ref: &str,
) -> Result<GitBackupStatusDto, String> {
    // Pre-push validation on the exact pinned `head_oid`: never push `.ledger-state/` or an
    // invalid YAP ledger, and never re-read movable `HEAD`.
    match runner.ensure_ledger_state_untracked_in_index(root) {
        Ok(()) => {}
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => {
            return Ok(refresh_status_locked(
                inner,
                Some((GitBackupPhaseDto::SyncError, e.to_string())),
                true,
            ));
        }
    }
    match runner.ensure_ledger_state_untracked_in_ref(root, head_oid) {
        Ok(()) => {}
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => {
            return Ok(refresh_status_locked(
                inner,
                Some((GitBackupPhaseDto::SyncError, e.to_string())),
                true,
            ));
        }
    }
    match runner.validate_tree_ish_in_temp(root, head_oid) {
        Ok(Ok(())) => {}
        Ok(Err(errors)) => {
            return Ok(refresh_status_locked(
                inner,
                Some((
                    GitBackupPhaseDto::SyncError,
                    format!(
                        "Refused to push invalid committed ledger ({}).",
                        errors.join("; ")
                    ),
                )),
                true,
            ));
        }
        Err(GitCliError::Cancelled { .. }) => {
            return Ok(inner.status.read().expect("git status poisoned").clone());
        }
        Err(e) => {
            return Ok(refresh_status_locked(
                inner,
                Some((GitBackupPhaseDto::SyncError, e.to_string())),
                true,
            ));
        }
    }

    match runner.push(root, tracking_remote, head_oid, tracking_merge_ref) {
        Ok(()) => {
            if inner.manager.is_valid() {
                record_last_sync(inner, now_iso_timestamp());
                Ok(refresh_status_locked(inner, None, true))
            } else {
                Ok(refresh_status_locked(
                    inner,
                    Some((
                        GitBackupPhaseDto::SyncError,
                        "Pushed commits, but local workspace has validation errors.".to_string(),
                    )),
                    true,
                ))
            }
        }
        Err(GitCliError::Cancelled { .. }) => {
            Ok(inner.status.read().expect("git status poisoned").clone())
        }
        Err(GitCliError::RejectedNonFastForward(_)) => {
            // Remote advanced between fetch and push; fetch again and enter divergence classification.
            if let Err(fetch_err) = runner.fetch(root, tracking_remote) {
                if matches!(fetch_err, GitCliError::Cancelled { .. }) {
                    return Ok(inner.status.read().expect("git status poisoned").clone());
                }
                let phase = match fetch_err {
                    GitCliError::AuthRequired(_) => GitBackupPhaseDto::AuthRequired,
                    _ => GitBackupPhaseDto::SyncError,
                };
                return Ok(refresh_status_locked(
                    inner,
                    Some((phase, fetch_err.to_string())),
                    true,
                ));
            }
            Ok(refresh_status_locked(inner, None, true))
        }
        Err(GitCliError::AuthRequired(msg)) => Ok(refresh_status_locked(
            inner,
            Some((GitBackupPhaseDto::AuthRequired, msg)),
            true,
        )),
        Err(e) => Ok(refresh_status_locked(
            inner,
            Some((GitBackupPhaseDto::SyncError, e.to_string())),
            true,
        )),
    }
}

fn resolve_conflict_on_inner(
    inner: &ControllerInner,
    action: GitResolutionActionDto,
) -> Result<GitBackupStatusDto, String> {
    let _op = inner.op_lock.lock().expect("git op_lock poisoned");
    let root = inner.manager.root();

    // Guard 1: Git Backup must be enabled.
    let cfg = inner.persisted.read().expect("persisted poisoned").clone();
    if !cfg.enabled {
        return Err(
            "Git backup is disabled; enable Git backup before resolving conflicts.".to_string(),
        );
    }

    // Guard 2: Cached status must currently be locked in divergence.
    let cached = inner.status.read().expect("git status poisoned").clone();
    if !cached.mutations_locked
        || !matches!(
            cached.phase,
            GitBackupPhaseDto::DivergedMergeable | GitBackupPhaseDto::DivergedConflict
        )
    {
        return Err(
            "Workspace is not currently locked in a Git divergence state. Refresh Git status first."
                .to_string(),
        );
    }

    let reviewed = inner
        .reviewed_divergence
        .lock()
        .expect("reviewed_divergence poisoned")
        .clone();

    // Guard 3: Canonical Git toplevel MUST match canonical workspace root (never touch a parent repo).
    let runner = GitRunner::resolve().map_err(|e| e.to_string())?;
    let topology = runner
        .detect_repo_topology(root)
        .map_err(|e| e.to_string())?;
    if !topology.repo_initialized || topology.nested_in_parent_repo {
        return Err(
            "Git repository is not initialized at the workspace root; refusing to run conflict resolution."
                .to_string(),
        );
    }

    // Guard 4: Live repository must still match the exact reviewed divergence / in-progress state.
    let git_version = runner.version(&std::env::temp_dir()).ok();
    let info = runner.inspect_repo(root).map_err(|e| e.to_string())?;
    let has_live_divergence = info.ahead_behind.is_some_and(|(a, b)| a > 0 && b > 0);
    if !info.in_progress_op && !has_live_divergence {
        let _ = refresh_status_locked(inner, None, false);
        return Err(
            "Git repository is no longer diverged (state changed externally). Status has been refreshed."
                .to_string(),
        );
    }

    let state_matches_review = reviewed.as_ref().is_some_and(|rev| {
        rev.in_progress_op == info.in_progress_op
            && rev.head_oid == info.head_oid
            && rev.upstream_oid == info.upstream_oid
            && rev.merge_head_oid == info.merge_head_oid
            && (info.in_progress_op || (rev.head_oid.is_some() && rev.upstream_oid.is_some()))
    });
    if !state_matches_review {
        let _ = refresh_status_locked(inner, None, false);
        return Err(
            "Repository state changed externally since divergence was reviewed (HEAD, upstream, or merge state moved). Status has been refreshed; review the updated state and retry."
                .to_string(),
        );
    }

    let upstream_oid = info
        .upstream_oid
        .clone()
        .ok_or_else(|| "No upstream tracking branch is configured.".to_string())?;

    match action {
        GitResolutionActionDto::Merge => {
            if info.in_progress_op {
                return Err(
                    "An external Git merge or rebase is already in progress. Resolve it in your terminal or choose Keep Local / Use Remote."
                        .to_string(),
                );
            }
            if info.is_detached_head {
                return Err(
                    "Repository is on a detached HEAD. Check out a branch in your terminal before merging."
                        .to_string(),
                );
            }
            if !info.identity_configured {
                return Err(
                    "Configure Git user.name and user.email in your terminal before creating a merge commit."
                        .to_string(),
                );
            }

            let (merge_res, reloaded_status) = with_io_lock_reload_suppressed(
                inner,
                || -> Result<(Option<String>, String, String), MergeStepError> {
                    if runner
                        .is_dirty(root)
                        .map_err(|e| MergeStepError::Refused(e.to_string()))?
                    {
                        validate_live_disk_for_commit(&inner.manager).map_err(|e| {
                            MergeStepError::Refused(format!(
                                "Cannot merge while workspace has invalid uncommitted changes: {e}"
                            ))
                        })?;
                        let msg = format!(
                            "YAP backup before merge {}",
                            Local::now().format("%Y-%m-%d %H:%M:%S")
                        );
                        let committed = runner
                            .stage_and_commit(root, &msg)
                            .map_err(|e| MergeStepError::Refused(e.to_string()))?;
                        if committed {
                            record_last_commit(inner, now_iso_timestamp());
                        }
                        if runner
                            .is_dirty(root)
                            .map_err(|e| MergeStepError::Refused(e.to_string()))?
                        {
                            return Err(MergeStepError::Refused(
                                "Working tree still has uncommitted changes after staging; refusing automatic merge."
                                    .to_string(),
                            ));
                        }
                    }

                    let refreshed = runner
                        .inspect_repo(root)
                        .map_err(|e| MergeStepError::Refused(e.to_string()))?;
                    let prev_head = runner
                        .rev_parse_head(root)
                        .map_err(|e| MergeStepError::Refused(e.to_string()))?;
                    let (ahead, behind) = refreshed.ahead_behind.ok_or_else(|| {
                        MergeStepError::Refused(
                            refreshed.ahead_behind_error.unwrap_or_else(|| {
                                "Failed to compare HEAD against upstream.".to_string()
                            }),
                        )
                    })?;

                    if behind == 0 {
                        return Ok((None, prev_head.clone(), prev_head));
                    }

                    if ahead == 0 {
                        runner
                            .merge_ff_only(root, &upstream_oid)
                            .map_err(|e| MergeStepError::Refused(e.to_string()))?;
                        let new_head = runner
                            .rev_parse_head(root)
                            .map_err(|e| MergeStepError::Refused(e.to_string()))?;
                        return Ok((None, prev_head, new_head));
                    }

                    match runner
                        .dry_run_merge_and_validate(root, &upstream_oid, git_version.as_deref())
                        .map_err(|e| MergeStepError::Refused(e.to_string()))?
                    {
                        DryRunMergeOutcome::CleanAndValid => {}
                        DryRunMergeOutcome::GitConflict { files } => {
                            return Err(MergeStepError::Refused(format!(
                                "One-click merge refused: Git text conflict in {}.",
                                if files.is_empty() {
                                    "managed files".to_string()
                                } else {
                                    files.join(", ")
                                }
                            )));
                        }
                        DryRunMergeOutcome::LedgerValidationFailed { errors } => {
                            return Err(MergeStepError::Refused(format!(
                                "One-click merge refused: merged ledger failed YAP validation ({}).",
                                errors.join("; ")
                            )));
                        }
                        DryRunMergeOutcome::UnsupportedGit => {
                            return Err(MergeStepError::Refused(
                                "One-click merge requires Git 2.38 or newer.".to_string(),
                            ));
                        }
                    }

                    let backup_branch = runner
                        .create_backup_branch(root, "local", "HEAD")
                        .map_err(|e| MergeStepError::Refused(e.to_string()))?;

                    if let Err(e) = runner.merge_no_edit(
                        root,
                        &upstream_oid,
                        "Merge remote ledger changes (YAP)",
                    ) {
                        let abort_res = runner.abort_in_progress_ops(root);
                        let reset_res = runner.reset_hard(root, &prev_head);
                        return match (abort_res, reset_res) {
                            (Ok(()), Ok(())) => Err(MergeStepError::RolledBack(format!(
                                "Git merge failed and was rolled back to {prev_head}: {e}"
                            ))),
                            (a_err, r_err) => Err(MergeStepError::RollbackFailed(format!(
                                "Git merge failed ({e}) AND automatic rollback to {prev_head} failed (abort: {:?}, reset: {:?}). Ledger edits remain locked.",
                                a_err.err(),
                                r_err.err()
                            ))),
                        };
                    }

                    // Verify live merged tree with read-only WorkspaceManager before committing reload.
                    if let Err(val_err) = validate_live_disk_readonly(root) {
                        return match runner.reset_hard(root, &prev_head) {
                            Ok(()) => Err(MergeStepError::RolledBack(format!(
                                "Post-merge ledger validation failed ({val_err}); rolled back to {prev_head}."
                            ))),
                            Err(rb_err) => Err(MergeStepError::RollbackFailed(format!(
                                "Post-merge ledger validation failed ({val_err}) AND automatic rollback to {prev_head} failed ({rb_err}). Ledger edits remain locked."
                            ))),
                        };
                    }

                    record_last_commit(inner, now_iso_timestamp());
                    let new_head = runner
                        .rev_parse_head(root)
                        .map_err(|e| MergeStepError::RollbackFailed(e.to_string()))?;
                    Ok((Some(backup_branch), prev_head, new_head))
                },
            );

            let (backup_opt, prev_head, new_head) = match merge_res {
                Ok(triple) => triple,
                Err(MergeStepError::Refused(msg)) => {
                    return Err(msg);
                }
                Err(MergeStepError::RolledBack(msg)) => {
                    if !reloaded_status.is_valid {
                        let locked_msg = format!(
                            "{msg} However, reloaded workspace remained invalid after rollback. Ledger edits remain locked."
                        );
                        let _ = force_lock_after_failed_rollback(inner, locked_msg.clone());
                        return Err(locked_msg);
                    }
                    let _ = refresh_status_locked(inner, None, false);
                    return Err(msg);
                }
                Err(MergeStepError::RollbackFailed(msg)) => {
                    let _ = force_lock_after_failed_rollback(inner, msg.clone());
                    return Err(msg);
                }
            };

            if !reloaded_status.is_valid {
                let (rb_res, rb_status) = with_io_lock_reload_suppressed(inner, || {
                    runner.reset_hard(root, &prev_head)
                });
                return match rb_res {
                    Ok(()) if rb_status.is_valid => {
                        let _ = refresh_status_locked(inner, None, false);
                        Err(format!(
                            "Post-merge reload reported invalid workspace; rolled back to {prev_head}."
                        ))
                    }
                    Ok(()) => {
                        let msg = format!(
                            "Post-merge reload reported invalid workspace and workspace remained invalid after rollback to {prev_head}. Ledger edits remain locked."
                        );
                        let _ = force_lock_after_failed_rollback(inner, msg.clone());
                        Err(msg)
                    }
                    Err(rb_err) => {
                        let msg = format!(
                            "Post-merge reload reported invalid workspace AND automatic rollback to {prev_head} failed ({rb_err}). Ledger edits remain locked."
                        );
                        let _ = force_lock_after_failed_rollback(inner, msg.clone());
                        Err(msg)
                    }
                };
            }

            *inner
                .sticky_rollback_lock
                .lock()
                .expect("sticky_rollback_lock poisoned") = None;

            if let Some(branch) = backup_opt {
                record_backup_branch(inner, branch);
            }

            if let (Some(tr), Some(tm)) = (
                info.tracking_remote.as_deref(),
                info.tracking_merge_ref.as_deref(),
            ) {
                push_and_finalize(inner, &runner, root, tr, &new_head, tm)
            } else {
                Ok(refresh_status_locked(inner, None, true))
            }
        }

        GitResolutionActionDto::KeepLocal => {
            if info.is_detached_head {
                return Err(
                    "Repository is on a detached HEAD. Check out a branch in your terminal before resolving."
                        .to_string(),
                );
            }
            if !info.identity_configured {
                return Err(
                    "Configure Git user.name and user.email in your terminal before recording a keep-local merge."
                        .to_string(),
                );
            }

            let (keep_res, reloaded_status) =
                with_io_lock_reload_suppressed(inner, || -> Result<(String, String), String> {
                    runner
                        .ensure_ledger_state_untracked_in_index(root)
                        .map_err(|e| e.to_string())?;
                    if info.has_head {
                        runner
                            .ensure_ledger_state_untracked_in_ref(root, "HEAD")
                            .map_err(|e| e.to_string())?;
                    }
                    runner
                        .ensure_ledger_state_untracked_in_ref(root, &upstream_oid)
                        .map_err(|e| e.to_string())?;

                    if !info.in_progress_op && runner.is_dirty(root).map_err(|e| e.to_string())? {
                        validate_live_disk_for_commit(&inner.manager)?;
                    }

                    // Preserve any mid-merge or uncommitted working-tree edits into a verified
                    // local recovery branch BEFORE aborting an in-progress merge/rebase.
                    if info.in_progress_op || runner.is_dirty(root).map_err(|e| e.to_string())? {
                        let _ = runner
                            .capture_working_tree_recovery_branch(
                                root,
                                "local",
                                "YAP recovery snapshot before keep-local resolution",
                                None,
                            )
                            .map_err(|e| e.to_string())?;
                    }

                    runner
                        .abort_in_progress_ops(root)
                        .map_err(|e| e.to_string())?;

                    validate_live_disk_readonly(root)?;

                    if runner.is_dirty(root).map_err(|e| e.to_string())? {
                        if runner
                            .stage_and_commit(
                                root,
                                "YAP local snapshot before keep-local resolution",
                            )
                            .map_err(|e| e.to_string())?
                        {
                            record_last_commit(inner, now_iso_timestamp());
                        }
                        if runner.is_dirty(root).map_err(|e| e.to_string())? {
                            return Err(
                                "Working tree still has uncommitted changes after staging; refusing keep-local merge."
                                    .to_string(),
                            );
                        }
                    }

                    let backup = runner
                        .create_backup_branch(root, "remote", &upstream_oid)
                        .map_err(|e| e.to_string())?;

                    let refreshed = runner.inspect_repo(root).map_err(|e| e.to_string())?;
                    let (_ahead, behind) = refreshed.ahead_behind.ok_or_else(|| {
                        refreshed
                            .ahead_behind_error
                            .unwrap_or_else(|| "Failed to compare HEAD against upstream.".into())
                    })?;
                    if behind > 0 {
                        runner
                            .merge_ours(
                                root,
                                &upstream_oid,
                                "Keep local ledger state over remote (YAP)",
                            )
                            .map_err(|e| e.to_string())?;
                        record_last_commit(inner, now_iso_timestamp());
                    }
                    let new_head = runner.rev_parse_head(root).map_err(|e| e.to_string())?;
                    Ok((backup, new_head))
                });

            let (backup_branch, new_head) = keep_res?;
            record_backup_branch(inner, backup_branch);

            if !reloaded_status.is_valid {
                return Ok(refresh_status_locked(
                    inner,
                    Some((
                        GitBackupPhaseDto::SyncError,
                        "Local workspace failed ledger validation after keep-local resolution; push skipped."
                            .to_string(),
                    )),
                    true,
                ));
            }

            *inner
                .sticky_rollback_lock
                .lock()
                .expect("sticky_rollback_lock poisoned") = None;

            if let (Some(tr), Some(tm)) = (
                info.tracking_remote.as_deref(),
                info.tracking_merge_ref.as_deref(),
            ) {
                push_and_finalize(inner, &runner, root, tr, &new_head, tm)
            } else {
                Ok(refresh_status_locked(inner, None, true))
            }
        }

        GitResolutionActionDto::UseRemote => {
            let (use_remote_res, reloaded_status) =
                with_io_lock_reload_suppressed(inner, || -> Result<String, String> {
                    // Protect `.ledger-state/app.lock` BEFORE any destructive operation!
                    runner
                        .ensure_ledger_state_untracked_in_index(root)
                        .map_err(|e| e.to_string())?;
                    if info.has_head {
                        runner
                            .ensure_ledger_state_untracked_in_ref(root, "HEAD")
                            .map_err(|e| e.to_string())?;
                    }
                    runner
                        .ensure_ledger_state_untracked_in_ref(root, &upstream_oid)
                        .map_err(|e| e.to_string())?;

                    // Pre-validate incoming pinned remote tree BEFORE mutating or resetting disk.
                    if let Err(errors) = runner
                        .validate_tree_ish_in_temp(root, &upstream_oid)
                        .map_err(|e| e.to_string())?
                    {
                        return Err(format!(
                            "Incoming remote ledger failed YAP validation ({}); refusing to reset local workspace.",
                            errors.join("; ")
                        ));
                    }

                    // Capture and verify raw-byte lossless recovery snapshot of the live working tree
                    // (including any locally ignored files that `reset --hard` to `upstream_oid`
                    // would overwrite) BEFORE `abort_in_progress_ops` or `reset_hard`.
                    let backup = runner
                        .capture_working_tree_recovery_branch(
                            root,
                            "local",
                            "YAP recovery snapshot before switching to remote",
                            Some(&upstream_oid),
                        )
                        .map_err(|e| e.to_string())?;

                    runner
                        .abort_in_progress_ops(root)
                        .map_err(|e| e.to_string())?;
                    runner
                        .reset_hard(root, &upstream_oid)
                        .map_err(|e| e.to_string())?;
                    runner
                        .remove_untracked_managed_files_not_in_ref(root, &upstream_oid)
                        .map_err(|e| e.to_string())?;
                    Ok(backup)
                });

            let backup_branch = use_remote_res?;
            record_backup_branch(inner, backup_branch);

            if !reloaded_status.is_valid {
                return Ok(refresh_status_locked(
                    inner,
                    Some((
                        GitBackupPhaseDto::SyncError,
                        "Switched to remote branch, but remote workspace has ledger validation errors. Fix diagnostics or restore from the archived yap-backup/local-* branch."
                            .to_string(),
                    )),
                    true,
                ));
            }

            *inner
                .sticky_rollback_lock
                .lock()
                .expect("sticky_rollback_lock poisoned") = None;

            record_last_sync(inner, now_iso_timestamp());
            Ok(refresh_status_locked(inner, None, true))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_backup::cli::LOCAL_GIT_TIMEOUT;
    use chrono::NaiveDate;
    use ledger_core::{
        AccountType, EntityId, ExactDecimal, PostingAmount, RawAccount, RawBalanceAssertion,
        RawPosting, RawTransaction, TransactionKind, TransactionStatus,
    };

    use crate::service as commands;
    use crate::dto::CreateTransactionsBatchInputDto;
    use crate::AppState;

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    fn sample_tx(id: Option<u64>, date: NaiveDate, amount: &str, memo: &str) -> RawTransaction {
        RawTransaction {
            id: match id {
                Some(raw) => EntityId::new(raw).unwrap(),
                None => EntityId::UNASSIGNED,
            },
            date,
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: memo.to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Cash".to_string(),
                    amount: PostingAmount::parse(&format!("-{amount}")).unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Cafe".to_string()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food".to_string(),
                    amount: PostingAmount::parse(amount).unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Cafe".to_string()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        }
    }

    fn git_cmd(cwd: &Path, args: &[&str]) -> String {
        let runner = GitRunner::resolve().expect("system git required for git_backup tests");
        let out = runner
            .run_raw(cwd, args, &[], LOCAL_GIT_TIMEOUT)
            .expect("git run_raw");
        assert!(
            out.status.success(),
            "git {:?} failed in {}:\nstdout: {}\nstderr: {}",
            args,
            cwd.display(),
            out.stdout,
            out.stderr
        );
        out.stdout
    }

    fn configure_test_identity(repo: &Path) {
        // TempDir fixtures use a synthetic identity, never the developer's signing key.
        git_cmd(repo, &["config", "commit.gpgsign", "false"]);
        git_cmd(repo, &["config", "user.name", "YAP Tester"]);
        git_cmd(repo, &["config", "user.email", "tester@yap.local"]);
    }

    /// Create a bare remote + primary workspace `dir_a` pushed to `origin/main` + cloned `dir_b`.
    fn setup_two_synced_clones() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("remote.git");
        let clone_a = root.path().join("clone_a");
        let clone_b = root.path().join("clone_b");

        fs::create_dir_all(&bare).unwrap();
        git_cmd(&bare, &["init", "--bare", "-b", "main"]);

        let state_a = AppState::open_or_init(&clone_a, "CNY").unwrap();
        state_a.git_backup.init_backup(false).unwrap();
        configure_test_identity(&clone_a);
        git_cmd(&clone_a, &["branch", "-M", "main"]);
        git_cmd(
            &clone_a,
            &["remote", "add", "origin", bare.to_str().unwrap()],
        );
        // Commit initial workspace files & push `-u origin main`
        state_a.git_backup.sync_now().unwrap();
        git_cmd(&clone_a, &["push", "-u", "origin", "main"]);
        drop(state_a);

        git_cmd(
            root.path(),
            &["clone", bare.to_str().unwrap(), clone_b.to_str().unwrap()],
        );
        configure_test_identity(&clone_b);

        // Enable git backup in clone_b as well
        let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
        state_b.git_backup.init_backup(false).unwrap();
        drop(state_b);

        (root, bare, clone_a, clone_b)
    }

    #[test]
    fn scenario_1_and_3_init_creates_gitignore_leaves_workspace_toml_untouched_and_commits_local_only()
    {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
        let ws_toml_before = fs::read(dir.path().join("workspace.toml")).unwrap();

        // Opt-in only: not initialized before user asks
        let before = state.git_backup.refresh_status();
        assert_eq!(before.phase, GitBackupPhaseDto::Disabled);
        assert!(!before.repo_initialized);
        assert!(!dir.path().join(".git").exists());

        // Initialize Git backup
        let after_init = state.git_backup.init_backup(false).unwrap();
        assert!(after_init.repo_initialized);
        assert!(after_init.settings.enabled);
        assert!(dir.path().join(".git").exists());

        let gitignore = fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gitignore.contains(".ledger-state/"));

        // workspace.toml MUST remain byte-for-byte untouched
        let ws_toml_after = fs::read(dir.path().join("workspace.toml")).unwrap();
        assert_eq!(ws_toml_before, ws_toml_after);

        configure_test_identity(dir.path());
        commands::upsert_transaction_in_state(
            &state,
            state.manager.version(),
            sample_tx(None, d(2026, 5, 10), "25.00", "Local coffee"),
        )
        .unwrap();

        let synced = state.git_backup.sync_now().unwrap();
        assert_eq!(
            synced.phase,
            GitBackupPhaseDto::LocalOnly,
            "synced={synced:?}"
        );
        assert!(!synced.mutations_locked);
        assert!(!synced.has_uncommitted_changes);
        assert!(synced.last_commit_at.is_some());

        // Verify `.ledger-state/app.lock` and `git-backup.json` are NOT tracked in Git
        let tracked = git_cmd(dir.path(), &["ls-files"]);
        assert!(!tracked.contains(".ledger-state"));
        assert!(tracked.contains("workspace.toml"));
        assert!(tracked.contains("journals/2026-05.toml"));
    }

    #[test]
    fn scenario_2_nested_parent_repo_detection_requires_allow_nested() {
        let outer = tempfile::tempdir().unwrap();
        git_cmd(outer.path(), &["init"]);
        let nested_ws = outer.path().join("sub/my-ledger");
        let state = AppState::open_or_init(&nested_ws, "CNY").unwrap();

        let status = state.git_backup.refresh_status();
        assert!(!status.repo_initialized);
        assert!(status.nested_in_parent_repo);
        assert!(status.parent_repo_root.is_some());

        let err = state.git_backup.init_backup(false).unwrap_err();
        assert!(err.contains("allowNested"), "unexpected error: {err}");
        assert!(!nested_ws.join(".git").exists());

        let ok = state.git_backup.init_backup(true).unwrap();
        assert!(ok.repo_initialized);
        assert!(!ok.nested_in_parent_repo);
        assert!(nested_ws.join(".git").exists());
    }

    #[test]
    fn scenario_4_fast_forward_pull_reloads_workspace_manager_immediately() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Clone B adds a transaction and syncs (pushes to bare remote)
        let created_id = {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            let res = commands::upsert_transaction_in_state(
                &state_b,
                state_b.manager.version(),
                sample_tx(None, d(2026, 5, 12), "88.00", "From clone B"),
            )
            .unwrap();
            let st_b = state_b.git_backup.sync_now().unwrap();
            assert_eq!(st_b.phase, GitBackupPhaseDto::Idle);
            assert_eq!(st_b.ahead, 0);
            assert_eq!(st_b.behind, 0);
            res.entity_id.unwrap()
        };

        // Clone A opens (currently 0 txs) and syncs -> fast-forward pulls and reloads!
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        assert_eq!(state_a.manager.with_ledger(|l| l.live_tx_count()), Some(0));

        let st_a = state_a.git_backup.sync_now().unwrap();
        assert_eq!(st_a.phase, GitBackupPhaseDto::Idle);
        assert!(!st_a.mutations_locked);
        assert_eq!(state_a.manager.with_ledger(|l| l.live_tx_count()), Some(1));
        let memo = state_a
            .manager
            .with_ledger(|l| {
                l.transaction_by_id(EntityId::new(created_id).unwrap())
                    .map(|t| t.memo.clone())
            })
            .flatten();
        assert_eq!(memo.as_deref(), Some("From clone B"));
    }

    #[test]
    fn scenario_5_and_9_diverged_mergeable_locks_mutations_and_one_click_merge_resolves_cleanly() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Clone B commits & pushes a May transaction
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(200_001),
                    d(2026, 5, 15),
                    "30.00",
                    "May expense B",
                ))
                .unwrap();
            let st_b = state_b.git_backup.sync_now().unwrap();
            assert_eq!(st_b.phase, GitBackupPhaseDto::Idle);
        }

        // Clone A adds a non-conflicting June transaction and syncs -> DivergedMergeable!
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(200_002),
                d(2026, 6, 10),
                "45.00",
                "June expense A",
            ))
            .unwrap();

        let st_div = state_a.git_backup.sync_now().unwrap();
        assert_eq!(st_div.phase, GitBackupPhaseDto::DivergedMergeable);
        assert!(st_div.mutations_locked);
        let div = st_div.divergence.as_ref().expect("divergence info");
        assert!(div.can_auto_merge);
        assert_eq!(div.conflict_kind, None);
        assert_eq!(div.local_ahead, 1);
        assert_eq!(div.remote_behind, 1);

        // Working tree must remain completely untouched (zero conflict markers)
        let june_path = clone_a.join("journals/2026-06.toml");
        let june_bytes_before = fs::read(&june_path).unwrap();
        let june_toml = String::from_utf8(june_bytes_before.clone()).unwrap();
        assert!(!june_toml.contains("<<<<<<<"));
        assert!(!clone_a.join("journals/2026-05.toml").exists());
        let hashes_before = compute_managed_file_hashes(&clone_a).unwrap();

        // Scenario 9: All 8 desktop mutation commands AND direct WorkspaceManager mutations
        // MUST reject writes with the exact Git-lock error string and leave disk bytes unchanged!
        assert_eq!(
            commands::upsert_transaction_in_state(
                &state_a,
                state_a.manager.version(),
                sample_tx(None, d(2026, 6, 11), "10.00", "Blocked"),
            )
            .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::create_transactions_batch_in_state(
                &state_a,
                state_a.manager.version(),
                CreateTransactionsBatchInputDto {
                    refund: None,
                    source_tx_update: None,
                    transactions: vec![sample_tx(None, d(2026, 6, 11), "10.00", "Blocked")],
                    description: None,
                },
            )
            .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::delete_transaction_in_state(&state_a, state_a.manager.version(), 200_002)
                .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::create_balance_assertion_in_state(
                &state_a,
                RawBalanceAssertion {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 6, 11),
                    account: "Assets:Cash".to_string(),
                    amount: ExactDecimal::parse("0.00").unwrap(),
                    currency: "CNY".to_string(),
                },
            )
            .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::delete_balance_assertion_in_state(&state_a, 999).unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::undo_in_state(&state_a).unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::redo_in_state(&state_a).unwrap_err(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .block_on(commands::sync_fx_rates_in_state(&state_a))
                .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );

        // Direct WorkspaceManager mutation bypassing `commands::*_in_state` must ALSO fail under io_lock!
        assert_eq!(
            state_a
                .manager
                .create_transaction(
                    state_a.manager.version(),
                    sample_tx(None, d(2026, 6, 12), "10.00", "Direct blocked"),
                )
                .unwrap_err()
                .to_string(),
            LOCK_MSG_MERGEABLE
        );
        assert_eq!(
            commands::save_transaction(
                &state_a.manager,
                state_a.manager.version(),
                sample_tx(None, d(2026, 6, 12), "10.00", "Bypass blocked"),
            )
            .unwrap_err(),
            LOCK_MSG_MERGEABLE
        );

        // Disk bytes across all managed files must be 100% unchanged!
        assert_eq!(fs::read(&june_path).unwrap(), june_bytes_before);
        assert_eq!(
            compute_managed_file_hashes(&clone_a).unwrap(),
            hashes_before
        );

        // One-Click Merge resolves, creates yap-backup/local-*, reloads both txs, pushes, and unlocks!
        let merged = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::Merge)
            .unwrap();
        assert_eq!(merged.phase, GitBackupPhaseDto::Idle);
        assert!(!merged.mutations_locked);
        assert!(merged.divergence.is_none());
        assert!(state_a.manager.external_write_lock().is_none());
        let backup = merged
            .last_backup_branch
            .as_deref()
            .expect("backup branch created");
        assert!(backup.starts_with("yap-backup/local-"));
        let branches = git_cmd(&clone_a, &["branch", "--list", "yap-backup/local-*"]);
        assert!(branches.contains(backup));

        assert_eq!(state_a.manager.with_ledger(|l| l.live_tx_count()), Some(2));
        assert_eq!(merged.ahead, 0);
        assert_eq!(merged.behind, 0);
    }

    #[test]
    fn scenario_6_diverged_git_text_conflict_locks_leaves_tree_clean_and_refuses_merge() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Seed shared transaction in clone A and sync to clone B
        let shared_id = {
            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            let res = commands::upsert_transaction_in_state(
                &state_a,
                state_a.manager.version(),
                sample_tx(None, d(2026, 5, 20), "50.00", "Original dinner"),
            )
            .unwrap();
            state_a.git_backup.sync_now().unwrap();
            res.entity_id.unwrap()
        };
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b.git_backup.sync_now().unwrap();
            // Clone B modifies shared_id and pushes
            commands::upsert_transaction_in_state(
                &state_b,
                state_b.manager.version(),
                sample_tx(Some(shared_id), d(2026, 5, 20), "65.00", "Edited in B"),
            )
            .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        // Clone A modifies the same shared_id differently and syncs -> DivergedConflict (GitConflict)
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        commands::upsert_transaction_in_state(
            &state_a,
            state_a.manager.version(),
            sample_tx(Some(shared_id), d(2026, 5, 20), "75.00", "Edited in A"),
        )
        .unwrap();

        let st = state_a.git_backup.sync_now().unwrap();
        assert_eq!(st.phase, GitBackupPhaseDto::DivergedConflict);
        assert!(st.mutations_locked);
        let div = st.divergence.as_ref().unwrap();
        assert!(!div.can_auto_merge);
        assert_eq!(div.conflict_kind, Some(GitConflictKindDto::GitConflict));
        assert!(div
            .conflicted_files
            .contains(&"journals/2026-05.toml".to_string()));

        // Working tree must remain completely clean without `<<<<<<<`
        let may_path = clone_a.join("journals/2026-05.toml");
        let may_bytes_before = fs::read(&may_path).unwrap();
        let may_toml = String::from_utf8(may_bytes_before.clone()).unwrap();
        assert!(!may_toml.contains("<<<<<<<"));
        assert!(may_toml.contains("Edited in A"));

        assert_eq!(
            commands::upsert_transaction_in_state(
                &state_a,
                state_a.manager.version(),
                sample_tx(None, d(2026, 5, 21), "10.00", "Blocked on conflict"),
            )
            .unwrap_err(),
            LOCK_MSG_CONFLICT
        );
        assert_eq!(fs::read(&may_path).unwrap(), may_bytes_before);

        // Attempting One-Click Merge MUST fail
        let merge_err = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::Merge)
            .unwrap_err();
        assert!(
            merge_err.contains("conflict"),
            "unexpected merge_err: {merge_err}"
        );
    }

    #[test]
    fn scenario_7_diverged_duplicate_entity_id_across_months_caught_by_dry_run_ledger_validation() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Clone B creates EntityId 400_001 in May (journals/2026-05.toml) and pushes
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(400_001),
                    d(2026, 5, 10),
                    "20.00",
                    "May tx id 400001",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        // Clone A creates the SAME EntityId 400_001 in July (journals/2026-07.toml) -> ZERO Git text conflict!
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(400_001),
                d(2026, 7, 10),
                "99.00",
                "July tx id 400001",
            ))
            .unwrap();

        let st = state_a.git_backup.sync_now().unwrap();
        assert_eq!(st.phase, GitBackupPhaseDto::DivergedConflict);
        assert!(st.mutations_locked);
        let div = st.divergence.as_ref().unwrap();
        assert!(!div.can_auto_merge);
        assert_eq!(
            div.conflict_kind,
            Some(GitConflictKindDto::LedgerValidation)
        );
        assert!(!div.validation_errors.is_empty());

        // One-Click Merge MUST be rejected
        let err = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::Merge)
            .unwrap_err();
        assert!(
            err.contains("YAP validation"),
            "unexpected merge rejection: {err}"
        );
    }

    #[test]
    fn scenario_8_lossless_keep_local_and_use_remote_preserve_backup_branches_and_unlock() {
        // Part A: KeepLocal (`merge -s ours`, backup `yap-backup/remote-*`, push without --force)
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(500_001),
                        d(2026, 5, 1),
                        "11.00",
                        "Remote B tx",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }

            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(500_001),
                    d(2026, 5, 1),
                    "22.00",
                    "Local A tx",
                ))
                .unwrap();
            let div = state_a.git_backup.sync_now().unwrap();
            assert_eq!(div.phase, GitBackupPhaseDto::DivergedConflict);

            let resolved = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::KeepLocal)
                .unwrap();
            assert_eq!(resolved.phase, GitBackupPhaseDto::Idle);
            assert!(!resolved.mutations_locked);
            assert_eq!(resolved.ahead, 0);
            assert_eq!(resolved.behind, 0);
            let backup = resolved.last_backup_branch.as_deref().unwrap();
            assert!(backup.starts_with("yap-backup/remote-"));

            let memo = state_a
                .manager
                .with_ledger(|l| {
                    l.transaction_by_id(EntityId::new(500_001).unwrap())
                        .map(|t| t.memo.clone())
                })
                .flatten();
            assert_eq!(memo.as_deref(), Some("Local A tx"));

            // Clone B can fast-forward pull Clone A's `-s ours` merge commit cleanly (no force push!)
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            let synced_b = state_b.git_backup.sync_now().unwrap();
            assert_eq!(synced_b.phase, GitBackupPhaseDto::Idle);
            let b_memo = state_b
                .manager
                .with_ledger(|l| {
                    l.transaction_by_id(EntityId::new(500_001).unwrap())
                        .map(|t| t.memo.clone())
                })
                .flatten();
            assert_eq!(b_memo.as_deref(), Some("Local A tx"));
        }

        // Part B: UseRemote (preserves local in `yap-backup/local-*`, resets to remote, reloads)
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(600_001),
                        d(2026, 5, 2),
                        "33.00",
                        "Remote winner",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }

            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(600_001),
                    d(2026, 5, 2),
                    "44.00",
                    "Local archived",
                ))
                .unwrap();
            let div = state_a.git_backup.sync_now().unwrap();
            assert_eq!(div.phase, GitBackupPhaseDto::DivergedConflict);

            let resolved = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::UseRemote)
                .unwrap();
            assert_eq!(resolved.phase, GitBackupPhaseDto::Idle);
            assert!(!resolved.mutations_locked);
            let backup = resolved.last_backup_branch.as_deref().unwrap();
            assert!(backup.starts_with("yap-backup/local-"));

            // Verify backup branch preserved "Local archived"
            let backup_toml = git_cmd(
                &clone_a,
                &["show", &format!("{backup}:journals/2026-05.toml")],
            );
            assert!(backup_toml.contains("Local archived"));

            // Live ledger now holds "Remote winner"
            let memo = state_a
                .manager
                .with_ledger(|l| {
                    l.transaction_by_id(EntityId::new(600_001).unwrap())
                        .map(|t| t.memo.clone())
                })
                .flatten();
            assert_eq!(memo.as_deref(), Some("Remote winner"));
        }
    }

    #[test]
    fn scenario_10_settings_persistence_bounds_and_clean_worker_lock_release() {
        let dir = tempfile::tempdir().unwrap();
        {
            let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
            state.git_backup.start();
            state.git_backup.init_backup(false).unwrap();

            // Invalid debounce bounds rejected
            assert!(state
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 3,
                    auto_sync_interval_minutes: 10,
                })
                .is_err());
            assert!(state
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 3601,
                    auto_sync_interval_minutes: 10,
                })
                .is_err());
            // Invalid sync interval bounds rejected
            assert!(state
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 30,
                    auto_sync_interval_minutes: 1441,
                })
                .is_err());

            // Valid custom timers (and 0 = off) persist cleanly
            let updated = state
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 15,
                    auto_sync_interval_minutes: 5,
                })
                .unwrap();
            assert_eq!(updated.settings.auto_commit_debounce_seconds, 15);
            assert_eq!(updated.settings.auto_sync_interval_minutes, 5);
        }

        // Dropping `AppState` must stop the worker BEFORE `manager` drops so `app.lock` is released!
        let reopened = AppState::from_manager(
            WorkspaceManager::open(dir.path())
                .expect("app.lock must be released after AppState drop"),
        );
        let status = reopened.git_backup.cached_status();
        assert!(status.settings.enabled);
        assert_eq!(status.settings.auto_commit_debounce_seconds, 15);
        assert_eq!(status.settings.auto_sync_interval_minutes, 5);
    }

    #[test]
    fn regression_1_use_remote_snapshots_dirty_uncommitted_and_mid_merge_edits_without_identity() {
        // Part A: Dirty uncommitted journal + missing Git identity + failing pre-commit hook + gpgsign=true
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(710_001),
                        d(2026, 5, 3),
                        "19.00",
                        "Remote clean tx",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }

            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(710_001),
                    d(2026, 5, 3),
                    "29.00",
                    "Local committed tx",
                ))
                .unwrap();
            let div = state_a.git_backup.sync_now().unwrap();
            assert_eq!(div.phase, GitBackupPhaseDto::DivergedConflict);

            // Remove repo identity, enable gpgsign=true, and install a failing pre-commit hook!
            let _ = GitRunner::resolve().unwrap().run_raw(
                &clone_a,
                &["config", "--unset", "user.name"],
                &[],
                LOCAL_GIT_TIMEOUT,
            );
            let _ = GitRunner::resolve().unwrap().run_raw(
                &clone_a,
                &["config", "--unset", "user.email"],
                &[],
                LOCAL_GIT_TIMEOUT,
            );
            git_cmd(&clone_a, &["config", "user.name", ""]);
            git_cmd(&clone_a, &["config", "user.email", ""]);
            git_cmd(&clone_a, &["config", "commit.gpgsign", "true"]);
            let hooks_dir = clone_a.join(".git/hooks");
            fs::create_dir_all(&hooks_dir).unwrap();
            let pre_commit = hooks_dir.join("pre-commit");
            fs::write(&pre_commit, "#!/bin/sh\nexit 1\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&pre_commit, fs::Permissions::from_mode(0o755)).unwrap();
            }

            // Write raw uncommitted dirty edits to August journal on disk (never committed to HEAD!)
            let dirty_aug_bytes = b"schema_version = 3\n# Uncommitted precious draft notes\n";
            fs::create_dir_all(clone_a.join("journals")).unwrap();
            fs::write(clone_a.join("journals/2026-08.toml"), dirty_aug_bytes).unwrap();

            let resolved = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::UseRemote)
                .unwrap();
            assert_eq!(resolved.phase, GitBackupPhaseDto::NeedsIdentity);
            assert!(!resolved.mutations_locked);
            assert!(state_a.manager.is_valid());
            assert!(resolved.last_sync_at.is_some());
            assert!(!clone_a.join("journals/2026-08.toml").exists());
            let backup = resolved
                .last_backup_branch
                .as_deref()
                .expect("backup branch created");
            assert!(backup.starts_with("yap-backup/local-"));

            // Exact uncommitted dirty bytes MUST exist in `yap-backup/local-*`!
            let archived_aug = git_cmd(
                &clone_a,
                &["show", &format!("{backup}:journals/2026-08.toml")],
            );
            assert_eq!(archived_aug.as_bytes(), dirty_aug_bytes);

            // `.ledger-state/` must NOT be in the recovery snapshot
            let archived_files = git_cmd(&clone_a, &["ls-tree", "-r", "--name-only", backup]);
            assert!(!archived_files.contains(".ledger-state"));

            // Live ledger now matches remote
            let memo = state_a
                .manager
                .with_ledger(|l| {
                    l.transaction_by_id(EntityId::new(710_001).unwrap())
                        .map(|t| t.memo.clone())
                })
                .flatten();
            assert_eq!(memo.as_deref(), Some("Remote clean tx"));
        }

        // Part B: Mid-merge (`MERGE_HEAD` + unmerged index + dirty working tree conflict edits) & missing identity
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(710_002),
                        d(2026, 5, 4),
                        "55.00",
                        "Remote B conflict",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }

            {
                let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
                state_a.git_backup.init_backup(false).unwrap();
                state_a
                    .manager
                    .create_transaction(state_a.manager.version(), sample_tx(
                        Some(710_002),
                        d(2026, 5, 4),
                        "66.00",
                        "Local A conflict",
                    ))
                    .unwrap();
                state_a.git_backup.sync_now().unwrap();
            }

            // Start an external conflicted merge in clone_a (`MERGE_HEAD` + unmerged stages in `.git/index`)
            let runner = GitRunner::resolve().unwrap();
            let merge_out = runner
                .run_raw(
                    &clone_a,
                    &["merge", "--no-commit", "origin/main"],
                    &[],
                    LOCAL_GIT_TIMEOUT,
                )
                .unwrap();
            assert!(!merge_out.status.success());
            assert!(clone_a.join(".git/MERGE_HEAD").exists());

            // Write additional mid-merge manual edits into `journals/2026-05.toml` and clear identity
            let mid_merge_custom =
                b"# Mid-merge partial manual resolution saved before UseRemote\n";
            fs::write(clone_a.join("journals/2026-05.toml"), mid_merge_custom).unwrap();
            git_cmd(&clone_a, &["config", "user.name", ""]);
            git_cmd(&clone_a, &["config", "user.email", ""]);

            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            let st_open = state_a.git_backup.cached_status();
            assert_eq!(st_open.phase, GitBackupPhaseDto::DivergedConflict);
            assert!(st_open.mutations_locked);

            let resolved = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::UseRemote)
                .unwrap();
            assert_eq!(resolved.phase, GitBackupPhaseDto::NeedsIdentity);
            assert!(!resolved.mutations_locked);
            assert!(state_a.manager.is_valid());
            assert!(resolved.last_sync_at.is_some());
            assert!(!clone_a.join(".git/MERGE_HEAD").exists());

            let backup = resolved.last_backup_branch.as_deref().unwrap();
            let archived_may = git_cmd(
                &clone_a,
                &["show", &format!("{backup}:journals/2026-05.toml")],
            );
            assert_eq!(
                archived_may.as_bytes(),
                mid_merge_custom,
                "recovery snapshot must run BEFORE merge --abort / reset --hard"
            );
        }
    }

    #[test]
    fn regression_2_resolve_conflict_rejected_when_disabled_in_parent_repo_non_diverged_or_stale() {
        // 1. Rejected inside an uninitialized workspace nested in a parent Git repo (parent repo untouched!)
        {
            let outer = tempfile::tempdir().unwrap();
            git_cmd(outer.path(), &["init", "-b", "main"]);
            configure_test_identity(outer.path());
            let parent_tracked = outer.path().join("parent-notes.txt");
            fs::write(&parent_tracked, "committed parent content\n").unwrap();
            git_cmd(outer.path(), &["add", "parent-notes.txt"]);
            git_cmd(outer.path(), &["commit", "-m", "parent commit"]);
            let parent_head_before = git_cmd(outer.path(), &["rev-parse", "HEAD"]);
            // Add dirty uncommitted edit to parent repo
            fs::write(&parent_tracked, "precious uncommitted parent edit\n").unwrap();

            let nested_ws = outer.path().join("nested/yap-workspace");
            let state = AppState::open_or_init(&nested_ws, "CNY").unwrap();

            for action in [
                GitResolutionActionDto::Merge,
                GitResolutionActionDto::KeepLocal,
                GitResolutionActionDto::UseRemote,
            ] {
                assert!(state.git_backup.resolve_conflict(action).is_err());
            }

            // Even if enabled=true is persisted before `.git` is initialized in `nested_ws`,
            // `resolve_conflict` MUST reject and leave the parent repository 100% untouched.
            state
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 30,
                    auto_sync_interval_minutes: 10,
                })
                .unwrap();
            for action in [
                GitResolutionActionDto::Merge,
                GitResolutionActionDto::KeepLocal,
                GitResolutionActionDto::UseRemote,
            ] {
                assert!(state.git_backup.resolve_conflict(action).is_err());
            }

            assert_eq!(
                git_cmd(outer.path(), &["rev-parse", "HEAD"]),
                parent_head_before
            );
            assert_eq!(
                fs::read_to_string(&parent_tracked).unwrap(),
                "precious uncommitted parent edit\n"
            );
            assert!(!nested_ws.join(".git").exists());
        }

        // 2. Rejected when non-diverged, disabled, or when HEAD/upstream tips changed externally (stale)
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();

            // Non-diverged (`Idle`): rejected
            assert!(state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::UseRemote)
                .unwrap_err()
                .contains("not currently locked"));

            // Create divergence
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(720_001),
                        d(2026, 5, 10),
                        "12.00",
                        "Remote B",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(720_002),
                    d(2026, 6, 10),
                    "14.00",
                    "Local A1",
                ))
                .unwrap();
            let div = state_a.git_backup.sync_now().unwrap();
            assert_eq!(div.phase, GitBackupPhaseDto::DivergedMergeable);

            // Disable Git backup: unlocks and rejects `resolve_conflict`
            state_a
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: false,
                    auto_commit_debounce_seconds: 30,
                    auto_sync_interval_minutes: 10,
                })
                .unwrap();
            assert!(state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::Merge)
                .unwrap_err()
                .contains("disabled"));

            // Re-enable -> re-detects divergence at (HEAD_1, UPSTREAM_1)
            let re_div = state_a
                .git_backup
                .update_settings(GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 30,
                    auto_sync_interval_minutes: 10,
                })
                .unwrap();
            assert_eq!(re_div.phase, GitBackupPhaseDto::DivergedMergeable);

            // Advance HEAD externally in terminal (HEAD_1 -> HEAD_2) without refreshing YAP status!
            fs::write(clone_a.join("notes.txt"), "external commit\n").unwrap();
            git_cmd(&clone_a, &["add", "notes.txt"]);
            git_cmd(&clone_a, &["commit", "-m", "External unreviewed commit"]);

            // First `resolve_conflict` MUST reject due to stale reviewed OIDs and refresh status!
            let stale_err = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::Merge)
                .unwrap_err();
            assert!(
                stale_err.contains("changed externally"),
                "unexpected error: {stale_err}"
            );
            assert_eq!(state_a.git_backup.cached_status().ahead, 2);

            // Now that status was refreshed to HEAD_2, user-retried Merge succeeds cleanly!
            let merged = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::Merge)
                .unwrap();
            assert_eq!(merged.phase, GitBackupPhaseDto::Idle);
        }
    }

    #[test]
    fn regression_3_barrier_concurrency_zero_toctou_between_divergence_lock_and_inflight_writes() {
        use crate::dto::SyncedFxRateDto;
        use crate::fx_sync::FetchedFxBatch;
        use ledger_core::RawFxRate;
        use std::sync::Barrier;

        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Clone B pushes a May commit; Clone A creates & commits a June tx locally (not yet fetched B!)
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(730_001),
                    d(2026, 5, 15),
                    "30.00",
                    "Remote B commit",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        let state_a = Arc::new(AppState::from_manager(
            WorkspaceManager::open(&clone_a).unwrap(),
        ));
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(730_002),
                d(2026, 6, 15),
                "40.00",
                "Local A pre-existing",
            ))
            .unwrap();
        git_cmd(&clone_a, &["add", "-A"]);
        git_cmd(&clone_a, &["commit", "-m", "Local A commit"]);

        // Before `sync_now` fetches `origin/main`, `ensure_writable()` succeeds!
        assert!(state_a.git_backup.ensure_writable().is_ok());
        let hashes_before = compute_managed_file_hashes(&clone_a).unwrap();

        // Deterministic 3-party barrier:
        // 1. In-flight TX thread & In-flight FX thread BOTH pass `git_backup.ensure_writable()`.
        // 2. Sync thread runs `sync_now()`, fetches `origin/main`, detects divergence, and locks `WorkspaceManager` under `io_lock`.
        // 3. TX thread and FX thread proceed directly into `save_transaction` and `apply_synced_fx_batch` (post-fast-check!)
        //    and MUST both be rejected inside `WorkspaceManager`'s `io_lock` with zero disk modifications!
        let fast_check_barrier = Arc::new(Barrier::new(3));
        let lock_engaged_barrier = Arc::new(Barrier::new(3));

        let state_tx = Arc::clone(&state_a);
        let b1_tx = Arc::clone(&fast_check_barrier);
        let b2_tx = Arc::clone(&lock_engaged_barrier);
        let tx_handle = thread::spawn(move || {
            state_tx.git_backup.ensure_writable().unwrap();
            b1_tx.wait();
            b2_tx.wait();
            commands::save_transaction(
                &state_tx.manager,
                state_tx.manager.version(),
                sample_tx(None, d(2026, 6, 16), "99.00", "In-flight TOCTOU tx"),
            )
        });

        let state_fx = Arc::clone(&state_a);
        let b1_fx = Arc::clone(&fast_check_barrier);
        let b2_fx = Arc::clone(&lock_engaged_barrier);
        let fx_handle = thread::spawn(move || {
            state_fx.git_backup.ensure_writable().unwrap();
            b1_fx.wait();
            b2_fx.wait();
            let batch = FetchedFxBatch {
                provider: Some("test-provider".to_string()),
                quotes_to_write: vec![RawFxRate {
                    date: d(2026, 6, 16),
                    base: "USD".to_string(),
                    quote: "CNY".to_string(),
                    rate: ExactDecimal::parse("7.2500").unwrap(),
                    source: Some("test-provider".to_string()),
                }],
                missing_currencies: vec![],
                rates: vec![SyncedFxRateDto {
                    currency: "USD".to_string(),
                    rate: Some(ledger_core::decimal::WireDecimal("7.2500".into())),
                    source: Some("test-provider".to_string()),
                }],
            };
            commands::apply_synced_fx_batch(&state_fx.manager, d(2026, 6, 16), "CNY", batch)
        });

        fast_check_barrier.wait();
        let synced = state_a.git_backup.sync_now().unwrap();
        assert_eq!(synced.phase, GitBackupPhaseDto::DivergedMergeable);
        assert!(synced.mutations_locked);
        lock_engaged_barrier.wait();

        let tx_err = tx_handle.join().unwrap().unwrap_err();
        let fx_err = fx_handle.join().unwrap().unwrap_err();
        assert_eq!(tx_err, LOCK_MSG_MERGEABLE);
        assert_eq!(fx_err, LOCK_MSG_MERGEABLE);

        // Also test direct `io_lock` contention when a writer thread already passed the pre-`io_lock` check:
        // unlock temporarily, let writer pass outer check while `io_lock` is held, queue `set_external_write_lock` first.
        assert_eq!(
            compute_managed_file_hashes(&clone_a).unwrap(),
            hashes_before
        );
        assert!(!clone_a.join("prices/2026.toml").exists());
        assert_eq!(state_a.manager.with_ledger(|l| l.live_tx_count()), Some(1));
    }

    #[test]
    fn regression_4_rejected_non_fast_forward_push_refetches_and_locks_in_divergence() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Step 1: Create initial clean divergence (B1 on remote vs A1 on clone_a)
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(740_001),
                    d(2026, 5, 10),
                    "10.00",
                    "B1 remote",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(740_002),
                d(2026, 6, 10),
                "20.00",
                "A1 local",
            ))
            .unwrap();

        let div1 = state_a.git_backup.sync_now().unwrap();
        assert_eq!(div1.phase, GitBackupPhaseDto::DivergedMergeable);
        assert!(div1.mutations_locked);

        // Step 2: While clone_a has reviewed (A1, B1), clone_b pushes ANOTHER commit B2 to remote!
        // Now when clone_a merges B1 locally and attempts to push `HEAD:refs/heads/main`,
        // the bare remote rejects the push as non-fast-forward, triggering automatic re-fetch + divergence lock!
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(740_003),
                    d(2026, 7, 10),
                    "30.00",
                    "B2 concurrent remote push",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        let after_race = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::Merge)
            .unwrap();
        assert_eq!(after_race.phase, GitBackupPhaseDto::DivergedMergeable);
        assert!(
            after_race.mutations_locked,
            "rejected non-ff push must re-fetch and lock in divergence"
        );
        assert_eq!(after_race.behind, 1);
        assert!(state_a.manager.external_write_lock().is_some());

        // Resolving the newly fetched divergence now merges B2 and pushes cleanly!
        let final_st = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::Merge)
            .unwrap();
        assert_eq!(final_st.phase, GitBackupPhaseDto::Idle);
        assert!(!final_st.mutations_locked);
        assert_eq!(state_a.manager.with_ledger(|l| l.live_tx_count()), Some(3));
    }

    #[test]
    fn regression_5_reopen_mid_merge_and_inspection_failure_preserves_existing_lock() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(750_001),
                    d(2026, 5, 1),
                    "15.00",
                    "Remote conflict B",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }
        {
            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(750_001),
                    d(2026, 5, 1),
                    "25.00",
                    "Local conflict A",
                ))
                .unwrap();
            state_a.git_backup.sync_now().unwrap();
        }

        // Trigger external mid-merge (`MERGE_HEAD`) before reopening YAP
        let runner = GitRunner::resolve().unwrap();
        let out = runner
            .run_raw(
                &clone_a,
                &["merge", "--no-commit", "origin/main"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )
            .unwrap();
        assert!(!out.status.success());
        assert!(clone_a.join(".git/MERGE_HEAD").exists());

        // Reopen workspace: constructor inspection MUST lock mutations immediately
        let reopened = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        let initial = reopened.git_backup.cached_status();
        assert_eq!(initial.phase, GitBackupPhaseDto::DivergedConflict);
        assert!(initial.mutations_locked);
        assert_eq!(
            initial.divergence.as_ref().and_then(|d| d.conflict_kind),
            Some(GitConflictKindDto::InProgressMerge)
        );
        assert_eq!(
            reopened.manager.external_write_lock().as_deref(),
            Some(LOCK_MSG_CONFLICT)
        );

        // Simulate an inspection failure while locked (temporarily break `.git/HEAD` so Git topology/inspection fails)
        let head_file = clone_a.join(".git/HEAD");
        let head_backup = fs::read(&head_file).unwrap();
        fs::write(&head_file, "corrupt-not-a-ref\n").unwrap();

        let after_err = reopened.git_backup.refresh_status();
        assert!(
            after_err.mutations_locked,
            "inspection failure MUST preserve existing mutations_locked=true"
        );
        assert!(after_err.last_error.is_some());
        assert!(
            reopened.manager.external_write_lock().is_some(),
            "WorkspaceManager external_write_lock MUST remain active after inspection error"
        );

        // Restore `.git/HEAD` so cleanup/further checks remain healthy
        fs::write(&head_file, head_backup).unwrap();
    }

    #[test]
    fn regression_6_tracked_ledger_state_app_lock_and_ignored_managed_files_are_rejected() {
        // Part A: Force-tracked `.ledger-state/app.lock` rejected before commit AND before UseRemote reset
        {
            let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
            {
                let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
                state_b
                    .manager
                    .create_transaction(state_b.manager.version(), sample_tx(
                        Some(760_001),
                        d(2026, 5, 8),
                        "18.00",
                        "Remote B",
                    ))
                    .unwrap();
                state_b.git_backup.sync_now().unwrap();
            }

            let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
            state_a.git_backup.init_backup(false).unwrap();
            state_a
                .manager
                .create_transaction(state_a.manager.version(), sample_tx(
                    Some(760_002),
                    d(2026, 6, 8),
                    "28.00",
                    "Local A",
                ))
                .unwrap();

            // Force-stage `.ledger-state/app.lock` into `.git/index`
            git_cmd(&clone_a, &["add", "-f", ".ledger-state/app.lock"]);

            // Commit step in `sync_now` MUST refuse to commit `.ledger-state/app.lock`!
            let sync_st = state_a.git_backup.sync_now().unwrap();
            assert_eq!(sync_st.phase, GitBackupPhaseDto::SyncError);
            let err_text = sync_st.last_error.as_deref().unwrap_or("");
            assert!(
                err_text.contains(".ledger-state") && err_text.contains("git rm -r --cached"),
                "expected actionable .ledger-state error, got: {err_text}"
            );
            assert!(clone_a.join(".ledger-state/app.lock").exists());

            // Unstage, enter divergence, then force-stage `.ledger-state/app.lock` and verify `UseRemote` refuses BEFORE reset_hard!
            git_cmd(&clone_a, &["rm", "-r", "--cached", ".ledger-state"]);
            let div_st = state_a.git_backup.sync_now().unwrap();
            assert_eq!(div_st.phase, GitBackupPhaseDto::DivergedMergeable);

            git_cmd(&clone_a, &["add", "-f", ".ledger-state/app.lock"]);
            let reset_err = state_a
                .git_backup
                .resolve_conflict(GitResolutionActionDto::UseRemote)
                .unwrap_err();
            assert!(
                reset_err.contains(".ledger-state"),
                "expected UseRemote rejection when .ledger-state is tracked, got: {reset_err}"
            );
            assert!(
                clone_a.join(".ledger-state/app.lock").exists(),
                "app.lock must never be unlinked"
            );
        }

        // Part B: `.gitignore` excluding managed ledger files (`journals/*.toml`) is caught clearly
        {
            let dir = tempfile::tempdir().unwrap();
            let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
            state.git_backup.init_backup(false).unwrap();
            configure_test_identity(dir.path());
            fs::write(
                dir.path().join(".gitignore"),
                ".ledger-state/\n.DS_Store\njournals/*.toml\n",
            )
            .unwrap();
            commands::upsert_transaction_in_state(
                &state,
                state.manager.version(),
                sample_tx(None, d(2026, 9, 1), "12.00", "September tx"),
            )
            .unwrap();

            let st = state.git_backup.sync_now().unwrap();
            assert_eq!(st.phase, GitBackupPhaseDto::SyncError);
            assert!(
                st.last_error
                    .as_deref()
                    .unwrap_or("")
                    .contains("journals/2026-09.toml"),
                "expected check-ignore failure for journals/2026-09.toml, got: {:?}",
                st.last_error
            );
        }
    }

    #[test]
    fn regression_7_two_remote_repo_uses_active_branch_tracking_remote_and_rejects_mirror_remotes()
    {
        let root = tempfile::tempdir().unwrap();
        let origin_bare = root.path().join("origin-decoy.git");
        let backup_bare = root.path().join("backup-real.git");
        let ws_dir = root.path().join("ws");

        fs::create_dir_all(&origin_bare).unwrap();
        fs::create_dir_all(&backup_bare).unwrap();
        git_cmd(&origin_bare, &["init", "--bare", "-b", "main"]);
        git_cmd(&backup_bare, &["init", "--bare", "-b", "main"]);

        let state = AppState::open_or_init(&ws_dir, "CNY").unwrap();
        state.git_backup.init_backup(false).unwrap();
        configure_test_identity(&ws_dir);
        git_cmd(&ws_dir, &["branch", "-M", "main"]);

        // Add BOTH `origin` and `backup`, but track `backup/main`!
        git_cmd(
            &ws_dir,
            &["remote", "add", "origin", origin_bare.to_str().unwrap()],
        );
        git_cmd(
            &ws_dir,
            &["remote", "add", "backup", backup_bare.to_str().unwrap()],
        );
        state.git_backup.sync_now().unwrap();
        git_cmd(&ws_dir, &["push", "-u", "backup", "main"]);

        commands::upsert_transaction_in_state(
            &state,
            state.manager.version(),
            sample_tx(None, d(2026, 5, 25), "64.00", "Tracked on backup remote"),
        )
        .unwrap();

        let synced = state.git_backup.sync_now().unwrap();
        assert_eq!(synced.phase, GitBackupPhaseDto::Idle);
        assert_eq!(synced.remote_name.as_deref(), Some("backup"));
        assert_eq!(synced.upstream_ref.as_deref(), Some("backup/main"));

        // `backup_bare` MUST have the new commit on `refs/heads/main`, while `origin_bare` has ZERO commits!
        let local_head = git_cmd(&ws_dir, &["rev-parse", "HEAD"]);
        let backup_head = git_cmd(&backup_bare, &["rev-parse", "refs/heads/main"]);
        assert_eq!(local_head.trim(), backup_head.trim());

        let origin_refs = git_cmd(&origin_bare, &["for-each-ref"]);
        assert!(
            origin_refs.trim().is_empty(),
            "origin must remain untouched when branch tracks backup, got: {origin_refs}"
        );

        // Setting `remote.backup.mirror = true` MUST be rejected
        git_cmd(&ws_dir, &["config", "remote.backup.mirror", "true"]);
        let mirror_st = state.git_backup.sync_now().unwrap();
        assert_eq!(mirror_st.phase, GitBackupPhaseDto::SyncError);
        assert!(mirror_st
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("mirror"));
    }

    #[test]
    fn regression_8_worker_shutdown_completes_promptly_during_active_operation_and_guards_detached_head(
    ) {
        let (_root, _bare, clone_a, _clone_b) = setup_two_synced_clones();

        // Configure a slow `uploadpack` on `origin` that writes a sentinel file once fetch actually starts
        let fetch_started_sentinel = _root.path().join("fetch-actually-started.flag");
        let slow_uploadpack = format!(
            "sh -c 'touch \"{}\" && sleep 10'",
            fetch_started_sentinel.display()
        );
        git_cmd(
            &clone_a,
            &["config", "remote.origin.uploadpack", &slow_uploadpack],
        );

        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a
            .git_backup
            .update_settings(GitBackupSettingsDto {
                enabled: true,
                auto_commit_debounce_seconds: 5,
                auto_sync_interval_minutes: 10,
            })
            .unwrap();

        state_a.git_backup.start();
        {
            state_a
                .git_backup
                .inner
                .persisted
                .write()
                .unwrap()
                .auto_commit_debounce_seconds = 1;
            state_a.git_backup.notify_ledger_snapshot(999_999);
        }

        // Wait until the sentinel file proves `git fetch` is genuinely inside `uploadpack`!
        let wait_start = Instant::now();
        while !fetch_started_sentinel.exists() {
            assert!(
                wait_start.elapsed() < Duration::from_secs(5),
                "worker did not enter active git fetch uploadpack in time"
            );
            thread::sleep(Duration::from_millis(20));
        }

        // Now call `stop()` while `sleep 10` is actively running inside `git fetch`!
        let stop_start = Instant::now();
        state_a.git_backup.stop();
        let stop_elapsed = stop_start.elapsed();
        assert!(
            stop_elapsed < Duration::from_secs(2),
            "worker stop() must terminate active subprocess group promptly without spawning fresh inspection, took {stop_elapsed:?}"
        );

        // Restore uploadpack and verify detached HEAD refuses automatic commits (Finding 14)
        git_cmd(
            &clone_a,
            &["config", "--unset", "remote.origin.uploadpack"],
        );
        git_cmd(&clone_a, &["checkout", "--detach", "HEAD"]);
        let head_before = git_cmd(&clone_a, &["rev-parse", "HEAD"]);
        commands::upsert_transaction_in_state(
            &state_a,
            state_a.manager.version(),
            sample_tx(None, d(2026, 5, 28), "17.00", "Edit on detached HEAD"),
        )
        .unwrap();

        let det_st = state_a.git_backup.sync_now().unwrap();
        assert_eq!(det_st.phase, GitBackupPhaseDto::SyncError);
        assert!(det_st
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("detached HEAD"));
        assert_eq!(
            git_cmd(&clone_a, &["rev-parse", "HEAD"]),
            head_before,
            "detached HEAD must never create orphaned auto-commits"
        );
    }

    #[test]
    fn regression_live_disk_invalid_toml_not_committed_and_disabled_runs_zero_repo_git_commands() {
        // 1. Disabled workspace NEVER triggers repo-local `core.fsmonitor` inside workspace folder (Finding 9)
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("fsmonitor-triggered.txt");
        let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
        git_cmd(dir.path(), &["init", "-b", "main"]);
        git_cmd(
            dir.path(),
            &[
                "config",
                "core.fsmonitor",
                &format!("touch '{}'", marker.display()),
            ],
        );

        // `cfg.enabled == false` -> `refresh_status()` MUST NOT run `git status` / `inspect_repo` in `dir`!
        let disabled_st = state.git_backup.refresh_status();
        assert_eq!(disabled_st.phase, GitBackupPhaseDto::Disabled);
        assert!(disabled_st.repo_initialized);
        assert!(
            !marker.exists(),
            "repo-local core.fsmonitor must NOT execute while Git backup is disabled!"
        );

        // 2. Invalid external TOML edit on disk BEFORE watcher fires MUST NOT be auto-committed (Finding 7)
        git_cmd(dir.path(), &["config", "--unset", "core.fsmonitor"]);
        state.git_backup.init_backup(false).unwrap();
        configure_test_identity(dir.path());
        let first_sync = state.git_backup.sync_now().unwrap();
        assert_eq!(first_sync.phase, GitBackupPhaseDto::LocalOnly);
        let clean_head = git_cmd(dir.path(), &["rev-parse", "HEAD"]);

        // External editor writes corrupt TOML directly to `journals/2026-05.toml` without calling `reload()`
        fs::create_dir_all(dir.path().join("journals")).unwrap();
        fs::write(
            dir.path().join("journals/2026-05.toml"),
            "corrupt = [unclosed",
        )
        .unwrap();

        let bad_sync = state.git_backup.sync_now().unwrap();
        assert_eq!(bad_sync.phase, GitBackupPhaseDto::SyncError);
        assert_eq!(
            git_cmd(dir.path(), &["rev-parse", "HEAD"]),
            clean_head,
            "invalid on-disk TOML must NEVER be auto-committed!"
        );
        assert!(bad_sync.status_version > first_sync.status_version);
    }

    #[test]
    fn regression_re_review_use_remote_preserves_personal_ignored_files_and_exact_crlf_bytes() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Remote B commits a valid change AND tracks `receipts/shared.pdf` (simulating a remote
        // file that collides with a locally ignored path)
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(810_001),
                    d(2026, 6, 1),
                    "42.00",
                    "Remote B tx",
                ))
                .unwrap();
            fs::create_dir_all(clone_b.join("receipts")).unwrap();
            fs::write(clone_b.join("receipts/shared.pdf"), b"remote shared pdf").unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        // Local A has `* text=auto` in `.gitattributes`, locally ignores `receipts/`, holds:
        // - an unrelated personal file `receipts/personal.pdf` (not on remote),
        // - an unrelated `metadata/personal.toml` (non-managed file under metadata/),
        // - a locally ignored `receipts/shared.pdf` (which remote tracks and reset --hard will overwrite),
        // - and a CRLF uncommitted edit to a tracked journal.
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(810_002),
                d(2026, 6, 2),
                "55.00",
                "Local A tx",
            ))
            .unwrap();
        fs::write(clone_a.join(".gitattributes"), "* text=auto\n").unwrap();
        let mut gi = fs::read_to_string(clone_a.join(".gitignore")).unwrap_or_default();
        gi.push_str("\nreceipts/\n");
        fs::write(clone_a.join(".gitignore"), gi).unwrap();
        state_a.git_backup.sync_now().unwrap();
        assert!(state_a.git_backup.cached_status().mutations_locked);

        // Create personal ignored files, unrelated metadata file, and exact CRLF uncommitted bytes
        fs::create_dir_all(clone_a.join("receipts")).unwrap();
        let personal_pdf = clone_a.join("receipts/personal.pdf");
        let personal_bytes = b"%PDF-1.7 personal receipt bytes\r\n";
        fs::write(&personal_pdf, personal_bytes).unwrap();

        let shared_pdf = clone_a.join("receipts/shared.pdf");
        let local_shared_bytes = b"%PDF-1.7 local ignored receipt overwritten by remote\r\n";
        fs::write(&shared_pdf, local_shared_bytes).unwrap();

        let metadata_personal = clone_a.join("metadata/personal.toml");
        let metadata_personal_bytes = b"note = 'do not delete unrelated metadata file'\n";
        fs::write(&metadata_personal, metadata_personal_bytes).unwrap();

        let crlf_journal = clone_a.join("journals/2026-06.toml");
        let crlf_bytes = b"schema_version = 1\r\n# Exact CRLF recovery line\r\n";
        fs::write(&crlf_journal, crlf_bytes).unwrap();

        let resolved = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::UseRemote)
            .unwrap();
        assert_eq!(resolved.phase, GitBackupPhaseDto::Idle);
        assert!(!resolved.mutations_locked);

        // Personal ignored file AND unrelated `metadata/personal.toml` MUST still exist on disk untouched!
        assert_eq!(
            fs::read(&personal_pdf).unwrap(),
            personal_bytes,
            "UseRemote MUST NOT delete locally ignored personal files!"
        );
        assert_eq!(
            fs::read(&metadata_personal).unwrap(),
            metadata_personal_bytes,
            "UseRemote MUST NOT delete unrelated metadata/personal.toml!"
        );

        // Recovery branch MUST contain BOTH exact CRLF bytes AND the overwritten locally ignored `receipts/shared.pdf`!
        let backup_branch = resolved.last_backup_branch.expect("backup branch");
        let recovered_raw = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args(["show", &format!("{backup_branch}:journals/2026-06.toml")])
            .output()
            .unwrap();
        assert!(recovered_raw.status.success());
        assert_eq!(
            recovered_raw.stdout, crlf_bytes,
            "recovery branch MUST preserve exact CRLF bytes bypassing .gitattributes text filters"
        );
        let recovered_shared = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args(["show", &format!("{backup_branch}:receipts/shared.pdf")])
            .output()
            .unwrap();
        assert!(recovered_shared.status.success());
        assert_eq!(
            recovered_shared.stdout, local_shared_bytes,
            "recovery branch MUST capture locally ignored files before reset --hard overwrites them"
        );
    }

    #[test]
    fn regression_re_review_keep_local_preserves_mid_merge_edits_and_rejects_stale_merge_start() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(820_001),
                    d(2026, 7, 1),
                    "10.00",
                    "Remote conflict B",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(820_001),
                d(2026, 7, 1),
                "20.00",
                "Local conflict A",
            ))
            .unwrap();
        let div = state_a.git_backup.sync_now().unwrap();
        assert_eq!(div.phase, GitBackupPhaseDto::DivergedConflict);

        // Start an external merge AFTER user reviewed divergence (without refreshing yet)
        let runner = GitRunner::resolve().unwrap();
        let merge_out = runner
            .run_raw(
                &clone_a,
                &["merge", "--no-commit", "origin/main"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )
            .unwrap();
        assert!(!merge_out.status.success());
        let manual_edit = b"# Manual mid-merge edit that MUST NOT be lost\n";
        fs::write(clone_a.join("journals/2026-07.toml"), manual_edit).unwrap();

        // Stale KeepLocal BEFORE refreshing MUST be rejected because `in_progress_op` changed!
        let stale_err = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::KeepLocal)
            .unwrap_err();
        assert!(
            stale_err.contains("changed externally"),
            "expected stale-state rejection when external merge started after review, got: {stale_err}"
        );
        assert_eq!(
            fs::read(clone_a.join("journals/2026-07.toml")).unwrap(),
            manual_edit,
            "rejected stale KeepLocal must leave manual edits intact"
        );

        // Now after status has been refreshed to the in-progress merge, KeepLocal succeeds AND
        // archives the manual mid-merge edits into a `yap-backup/local-*` branch before aborting!
        let resolved = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::KeepLocal)
            .unwrap();
        assert_eq!(resolved.phase, GitBackupPhaseDto::Idle);

        let local_backups = git_cmd(&clone_a, &["branch", "--list", "yap-backup/local-*"]);
        let local_branch = local_backups
            .lines()
            .map(|l| l.trim().trim_start_matches("* "))
            .find(|l| !l.is_empty())
            .expect("KeepLocal must create yap-backup/local-* before aborting in-progress merge");
        let recovered = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args(["show", &format!("{local_branch}:journals/2026-07.toml")])
            .output()
            .unwrap();
        assert!(recovered.status.success());
        assert_eq!(
            recovered.stdout, manual_edit,
            "KeepLocal local recovery branch must preserve exact manual mid-merge edits"
        );
    }

    #[test]
    fn regression_re_review_debounced_commit_does_not_push_when_auto_sync_is_off_and_prepush_validates_head() {
        let (_root, bare, clone_a, _clone_b) = setup_two_synced_clones();
        let initial_remote_head = git_cmd(&bare, &["rev-parse", "refs/heads/main"]);

        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a
            .git_backup
            .update_settings(GitBackupSettingsDto {
                enabled: true,
                auto_commit_debounce_seconds: 30,
                auto_sync_interval_minutes: 0, // Auto-sync OFF!
            })
            .unwrap();

        commands::upsert_transaction_in_state(
            &state_a,
            state_a.manager.version(),
            sample_tx(None, d(2026, 8, 5), "33.00", "Local only debounce commit"),
        )
        .unwrap();

        // Trigger a debounced commit cycle directly: MUST commit locally but NOT push to bare remote!
        let debounced = run_sync_cycle_on_inner(&state_a.git_backup.inner, SyncTrigger::DebouncedCommit)
            .unwrap();
        assert!(!debounced.has_uncommitted_changes);
        assert_eq!(debounced.ahead, 1);
        assert_eq!(
            git_cmd(&bare, &["rev-parse", "refs/heads/main"]),
            initial_remote_head,
            "autoSyncIntervalMinutes=0 must NOT fetch/push during debounced local auto-commit"
        );

        // Pre-push validation: commit an invalid TOML file directly in Git so HEAD is clean & ahead
        fs::write(clone_a.join("journals/2026-08.toml"), "broken = [toml").unwrap();
        git_cmd(&clone_a, &["add", "journals/2026-08.toml"]);
        git_cmd(&clone_a, &["commit", "-m", "Invalid committed ledger"]);

        let push_attempt = state_a.git_backup.sync_now().unwrap();
        assert_eq!(push_attempt.phase, GitBackupPhaseDto::SyncError);
        assert!(
            push_attempt
                .last_error
                .as_deref()
                .unwrap_or("")
                .contains("Refused to push invalid committed ledger"),
            "expected pre-push invalid ledger refusal, got: {:?}",
            push_attempt.last_error
        );
        assert_eq!(
            git_cmd(&bare, &["rev-parse", "refs/heads/main"]),
            initial_remote_head,
            "invalid committed ledger must NEVER be pushed to remote"
        );
    }

    #[test]
    fn regression_re_review_use_remote_refuses_invalid_remote_ledger_before_reset() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Clone B pushes an INVALID TOML commit to remote
        fs::create_dir_all(clone_b.join("journals")).unwrap();
        fs::write(clone_b.join("journals/2026-09.toml"), "corrupt = [bad").unwrap();
        git_cmd(&clone_b, &["add", "journals/2026-09.toml"]);
        git_cmd(&clone_b, &["commit", "-m", "Corrupt remote ledger"]);
        git_cmd(&clone_b, &["push", "origin", "HEAD:refs/heads/main"]);

        // Clone A makes a valid local commit -> diverges with remote
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(830_001),
                d(2026, 8, 10),
                "19.00",
                "Valid local tx",
            ))
            .unwrap();
        let div = state_a.git_backup.sync_now().unwrap();
        assert!(div.mutations_locked);
        let local_head_before = git_cmd(&clone_a, &["rev-parse", "HEAD"]);

        let err = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::UseRemote)
            .unwrap_err();
        assert!(
            err.contains("failed YAP validation"),
            "UseRemote must refuse invalid incoming remote ledger before resetting, got: {err}"
        );
        assert_eq!(
            git_cmd(&clone_a, &["rev-parse", "HEAD"]),
            local_head_before,
            "HEAD must remain untouched when UseRemote refuses invalid remote commit"
        );
    }

    #[test]
    fn regression_re_review_reload_does_not_normalize_misplaced_files_while_externally_locked() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
        mgr.upsert_account(RawAccount {
            name: "Assets:Cash".into(),
            root_type: AccountType::Assets,
            open_date: d(2020, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        })
        .unwrap();
        mgr.upsert_account(RawAccount {
            name: "Expenses:Food".into(),
            root_type: AccountType::Expenses,
            open_date: d(2020, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        })
        .unwrap();

        // Create a valid 2026-04 transaction, then rename the shard to a misplaced 2026-03.toml
        mgr.create_transaction(mgr.version(), sample_tx(
            Some(9001),
            d(2026, 4, 15),
            "10.00",
            "Misplaced shard tx",
        ))
        .unwrap();
        let canonical = dir.path().join("journals/2026-04.toml");
        let misplaced = dir.path().join("journals/2026-03.toml");
        let misplaced_toml = fs::read_to_string(&canonical).unwrap();
        fs::rename(&canonical, &misplaced).unwrap();

        // Lock workspace externally (simulating active Git divergence lock)
        mgr.set_external_write_lock(Some(LOCK_MSG_CONFLICT.to_string()));

        let status = mgr.reload_from_disk();
        assert!(status.is_valid, "expected valid reload, got: {:?}", status.diagnostics);
        assert!(
            !canonical.exists(),
            "reload_from_disk MUST NOT normalize/create canonical shards while externally write-locked!"
        );
        assert_eq!(fs::read_to_string(&misplaced).unwrap(), misplaced_toml);
    }

    #[test]
    fn regression_re_review_broken_tracking_ref_preserves_existing_divergence_lock() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(840_001),
                    d(2026, 6, 12),
                    "15.00",
                    "Remote B",
                ))
                .unwrap();
            state_b.git_backup.sync_now().unwrap();
        }
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(840_002),
                d(2026, 7, 12),
                "25.00",
                "Local A",
            ))
            .unwrap();
        let div = state_a.git_backup.sync_now().unwrap();
        assert!(div.mutations_locked);

        // Break the configured tracking ref (`branch.main.merge` points to nonexistent remote branch)
        git_cmd(
            &clone_a,
            &["config", "branch.main.merge", "refs/heads/nonexistent-branch"],
        );

        let after_broken = state_a.git_backup.refresh_status();
        assert!(
            after_broken.mutations_locked,
            "broken tracking ref MUST preserve existing divergence lock instead of clearing into NeedsUpstream! got: {:?}",
            after_broken
        );
        assert!(after_broken.last_error.is_some());
    }

    #[test]
    fn regression_re_review_use_remote_captures_displaced_ignored_dir_file_and_symlink() {
        let (_root, _bare, clone_a, clone_b) = setup_two_synced_clones();

        // Remote B adds:
        // 1. regular file `displaced_dir` (collides with local ignored directory `displaced_dir/secret.pdf`)
        // 2. directory file `displaced_file/entry.txt` (collides with local ignored file `displaced_file`)
        // 3. regular file `displaced_link` (collides with local ignored symlink `displaced_link`)
        {
            let state_b = AppState::from_manager(WorkspaceManager::open(&clone_b).unwrap());
            state_b
                .manager
                .create_transaction(state_b.manager.version(), sample_tx(
                    Some(850_001),
                    d(2026, 6, 20),
                    "11.00",
                    "Remote B collision setup",
                ))
                .unwrap();
            fs::write(clone_b.join("displaced_dir"), b"remote file at displaced_dir").unwrap();
            fs::create_dir_all(clone_b.join("displaced_file")).unwrap();
            fs::write(
                clone_b.join("displaced_file/entry.txt"),
                b"remote file under displaced_file/",
            )
            .unwrap();
            fs::write(clone_b.join("displaced_link"), b"remote file at displaced_link").unwrap();
            state_b.git_backup.sync_now().unwrap();
        }

        // Local A ignores all three paths, diverges, and populates the conflicting local ignored entries
        let state_a = AppState::from_manager(WorkspaceManager::open(&clone_a).unwrap());
        state_a.git_backup.init_backup(false).unwrap();
        state_a
            .manager
            .create_transaction(state_a.manager.version(), sample_tx(
                Some(850_002),
                d(2026, 7, 20),
                "22.00",
                "Local A diverge",
            ))
            .unwrap();
        let mut gi = fs::read_to_string(clone_a.join(".gitignore")).unwrap_or_default();
        gi.push_str("\ndisplaced_dir/\ndisplaced_file\ndisplaced_link\n");
        fs::write(clone_a.join(".gitignore"), gi).unwrap();
        state_a.git_backup.sync_now().unwrap();
        assert!(state_a.git_backup.cached_status().mutations_locked);

        // Create the 3 locally ignored entries that `reset --hard` will displace
        // (including a nested `.ledger-state/notes.txt` inside the displaced directory!)
        fs::create_dir_all(clone_a.join("displaced_dir/.ledger-state")).unwrap();
        let secret_bytes = b"ignored directory secret bytes\r\n";
        fs::write(clone_a.join("displaced_dir/secret.pdf"), secret_bytes).unwrap();
        let nested_state_bytes = b"nested user notes inside displaced_dir/.ledger-state\r\n";
        fs::write(
            clone_a.join("displaced_dir/.ledger-state/notes.txt"),
            nested_state_bytes,
        )
        .unwrap();

        let file_bytes = b"ignored file displaced by remote dir\r\n";
        fs::write(clone_a.join("displaced_file"), file_bytes).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink("custom/target.txt", clone_a.join("displaced_link")).unwrap();

        let resolved = state_a
            .git_backup
            .resolve_conflict(GitResolutionActionDto::UseRemote)
            .unwrap();
        assert_eq!(resolved.phase, GitBackupPhaseDto::Idle);

        let backup_branch = resolved.last_backup_branch.expect("backup branch");

        // 1. Displaced ignored directory contents (including nested `.ledger-state/notes.txt`) captured verbatim
        let rec_dir = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args(["show", &format!("{backup_branch}:displaced_dir/secret.pdf")])
            .output()
            .unwrap();
        assert!(rec_dir.status.success());
        assert_eq!(rec_dir.stdout, secret_bytes);
        let rec_nested = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args([
                "show",
                &format!("{backup_branch}:displaced_dir/.ledger-state/notes.txt"),
            ])
            .output()
            .unwrap();
        assert!(rec_nested.status.success());
        assert_eq!(rec_nested.stdout, nested_state_bytes);

        // 2. Displaced ignored file captured verbatim
        let rec_file = std::process::Command::new("git")
            .current_dir(&clone_a)
            .args(["show", &format!("{backup_branch}:displaced_file")])
            .output()
            .unwrap();
        assert!(rec_file.status.success());
        assert_eq!(rec_file.stdout, file_bytes);

        // 3. Displaced ignored symlink captured with mode 120000 and exact target bytes
        #[cfg(unix)]
        {
            let rec_link_mode = git_cmd(
                &clone_a,
                &["ls-tree", &backup_branch, "--", "displaced_link"],
            );
            assert!(
                rec_link_mode.starts_with("120000 "),
                "expected symlink mode 120000 in recovery tree, got: {rec_link_mode}"
            );
            let rec_link_target = std::process::Command::new("git")
                .current_dir(&clone_a)
                .args(["show", &format!("{backup_branch}:displaced_link")])
                .output()
                .unwrap();
            assert!(rec_link_target.status.success());
            assert_eq!(rec_link_target.stdout, b"custom/target.txt");
        }
    }

    #[allow(dead_code)]
    fn _ensure_raw_account_used(_a: RawAccount, _t: AccountType) {}
}

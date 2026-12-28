//! A host owns the active ledger, its caches, subscriptions and background workers.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, RwLockReadGuard};
use std::time::Duration;

use chrono::NaiveDate;
use ledger_core::model::{AccountType, RawAccount};
use ledger_workspace::{
    atomic_write_file, SubscriptionGuard, WorkspaceEvent, WorkspaceManager, WorkspaceWatcher,
    WORKSPACE_TOML,
};
use serde::{Deserialize, Serialize};

use crate::git_backup::GitBackupController;
use crate::{service, GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceStatus};

const WATCH_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum AppEvent {
    SnapshotPublished(SnapshotPublishedEvent),
    ValidityChanged(WorkspaceStatus),
    GitBackupStatusChanged(GitBackupStatusDto),
}

/// Called on the publishing thread, including watcher and Git workers.
/// Queue events for the UI without blocking or re-entering the workspace.
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: AppEvent);
}

pub struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit(&self, _: AppEvent) {}
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreWarning {
    pub reason: String,
    pub fallback_root: String,
}

const STARTER_ACCOUNTS: &[(&str, AccountType)] = &[
    ("Assets:Bank:Checking", AccountType::Assets),
    ("Assets:Cash", AccountType::Assets),
    ("Liabilities:CreditCard", AccountType::Liabilities),
    ("Equity:OpeningBalances", AccountType::Equity),
    ("Income:Salary", AccountType::Income),
    ("Expenses:Food", AccountType::Expenses),
    ("Expenses:General", AccountType::Expenses),
    ("Expenses:Housing", AccountType::Expenses),
];

/// Resources and read caches belonging to a single open workspace.
pub struct AppState {
    /// Dropped BEFORE `manager` so watcher thread exits and releases its `WorkspaceManager` clone.
    watcher: Mutex<Option<WorkspaceWatcher>>,
    /// Dropped BEFORE `manager` so subscriber closures drop any captured clones before `app.lock` teardown.
    subscriptions: Mutex<Vec<SubscriptionGuard>>,
    /// Dropped BEFORE `manager` so Git backup worker exits and releases its `WorkspaceManager` clone.
    pub git_backup: Arc<GitBackupController>,
    pub(crate) dashboard_cache: service::DashboardCache,
    pub(crate) analytics_cache: service::AnalyticsCache,
    pub manager: WorkspaceManager,
}

impl Drop for AppState {
    fn drop(&mut self) {
        self.git_backup.stop();
        self.git_backup.clear_listeners();
        if let Ok(mut w) = self.watcher.lock() {
            w.take();
        }
        if let Ok(mut subs) = self.subscriptions.lock() {
            subs.clear();
        }
    }
}

impl AppState {
    pub fn open_or_init(root: &Path, default_currency: &str) -> Result<Self, String> {
        let open_date = NaiveDate::from_ymd_opt(2000, 1, 1).expect("valid starter open date");
        let seed_accounts: Vec<RawAccount> = STARTER_ACCOUNTS
            .iter()
            .map(|&(name, root_type)| RawAccount {
                name: name.to_string(),
                root_type,
                open_date,
                close_date: None,
                allowed_currencies: None,
                on_budget: false,
            })
            .collect();
        let manager = WorkspaceManager::open_or_init(root, default_currency, &seed_accounts)
            .map_err(|e| format!("failed to open or initialize workspace: {e}"))?;
        Ok(Self::from_manager(manager))
    }

    pub fn from_manager(manager: WorkspaceManager) -> Self {
        let git_backup = Arc::new(GitBackupController::new(manager.clone()));
        Self {
            watcher: Mutex::new(None),
            subscriptions: Mutex::new(Vec::new()),
            git_backup,
            dashboard_cache: service::DashboardCache::default(),
            analytics_cache: service::AnalyticsCache::default(),
            manager,
        }
    }

    pub fn start_watcher(&self, quiescence: Duration) -> Result<(), String> {
        let w = self
            .manager
            .start_watcher(quiescence)
            .map_err(|e| format!("failed to start workspace watcher: {e}"))?;
        *self.watcher.lock().expect("watcher poisoned") = Some(w);
        Ok(())
    }

    pub fn subscribe<F>(&self, listener: F)
    where
        F: Fn(WorkspaceEvent) + Send + Sync + 'static,
    {
        let guard = self.manager.subscribe(listener);
        self.subscriptions
            .lock()
            .expect("subscriptions poisoned")
            .push(guard);
    }
}

fn default_workspace_dir(app_data: &Path) -> std::io::Result<PathBuf> {
    let workspace = app_data.join("workspace");
    if !workspace.join("workspace.toml").try_exists()? {
        // Existing desktop installations keep using their original ledger and its file lock.
        let previous = app_data
            .with_file_name("app.money.ledger")
            .join("workspace");
        if previous.join("workspace.toml").try_exists()? {
            return Ok(previous);
        }
    }
    Ok(workspace)
}

fn workspace_override() -> Option<PathBuf> {
    // Keep the old override working for users launching from an existing script.
    for key in ["YAP_WORKSPACE", "MONEY_WORKSPACE"] {
        if let Ok(path) = std::env::var(key) {
            if !path.trim().is_empty() {
                return Some(PathBuf::from(path));
            }
        }
    }
    None
}

// Zero is reserved for invalidated hosts. Never recycle a session identity.
fn next_session_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .expect("workspace session ids exhausted")
}

struct SessionScopedSink {
    active_session_id: Arc<AtomicU64>,
    my_session_id: u64,
    inner: Arc<dyn EventSink>,
    delivery: Arc<RwLock<()>>,
}

impl EventSink for SessionScopedSink {
    fn emit(&self, event: AppEvent) {
        // Keep the identity check and delivery together. Invalidation also
        // drains callbacks that already passed this check.
        let _delivery = self.delivery.read().unwrap_or_else(|e| e.into_inner());
        if self.active_session_id.load(Ordering::Acquire) == self.my_session_id {
            self.inner.emit(event);
        }
    }
}

fn subscribe_workspace(state: &AppState, sink: Arc<dyn EventSink>) {
    let git_backup = Arc::downgrade(&state.git_backup);
    let workspace_sink = Arc::clone(&sink);
    state.subscribe(move |event| match event {
        WorkspaceEvent::SnapshotPublished { version } => {
            if let Some(backup) = git_backup.upgrade() {
                backup.notify_ledger_snapshot(version);
            }
            workspace_sink.emit(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
                snapshot_version: version,
            }));
        }
        WorkspaceEvent::ValidityChanged { status, .. } => {
            workspace_sink.emit(AppEvent::ValidityChanged(status));
        }
    });
    state.git_backup.subscribe(move |status| {
        sink.emit(AppEvent::GitBackupStatusChanged(status));
    });
    state.git_backup.start();
}

struct HostState {
    current: Arc<AppState>,
    session_id: u64,
    switching: bool,
}

struct Current<'a>(RwLockReadGuard<'a, HostState>);

impl std::ops::Deref for Current<'_> {
    type Target = AppState;

    fn deref(&self) -> &AppState {
        &self.0.current
    }
}

/// A single operation registered before it enters an executor queue.
/// Move this guard into the task, including any non-cancellable blocking work.
#[must_use]
pub struct PinnedAsyncSession {
    pub(crate) state: Arc<AppState>,
    session_id: u64,
}

impl PinnedAsyncSession {
    pub fn session_id(&self) -> u64 {
        self.session_id
    }
}

// Admission is exclusive, but no host lock is held while performing disk I/O
// or joining the outgoing session's worker threads.
struct SwitchGuard<'a> {
    host: &'a WorkspaceHost,
    next_id: u64,
    previous_root: PathBuf,
    before_ledger_generation: u64,
    before_status: WorkspaceStatus,
    before_git_status_version: u64,
}

impl Drop for SwitchGuard<'_> {
    fn drop(&mut self) {
        let host = self.host;
        let mut active = host.active.write().unwrap_or_else(|e| e.into_inner());
        if active.session_id == self.next_id
            || host.active_session_id.load(Ordering::Acquire) != self.next_id
        {
            active.switching = false;
            return;
        }

        // Failed or same-root switch. Keep admission closed, but release the
        // host lock while reconciling edits missed by the outgoing watcher.
        let state = Arc::clone(&active.current);
        drop(active);
        let _ = state.manager.on_watcher_quiescent();
        drop(state);

        let mut active = host.active.write().unwrap_or_else(|e| e.into_inner());
        active.switching = false;
        let id = active.session_id;
        // An explicit invalidation during disk I/O is final.
        if host
            .active_session_id
            .compare_exchange(self.next_id, id, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let (snapshot_version, generation, status) = active
            .current
            .manager
            .with_state(|st| (st.version, st.ledger_generation, st.status.clone()));
        let git = active.current.git_backup.cached_status();
        drop(active);

        // Callbacks may read the host. The scoped sink checks the identity
        // again if another switch starts between deliveries.
        let sink = host.scoped_sink(id);
        if generation != self.before_ledger_generation {
            sink.emit(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
                snapshot_version,
            }));
        }
        if status != self.before_status {
            sink.emit(AppEvent::ValidityChanged(status));
        }
        if git.status_version != self.before_git_status_version {
            sink.emit(AppEvent::GitBackupStatusChanged(git));
        }
    }
}

/// Owns one active workspace. Share the host across clients using Arc.
/// Synchronous methods can run on ordinary threads without an async runtime.
pub struct WorkspaceHost {
    active: RwLock<HostState>,
    active_session_id: Arc<AtomicU64>,
    delivery: Arc<RwLock<()>>,
    preference_path: PathBuf,
    sink: Arc<dyn EventSink>,
    warning: Mutex<Option<RestoreWarning>>,
}

impl Drop for WorkspaceHost {
    fn drop(&mut self) {
        self.invalidate_events();
    }
}

impl WorkspaceHost {
    pub fn open_default(
        config_dir: PathBuf,
        fallback_data_dir: PathBuf,
        sink: Arc<dyn EventSink>,
    ) -> Result<Self, String> {
        // Resolve the legacy fallback lazily, only after both the override
        // and preference paths have been considered.
        Self::restore(config_dir, workspace_override(), sink, || {
            default_workspace_dir(&fallback_data_dir)
        })
    }

    /// Like open_default, with explicit paths only. No environment or legacy directory lookup.
    pub fn open_default_with_override(
        config_dir: PathBuf,
        fallback_data_dir: PathBuf,
        workspace_override: Option<PathBuf>,
        sink: Arc<dyn EventSink>,
    ) -> Result<Self, String> {
        Self::restore(config_dir, workspace_override, sink, || {
            Ok(fallback_data_dir.join("workspace"))
        })
    }

    fn restore(
        config_dir: PathBuf,
        override_root: Option<PathBuf>,
        sink: Arc<dyn EventSink>,
        fallback: impl FnOnce() -> std::io::Result<PathBuf>,
    ) -> Result<Self, String> {
        let preference_path = config_dir.join("last-workspace.json");
        let restored = match override_root {
            Some(root) => AppState::open_or_init(&root, "CNY").map(Some),
            None => restore_workspace(&preference_path),
        };
        let (state, warning) = match restored {
            Ok(Some(state)) => (state, None),
            result => {
                let root = fallback().map_err(|e| e.to_string())?;
                let state = AppState::open_or_init(&root, "CNY")?;
                let warning = result.err().map(|reason| RestoreWarning {
                    reason,
                    fallback_root: root.display().to_string(),
                });
                (state, warning)
            }
        };
        Self::start(state, preference_path, sink, warning)
    }

    pub fn open_at(
        root: &Path,
        default_currency: &str,
        preference_path: PathBuf,
        sink: Arc<dyn EventSink>,
    ) -> Result<Self, String> {
        Self::start(
            AppState::open_or_init(root, default_currency)?,
            preference_path,
            sink,
            None,
        )
    }

    fn start(
        state: AppState,
        preference_path: PathBuf,
        sink: Arc<dyn EventSink>,
        warning: Option<RestoreWarning>,
    ) -> Result<Self, String> {
        let session_id = next_session_id();
        let state = Arc::new(state);
        let host = Self {
            active: RwLock::new(HostState {
                current: Arc::clone(&state),
                session_id,
                switching: false,
            }),
            active_session_id: Arc::new(AtomicU64::new(session_id)),
            delivery: Arc::new(RwLock::new(())),
            preference_path,
            sink,
            warning: Mutex::new(warning),
        };
        subscribe_workspace(&state, host.scoped_sink(session_id));
        state.start_watcher(WATCH_INTERVAL)?;
        Ok(host)
    }

    fn scoped_sink(&self, session_id: u64) -> Arc<dyn EventSink> {
        Arc::new(SessionScopedSink {
            active_session_id: Arc::clone(&self.active_session_id),
            my_session_id: session_id,
            inner: Arc::clone(&self.sink),
            delivery: Arc::clone(&self.delivery),
        })
    }

    /// Silence a retired host even if other tasks still own it or its pinned state.
    pub fn invalidate_events(&self) {
        self.active_session_id.store(0, Ordering::Release);
        let _drain = self.delivery.write().unwrap_or_else(|e| e.into_inner());
    }

    pub fn take_restore_warning(&self) -> Option<RestoreWarning> {
        self.warning
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub fn current_root(&self) -> Result<PathBuf, String> {
        Ok(self.current()?.manager.root().to_owned())
    }

    /// Return whether mutations are currently permitted by both ledger health
    /// and the cached Git backup divergence/conflict lock.
    pub fn is_writable(&self) -> Result<bool, String> {
        let state = self.current()?;
        Ok(!state.manager.status().mutations_locked
            && !state.git_backup.cached_status().mutations_locked)
    }

    // Never queue an outgoing view's command behind a switch and edit the next ledger.
    fn read_active(&self) -> Result<RwLockReadGuard<'_, HostState>, String> {
        let active = self
            .active
            .try_read()
            .map_err(|_| "Workspace is switching".to_owned())?;
        if active.switching {
            return Err("Workspace is switching".into());
        }
        Ok(active)
    }

    pub(crate) fn current(&self) -> Result<impl std::ops::Deref<Target = AppState> + '_, String> {
        self.read_active().map(Current)
    }

    /// Call synchronously before enqueueing any of the six asynchronous commands.
    pub fn begin_async_op(&self) -> Result<PinnedAsyncSession, String> {
        let active = self.read_active()?;
        // The Arc itself is the registration. Clone it under the same lock
        // that guards the exclusive ownership check in begin_switch.
        Ok(PinnedAsyncSession {
            state: Arc::clone(&active.current),
            session_id: active.session_id,
        })
    }

    fn begin_switch(&self) -> Result<SwitchGuard<'_>, String> {
        let switch = {
            let mut active = self
                .active
                .write()
                .map_err(|_| "Workspace lock poisoned".to_owned())?;
            if active.switching {
                return Err("Workspace is switching".into());
            }
            if Arc::get_mut(&mut active.current).is_none() {
                return Err(
                    "Wait for the current workspace operation to finish before switching.".into(),
                );
            }
            let (before_ledger_generation, before_status) = active
                .current
                .manager
                .with_state(|st| (st.ledger_generation, st.status.clone()));
            let before_git_status_version =
                active.current.git_backup.cached_status().status_version;
            let switch = SwitchGuard {
                host: self,
                next_id: next_session_id(),
                previous_root: active.current.manager.root().to_owned(),
                before_ledger_generation,
                before_status,
                before_git_status_version,
            };
            active.switching = true;
            // Mute old callbacks before any disk work. Zero is terminal even if
            // invalidate_events races a switch or its rollback.
            let _ = self.active_session_id.compare_exchange(
                active.session_id,
                switch.next_id,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
            switch
        };
        // Drain any callback that passed the old session check BEFORE muting,
        // without holding `active` (preventing ABBA deadlock with `current()`
        // callers that emit synchronously while holding `active.read()`).
        let _drain = self.delivery.write().unwrap_or_else(|e| e.into_inner());
        Ok(switch)
    }

    /// Returns false for the active root. Retry after an in-flight FX or Git
    /// operation completes: it pins the old ledger until its final write.
    pub fn switch_workspace_to(&self, selected: &Path) -> Result<bool, String> {
        let switch = self.begin_switch()?;
        let preference = &self.preference_path;
        let root = selected.canonicalize().map_err(|e| e.to_string())?;
        if switch.previous_root.canonicalize().ok().as_ref() == Some(&root) {
            remember_workspace(preference, &root)?;
            return Ok(false);
        }

        let candidate = if root.join(WORKSPACE_TOML).is_file() {
            AppState::from_manager(WorkspaceManager::open(&root).map_err(|e| e.to_string())?)
        } else if fs::read_dir(&root)
            .map_err(|e| e.to_string())?
            .next()
            .is_none()
        {
            AppState::open_or_init(&root, "CNY")?
        } else {
            return Err("Choose a workspace containing workspace.toml, or an empty folder for a new ledger.".into());
        };
        let status = candidate.manager.status();
        if !status.is_valid {
            let reason = status
                .errors()
                .next()
                .map(|d| d.message.as_str())
                .unwrap_or("Invalid workspace");
            return Err(format!("{}: {reason}", root.display()));
        }
        candidate.start_watcher(WATCH_INTERVAL)?;
        remember_workspace(preference, &root)?;
        // Drain any already-admitted events before publishing the replacement,
        // keeping `delivery` strictly as a leaf lock separate from `active`.
        let candidate = Arc::new(candidate);
        {
            let _drain = self.delivery.write().unwrap_or_else(|e| e.into_inner());
        }
        let previous = {
            let mut active = self.active.write().unwrap_or_else(|e| e.into_inner());
            active.session_id = switch.next_id;
            std::mem::replace(&mut active.current, Arc::clone(&candidate))
        };
        subscribe_workspace(&candidate, self.scoped_sink(switch.next_id));
        drop(previous);
        Ok(true)
    }
}

fn remember_workspace(preference: &Path, root: &Path) -> Result<(), String> {
    let bytes = serde_json::to_vec(root).map_err(|e| e.to_string())?;
    atomic_write_file(preference, &bytes)
        .map_err(|e| format!("Could not remember the workspace: {e}"))
}

fn restore_workspace(preference: &Path) -> Result<Option<AppState>, String> {
    let bytes = match fs::read(preference) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let root: PathBuf = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if !root.is_absolute() || !root.join(WORKSPACE_TOML).is_file() {
        return Err(format!("No workspace.toml at {}", root.display()));
    }
    WorkspaceManager::open(&root)
        .map(|manager| Some(AppState::from_manager(manager)))
        .map_err(|e| format!("{}: {e}", root.display()))
}

#[cfg(test)]
mod tests;

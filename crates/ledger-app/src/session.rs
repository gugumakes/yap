//! A host owns the active ledger, its caches, subscriptions and background workers.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

pub(crate) fn default_workspace_dir(app_data: &Path) -> std::io::Result<PathBuf> {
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
    in_flight_async: Arc<AtomicUsize>,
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
    in_flight_async: Arc<AtomicUsize>,
}

impl PinnedAsyncSession {
    pub fn session_id(&self) -> u64 {
        self.session_id
    }
}

impl Drop for PinnedAsyncSession {
    fn drop(&mut self) {
        self.in_flight_async.fetch_sub(1, Ordering::Release);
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
        let state_to_resync = {
            let mut active = self.host.active.write().unwrap_or_else(|e| e.into_inner());
            if active.session_id == self.next_id {
                active.switching = false;
                return;
            }
            if self.host.active_session_id.load(Ordering::Acquire) == self.next_id {
                Some(Arc::clone(&active.current))
            } else {
                None
            }
        };

        // Failed or same-root switch: flush any external disk edits that landed
        // while the outgoing session was quiesced before unmuting and emitting
        // the reconciled delta events.
        if let Some(state) = state_to_resync {
            let _ = state.manager.on_watcher_quiescent();
            drop(state);
        }

        // Keep `delivery` strictly as a leaf lock (never nested with `active`).
        // While `active.switching` is true, no `current()` or competing switch
        // can run, and unmuting only enables future callbacks so no drain lock
        // is required around restoring `active_session_id`.
        let rollback_events = {
            let mut active = self.host.active.write().unwrap_or_else(|e| e.into_inner());
            // Failed or same-root switch: restore the original event stream unless
            // the host was explicitly invalidated in the meantime.
            let restored_id = if active.session_id != self.next_id
                && self
                    .host
                    .active_session_id
                    .compare_exchange(
                        self.next_id,
                        active.session_id,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
            {
                Some(active.session_id)
            } else {
                None
            };
            let events = restored_id.map(|session_id| {
                let (after_version, after_ledger_gen, after_status) = active
                    .current
                    .manager
                    .with_state(|st| (st.version, st.ledger_generation, st.status.clone()));
                let after_git = active.current.git_backup.cached_status();
                let mut missed = Vec::new();
                if after_ledger_gen != self.before_ledger_generation {
                    missed.push(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
                        snapshot_version: after_version,
                    }));
                }
                if after_status != self.before_status {
                    missed.push(AppEvent::ValidityChanged(after_status));
                }
                if after_git.status_version != self.before_git_status_version {
                    missed.push(AppEvent::GitBackupStatusChanged(after_git));
                }
                (session_id, missed)
            });
            active.switching = false;
            events
        };

        if let Some((session_id, missed)) = rollback_events {
            if !missed.is_empty() {
                let sink = self.host.scoped_sink(session_id);
                for event in missed {
                    sink.emit(event);
                }
            }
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
                in_flight_async: Arc::new(AtomicUsize::new(0)),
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
        // Increment and capture under the same read lock that excludes begin_switch.
        active.in_flight_async.fetch_add(1, Ordering::Relaxed);
        Ok(PinnedAsyncSession {
            state: Arc::clone(&active.current),
            session_id: active.session_id,
            in_flight_async: Arc::clone(&active.in_flight_async),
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
            if active.in_flight_async.load(Ordering::Acquire) != 0
                || Arc::strong_count(&active.current) != 1
            {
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
mod tests {
    use super::*;
    use crate::service::workspace_summary;

    #[test]
    fn switches_in_place_releases_old_lock_and_restores_choice_after_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("第二个账本");
        let preference = tmp.path().join("config/last-workspace.json");
        let desktop =
            WorkspaceHost::open_at(&first, "AUD", preference.clone(), Arc::new(NoopEventSink))
                .unwrap();
        assert!(restore_workspace(&preference).unwrap().is_none());

        fs::create_dir(&second).unwrap();
        assert!(desktop.switch_workspace_to(&second).unwrap());
        assert_eq!(
            workspace_summary(&desktop.current().unwrap().manager).display_currency,
            "CNY"
        );
        assert!(WorkspaceManager::open(&second).is_err());
        assert!(WorkspaceManager::open(&first).is_ok());

        assert!(desktop.switch_workspace_to(&first).unwrap());
        assert!(desktop.switch_workspace_to(&second).unwrap());
        assert!(!desktop.switch_workspace_to(&second.join(".")).unwrap());
        drop(desktop);

        let restored = restore_workspace(&preference).unwrap().unwrap();
        assert_eq!(restored.manager.root(), second.canonicalize().unwrap());
        assert_eq!(workspace_summary(&restored.manager).display_currency, "CNY");
        drop(restored);

        // A disconnected or moved workspace must not be initialized during preference lookup.
        fs::rename(&second, tmp.path().join("moved")).unwrap();
        assert!(restore_workspace(&preference).is_err());
        assert!(!second.exists());
    }

    #[test]
    fn failed_switch_preserves_active_workspace_and_last_selection() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("active");
        let other = tmp.path().join("other");
        let preference = tmp.path().join("last-workspace.json");
        let desktop =
            WorkspaceHost::open_at(&first, "AUD", preference.clone(), Arc::new(NoopEventSink))
                .unwrap();
        assert!(!desktop.switch_workspace_to(&first).unwrap());
        let saved = fs::read(&preference).unwrap();

        fs::create_dir(&other).unwrap();
        fs::write(other.join("notes.txt"), "unrelated folder").unwrap();
        assert!(desktop.switch_workspace_to(&other).is_err());
        assert!(!other.join(WORKSPACE_TOML).exists());

        let locked = AppState::open_or_init(&other, "USD").unwrap();
        assert!(desktop.switch_workspace_to(&other).is_err());
        drop(locked);
        let mut desktop = desktop;
        desktop.preference_path = preference.join("unwritable");
        assert!(desktop.switch_workspace_to(&other).is_err());
        assert!(WorkspaceManager::open(&other).is_ok());
        desktop.preference_path = preference.clone();

        fs::write(other.join(WORKSPACE_TOML), "[").unwrap();
        assert!(desktop.switch_workspace_to(&other).is_err());
        assert_eq!(
            workspace_summary(&desktop.current().unwrap().manager).display_currency,
            "AUD"
        );
        assert!(WorkspaceManager::open(&first).is_err());
        assert_eq!(fs::read(&preference).unwrap(), saved);
    }

    #[test]
    fn override_takes_priority_and_a_bad_preference_warns_once() {
        let dir = tempfile::TempDir::new().unwrap();
        let preference = dir.path().join("last-workspace.json");
        let fallback = dir.path().join("app.yap.ledger");
        let selected = dir.path().join("override");
        fs::write(&preference, "invalid json").unwrap();
        let restore = |root| {
            WorkspaceHost::open_default_with_override(
                dir.path().to_owned(),
                fallback.clone(),
                root,
                Arc::new(NoopEventSink),
            )
            .unwrap()
        };

        let host = restore(Some(selected.clone()));
        assert_eq!(
            host.current_root().unwrap().canonicalize().unwrap(),
            selected.canonicalize().unwrap()
        );
        assert!(host.take_restore_warning().is_none());
        assert!(!fallback.exists());
        drop(host);

        let host = restore(None);
        let warning = host.take_restore_warning().unwrap();
        assert!(!warning.reason.is_empty());
        assert_eq!(
            serde_json::to_value(&warning).unwrap()["fallbackRoot"],
            fallback.join("workspace").display().to_string()
        );
        assert!(host.take_restore_warning().is_none());
        assert!(host.switch_workspace_to(&selected).unwrap());
        drop(host);

        let host = restore(None);
        assert_eq!(
            host.current_root().unwrap(),
            selected.canonicalize().unwrap()
        );
        assert!(host.take_restore_warning().is_none());
    }

    #[test]
    fn switching_preserves_in_flight_sessions_and_rebinds_the_watcher() {
        use std::sync::mpsc;

        struct Sink(mpsc::Sender<AppEvent>);
        impl EventSink for Sink {
            fn emit(&self, event: AppEvent) {
                if matches!(event, AppEvent::ValidityChanged(_)) {
                    self.0.send(event).unwrap();
                }
            }
        }

        let dir = tempfile::TempDir::new().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        fs::create_dir(&second).unwrap();
        let (tx, rx) = mpsc::channel();
        let host = WorkspaceHost::open_at(
            &first,
            "CNY",
            dir.path().join("last-workspace.json"),
            Arc::new(Sink(tx)),
        )
        .unwrap();
        let pinned = host.begin_async_op().unwrap();
        assert!(host.switch_workspace_to(&second).is_err());
        assert!(!second.join(WORKSPACE_TOML).exists());
        drop(pinned);
        assert!(host.switch_workspace_to(&second).unwrap());
        let manifest = second.join(WORKSPACE_TOML);
        let valid = fs::read(&manifest).unwrap();
        for (contents, is_valid) in [(b"[".as_slice(), false), (valid.as_slice(), true)] {
            fs::write(&manifest, contents).unwrap();
            let event = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let wire = serde_json::to_value(event).unwrap();
            assert_eq!(wire["type"], "validityChanged");
            assert_eq!(wire["payload"]["isValid"], is_valid);
            assert_eq!(
                host.get_workspace_summary().unwrap().health.is_valid,
                is_valid
            );
        }
    }

    #[test]
    fn retired_sinks_cannot_deliver_after_switch_invalidation_or_drop() {
        #[derive(Default)]
        struct Recorded(Mutex<Vec<u64>>);
        impl EventSink for Recorded {
            fn emit(&self, event: AppEvent) {
                if let AppEvent::SnapshotPublished(snapshot) = event {
                    self.0.lock().unwrap().push(snapshot.snapshot_version);
                }
            }
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        let recorded = Arc::new(Recorded::default());
        let open = || {
            WorkspaceHost::open_at(
                &a,
                "CNY",
                tmp.path().join("last-workspace.json"),
                recorded.clone(),
            )
            .unwrap()
        };
        let event = |snapshot_version| {
            AppEvent::SnapshotPublished(SnapshotPublishedEvent { snapshot_version })
        };
        let host = open();
        let old_id = host.begin_async_op().unwrap().session_id();
        let old = host.scoped_sink(old_id);
        old.emit(event(1));
        {
            let _pending = host.begin_switch().unwrap();
            assert!(host.begin_async_op().is_err());
            assert!(host.current_root().is_err());
            assert!(host.switch_workspace_to(&b).is_err());
            old.emit(event(2));
        }
        old.emit(event(3)); // rollback
        assert!(host.switch_workspace_to(&b).unwrap());
        let id = host.begin_async_op().unwrap().session_id();
        assert!(id > old_id);
        let current = host.scoped_sink(id);
        old.emit(event(4));
        current.emit(event(5));
        host.invalidate_events();
        current.emit(event(6));
        drop(host);

        let replacement = open();
        let pinned = replacement.begin_async_op().unwrap();
        assert!(pinned.session_id() > id);
        let latest = replacement.scoped_sink(pinned.session_id());
        latest.emit(event(7));
        drop(replacement); // AppState still lives through pinned
        latest.emit(event(8));
        old.emit(event(9));
        drop(pinned);
        assert_eq!(*recorded.0.lock().unwrap(), [1, 3, 5, 7]);
    }

    #[test]
    fn explicit_defaults_ignore_environment_and_legacy_data() {
        // Change only a subprocess's environment, never the parallel test runner's.
        const CHILD: &str = "YAP_LEDGER_APP_OVERRIDE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let tmp = tempfile::TempDir::new().unwrap();
            let yap = tmp.path().join("env-yap");
            let money = tmp.path().join("env-money");
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "session::tests::explicit_defaults_ignore_environment_and_legacy_data",
                ])
                .env(CHILD, "1")
                .env("YAP_WORKSPACE", &yap)
                .env("MONEY_WORKSPACE", &money)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&result.stdout);
            assert!(
                result.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(!yap.exists() && !money.exists());
            return;
        }

        let tmp = tempfile::TempDir::new().unwrap();
        let config = tmp.path().join("config");
        let data = tmp.path().join("app.yap.ledger");
        let legacy = tmp.path().join("app.money.ledger/workspace");
        drop(AppState::open_or_init(&legacy, "AUD").unwrap());
        assert_eq!(default_workspace_dir(&data).unwrap(), legacy);
        let host = WorkspaceHost::open_default_with_override(
            config,
            data.clone(),
            None,
            Arc::new(NoopEventSink),
        )
        .unwrap();
        assert_eq!(
            host.current_root().unwrap().canonicalize().unwrap(),
            data.join("workspace").canonicalize().unwrap()
        );
        assert!(host.take_restore_warning().is_none());
        assert!(WorkspaceManager::open(&legacy).is_ok());
    }

    #[test]
    fn rollback_resyncs_quiesce_window_changes_and_successful_switch_drops_late_old_events() {
        use std::sync::mpsc;

        struct RecordingSink {
            events: Mutex<Vec<AppEvent>>,
            tx: mpsc::Sender<AppEvent>,
        }
        impl RecordingSink {
            fn new() -> (Arc<Self>, mpsc::Receiver<AppEvent>) {
                let (tx, rx) = mpsc::channel();
                (
                    Arc::new(Self {
                        events: Mutex::new(Vec::new()),
                        tx,
                    }),
                    rx,
                )
            }
            fn take(&self) -> Vec<AppEvent> {
                std::mem::take(&mut *self.events.lock().unwrap())
            }
        }
        impl EventSink for RecordingSink {
            fn emit(&self, event: AppEvent) {
                self.events.lock().unwrap().push(event.clone());
                let _ = self.tx.send(event);
            }
        }

        let tmp = tempfile::TempDir::new().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        let pref = tmp.path().join("last-workspace.json");
        let (sink, rx) = RecordingSink::new();
        let host = WorkspaceHost::open_at(&a, "CNY", pref, Arc::clone(&sink) as Arc<dyn EventSink>)
            .unwrap();
        let old_id = host.begin_async_op().unwrap().session_id();
        let old_sink = host.scoped_sink(old_id);
        let initial_summary = host.get_workspace_summary().unwrap();
        assert_eq!(initial_summary.tx_count, 0);
        assert!(initial_summary.health.is_valid);
        let initial_git_version = host.current().unwrap().git_backup.cached_status().status_version;
        sink.take();

        // 1. External edit processed by the manager WHILE quiesced (watcher event muted),
        //    plus a Git backup status refresh during quiesce, then rollback.
        let journals_dir = a.join("journals");
        fs::create_dir_all(&journals_dir).unwrap();
        let journal_path = journals_dir.join("2026-05.toml");
        let tx_toml = r#"schema_version = 1

[[tx]]
id = 101
date = 2026-05-14
status = "cleared"
memo = "Quiesced coffee"
postings = [
  { account = "Assets:Cash", amount = "-12.00", currency = "CNY" },
  { account = "Expenses:Food", amount = "12.00", currency = "CNY" },
]
"#;
        let git_version_after_refresh;
        {
            let _pending = host.begin_switch().unwrap();
            fs::write(&journal_path, tx_toml).unwrap();
            let active = host.active.read().unwrap();
            let _ = active.current.manager.on_watcher_quiescent();
            git_version_after_refresh = active.current.git_backup.refresh_status().status_version;
            drop(active);
            // Nothing leaked while quiesced.
            assert!(
                sink.take().is_empty(),
                "events must remain muted while switch guard is held"
            );
        }
        // Rollback must immediately emit the reconciled delta events and expose the updated state.
        let summary_after_tx = host.get_workspace_summary().unwrap();
        assert_eq!(summary_after_tx.tx_count, 1);
        assert!(summary_after_tx.snapshot_version > initial_summary.snapshot_version);
        assert!(summary_after_tx.health.is_valid);
        let rollback_events = sink.take();
        assert!(
            rollback_events.iter().any(|ev| matches!(
                ev,
                AppEvent::SnapshotPublished(s)
                    if s.snapshot_version == summary_after_tx.snapshot_version
            )),
            "expected reconciled SnapshotPublished on rollback, got {rollback_events:?}"
        );
        if git_version_after_refresh > initial_git_version {
            assert!(
                rollback_events.iter().any(|ev| matches!(
                    ev,
                    AppEvent::GitBackupStatusChanged(g)
                        if g.status_version == git_version_after_refresh
                )),
                "expected reconciled GitBackupStatusChanged on rollback, got {rollback_events:?}"
            );
        }
        assert_eq!(
            host.current().unwrap().git_backup.cached_status().status_version,
            git_version_after_refresh
        );

        // 2. External invalidation on disk during quiesce BEFORE the watcher fires, then rollback.
        let manifest = a.join(WORKSPACE_TOML);
        let valid_manifest = fs::read(&manifest).unwrap();
        {
            let _pending = host.begin_switch().unwrap();
            fs::write(&manifest, b"[").unwrap();
            assert!(sink.take().is_empty());
        }
        let invalid_summary = host.get_workspace_summary().unwrap();
        assert!(!invalid_summary.health.is_valid);
        let invalid_events = sink.take();
        assert!(
            invalid_events
                .iter()
                .any(|ev| matches!(ev, AppEvent::ValidityChanged(s) if !s.is_valid)),
            "expected ValidityChanged(false) immediately after rollback, got {invalid_events:?}"
        );

        // 3. Restored session's live watcher continues delivering subsequent external edits.
        while rx.try_recv().is_ok() {}
        fs::write(&manifest, &valid_manifest).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut saw_valid_again = false;
        while std::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(remaining) {
                Ok(AppEvent::ValidityChanged(status)) if status.is_valid => {
                    saw_valid_again = true;
                    break;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        assert!(saw_valid_again, "watcher did not resume delivering events after rollback");
        let recovered = host.get_workspace_summary().unwrap();
        assert!(recovered.health.is_valid);
        assert_eq!(recovered.tx_count, 1);

        // 4. Successful A -> B switch isolates B from late A events while delivering B events.
        assert!(host.switch_workspace_to(&b).unwrap());
        let new_id = host.begin_async_op().unwrap().session_id();
        assert!(new_id > old_id);
        sink.take();
        old_sink.emit(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
            snapshot_version: 9999,
        }));
        assert!(
            sink.take().is_empty(),
            "late A events must never leak after successful A -> B switch"
        );
        let new_sink = host.scoped_sink(new_id);
        new_sink.emit(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
            snapshot_version: 42,
        }));
        let b_events = sink.take();
        assert!(matches!(
            b_events.as_slice(),
            [AppEvent::SnapshotPublished(s)] if s.snapshot_version == 42
        ));
    }

    #[test]
    fn concurrent_reload_and_switch_never_deadlock() {
        use std::sync::{mpsc, Barrier};
        use std::thread;

        let tmp = tempfile::TempDir::new().unwrap();
        let a = tmp.path().join("a");
        let invalid = tmp.path().join("invalid");
        fs::create_dir(&invalid).unwrap();
        fs::write(invalid.join("notes.txt"), "not a workspace").unwrap();
        let pref = tmp.path().join("last-workspace.json");
        let host = Arc::new(
            WorkspaceHost::open_at(&a, "CNY", pref, Arc::new(NoopEventSink)).unwrap(),
        );

        // 1. Deterministic lock-order check: a caller holding `active.read()`
        //    emits through `SessionScopedSink` (`delivery.read()`) while another
        //    thread calls `switch_workspace_to(&a)` (`begin_switch` + rollback).
        let (done_tx, done_rx) = mpsc::channel();
        let entered_read = Arc::new(Barrier::new(2));
        let host_r = Arc::clone(&host);
        let barrier_r = Arc::clone(&entered_read);
        let t1 = thread::spawn(move || {
            let sid = host_r.active.read().unwrap().session_id;
            let sink = host_r.scoped_sink(sid);
            let _guard = host_r.current().unwrap();
            barrier_r.wait();
            // Give the switching thread time to reach `begin_switch` if it
            // wrongly grabs `delivery.write()` before `active.write()`.
            thread::sleep(Duration::from_millis(25));
            sink.emit(AppEvent::SnapshotPublished(SnapshotPublishedEvent {
                snapshot_version: 1,
            }));
        });
        let host_s = Arc::clone(&host);
        let a_for_s = a.clone();
        let barrier_s = Arc::clone(&entered_read);
        let t2 = thread::spawn(move || {
            barrier_s.wait();
            let _ = host_s.switch_workspace_to(&a_for_s);
        });
        thread::spawn(move || {
            t1.join().unwrap();
            t2.join().unwrap();
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("ABBA deadlock between active.read()->delivery.read() and begin_switch()");

        // 2. Concurrent stress loop: `reload_workspace()` racing same-root and failed switches.
        let (stress_tx, stress_rx) = mpsc::channel();
        let host_reload = Arc::clone(&host);
        let host_switch = Arc::clone(&host);
        let a_loop = a.clone();
        let invalid_loop = invalid.clone();
        let r_thread = thread::spawn(move || {
            for _ in 0..30 {
                let _ = host_reload.reload_workspace();
            }
        });
        let s_thread = thread::spawn(move || {
            for i in 0..30 {
                if i % 2 == 0 {
                    let _ = host_switch.switch_workspace_to(&a_loop);
                } else {
                    let _ = host_switch.switch_workspace_to(&invalid_loop);
                }
            }
        });
        thread::spawn(move || {
            r_thread.join().unwrap();
            s_thread.join().unwrap();
            let _ = stress_tx.send(());
        });
        stress_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("concurrent reload_workspace and switch_workspace_to deadlocked");
    }
}

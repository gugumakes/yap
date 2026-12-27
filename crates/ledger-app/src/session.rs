//! A host owns the active ledger, its caches, subscriptions and background workers.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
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

/// Owns one active workspace. Share the host across clients using Arc.
/// Synchronous methods can run on ordinary threads without an async runtime.
pub struct WorkspaceHost {
    active: RwLock<Arc<AppState>>,
    preference_path: PathBuf,
    sink: Arc<dyn EventSink>,
    warning: Mutex<Option<RestoreWarning>>,
}

impl WorkspaceHost {
    pub fn open_default(
        config_dir: PathBuf,
        fallback_data_dir: PathBuf,
        sink: Arc<dyn EventSink>,
    ) -> Result<Self, String> {
        Self::restore(
            config_dir.join("last-workspace.json"),
            fallback_data_dir,
            workspace_override(),
            sink,
        )
    }

    fn restore(
        preference_path: PathBuf,
        fallback_data_dir: PathBuf,
        override_root: Option<PathBuf>,
        sink: Arc<dyn EventSink>,
    ) -> Result<Self, String> {
        let restored = match override_root {
            Some(root) => AppState::open_or_init(&root, "CNY").map(Some),
            None => restore_workspace(&preference_path),
        };
        let (state, warning) = match restored {
            Ok(Some(state)) => (state, None),
            result => {
                let root = default_workspace_dir(&fallback_data_dir).map_err(|e| e.to_string())?;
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
        subscribe_workspace(&state, Arc::clone(&sink));
        state.start_watcher(WATCH_INTERVAL)?;
        Ok(Self {
            active: RwLock::new(Arc::new(state)),
            preference_path,
            sink,
            warning: Mutex::new(warning),
        })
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

    // Never queue an outgoing view's command behind a switch and edit the next ledger.
    pub(crate) fn current(&self) -> Result<RwLockReadGuard<'_, Arc<AppState>>, String> {
        self.active
            .try_read()
            .map_err(|_| "Workspace is switching".to_owned())
    }

    // Async commands pin the session without holding a non-Send guard across await.
    pub(crate) fn pin_current(&self) -> Result<Arc<AppState>, String> {
        Ok(Arc::clone(&*self.current()?))
    }

    /// Returns false for the active root. Retry after an in-flight FX or Git
    /// operation completes: it pins the old ledger until its final write.
    pub fn switch_workspace_to(&self, selected: &Path) -> Result<bool, String> {
        let preference = &self.preference_path;
        let root = selected.canonicalize().map_err(|e| e.to_string())?;
        let mut active = self
            .active
            .write()
            .map_err(|_| "Workspace lock poisoned".to_owned())?;
        if active.manager.root().canonicalize().ok().as_ref() == Some(&root) {
            remember_workspace(preference, &root)?;
            return Ok(false);
        }
        if Arc::strong_count(&active) != 1 {
            return Err(
                "Wait for the current workspace operation to finish before switching.".into(),
            );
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
        subscribe_workspace(&candidate, Arc::clone(&self.sink));
        *active = Arc::new(candidate);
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
            WorkspaceHost::restore(
                preference.clone(),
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
        let pinned = host.pin_current().unwrap();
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
}

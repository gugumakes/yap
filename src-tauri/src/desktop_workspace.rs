//! Switching replaces the manager, watcher, undo history and dashboard cache as one unit.
use std::fs;
use std::io::ErrorKind;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::time::Duration;

use ledger_workspace::{atomic_write_file, WorkspaceManager, WORKSPACE_TOML};
use tauri::{async_runtime::RwLock, AppHandle, Manager};

use crate::AppState;

pub const WATCH_INTERVAL: Duration = Duration::from_millis(200);

pub struct DesktopWorkspaces(RwLock<AppState>);

impl DesktopWorkspaces {
    pub fn new(active: AppState) -> Self {
        Self(RwLock::new(active))
    }

    // A request from the outgoing view must never queue behind a switch and then edit the new ledger.
    pub fn current(&self) -> Result<impl Deref<Target = AppState> + '_, String> {
        self.0
            .try_read()
            .map_err(|_| "Workspace is switching".to_owned())
    }

    // Called on a blocking worker, after the user has finished with the native folder picker.
    pub fn switch_to(
        &self,
        selected: &Path,
        preference: &Path,
        subscribe: impl FnOnce(&AppState),
    ) -> Result<bool, String> {
        let root = selected.canonicalize().map_err(|e| e.to_string())?;
        let mut active = self.0.blocking_write();
        if active.manager.root().canonicalize().ok().as_ref() == Some(&root) {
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
        subscribe(&candidate);
        *active = candidate;
        Ok(true)
    }
}

fn remember_workspace(preference: &Path, root: &Path) -> Result<(), String> {
    let bytes = serde_json::to_vec(root).map_err(|e| e.to_string())?;
    atomic_write_file(preference, &bytes)
        .map_err(|e| format!("Could not remember the workspace: {e}"))
}

pub fn preference_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("last-workspace.json"))
        .map_err(|e| e.to_string())
}

pub fn restore_workspace(preference: &Path) -> Result<Option<AppState>, String> {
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
    use crate::commands::workspace_summary;

    #[test]
    fn switches_in_place_releases_old_lock_and_restores_choice_after_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("第二个账本");
        let preference = tmp.path().join("config/last-workspace.json");
        let state = AppState::open_or_init(&first, "AUD").unwrap();
        state.start_watcher(WATCH_INTERVAL).unwrap();
        let desktop = DesktopWorkspaces::new(state);
        assert!(restore_workspace(&preference).unwrap().is_none());

        fs::create_dir(&second).unwrap();
        assert!(desktop.switch_to(&second, &preference, |_| {}).unwrap());
        assert_eq!(
            workspace_summary(&desktop.current().unwrap().manager).display_currency,
            "CNY"
        );
        assert!(WorkspaceManager::open(&second).is_err());
        assert!(WorkspaceManager::open(&first).is_ok());

        assert!(desktop.switch_to(&first, &preference, |_| {}).unwrap());
        assert!(desktop.switch_to(&second, &preference, |_| {}).unwrap());
        assert!(!desktop
            .switch_to(&second.join("."), &preference, |_| panic!("already active"))
            .unwrap());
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
        let desktop = DesktopWorkspaces::new(AppState::open_or_init(&first, "AUD").unwrap());
        assert!(!desktop.switch_to(&first, &preference, |_| {}).unwrap());
        let saved = fs::read(&preference).unwrap();

        fs::create_dir(&other).unwrap();
        fs::write(other.join("notes.txt"), "unrelated folder").unwrap();
        assert!(desktop.switch_to(&other, &preference, |_| {}).is_err());
        assert!(!other.join(WORKSPACE_TOML).exists());

        let locked = AppState::open_or_init(&other, "USD").unwrap();
        assert!(desktop.switch_to(&other, &preference, |_| {}).is_err());
        drop(locked);
        assert!(desktop
            .switch_to(&other, &preference.join("unwritable"), |_| {})
            .is_err());
        assert!(WorkspaceManager::open(&other).is_ok());

        fs::write(other.join(WORKSPACE_TOML), "[").unwrap();
        assert!(desktop.switch_to(&other, &preference, |_| {}).is_err());
        assert_eq!(
            workspace_summary(&desktop.current().unwrap().manager).display_currency,
            "AUD"
        );
        assert!(WorkspaceManager::open(&first).is_err());
        assert_eq!(fs::read(&preference).unwrap(), saved);
    }
}

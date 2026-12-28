//! Tauri v2 desktop host library.

use std::sync::Arc;

use ledger_app::{AppEvent, EventSink, GitBackupStatusDto, WorkspaceHost, WorkspaceStatus};
use serde::Serialize;
use specta_typescript::{BigIntExportBehavior, Typescript};
use tauri::Manager;
use tauri_specta::{collect_commands, collect_events, Builder, Event};

// Local event types keep Tauri traits out of the shared wire contract.
#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
struct SnapshotPublishedEvent {
    snapshot_version: u64,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(transparent)]
struct ValidityChangedEvent(WorkspaceStatus);

#[derive(Clone, Serialize, specta::Type)]
#[serde(transparent)]
struct GitBackupStatusChangedEvent(GitBackupStatusDto);

impl tauri_specta::Event for SnapshotPublishedEvent {
    const NAME: &'static str = "ledger:snapshot-published";
}

impl tauri_specta::Event for ValidityChangedEvent {
    const NAME: &'static str = "ledger:validity-changed";
}

impl tauri_specta::Event for GitBackupStatusChangedEvent {
    const NAME: &'static str = "git-backup:status-changed";
}

struct TauriEventSink(tauri::AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: AppEvent) {
        let result = match event {
            AppEvent::SnapshotPublished(payload) => SnapshotPublishedEvent {
                snapshot_version: payload.snapshot_version,
            }
            .emit(&self.0),
            AppEvent::ValidityChanged(status) => ValidityChangedEvent(status).emit(&self.0),
            AppEvent::GitBackupStatusChanged(status) => {
                GitBackupStatusChangedEvent(status).emit(&self.0)
            }
        };
        if let Err(error) = result {
            eprintln!("failed to emit ledger event: {error}");
        }
    }
}

/// Desktop-only commands display native dialogs. Everything else passes
/// typed arguments to the same host methods used by the in-process adapter.
pub mod commands {
    use ledger_app::{dto::*, WorkspaceHost};
    use tauri::{Manager, State};
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    #[tauri::command]
    #[specta::specta]
    pub fn get_workspace_summary(
        state: State<'_, WorkspaceHost>,
        app: tauri::AppHandle,
        locale: Option<String>,
    ) -> Result<WorkspaceSummaryDto, String> {
        if let Some(warning) = state.take_restore_warning() {
            let reason = warning.reason;
            let root = warning.fallback_root;
            let message = match locale.as_deref() {
                Some("zh-CN") => format!("无法重新打开上次的工作区，{reason}\n已改为打开 {root}"),
                _ => {
                    format!("Could not reopen the last workspace: {reason}\nOpened {root} instead.")
                }
            };
            app.dialog()
                .message(message)
                .kind(MessageDialogKind::Warning)
                .show(|_| {});
        }
        state.get_workspace_summary()
    }

    #[tauri::command]
    #[specta::specta]
    pub async fn switch_workspace(
        window: tauri::WebviewWindow,
        locale: Option<String>,
    ) -> Result<bool, String> {
        #[cfg(mobile)]
        return Err("Workspace selection requires a desktop window.".into());

        #[cfg(desktop)]
        tauri::async_runtime::spawn_blocking(move || {
            let state = window.state::<WorkspaceHost>();
            let directory = state.current_root()?;
            let Some(selected) = window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title(match locale.as_deref() {
                    Some("zh-CN") => "打开工作区或选择空文件夹",
                    _ => "Open workspace or choose an empty folder",
                })
                .set_directory(directory)
                .blocking_pick_folder()
            else {
                return Ok(false);
            };
            let root = selected.into_path().map_err(|e| e.to_string())?;
            state.switch_workspace_to(&root)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    macro_rules! expose {
        (
            sync { $( $sync:ident ( $( $skey:ident : $sty:ty ),* ) -> $sout:ty; )* }
            async { $( $async:ident ( $( $akey:ident : $aty:ty ),* ) -> $aout:ty; )* }
        ) => {
            $(
                #[tauri::command]
                #[specta::specta]
                pub fn $sync(state: State<'_, WorkspaceHost>, $( $skey: $sty ),*) -> Result<$sout, String> {
                    state.$sync($( $skey ),*)
                }
            )*
            $(
                #[tauri::command]
                #[specta::specta]
                pub async fn $async(state: State<'_, WorkspaceHost>, $( $akey: $aty ),*) -> Result<$aout, String> {
                    state.$async($( $akey ),*).await
                }
            )*
        };
    }
    ledger_app::ledger_commands!(expose);
}

macro_rules! register {
    (
        sync { $( $sync:ident ( $($sargs:tt)* ) -> $sout:ty; )* }
        async { $( $async:ident ( $($aargs:tt)* ) -> $aout:ty; )* }
    ) => {
        #[cfg(test)]
        const COMMANDS: &[&str] = &[
            "get_workspace_summary", "switch_workspace",
            $(stringify!($sync),)* $(stringify!($async),)*
        ];

        /// Register all typed desktop commands and snapshot events.
        pub fn specta_builder() -> Builder<tauri::Wry> {
            Builder::<tauri::Wry>::new()
                .commands(collect_commands![
                    commands::get_workspace_summary, commands::switch_workspace,
                    $(commands::$sync,)* $(commands::$async,)*
                ])
                .events(collect_events![
                    SnapshotPublishedEvent,
                    ValidityChangedEvent,
                    GitBackupStatusChangedEvent,
                ])
        }

    };
}
ledger_app::ledger_commands!(register);

/// Export TypeScript bindings string using `BigIntExportBehavior::Number` because all
/// persistent `EntityId` and `snapshotVersion` values are strictly bounded `<= 2^53 - 1`.
pub fn export_typescript_bindings() -> Result<String, specta_typescript::ExportError> {
    let builder = specta_builder();
    let ts = Typescript::default().bigint(BigIntExportBehavior::Number);
    builder.export_str(ts)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = specta_builder();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app);

            let host = WorkspaceHost::open_default(
                app.path().app_config_dir()?,
                app.path()
                    .app_data_dir()
                    .or_else(|_| std::env::current_dir())?,
                Arc::new(TauriEventSink(app.handle().clone())),
            )?;
            app.manage(host);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running YAP");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specta_exports_all_commands_and_wire_decimal_as_string() {
        let ts = export_typescript_bindings().expect("tauri-specta TS export should succeed");
        assert_eq!(COMMANDS.len(), 51);
        for &cmd in COMMANDS {
            assert!(
                ts.contains(cmd),
                "exported TS bindings missing command {cmd}"
            );
        }
        assert!(
            ts.contains("export type WireDecimal = string"),
            "WireDecimal must export as string in TS bindings:\n{ts}"
        );
        assert!(
            ts.contains("autofillCurrency"),
            "autofillCurrency must appear in TS bindings"
        );
        assert!(
            ts.contains("ownerEmojis"),
            "ownerEmojis must appear in TS bindings"
        );
        assert!(
            ts.contains("ownerMode"),
            "ownerMode must appear in TS bindings"
        );
        assert!(
            ts.contains("AutoBalanceOutcome"),
            "AutoBalanceOutcome must appear in TS bindings"
        );
        assert!(
            ts.contains("asOfDate"),
            "camelCase parameter asOfDate must appear in TS bindings"
        );
        assert!(
            ts.contains("SnapshotPublishedEvent"),
            "SnapshotPublishedEvent must appear in TS bindings"
        );
        assert!(
            ts.contains("\"ledger:snapshot-published\""),
            "Specta event name must match runtime ledger:snapshot-published:\n{ts}"
        );
        assert!(
            ts.contains("\"ledger:validity-changed\""),
            "Specta event name must match runtime ledger:validity-changed:\n{ts}"
        );
        assert!(
            ts.contains("\"git-backup:status-changed\""),
            "Specta event name must match runtime git-backup:status-changed:\n{ts}"
        );
    }
}

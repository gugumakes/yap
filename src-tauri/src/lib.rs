//! Tauri v2 desktop host library.
pub mod commands;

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

/// Construct the `tauri-specta` builder registering the typed commands and snapshot events.
pub fn specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            commands::get_workspace_summary,
            commands::get_overview,
            commands::get_account_tree,
            commands::get_cashflow_analytics,
            commands::get_hierarchy_breakdown,
            commands::get_net_worth_analytics,
            commands::get_activity_analytics,
            commands::get_fx_history,
            commands::query_register,
            commands::get_register_archive_index,
            commands::get_register_filter_options,
            commands::get_autocomplete_catalog,
            commands::upsert_transaction,
            commands::create_transactions_batch,
            commands::delete_transaction,
            commands::create_balance_assertion,
            commands::delete_balance_assertion,
            commands::undo_last_action,
            commands::redo_last_action,
            commands::reload_workspace,
            commands::switch_workspace,
            commands::auto_balance_postings,
            commands::sync_latest_fx_rates,
            commands::get_git_backup_status,
            commands::init_git_backup,
            commands::update_git_backup_settings,
            commands::sync_git_backup_now,
            commands::resolve_git_conflict,
            commands::open_workspace_in_terminal,
            commands::open_workspace_in_folder,
            commands::upsert_project,
            commands::upsert_project_with_caps,
            commands::preview_close_project,
            commands::close_project,
            commands::set_accounts_on_budget,
            commands::set_budget_start_date,
            commands::get_budget_overview,
            commands::get_budget_cash_flow,
            commands::get_budget_cash_activity,
            commands::preview_budget_impact,
            commands::apply_budget_resolution,
            commands::preview_budget_resolution,
            commands::get_budget_resolution_items,
            commands::get_budget_allocations,
            commands::upsert_budget_envelope,
            commands::delete_budget_envelope,
            commands::upsert_project_budget_cap,
            commands::delete_project_budget_cap,
            commands::upsert_budget_allocation,
            commands::delete_budget_allocation,
            commands::create_budget_allocations_batch,
        ])
        .events(collect_events![
            SnapshotPublishedEvent,
            ValidityChangedEvent,
            GitBackupStatusChangedEvent,
        ])
}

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
        for cmd in [
            "get_workspace_summary",
            "get_overview",
            "get_account_tree",
            "get_cashflow_analytics",
            "get_hierarchy_breakdown",
            "get_net_worth_analytics",
            "get_activity_analytics",
            "get_fx_history",
            "query_register",
            "get_register_archive_index",
            "get_register_filter_options",
            "get_autocomplete_catalog",
            "upsert_transaction",
            "create_transactions_batch",
            "delete_transaction",
            "create_balance_assertion",
            "delete_balance_assertion",
            "undo_last_action",
            "redo_last_action",
            "reload_workspace",
            "switch_workspace",
            "auto_balance_postings",
            "sync_latest_fx_rates",
            "get_git_backup_status",
            "init_git_backup",
            "update_git_backup_settings",
            "sync_git_backup_now",
            "resolve_git_conflict",
            "open_workspace_in_terminal",
            "open_workspace_in_folder",
            "upsert_project",
            "upsert_project_with_caps",
            "preview_close_project",
            "close_project",
            "set_accounts_on_budget",
            "set_budget_start_date",
            "get_budget_overview",
            "get_budget_cash_flow",
            "get_budget_cash_activity",
            "preview_budget_impact",
            "apply_budget_resolution",
            "preview_budget_resolution",
            "get_budget_resolution_items",
            "get_budget_allocations",
            "upsert_budget_envelope",
            "delete_budget_envelope",
            "upsert_project_budget_cap",
            "delete_project_budget_cap",
            "upsert_budget_allocation",
            "delete_budget_allocation",
            "create_budget_allocations_batch",
        ] {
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

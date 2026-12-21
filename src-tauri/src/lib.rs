//! Tauri v2 desktop host library (`yap_lib`).

mod budget_cash_flow;
pub mod commands;
mod desktop_workspace;
pub mod dto;
pub mod fx_sync;
pub mod git_backup;
pub mod mapper;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::NaiveDate;
use ledger_core::model::{AccountType, RawAccount};
use ledger_workspace::{SubscriptionGuard, WorkspaceEvent, WorkspaceManager, WorkspaceWatcher};
use specta_typescript::{BigIntExportBehavior, Typescript};
use tauri::{Emitter, Manager};
use tauri_specta::{collect_commands, collect_events, Builder};

use crate::commands::{
    EVENT_GIT_BACKUP_STATUS_CHANGED, EVENT_SNAPSHOT_PUBLISHED, EVENT_VALIDITY_CHANGED,
};
use crate::desktop_workspace::{preference_path, restore_workspace, DesktopWorkspaces, WATCH_INTERVAL};
use crate::dto::{GitBackupStatusChangedEvent, SnapshotPublishedEvent, ValidityChangedEvent};
use crate::git_backup::GitBackupController;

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

/// Resources and read caches belonging to a single open desktop workspace.
pub struct AppState {
    /// Dropped BEFORE `manager` so watcher thread exits and releases its `WorkspaceManager` clone.
    watcher: Mutex<Option<WorkspaceWatcher>>,
    /// Dropped BEFORE `manager` so subscriber closures drop any captured clones before `app.lock` teardown.
    subscriptions: Mutex<Vec<SubscriptionGuard>>,
    /// Dropped BEFORE `manager` so Git backup worker exits and releases its `WorkspaceManager` clone.
    pub git_backup: Arc<GitBackupController>,
    dashboard_cache: commands::DashboardCache,
    analytics_cache: commands::AnalyticsCache,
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
            dashboard_cache: commands::DashboardCache::default(),
            analytics_cache: commands::AnalyticsCache::default(),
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

fn default_workspace_dir(app_data: &Path) -> std::io::Result<PathBuf> {
    let workspace = app_data.join("workspace");
    if !workspace.join("workspace.toml").try_exists()? {
        // Existing desktop installations keep using their original ledger and its file lock.
        let previous = app_data.with_file_name("app.money.ledger").join("workspace");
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

fn fallback_workspace_dir(app: &tauri::App) -> std::io::Result<PathBuf> {
    if let Ok(app_data) = app.path().app_data_dir() {
        return default_workspace_dir(&app_data);
    }
    Ok(std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("workspace"))
}

fn subscribe_workspace(state: &AppState, handle: &tauri::AppHandle) {
    let git_backup = Arc::downgrade(&state.git_backup);
    let handle_ws = handle.clone();
    state.subscribe(move |ev| match ev {
        WorkspaceEvent::SnapshotPublished { version } => {
            if let Some(gb) = git_backup.upgrade() {
                gb.notify_ledger_snapshot(version);
            }
            let _ = handle_ws.emit(
                EVENT_SNAPSHOT_PUBLISHED,
                &SnapshotPublishedEvent {
                    snapshot_version: version,
                },
            );
        }
        WorkspaceEvent::ValidityChanged { status, .. } => {
            let _ = handle_ws.emit(EVENT_VALIDITY_CHANGED, &status);
        }
    });

    let handle_git = handle.clone();
    state.git_backup.subscribe(move |status| {
        let _ = handle_git.emit(EVENT_GIT_BACKUP_STATUS_CHANGED, &status);
    });
    state.git_backup.start();
}

struct RestoreWarning(Mutex<Option<(String, PathBuf)>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = specta_builder();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app);

            let app_state = if let Some(root) = workspace_override() {
                AppState::open_or_init(&root, "CNY")?
            } else {
                let restored =
                    preference_path(app.handle()).and_then(|path| restore_workspace(&path));
                match restored {
                    Ok(Some(state)) => state,
                    result => {
                        let root = fallback_workspace_dir(app)?;
                        let state = AppState::open_or_init(&root, "CNY")?;
                        if let Err(reason) = result {
                            // Wait for the WebView to supply its saved language.
                            app.manage(RestoreWarning(Mutex::new(Some((reason, root)))));
                        }
                        state
                    }
                }
            };

            subscribe_workspace(&app_state, app.handle());
            if let Err(err) = app_state.start_watcher(WATCH_INTERVAL) {
                eprintln!("warning: could not start workspace watcher: {err}");
            }

            app.manage(DesktopWorkspaces::new(app_state));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running YAP");
}

#[cfg(test)]
mod tests {
    use chrono::NaiveDate;
    use ledger_core::{
        AccountType, EntityId, ExactDecimal, PostingAmount, RawAccount, RawBalanceAssertion,
        RawFxRate, RawPosting, RawTransaction, TransactionKind, TransactionStatus,
    };
    use ledger_workspace::WorkspaceManager;

    use super::*;
    use crate::dto::{
        validate_safe_int, AutoBalanceOutcomeDto, AutoBalancePostingInputDto,
        AutoBalanceRequestDto, RegisterFilter, RegisterPageRequestDto, SortDirectionDto,
        TagFilterScope, ValuationStatusDto, WireDecimal, JS_MAX_SAFE_INTEGER,
    };

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    #[test]
    fn prefers_new_default_but_keeps_existing_ledgers_accessible() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("app.yap.ledger");
        let new = app_data.join("workspace");
        let previous = root.path().join("app.money.ledger/workspace");
        assert_eq!(default_workspace_dir(&app_data).unwrap(), new);

        std::fs::create_dir_all(&previous).unwrap();
        std::fs::write(previous.join("workspace.toml"), "").unwrap();
        assert_eq!(default_workspace_dir(&app_data).unwrap(), previous);

        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(new.join("workspace.toml"), "").unwrap();
        assert_eq!(default_workspace_dir(&app_data).unwrap(), new);
    }

    fn dec(s: &str) -> ExactDecimal {
        ExactDecimal::parse(s).unwrap()
    }

    fn amt(s: &str) -> PostingAmount {
        PostingAmount::parse(s).unwrap()
    }

    fn posting(account: &str, amount: &str, currency: &str, payee: Option<&str>, tags: &[&str]) -> RawPosting {
        RawPosting {
            account: account.into(),
            amount: amt(amount),
            currency: currency.into(),
            payee: payee.map(str::to_owned),
            tags: tags.iter().map(|t| (*t).to_owned()).collect(),
            links: vec![],
            memo: None,
            auto_trading: false,
        }
    }

    fn sample_disk_state() -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().expect("tempdir");
        let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").expect("init_empty");
        let open_date = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
        for (name, root_type, allowed_currencies) in [
            ("Assets:Bank:USD", AccountType::Assets, Some(vec!["USD".into()])),
            ("Assets:Bank:CNY", AccountType::Assets, Some(vec!["CNY".into()])),
            ("Liabilities:Card:Chase", AccountType::Liabilities, Some(vec!["USD".into()])),
            ("Expenses:Food:Groceries", AccountType::Expenses, None),
            ("Income:Salary", AccountType::Income, None),
        ] {
            mgr.upsert_account(RawAccount {
                name: name.into(),
                root_type,
                open_date,
                close_date: None,
                allowed_currencies,
                on_budget: false,
            })
            .expect("upsert account");
        }
        mgr.upsert_price(RawFxRate {
            date: NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.20").unwrap(),
            source: Some("manual".into()),
        })
        .expect("upsert price");

        (dir, AppState::from_manager(mgr))
    }

    #[test]
    fn wire_decimal_serializes_strictly_as_string_and_camelcase_keys() {
        let amount = crate::dto::CurrencyAmountDto {
            currency: "USD".into(),
            amount: WireDecimal("12345678901234567890.000000000000000001".into()),
        };
        let v = serde_json::to_value(&amount).unwrap();
        assert!(v["amount"].is_string(), "WireDecimal MUST be JSON string");
        assert_eq!(
            v["amount"].as_str().unwrap(),
            "12345678901234567890.000000000000000001"
        );

        let evt = SnapshotPublishedEvent {
            snapshot_version: 42,
        };
        let ev_json = serde_json::to_value(&evt).unwrap();
        assert_eq!(ev_json["snapshotVersion"], 42);
        assert!(ev_json.get("snapshot_version").is_none());
    }

    #[test]
    fn safe_int_enforces_js_max_safe_integer_bound() {
        assert!(validate_safe_int(JS_MAX_SAFE_INTEGER, "id").is_ok());
        assert!(validate_safe_int(2026051451234829, "id").is_ok());
        assert!(validate_safe_int(JS_MAX_SAFE_INTEGER + 1, "id").is_err());
    }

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

    #[test]
    fn unified_raw_models_wire_json_roundtrip_and_frontend_input_compat() {
        // Frontend create-transaction payload: `id: null`, omitted `seq` and `autoTrading`
        let tx_json = r#"{
            "id": null,
            "date": "2026-05-14",
            "kind": "standard",
            "status": "cleared",
            "project": null,
            "tags": ["daily"],
            "memo": "Coffee",
            "postings": [
                {"account": "Assets:Bank:USD", "amount": "-10.50", "currency": "USD", "payee": "Cafe", "tags": [], "memo": null},
                {"account": "Expenses:Food:Groceries", "amount": "5.25 + 5.25", "currency": "USD", "payee": "Cafe", "tags": [], "memo": null}
            ]
        }"#;
        let tx: RawTransaction = serde_json::from_str(tx_json).unwrap();
        assert!(tx.id.is_unassigned());
        assert_eq!(tx.date, d(2026, 5, 14));
        assert_eq!(tx.postings[0].amount, amt("-10.50"));
        assert_eq!(tx.postings[1].amount, amt("5.25 + 5.25"));
        assert_eq!(tx.postings[1].amount.sum(), dec("10.50"));
        assert!(!tx.postings[0].auto_trading);

        let serialized = serde_json::to_value(&tx).unwrap();
        assert_eq!(serialized["id"], 0);
        assert_eq!(serialized["date"], "2026-05-14");
        assert!(serialized.get("seq").is_none());
        assert_eq!(serialized["postings"][0]["amount"], "-10.50");
        assert_eq!(serialized["postings"][1]["amount"], "5.25 + 5.25");
        assert_eq!(serialized["postings"][0]["autoTrading"], false);
        assert!(serialized["postings"][0].get("auto_trading").is_none());

        // Frontend create-balance-assertion payload: omitted `id`
        let bal_json = r#"{
            "date": "2026-05-14",
            "account": "Assets:Bank:USD",
            "amount": "100.00",
            "currency": "USD"
        }"#;
        let bal: RawBalanceAssertion = serde_json::from_str(bal_json).unwrap();
        assert!(bal.id.is_unassigned());
        assert_eq!(bal.date, d(2026, 5, 14));
        assert_eq!(bal.amount, dec("100.00"));

        // Frontend RegisterFilter payload: camelCase keys, null/ISO dates, lowercase tagScope
        let filter_json = r#"{
            "dateFrom": "2026-05-01",
            "dateTo": null,
            "accountPrefix": "Expenses:Food",
            "project": null,
            "tag": "daily",
            "tagScope": "posting",
            "payee": null,
            "status": null,
            "kind": null,
            "search": null
        }"#;
        let filter: RegisterFilter = serde_json::from_str(filter_json).unwrap();
        assert_eq!(filter.date_from, Some(d(2026, 5, 1)));
        assert_eq!(filter.date_to, None);
        assert_eq!(filter.account_prefix.as_deref(), Some("Expenses:Food"));
        assert_eq!(filter.tag.as_deref(), Some("daily"));
        assert_eq!(filter.tag_scope, TagFilterScope::Posting);

        // Diagnostic serializes directly to frontend DiagnosticDto shape (skips internal account/date)
        let diag = crate::dto::Diagnostic::error(
            crate::dto::DiagnosticCode::BalanceAssertionMismatch,
            "mismatch",
        )
        .with_entity(EntityId::new(123).unwrap())
        .with_account("Assets:Bank:USD")
        .with_date(d(2026, 5, 14));
        let diag_json = serde_json::to_value(&diag).unwrap();
        assert_eq!(diag_json["code"], "balance_assertion_mismatch");
        assert_eq!(diag_json["severity"], "error");
        assert!(diag_json["file"].is_null());
        assert_eq!(diag_json["entityId"], 123);
        assert!(diag_json.get("account").is_none());
        assert!(diag_json.get("date").is_none());

        // BalanceAssertionResult serializes directly to frontend BalanceAssertionStatusDto shape
        let res = crate::dto::BalanceAssertionResult {
            id: EntityId::new(456).unwrap(),
            date: d(2026, 5, 14),
            account_id: ledger_core::AccountId(7),
            account_name: "Assets:Bank:USD".into(),
            currency_id: ledger_core::CurrencyId(2),
            currency_code: "USD".into(),
            expected: dec("-80.50"),
            actual: dec("-80.50"),
            difference: dec("0.00"),
            passed: true,
        };
        let res_json = serde_json::to_value(&res).unwrap();
        assert_eq!(res_json["id"], 456);
        assert_eq!(res_json["date"], "2026-05-14");
        assert_eq!(res_json["account"], "Assets:Bank:USD");
        assert_eq!(res_json["currency"], "USD");
        assert_eq!(res_json["expected"], "-80.50");
        assert_eq!(res_json["actual"], "-80.50");
        assert_eq!(res_json["difference"], "0.00");
        assert_eq!(res_json["passed"], true);
        assert!(res_json.get("accountId").is_none());
        assert!(res_json.get("currencyId").is_none());
        assert!(res_json.get("accountName").is_none());
        assert!(res_json.get("currencyCode").is_none());
    }

    #[test]
    fn invalid_external_edit_preserves_lkg_and_locks_mutations() {
        let (dir, state) = sample_disk_state();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Valid tx".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-50.00", "USD", Some("Cafe"), &[]),
                    posting("Expenses:Food:Groceries", "50.00", "USD", Some("Cafe"), &[]),
                ],
            },
        )
        .unwrap();

        // Corrupt the journal externally and trigger reload
        std::fs::write(dir.path().join("journals/2026-05.toml"), "invalid = [toml").unwrap();
        let summary = commands::reload(&state.manager).unwrap();
        assert!(!summary.health.is_valid);
        assert!(summary.health.using_lkg);
        assert!(summary.health.mutations_locked);
        assert!(!summary.health.diagnostics.is_empty());

        // Read queries still succeed against LKG snapshot
        let tree = commands::account_tree(&state.manager, Some("2026-05-14".into())).unwrap();
        assert_eq!(tree.len(), 5);

        // Mutations must be refused while Invalid/LKG
        let err = commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("-50.00"),
                currency: "USD".into(),
            },
        )
        .unwrap_err();
        assert!(err.to_lowercase().contains("invalid"), "unexpected err: {err}");
    }

    #[test]
    fn combined_posting_filters_require_same_posting_leg() {
        let (_dir, state) = sample_disk_state();
        // Split transaction: leg 1 has Liabilities:Card:Chase + Payee "Chase",
        // leg 2 has Expenses:Food:Groceries + Payee "Costco" + tag "daily".
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec!["family".into()],
                memo: "Split payees".into(),
                postings: vec![
                    posting(
                        "Liabilities:Card:Chase",
                        "-95.00",
                        "USD",
                        Some("Chase"),
                        &[],
                    ),
                    posting(
                        "Expenses:Food:Groceries",
                        "40.00",
                        "USD",
                        Some("Costco"),
                        &["daily"],
                    ),
                    posting(
                        "Expenses:Food:Groceries",
                        "35.00",
                        "USD",
                        Some("Costco"),
                        &[],
                    ),
                    posting(
                        "Expenses:Food:Groceries",
                        "20.00",
                        "USD",
                        Some("Market"),
                        &["daily"],
                    ),
                ],
            },
        )
        .unwrap();

        // Cross-leg query (Liabilities:Card:Chase + Costco) must NOT match
        let cross = commands::register_page(
            &state.manager,
            &RegisterPageRequestDto {
                filter: RegisterFilter {
                    account_prefix: Some("Liabilities:Card:Chase".into()),
                    payee: Some("Costco".into()),
                    ..Default::default()
                },
                offset: 0,
                limit: 50,
                sort_direction: SortDirectionDto::Desc,
            },
        )
        .unwrap();
        assert_eq!(cross.total_count, 0);
        assert_eq!(cross.final_balance, Some(vec![]));

        let check = |payee: Option<&str>, tag: Option<&str>, tag_scope, amount: &str| {
            let page = commands::register_page(
                &state.manager,
                &RegisterPageRequestDto {
                    filter: RegisterFilter {
                        account_prefix: Some("Expenses:Food".into()),
                        payee: payee.map(str::to_owned),
                        tag: tag.map(str::to_owned),
                        tag_scope,
                        ..Default::default()
                    },
                    offset: 0,
                    limit: 50,
                    sort_direction: SortDirectionDto::Desc,
                },
            )
            .unwrap();
            assert_eq!(page.total_count, 1);
            let expected = Some(vec![crate::dto::CurrencyAmountDto {
                currency: "USD".into(),
                amount: WireDecimal(amount.into()),
            }]);
            assert_eq!(page.rows[0].running_balance, expected);
            assert_eq!(page.final_balance, expected);
        };
        check(Some("Costco"), None, TagFilterScope::Effective, "75.00");
        check(None, Some("daily"), TagFilterScope::Posting, "60.00");
        check(
            Some("Costco"),
            Some("daily"),
            TagFilterScope::Effective,
            "40.00",
        );
        check(
            Some("Costco"),
            Some("family"),
            TagFilterScope::Effective,
            "75.00",
        );
        check(None, Some("family"), TagFilterScope::Transaction, "95.00");
    }

    #[test]
    fn historical_views_do_not_leak_future_activity_or_assertions() {
        let (_dir, state) = sample_disk_state();

        // Early May expense: 2026-05-10 ($30)
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Early May".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-30.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "30.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();

        // Late May expense: 2026-05-25 ($70)
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 25),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Late May".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-70.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "70.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();

        // Two assertions on Liabilities:Card:Chase: April 30 ($0) and May 31 (-$100)
        commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 30),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("0.00"),
                currency: "USD".into(),
            },
        )
        .unwrap();
        commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 31),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("-100.00"),
                currency: "USD".into(),
            },
        )
        .unwrap();

        // 1. Overview as of 2026-05-15 for month 2026-05 must ONLY count May 10 ($30), NOT May 25 ($70)
        let mid_may =
            commands::overview(&state.manager, Some("2026-05-15".into()), Some("2026-05".into()))
                .unwrap();
        assert_eq!(mid_may.monthly_expenses.native_breakdown.len(), 1);
        assert_eq!(mid_may.monthly_expenses.native_breakdown[0].amount.0, "30.00");

        // 2. Overview as of 2026-04-15 for future month 2026-05 must show ZERO May activity
        let before_may =
            commands::overview(&state.manager, Some("2026-04-15".into()), Some("2026-05".into()))
                .unwrap();
        assert!(before_may.monthly_expenses.native_breakdown.is_empty());

        // 3. Account tree as of 2026-04-30 must show April 30 assertion, NOT May 31 assertion
        fn find_node<'a>(
            nodes: &'a [crate::dto::AccountTreeNodeDto],
            name: &str,
        ) -> Option<&'a crate::dto::AccountTreeNodeDto> {
            for n in nodes {
                if n.name == name {
                    return Some(n);
                }
                if let Some(found) = find_node(&n.children, name) {
                    return Some(found);
                }
            }
            None
        }

        let tree_apr30 = commands::account_tree(&state.manager, Some("2026-04-30".into())).unwrap();
        let chase_apr30 = find_node(&tree_apr30, "Liabilities:Card:Chase").unwrap();
        assert_eq!(
            chase_apr30.latest_assertion.as_ref().unwrap().date,
            d(2026, 4, 30)
        );

        // 4. Account tree as of 2026-04-01 must show NO assertion (none on or before Apr 1)
        let tree_apr01 = commands::account_tree(&state.manager, Some("2026-04-01".into())).unwrap();
        let chase_apr01 = find_node(&tree_apr01, "Liabilities:Card:Chase").unwrap();
        assert!(chase_apr01.latest_assertion.is_none());
    }

    #[test]
    fn first_time_open_or_init_seeds_starter_accounts_and_allows_immediate_entry() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
        let summary = commands::workspace_summary(&state.manager);
        assert!(!summary.can_undo, "fresh workspace should have empty undo stack");

        let catalog = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(catalog.accounts.iter().any(|a| a.name == "Assets:Bank:Checking"));
        assert!(catalog.accounts.iter().any(|a| a.name == "Liabilities:CreditCard"));
        assert!(catalog.accounts.iter().any(|a| a.name == "Equity:OpeningBalances"));
        assert!(catalog.accounts.iter().any(|a| a.name == "Income:Salary"));
        assert!(catalog.accounts.iter().any(|a| a.name == "Expenses:Food"));

        // First-time user can immediately save a transaction
        let res = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "First coffee".into(),
                postings: vec![
                    posting("Assets:Bank:Checking", "-28.00", "CNY", Some("Coffee Shop"), &[]),
                    posting("Expenses:Food", "28.00", "CNY", Some("Coffee Shop"), &[]),
                ],
            },
        )
        .expect("first-time workspace must accept valid transaction immediately");
        assert_eq!(res.summary.tx_count, 1);

        // Default asOfDate when None must be today (not last tx date)
        let today = chrono::Local::now().date_naive().format("%Y-%m-%d").to_string();
        let ov = commands::overview(&state.manager, None, None).unwrap();
        assert_eq!(ov.as_of_date, today);
    }

    #[test]
    fn editing_transaction_preserves_seq_and_register_orders_by_seq() {
        let (_dir, state) = sample_disk_state();
        let date = NaiveDate::from_ymd_opt(2026, 5, 14).unwrap();
        // Insert two same-day txs via manager with explicit seq values opposite to ID order
        let out_first_id = state
            .manager
            .upsert_transaction(state.manager.version(), RawTransaction {
                id: EntityId::UNASSIGNED,
                date,
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                seq: Some(20),
                project: None,
                tags: vec![],
                memo: "Second by seq".into(),
                postings: vec![
                    RawPosting {
                        account: "Liabilities:Card:Chase".into(),
                        amount: amt("-10.00"),
                        currency: "USD".into(),
                        payee: None,
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Expenses:Food:Groceries".into(),
                        amount: amt("10.00"),
                        currency: "USD".into(),
                        payee: None,
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            })
            .unwrap();
        let out_second_id = state
            .manager
            .upsert_transaction(state.manager.version(), RawTransaction {
                id: EntityId::UNASSIGNED,
                date,
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                seq: Some(10),
                project: None,
                tags: vec![],
                memo: "First by seq".into(),
                postings: vec![
                    RawPosting {
                        account: "Liabilities:Card:Chase".into(),
                        amount: amt("-20.00"),
                        currency: "USD".into(),
                        payee: None,
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Expenses:Food:Groceries".into(),
                        amount: amt("20.00"),
                        currency: "USD".into(),
                        payee: None,
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            })
            .unwrap();
        let id_seq20 = out_first_id.entity_id.unwrap();
        let id_seq10 = out_second_id.entity_id.unwrap();
        assert!(id_seq10 > id_seq20);

        // Edit the seq=10 tx via IPC save_transaction -> must preserve seq=10!
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::new(id_seq10).unwrap(),
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "First by seq (edited)".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-25.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "25.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();

        let page_asc = commands::register_page(
            &state.manager,
            &RegisterPageRequestDto {
                filter: RegisterFilter::default(),
                offset: 0,
                limit: 10,
                sort_direction: SortDirectionDto::Asc,
            },
        )
        .unwrap();
        assert_eq!(page_asc.rows.len(), 2);
        assert_eq!(page_asc.rows[0].transaction.as_ref().unwrap().id.raw(), id_seq10);
        assert_eq!(page_asc.rows[1].transaction.as_ref().unwrap().id.raw(), id_seq20);
    }

    #[test]
    fn register_filter_options_respect_cutoff_tag_scope_and_same_leg() {
        let (_dir, state) = sample_disk_state();
        let cutoff = d(2026, 1, 1);
        for (date, account, payee) in [
            (cutoff, "Assets:Bank:USD", "Bank"),
            (d(2026, 1, 2), "Liabilities:Card:Chase", "Card"),
        ] {
            state
                .manager
                .upsert_transaction(state.manager.version(), RawTransaction {
                    id: EntityId::UNASSIGNED,
                    date,
                    seq: None,
                    status: TransactionStatus::Cleared,
                    kind: TransactionKind::Standard,
                    project: None,
                    tags: vec!["family".into()],
                    memo: "groceries".into(),
                    postings: vec![
                        posting(account, "-1", "USD", Some(payee), &["payment"]),
                        posting(
                            "Expenses:Food:Groceries",
                            "1",
                            "USD",
                            Some("Market"),
                            &["food"],
                        ),
                    ],
                })
                .unwrap();
        }

        let initial = state
            .manager
            .with_ledger(|ledger| {
                crate::mapper::register_filter_options(
                    ledger,
                    &RegisterFilter::default(),
                    Some(cutoff),
                )
            })
            .unwrap();
        assert_eq!(initial.tags, ["family", "food", "payment"]);
        assert_eq!(initial.payees, ["Bank", "Market"]);

        let mut filter = RegisterFilter {
            tag: Some("payment".into()),
            payee: Some("Market".into()),
            ..Default::default()
        };
        let options = |filter: &RegisterFilter| {
            state
                .manager
                .with_ledger(|ledger| {
                    crate::mapper::register_filter_options(ledger, filter, Some(cutoff))
                })
                .unwrap()
        };

        let result = options(&filter);
        assert_eq!(result.tags, ["family", "food"]);
        assert_eq!(result.payees, ["Bank"]);
        assert_eq!(
            result.accounts,
            ["Assets:Bank:USD", "Expenses:Food:Groceries"]
        );

        filter.status = Some(TransactionStatus::Pending);
        let no_pending = options(&filter);
        assert!(no_pending.tags.is_empty() && no_pending.payees.is_empty());
        filter.status = None;
        filter.kind = Some(TransactionKind::Exchange);
        let no_exchange = options(&filter);
        assert!(no_exchange.tags.is_empty() && no_exchange.payees.is_empty());
        filter.kind = None;

        filter.account_prefix = Some("Expenses".into());
        filter.tag = Some("family".into());
        filter.tag_scope = TagFilterScope::Posting;
        assert!(options(&filter).payees.is_empty());
        assert_eq!(options(&filter).tags, ["food"]);
        filter.tag_scope = TagFilterScope::Transaction;
        assert_eq!(options(&filter).payees, ["Market"]);
        assert_eq!(options(&filter).tags, ["family"]);
        filter.date_from = Some(d(2026, 1, 2));
        let empty = options(&filter);
        assert!(empty.payees.is_empty() && empty.tags.is_empty());
        assert_eq!(empty.accounts, result.accounts);
    }

    #[test]
    fn historical_options_follow_transaction_moves_and_undo() {
        let (_dir, state) = sample_disk_state();
        let manager = &state.manager;
        manager
            .upsert_project(ledger_core::RawProject {
                name: "Trip".into(),
                status: ledger_core::ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            })
            .unwrap();
        let cutoff = d(2026, 1, 31);
        let mut row = RawTransaction {
            id: EntityId::UNASSIGNED,
            date: cutoff,
            seq: None,
            status: TransactionStatus::Pending,
            kind: TransactionKind::Standard,
            project: Some("Trip".into()),
            tags: vec!["journey".into()],
            memo: String::new(),
            postings: vec![
                posting("Assets:Bank:USD", "-1", "USD", None, &[]),
                posting(
                    "Expenses:Food:Groceries",
                    "1",
                    "USD",
                    Some("Market"),
                    &["food"],
                ),
            ],
        };
        let saved = manager
            .upsert_transaction(manager.version(), row.clone())
            .unwrap();
        let options = || {
            manager
                .with_ledger(|ledger| {
                    crate::mapper::register_filter_options(
                        ledger,
                        &RegisterFilter::default(),
                        Some(cutoff),
                    )
                })
                .unwrap()
        };
        let before = options();
        assert_eq!(before.projects, ["Trip"]);
        assert_eq!(before.tags, ["food", "journey"]);
        assert_eq!(before.payees, ["Market"]);
        assert_eq!(before.accounts.len(), 2);

        row.id = EntityId::new(saved.entity_id.unwrap()).unwrap();
        row.date = d(2026, 2, 1);
        row.status = TransactionStatus::Cleared;
        manager.update_transaction(manager.version(), row).unwrap();
        let after = options();
        assert!(after.projects.is_empty() && after.accounts.is_empty());
        assert!(after.tags.is_empty() && after.payees.is_empty());
        manager.undo().unwrap();
        assert_eq!(options().projects, before.projects);
        manager.redo().unwrap();
        assert!(options().accounts.is_empty());
    }

    #[test]
    fn register_balances_sum_filtered_activity_in_sequence_order_and_native_currencies() {
        let (_dir, state) = sample_disk_state();
        let account = "Expenses:Food:Groceries";
        let first = d(2026, 1, 1);
        let second = d(2026, 1, 2);
        for (date, seq, memo, ccy, bank, amount, opposite) in [
            (
                first,
                20,
                "later",
                "CNY",
                "Assets:Bank:CNY",
                "0.02",
                "-0.02",
            ),
            (
                first,
                10,
                "earlier",
                "CNY",
                "Assets:Bank:CNY",
                "0.01",
                "-0.01",
            ),
            (second, 0, "latest", "USD", "Assets:Bank:USD", "30", "-30"),
        ] {
            state
                .manager
                .upsert_transaction(state.manager.version(), RawTransaction {
                    id: EntityId::UNASSIGNED,
                    date,
                    seq: Some(seq),
                    status: TransactionStatus::Cleared,
                    kind: TransactionKind::Standard,
                    project: None,
                    tags: vec![],
                    memo: memo.into(),
                    postings: vec![
                        posting(account, amount, ccy, None, &[]),
                        posting(bank, opposite, ccy, None, &[]),
                    ],
                })
                .unwrap();
        }

        let request = RegisterPageRequestDto {
            filter: RegisterFilter {
                account_prefix: Some("Expenses:Food".into()),
                ..Default::default()
            },
            offset: 0,
            limit: 1,
            sort_direction: SortDirectionDto::Desc,
        };
        let query = |req: &RegisterPageRequestDto| {
            serde_json::to_value(commands::register_page(&state.manager, req).unwrap()).unwrap()
        };
        let page = query(&request);
        let usd = serde_json::json!([{"currency": "USD", "amount": "30"}]);
        let cny = serde_json::json!([{"currency": "CNY", "amount": "0.03"}]);
        assert_eq!(page["rows"][0]["runningBalance"], usd);
        assert_eq!(page["totalCount"], 3);
        assert_eq!(page["finalBalance"], serde_json::json!([cny[0], usd[0]]));

        let middle = query(&RegisterPageRequestDto {
            offset: 1,
            ..request.clone()
        });
        assert_eq!(middle["rows"][0]["runningBalance"], cny);
        assert_eq!(middle["finalBalance"], page["finalBalance"]);
        let earliest = query(&RegisterPageRequestDto {
            sort_direction: SortDirectionDto::Asc,
            ..request.clone()
        });
        assert_eq!(earliest["rows"][0]["runningBalance"][0]["amount"], "0.01");
        let filtered = query(&RegisterPageRequestDto {
            filter: RegisterFilter {
                date_from: Some(first),
                date_to: Some(first),
                search: Some("later".into()),
                ..request.filter.clone()
            },
            ..request.clone()
        });
        let later_only = serde_json::json!([{"currency": "CNY", "amount": "0.02"}]);
        assert_eq!(filtered["rows"][0]["runningBalance"], later_only);
        assert_eq!(filtered["finalBalance"], later_only);
        let unfiltered = query(&RegisterPageRequestDto {
            filter: RegisterFilter::default(),
            ..request
        });
        assert!(unfiltered.get("finalBalance").is_none());
        assert!(unfiltered["rows"][0].get("runningBalance").is_none());
    }

    #[test]
    fn stale_edit_of_deleted_transaction_fails_without_resurrecting() {
        let (_dir, state) = sample_disk_state();
        let created = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "To be deleted".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-15.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "15.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();
        let deleted_id = created.entity_id.unwrap();

        commands::remove_transaction(&state.manager, state.manager.version(), deleted_id).unwrap();
        assert_eq!(commands::workspace_summary(&state.manager).tx_count, 0);

        // Attempt stale edit with the deleted ID -> must fail cleanly, never resurrect!
        let err = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::new(deleted_id).unwrap(),
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Should not resurrect".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-15.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "15.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap_err();
        assert!(
            err.to_lowercase().contains("not found"),
            "expected NotFound error on stale edit, got: {err}"
        );
        assert_eq!(commands::workspace_summary(&state.manager).tx_count, 0);
    }

    #[test]
    fn dropping_app_state_with_subscriber_and_watcher_releases_app_lock_immediately() {
        let dir = tempfile::tempdir().unwrap();
        {
            let state = AppState::open_or_init(dir.path(), "CNY").unwrap();
            state.subscribe(|_ev| {});
            state.start_watcher(Duration::from_millis(50)).unwrap();

            // While AppState is alive, a second exclusive open must fail with AlreadyLocked
            let err = WorkspaceManager::open(dir.path());
            assert!(err.is_err(), "app.lock must be held while AppState is alive");
        }

        // Immediately after dropping AppState, reopening exclusively MUST succeed!
        let reopened = WorkspaceManager::open(dir.path())
            .expect("app.lock must be released immediately on AppState drop");
        assert!(reopened.is_valid());
    }

    #[test]
    fn end_to_end_disk_commands_exchange_assertion_undo_and_external_conflict_refusal() {
        let (dir, state) = sample_disk_state();

        // 1. Standard expense transaction (posting-level payee + tx & posting tags)
        let res = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec!["shared".into()],
                memo: "Costco groceries".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-80.50", "USD", Some("Costco"), &[]),
                    posting(
                        "Expenses:Food:Groceries",
                        "80.50",
                        "USD",
                        Some("Costco"),
                        &["daily"],
                    ),
                ],
            },
        )
        .expect("upsert standard tx");
        let tx_id = res.entity_id.unwrap();
        assert!(tx_id > 0 && tx_id <= JS_MAX_SAFE_INTEGER);
        assert!(dir.path().join("journals/2026-05.toml").exists());

        // 2. Multi-currency exchange auto-generating & persisting Equity:Trading:<CCY>
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 15),
                kind: TransactionKind::Exchange,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "USD to CNY".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "-100.00", "USD", Some("Wise"), &[]),
                    posting("Assets:Bank:CNY", "720.50", "CNY", Some("Wise"), &[]),
                ],
            },
        )
        .expect("upsert exchange tx");

        // 3. End-of-Day BalanceAssertion
        let bal_res = commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 15),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("-80.50"),
                currency: "USD".into(),
            },
        )
        .expect("create balance assertion");
        assert!(
            bal_res
                .summary
                .undo_label
                .as_deref()
                .is_some_and(|l| l.contains("balance assertion")),
            "undo_label should come directly from WorkspaceManager UndoStack: {:?}",
            bal_res.summary.undo_label
        );

        // 4. Verify AccountTree, Overview, Register, Autocomplete
        let tree = commands::account_tree(&state.manager, Some("2026-05-15".into())).unwrap();
        assert_eq!(tree.len(), 5);
        let overview =
            commands::overview(&state.manager, Some("2026-05-15".into()), Some("2026-05".into()))
                .unwrap();
        assert_eq!(overview.fx_coverage_status, ValuationStatusDto::Complete);
        assert_eq!(overview.display_currency, "CNY");

        let page = commands::register_page(
            &state.manager,
            &RegisterPageRequestDto {
                filter: RegisterFilter::default(),
                offset: 0,
                limit: 50,
                sort_direction: SortDirectionDto::Desc,
            },
        )
        .unwrap();
        assert_eq!(page.total_count, 3); // 2 txs + 1 balance assertion

        let catalog = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(catalog.payees.iter().any(|p| p.name == "Costco"));
        assert!(catalog.tags.iter().any(|t| t.name == "daily"));

        // 5. Version-preconditioned Undo & Redo
        let u = commands::undo(&state.manager).unwrap();
        assert!(u.applied);
        assert_eq!(u.summary.balance_assertion_count, 0);
        assert!(u.summary.redo_label.is_some());
        let r = commands::redo(&state.manager).unwrap();
        assert!(r.applied);
        assert_eq!(r.summary.balance_assertion_count, 1);

        // 6. External edit breaks undo precondition -> Undo refuses cleanly without panic/error
        let journal_path = dir.path().join("journals/2026-05.toml");
        let mut raw = std::fs::read_to_string(&journal_path).unwrap();
        raw.push_str("\n# external comment\n");
        std::fs::write(&journal_path, raw).unwrap();

        let refused = commands::undo(&state.manager).unwrap();
        assert!(!refused.applied);
        assert!(refused.conflict_reason.is_some());
    }

    #[test]
    fn mutations_emit_snapshot_published_without_redundant_validity_changed() {
        use std::sync::{Arc, Mutex};

        let (dir, state) = sample_disk_state();
        let events: Arc<Mutex<Vec<WorkspaceEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&events);
        state.subscribe(move |ev| {
            recorded.lock().unwrap().push(ev);
        });

        let created_tx = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Delete event test".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-25.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "25.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();
        let tx_id = created_tx.entity_id.unwrap();

        let created_bal = commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("-25.00"),
                currency: "USD".into(),
            },
        )
        .unwrap();
        let bal_id = created_bal.entity_id.unwrap();

        events.lock().unwrap().clear();

        // Deleting a passing balance assertion emits ONLY SnapshotPublished (no redundant ValidityChanged)
        let del_bal = commands::remove_balance_assertion(&state.manager, bal_id).unwrap();
        assert_eq!(
            *events.lock().unwrap(),
            vec![WorkspaceEvent::SnapshotPublished {
                version: del_bal.snapshot_version
            }]
        );

        // Valid-to-valid balance assertion mismatch change MUST emit ValidityChanged (both introducing and clearing)
        events.lock().unwrap().clear();
        let mismatch_bal = commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                account: "Liabilities:Card:Chase".into(),
                amount: dec("-99.00"),
                currency: "USD".into(),
            },
        )
        .unwrap();
        assert_eq!(mismatch_bal.summary.health.diagnostics.len(), 1);
        assert!(mismatch_bal.summary.health.is_valid);
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(
                recorded[0],
                WorkspaceEvent::SnapshotPublished {
                    version: mismatch_bal.snapshot_version
                }
            );
            assert!(matches!(
                &recorded[1],
                WorkspaceEvent::ValidityChanged { status, .. }
                    if status.is_valid && status.diagnostics.len() == 1
            ));
        }

        events.lock().unwrap().clear();
        let cleared_mismatch =
            commands::remove_balance_assertion(&state.manager, mismatch_bal.entity_id.unwrap())
                .unwrap();
        assert!(cleared_mismatch.summary.health.diagnostics.is_empty());
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(
                recorded[0],
                WorkspaceEvent::SnapshotPublished {
                    version: cleared_mismatch.snapshot_version
                }
            );
            assert!(matches!(
                &recorded[1],
                WorkspaceEvent::ValidityChanged { status, .. }
                    if status.is_valid && status.diagnostics.is_empty()
            ));
        }

        events.lock().unwrap().clear();

        // Deleting a transaction with unchanged health emits ONLY SnapshotPublished (no redundant ValidityChanged)
        let del_tx =
            commands::remove_transaction(&state.manager, state.manager.version(), tx_id).unwrap();
        assert_eq!(
            *events.lock().unwrap(),
            vec![WorkspaceEvent::SnapshotPublished {
                version: del_tx.snapshot_version
            }]
        );

        // External corruption triggers ValidityChanged (is_valid = false)
        events.lock().unwrap().clear();
        let journal_path = dir.path().join("journals/2026-05.toml");
        let valid_backup = std::fs::read_to_string(&journal_path).unwrap();
        std::fs::write(&journal_path, "broken = [toml").unwrap();
        let invalid_summary = commands::reload(&state.manager).unwrap();
        assert!(!invalid_summary.health.is_valid);
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            assert!(matches!(
                &recorded[0],
                WorkspaceEvent::ValidityChanged { status, .. } if !status.is_valid
            ));
        }

        // Reloading the exact same broken journal twice with identical invalid health MUST NOT emit a redundant ValidityChanged
        events.lock().unwrap().clear();
        let invalid_summary_again = commands::reload(&state.manager).unwrap();
        assert!(!invalid_summary_again.health.is_valid);
        assert_eq!(invalid_summary_again.health, invalid_summary.health);
        assert!(
            events.lock().unwrap().is_empty(),
            "identical invalid reload must not re-emit ValidityChanged"
        );

        // External recovery emits both SnapshotPublished and ValidityChanged (is_valid = true)
        events.lock().unwrap().clear();
        std::fs::write(&journal_path, valid_backup).unwrap();
        let recovered_summary = commands::reload(&state.manager).unwrap();
        assert!(recovered_summary.health.is_valid);
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(
                recorded[0],
                WorkspaceEvent::SnapshotPublished {
                    version: recovered_summary.snapshot_version
                }
            );
            assert!(matches!(
                &recorded[1],
                WorkspaceEvent::ValidityChanged { status, .. } if status.is_valid
            ));
        }

        // Adding then clearing the last sync-conflict copy emits ValidityChanged on BOTH transitions
        events.lock().unwrap().clear();
        let conflict_copy = dir.path().join("journals/2026-05 (conflicted copy).toml");
        std::fs::write(&conflict_copy, "# sync conflict copy").unwrap();
        let conflict_summary = commands::reload(&state.manager).unwrap();
        assert_eq!(conflict_summary.health.sync_conflict_files.len(), 1);
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(
                recorded[0],
                WorkspaceEvent::SnapshotPublished {
                    version: conflict_summary.snapshot_version
                }
            );
            assert!(matches!(
                &recorded[1],
                WorkspaceEvent::ValidityChanged { status, .. }
                    if status.is_valid && status.sync_conflict_files.len() == 1
            ));
        }

        events.lock().unwrap().clear();
        std::fs::remove_file(&conflict_copy).unwrap();
        let cleared_summary = commands::reload(&state.manager).unwrap();
        assert!(cleared_summary.health.sync_conflict_files.is_empty());
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(
                recorded[0],
                WorkspaceEvent::SnapshotPublished {
                    version: cleared_summary.snapshot_version
                }
            );
            assert!(matches!(
                &recorded[1],
                WorkspaceEvent::ValidityChanged { status, .. }
                    if status.is_valid && status.sync_conflict_files.is_empty()
            ));
        }
    }

    #[test]
    fn autocomplete_catalog_keeps_registered_tags_and_counts_only_live_usage() {
        let (_dir, state) = sample_disk_state();

        let created = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec!["ephemeral-tx-tag".into()],
                memo: "One-off vendor".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-19.99", "USD", Some("GhostVendor"), &[]),
                    posting(
                        "Expenses:Food:Groceries",
                        "19.99",
                        "USD",
                        Some("GhostVendor"),
                        &["ephemeral-posting-tag"],
                    ),
                ],
            },
        )
        .unwrap();
        let tx_id = created.entity_id.unwrap();

        let cat1 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(cat1.payees.iter().any(|p| p.name == "GhostVendor" && p.usage_count == 2));
        assert!(cat1.tags.iter().any(|t| t.name == "ephemeral-tx-tag" && t.usage_count == 2));
        assert!(cat1
            .tags
            .iter()
            .any(|t| t.name == "ephemeral-posting-tag" && t.usage_count == 1));

        commands::remove_transaction(&state.manager, state.manager.version(), tx_id).unwrap();
        let cat2 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(!cat2.payees.iter().any(|p| p.name == "GhostVendor"));
        for name in ["ephemeral-tx-tag", "ephemeral-posting-tag"] {
            let tag = cat2.tags.iter().find(|t| t.name == name).unwrap();
            assert_eq!(tag.usage_count, 0);
            assert!(tag.last_used_date.is_none());
        }

        let u = commands::undo(&state.manager).unwrap();
        assert!(u.applied);
        let cat3 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(cat3.payees.iter().any(|p| p.name == "GhostVendor" && p.usage_count == 2));
        assert!(cat3.tags.iter().any(|t| t.name == "ephemeral-tx-tag" && t.usage_count == 2));
        assert!(cat3
            .tags
            .iter()
            .any(|t| t.name == "ephemeral-posting-tag" && t.usage_count == 1));

        assert!(commands::undo(&state.manager).unwrap().applied);
        let cat4 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert!(!cat4.tags.iter().any(|t| t.name == "ephemeral-tx-tag"));
        assert!(!cat4.tags.iter().any(|t| t.name == "ephemeral-posting-tag"));
    }

    #[test]
    fn issue_7_autocomplete_catalog_computes_history_autofill_currency_and_all_currencies() {
        let (_dir, state) = sample_disk_state();

        // Initially: restricted single-currency accounts autofill their allowed currency,
        // unrestricted accounts with no history have autofill_currency = None,
        // and catalog.currencies contains all interned + display currencies.
        let cat0 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_eq!(cat0.currencies, vec!["CNY".to_string(), "USD".to_string()]);
        let find_acc = |cat: &crate::dto::AutocompleteCatalogDto, name: &str| {
            cat.accounts.iter().find(|a| a.name == name).unwrap().clone()
        };
        assert_eq!(find_acc(&cat0, "Assets:Bank:USD").autofill_currency.as_deref(), Some("USD"));
        assert_eq!(find_acc(&cat0, "Assets:Bank:CNY").autofill_currency.as_deref(), Some("CNY"));
        assert_eq!(find_acc(&cat0, "Expenses:Food:Groceries").autofill_currency, None);

        // Two historical CNY postings on Expenses:Food:Groceries in April
        for day in [10, 12] {
            commands::save_transaction(
                &state.manager,
                state.manager.version(),
                RawTransaction {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 4, day),
                    kind: TransactionKind::Standard,
                    status: TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "CNY groceries".into(),
                    postings: vec![
                        posting("Assets:Bank:CNY", "-50.00", "CNY", None, &[]),
                        posting("Expenses:Food:Groceries", "50.00", "CNY", None, &[]),
                    ],
                },
            )
            .unwrap();
        }
        let cat1 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_eq!(
            find_acc(&cat1, "Expenses:Food:Groceries").autofill_currency.as_deref(),
            Some("CNY")
        );

        // More recent USD posting in May -> recency wins for Expenses:Food:Groceries
        let usd_tx = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "USD groceries".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "-30.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "30.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();
        let cat2 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_eq!(
            find_acc(&cat2, "Expenses:Food:Groceries").autofill_currency.as_deref(),
            Some("USD")
        );

        // Deleting the May USD tx reverts autofill_currency back to CNY; undo restores USD
        commands::remove_transaction(&state.manager, state.manager.version(), usd_tx.entity_id.unwrap())
            .unwrap();
        let cat3 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_eq!(
            find_acc(&cat3, "Expenses:Food:Groceries").autofill_currency.as_deref(),
            Some("CNY")
        );
        commands::undo(&state.manager).unwrap();
        let cat4 = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_eq!(
            find_acc(&cat4, "Expenses:Food:Groceries").autofill_currency.as_deref(),
            Some("USD")
        );
    }

    #[test]
    fn issue_7_multi_term_posting_amounts_save_persist_and_reload() {
        let (dir, state) = sample_disk_state();

        let saved = commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Split receipt items".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "-44.7", "USD", Some("Market"), &[]),
                    posting("Expenses:Food:Groceries", "22.3 + 22.4", "USD", Some("Market"), &[]),
                ],
            },
        )
        .expect("multi-term posting should save");
        assert_eq!(saved.summary.tx_count, 1);

        // Verify raw expression persisted in TOML on disk
        let journal = std::fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
        assert!(
            journal.contains(r#"amount = "22.3 + 22.4""#),
            "TOML must preserve raw expression text:\n{journal}"
        );

        // Verify reload + register_page return exact expression text and exact balance
        let summary = commands::reload(&state.manager).unwrap();
        assert!(summary.health.is_valid);
        let page = commands::register_page(
            &state.manager,
            &RegisterPageRequestDto {
                filter: RegisterFilter::default(),
                offset: 0,
                limit: 10,
                sort_direction: SortDirectionDto::Desc,
            },
        )
        .unwrap();
        let tx = page.rows[0].transaction.as_ref().unwrap();
        assert_eq!(tx.postings[1].amount.to_string(), "22.3 + 22.4");
        assert_eq!(tx.postings[1].amount.sum(), dec("44.7"));
    }

    #[test]
    fn issue_7_auto_balance_command_handles_expressions_exchange_empty_ccy_and_errors() {
        // 1. Multi-term expressions balance accurately via backend
        let res = commands::auto_balance(&AutoBalanceRequestDto {
            postings: vec![
                AutoBalancePostingInputDto {
                    amount: "22.3 + 22.4".into(),
                    currency: "AUD".into(),
                },
                AutoBalancePostingInputDto {
                    amount: "-10 + 2.5".into(),
                    currency: "AUD".into(),
                },
                AutoBalancePostingInputDto {
                    amount: "".into(),
                    currency: "".into(),
                },
            ],
            target_index: 2,
            kind: TransactionKind::Standard,
        });
        assert_eq!(
            res,
            AutoBalanceOutcomeDto::Filled {
                currency: "AUD".into(),
                amount: WireDecimal("-37.2".into()),
            }
        );
        // Verify JSON wire format matches frontend contract
        let v = serde_json::to_value(&res).unwrap();
        assert_eq!(v["kind"], "filled");
        assert_eq!(v["currency"], "AUD");
        assert_eq!(v["amount"], "-37.2");

        // 2. Multi-currency populated rows return switch-exchange
        let ex = commands::auto_balance(&AutoBalanceRequestDto {
            postings: vec![
                AutoBalancePostingInputDto {
                    amount: "-100.00".into(),
                    currency: "USD".into(),
                },
                AutoBalancePostingInputDto {
                    amount: "720.50".into(),
                    currency: "CNY".into(),
                },
            ],
            target_index: 1,
            kind: TransactionKind::Standard,
        });
        assert_eq!(ex, AutoBalanceOutcomeDto::SwitchExchange);
        assert_eq!(serde_json::to_value(&ex).unwrap()["kind"], "switch-exchange");

        // 3. Empty currencies on all rows preserves empty currency and calculates amount
        let empty_ccy = commands::auto_balance(&AutoBalanceRequestDto {
            postings: vec![
                AutoBalancePostingInputDto {
                    amount: "-12.50 - 7.50".into(),
                    currency: "".into(),
                },
                AutoBalancePostingInputDto {
                    amount: "".into(),
                    currency: "".into(),
                },
            ],
            target_index: 1,
            kind: TransactionKind::Standard,
        });
        assert_eq!(
            empty_ccy,
            AutoBalanceOutcomeDto::Filled {
                currency: "".into(),
                amount: WireDecimal("20.00".into()),
            }
        );

        // 4. Invalid expression returns structured error
        let err = commands::auto_balance(&AutoBalanceRequestDto {
            postings: vec![
                AutoBalancePostingInputDto {
                    amount: "22.3 * 2".into(),
                    currency: "USD".into(),
                },
                AutoBalancePostingInputDto {
                    amount: "".into(),
                    currency: "USD".into(),
                },
            ],
            target_index: 1,
            kind: TransactionKind::Standard,
        });
        assert!(matches!(err, AutoBalanceOutcomeDto::Error { .. }));
    }

    #[test]
    fn workspace_summary_exposes_owner_emojis_only_in_owner_mode() {
        let (dir, state) = sample_disk_state();
        let config_path = dir.path().join("workspace.toml");
        let config = "schema_version = 1\ndisplay_currency = \"CNY\"\ndisplay_precision = 2\nfx_stale_days = 7\n";
        let emojis = "[owner_emojis]\nBohan = \"🧑‍💻\"\nFamily = \"🏠\"\n";
        std::fs::write(&config_path, format!("{config}\n{emojis}")).unwrap();
        let disabled = commands::reload(&state.manager).unwrap();
        assert!(disabled.health.is_valid);
        assert!(!disabled.owner_mode);
        assert!(disabled.owner_emojis.is_empty());

        std::fs::write(&config_path, format!("{config}owner_mode = true\n\n{emojis}")).unwrap();
        let summary = commands::reload(&state.manager).unwrap();
        assert!(summary.health.is_valid);
        assert!(summary.owner_mode);
        assert_eq!(
            summary.owner_emojis.get("Bohan").map(String::as_str),
            Some("🧑‍💻")
        );
        assert_eq!(
            summary.owner_emojis.get("Family").map(String::as_str),
            Some("🏠")
        );

        let wire = serde_json::to_value(&summary).unwrap();
        assert_eq!(wire["ownerMode"], true);
        assert_eq!(wire["ownerEmojis"]["Bohan"], "🧑‍💻");
        assert_eq!(wire["ownerEmojis"]["Family"], "🏠");
    }

    #[test]
    fn sync_fx_batch_writes_prices_toml_leaves_missing_blank_and_supports_undo_redo() {
        let (dir, state) = sample_disk_state();

        // Seed a transaction using an unsupported custom currency XYZ alongside USD.
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 12, 7),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: Vec::new(),
                memo: "Custom currency XYZ".into(),
                postings: vec![
                    posting("Expenses:Food:Groceries", "10", "XYZ", None, &[]),
                    posting("Income:Salary", "-10", "XYZ", None, &[]),
                ],
            },
        )
        .unwrap();

        let targets = state
            .manager
            .with_ledger(|l| fx_sync::collect_workspace_fx_currencies(l, "CNY"))
            .unwrap();
        assert_eq!(targets, vec!["USD".to_string(), "XYZ".to_string()]);

        // Provider returns USD only (1 CNY = 0.138 USD); XYZ is absent and must stay blank.
        let mut api_rates = std::collections::HashMap::new();
        api_rates.insert("USD".to_string(), 0.138);
        let batch = fx_sync::build_quotes_from_base_rates(
            d(2026, 12, 7),
            "CNY",
            &targets,
            Some("open.er-api.com"),
            &api_rates,
        );

        let res = commands::apply_synced_fx_batch(&state.manager, d(2026, 12, 7), "CNY", batch)
            .unwrap();
        assert_eq!(res.synced_count, 1);
        assert_eq!(res.price_file, "prices/2026.toml");
        assert_eq!(res.missing_currencies, vec!["XYZ".to_string()]);
        assert_eq!(res.rates.len(), 2);
        assert_eq!(res.rates[0].currency, "USD");
        assert_eq!(res.rates[0].rate, Some(WireDecimal("7.246377".into())));
        assert_eq!(res.rates[1].currency, "XYZ");
        assert_eq!(res.rates[1].rate, None);

        // Verify prices/2026.toml on disk contains the new USD/CNY rate, preserves earlier source,
        // and does NOT write anything for XYZ.
        let prices_toml = std::fs::read_to_string(dir.path().join("prices/2026.toml")).unwrap();
        assert!(prices_toml.contains("date = 2026-12-07"));
        assert!(prices_toml.contains(r#"base = "USD""#));
        assert!(prices_toml.contains(r#"rate = "7.246377""#));
        assert!(prices_toml.contains(r#"source = "open.er-api.com""#));
        assert!(prices_toml.contains(r#"source = "manual""#));
        assert!(!prices_toml.contains("XYZ"));

        // Overview surfaces USD quote and leaves XYZ blank (rate: None).
        let ov = commands::overview(&state.manager, Some("2026-12-07".into()), None).unwrap();
        assert_eq!(ov.fx_quotes.len(), 2);
        assert_eq!(ov.fx_quotes[0].currency, "USD");
        assert_eq!(ov.fx_quotes[0].rate, Some(WireDecimal("7.246377".into())));
        assert_eq!(ov.fx_quotes[0].quote_date.as_deref(), Some("2026-12-07"));
        assert!(!ov.fx_quotes[0].is_stale);
        assert_eq!(ov.fx_quotes[1].currency, "XYZ");
        assert_eq!(ov.fx_quotes[1].rate, None);
        assert_eq!(ov.fx_quotes[1].quote_date, None);

        // Undo removes 2026-12-07 quote cleanly; Redo restores it.
        let undone = commands::undo(&state.manager).unwrap();
        assert!(undone.applied);
        let ov_undone =
            commands::overview(&state.manager, Some("2026-12-07".into()), None).unwrap();
        assert_eq!(
            ov_undone.fx_quotes[0].quote_date.as_deref(),
            Some("2026-05-10")
        );

        let redone = commands::redo(&state.manager).unwrap();
        assert!(redone.applied);
        let ov_redone =
            commands::overview(&state.manager, Some("2026-12-07".into()), None).unwrap();
        assert_eq!(
            ov_redone.fx_quotes[0].quote_date.as_deref(),
            Some("2026-12-07")
        );
    }

    #[test]
    fn global_filter_drives_overview_dashboard_and_account_tree() {
        let (_dir, state) = sample_disk_state();
        state
            .manager
            .upsert_project(ledger_core::RawProject {
                name: "Trip".into(),
                status: ledger_core::ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            })
            .unwrap();

        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "April salary".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "10000.00", "CNY", Some("Employer"), &[]),
                    posting("Income:Salary", "-10000.00", "CNY", Some("Employer"), &[]),
                ],
            },
        )
        .unwrap();

        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Pending,
                seq: None,
                project: Some("Trip".into()),
                tags: vec!["travel".into()],
                memo: "Trip groceries".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-100.00", "USD", Some("Market"), &[]),
                    posting("Expenses:Food:Groceries", "100.00", "USD", Some("Market"), &[]),
                ],
            },
        )
        .unwrap();

        commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 12),
                account: "Assets:Bank:CNY".into(),
                amount: dec("9999.00"),
                currency: "CNY".into(),
            },
        )
        .unwrap();

        // Unfiltered overview as of 2026-05-15 returns 6-month series, breakdowns, pending count & failed assertion
        let unfiltered =
            commands::overview_filtered(&state.manager, Some("2026-05-15".into()), None, None)
                .unwrap();
        assert!(!unfiltered.is_filtered);
        assert_eq!(unfiltered.monthly_series.len(), 6);
        assert_eq!(unfiltered.monthly_series.last().unwrap().month, "2026-05");
        assert_eq!(
            unfiltered.monthly_series.last().unwrap().expenses,
            unfiltered.monthly_expenses,
        );
        assert_eq!(unfiltered.top_expenses.len(), 1);
        assert_eq!(unfiltered.top_expenses[0].account, "Expenses:Food:Groceries");
        assert_eq!(unfiltered.top_expenses[0].label, "Food:Groceries");
        assert_eq!(unfiltered.asset_allocation.len(), 1);
        assert_eq!(unfiltered.asset_allocation[0].account, "Assets:Bank:CNY");
        assert_eq!(unfiltered.pending_tx_count, 1);
        assert_eq!(unfiltered.failed_assertions.len(), 1);

        // Project slice filter restricts overview, breakdowns, and prunes account tree
        let trip_filter = RegisterFilter {
            project: Some("Trip".into()),
            ..Default::default()
        };
        let filtered_ov = commands::overview_filtered(
            &state.manager,
            Some("2026-05-15".into()),
            None,
            Some(&trip_filter),
        )
        .unwrap();
        assert!(filtered_ov.is_filtered);
        assert_eq!(filtered_ov.matched_tx_count, 1);
        assert_eq!(filtered_ov.monthly_expenses.amount.as_ref().unwrap().0, "720.00");
        assert_eq!(
            filtered_ov.monthly_series.last().unwrap().expenses,
            filtered_ov.monthly_expenses,
        );
        assert_eq!(filtered_ov.monthly_income.native_breakdown.len(), 0);
        assert_eq!(filtered_ov.asset_allocation.len(), 0);
        assert_eq!(filtered_ov.pending_tx_count, 1);
        assert_eq!(filtered_ov.failed_assertions.len(), 0);

        let filtered_tree = commands::account_tree_filtered(
            &state.manager,
            Some("2026-05-15".into()),
            Some(&trip_filter),
        )
        .unwrap();
        let assets_root = filtered_tree.iter().find(|n| n.name == "Assets").unwrap();
        assert!(assets_root.children.is_empty(), "untouched Assets pruned under project filter");
        let expenses_root = filtered_tree.iter().find(|n| n.name == "Expenses").unwrap();
        assert_eq!(expenses_root.display_rollup_balances.len(), 1);
        assert_eq!(expenses_root.display_rollup_balances[0].amount.0, "100.00");

        // Pure date-range filter accumulates ALL roots (including Assets) strictly within date_from..=date_to
        let may_only = RegisterFilter {
            date_from: Some(d(2026, 5, 1)),
            date_to: Some(d(2026, 5, 31)),
            ..Default::default()
        };
        let may_tree =
            commands::account_tree_filtered(&state.manager, None, Some(&may_only)).unwrap();
        let may_assets = may_tree.iter().find(|n| n.name == "Assets").unwrap();
        assert!(
            may_assets.display_rollup_balances.is_empty(),
            "April salary deposit must not appear in May-only Assets accumulation"
        );
        let may_liabilities = may_tree.iter().find(|n| n.name == "Liabilities").unwrap();
        assert_eq!(may_liabilities.display_rollup_balances[0].amount.0, "100.00");
        let may_income = may_tree.iter().find(|n| n.name == "Income").unwrap();
        assert!(
            may_income.display_rollup_balances.is_empty(),
            "April salary must not appear in May flow balance"
        );

        // Unbounded date_to (None) accumulates all postings including future dates, whereas explicit date_to caps at that date
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Future June bonus".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "500.00", "CNY", None, &[]),
                    posting("Income:Salary", "-500.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        let up_to_may = RegisterFilter {
            date_to: Some(d(2026, 5, 31)),
            ..Default::default()
        };
        let tree_to_may =
            commands::account_tree_filtered(&state.manager, Some("2026-05-31".into()), Some(&up_to_may))
                .unwrap();
        assert_eq!(
            tree_to_may.iter().find(|n| n.name == "Assets").unwrap().display_rollup_balances[0].amount.0,
            "10000.00"
        );
        let unbounded = RegisterFilter::default();
        let tree_unbounded =
            commands::account_tree_filtered(&state.manager, Some("2026-05-31".into()), Some(&unbounded))
                .unwrap();
        assert_eq!(
            tree_unbounded.iter().find(|n| n.name == "Assets").unwrap().display_rollup_balances[0].amount.0,
            "10500.00"
        );

        // A later posting in the same month remains in the open-ended slice, with a date cutoff
        // for the chart point.
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: Some("Trip".into()),
                tags: vec![],
                memo: "Later trip expense".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-50", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "50", "USD", None, &[]),
                ],
            },
        )
        .unwrap();
        let open_overview = commands::overview_filtered(
            &state.manager,
            Some("2026-05-15".into()),
            None,
            Some(&trip_filter),
        )
        .unwrap();
        assert_eq!(open_overview.matched_tx_count, 2);
        assert_eq!(open_overview.monthly_expenses.amount.unwrap().0, "1080.00");
        assert_eq!(open_overview.monthly_series, filtered_ov.monthly_series);
    }

    #[test]
    fn overview_supports_earliest_as_of_date() {
        let (_dir, state) = sample_disk_state();
        let earliest = NaiveDate::MIN;
        let overview =
            commands::overview(&state.manager, Some(earliest.to_string()), None).unwrap();
        assert_eq!(overview.as_of_date, earliest.to_string());
        assert_eq!(overview.monthly_series.len(), 1);
        assert_eq!(overview.monthly_series[0].month, overview.month);
    }

    #[test]
    fn register_archive_index_groups_by_year_and_month_with_counts_and_sort_order() {
        let (_dir, state) = sample_disk_state();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2025, 11, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Pending,
                seq: None,
                project: Some("Legacy".into()),
                tags: vec![],
                memo: "Prior year pending".into(),
                postings: vec![
                    posting("Assets:Bank:CMB", "-120", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "120", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "April groceries".into(),
                postings: vec![
                    posting("Assets:Bank:CMB", "-80", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "80", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "May groceries".into(),
                postings: vec![
                    posting("Assets:Bank:CMB", "-95", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "95", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::add_balance_assertion(
            &state.manager,
            RawBalanceAssertion {
                id: EntityId::UNASSIGNED,
                date: d(2025, 11, 25),
                account: "Assets:Bank:CMB".into(),
                amount: dec("999999"),
                currency: "CNY".into(),
            },
        )
        .unwrap();

        let desc_idx = commands::register_archive_index(
            &state.manager,
            &crate::dto::RegisterArchiveIndexRequestDto {
                filter: RegisterFilter::default(),
                sort_direction: crate::dto::SortDirectionDto::Desc,
            },
        )
        .unwrap();
        assert_eq!(desc_idx.years, vec![2026, 2025]);
        assert_eq!(desc_idx.total_count, 4);
        assert_eq!(
            desc_idx
                .months
                .iter()
                .map(|m| m.year_month.as_str())
                .collect::<Vec<_>>(),
            vec!["2026-05", "2026-04", "2025-11"]
        );
        let nov_2025 = desc_idx
            .months
            .iter()
            .find(|b| b.year_month == "2025-11")
            .unwrap();
        assert_eq!(nov_2025.tx_count, 1);
        assert_eq!(nov_2025.balance_count, 1);
        assert_eq!(nov_2025.day_count, 2);
        assert_eq!(nov_2025.pending_count, 1);
        assert_eq!(nov_2025.failed_assertion_count, 1);

        let asc_idx = commands::register_archive_index(
            &state.manager,
            &crate::dto::RegisterArchiveIndexRequestDto {
                filter: RegisterFilter {
                    project: Some("Legacy".into()),
                    ..Default::default()
                },
                sort_direction: crate::dto::SortDirectionDto::Asc,
            },
        )
        .unwrap();
        assert_eq!(asc_idx.years, vec![2025]);
        assert_eq!(asc_idx.total_count, 1);
        assert_eq!(asc_idx.months.len(), 1);
        assert_eq!(asc_idx.months[0].balance_count, 0);
        assert_eq!(asc_idx.months[0].tx_count, 1);
    }

    fn assert_no_underscore_keys(value: &serde_json::Value, path: &str) {
        match value {
            serde_json::Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    assert_no_underscore_keys(item, &format!("{path}[{idx}]"));
                }
            }
            serde_json::Value::Object(map) => {
                for (k, v) in map {
                    assert!(!k.contains('_'), "snake_case key '{k}' found at {path}.{k}");
                    assert_no_underscore_keys(v, &format!("{path}.{k}"));
                }
            }
            _ => {}
        }
    }

    fn verify_sankey_dag_conservation(dto: &crate::dto::CashflowAnalyticsDto) {
        use std::collections::{HashMap, HashSet};

        let node_ids: HashSet<&str> = dto.sankey_nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(
            node_ids.len(),
            dto.sankey_nodes.len(),
            "Sankey node IDs must be unique"
        );

        let mut incoming: HashMap<&str, ExactDecimal> = HashMap::new();
        let mut outgoing: HashMap<&str, ExactDecimal> = HashMap::new();
        let mut adj: HashMap<&str, Vec<&str>> = HashMap::new();

        for link in &dto.sankey_links {
            assert!(
                node_ids.contains(link.source.as_str()),
                "missing source node {}",
                link.source
            );
            assert!(
                node_ids.contains(link.target.as_str()),
                "missing target node {}",
                link.target
            );
            assert_ne!(link.source, link.target, "self-loop forbidden");
            let val = link.value.to_exact().expect("valid link decimal");
            assert!(val.is_positive(), "Sankey link value must be > 0");
            *outgoing
                .entry(link.source.as_str())
                .or_insert(ExactDecimal::ZERO) = outgoing
                .get(link.source.as_str())
                .copied()
                .unwrap_or(ExactDecimal::ZERO)
                .checked_add(val)
                .unwrap();
            *incoming
                .entry(link.target.as_str())
                .or_insert(ExactDecimal::ZERO) = incoming
                .get(link.target.as_str())
                .copied()
                .unwrap_or(ExactDecimal::ZERO)
                .checked_add(val)
                .unwrap();
            adj.entry(link.source.as_str())
                .or_default()
                .push(link.target.as_str());
        }

        // Acyclicity via DFS coloring (0 = unvisited, 1 = visiting, 2 = visited)
        fn dfs<'a>(
            u: &'a str,
            adj: &HashMap<&'a str, Vec<&'a str>>,
            state: &mut HashMap<&'a str, u8>,
        ) {
            state.insert(u, 1);
            if let Some(neighbors) = adj.get(u) {
                for &v in neighbors {
                    let st = state.get(v).copied().unwrap_or(0);
                    assert_ne!(st, 1, "cycle detected in Sankey graph at {v}");
                    if st == 0 {
                        dfs(v, adj, state);
                    }
                }
            }
            state.insert(u, 2);
        }

        let mut visit_state = HashMap::new();
        for &id in &node_ids {
            if visit_state.get(id).copied().unwrap_or(0) == 0 {
                dfs(id, &adj, &mut visit_state);
            }
            let in_sum = incoming.get(id).copied().unwrap_or(ExactDecimal::ZERO);
            let out_sum = outgoing.get(id).copied().unwrap_or(ExactDecimal::ZERO);
            // Every internal node (both incoming > 0 and outgoing > 0, including hub) must conserve flow!
            if in_sum.is_positive() && out_sum.is_positive() {
                assert_eq!(
                    in_sum, out_sum,
                    "flow conservation violated at node {id}: in={in_sum}, out={out_sum}"
                );
            }
        }
    }

    #[test]
    fn cashflow_analytics_balances_sankey_surplus_and_deficit() {
        let (_dir, state) = sample_disk_state();
        let open_date = d(2025, 1, 1);
        for name in [
            "Expenses:Food:Dining:Cafe",
            "Expenses:Housing:Rent",
            "Income:Consulting",
        ] {
            state
                .manager
                .upsert_account(RawAccount {
                    name: name.into(),
                    root_type: AccountType::from_account_name(name).unwrap(),
                    open_date,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                })
                .unwrap();
        }

        // April 2026: Surplus (Income 10,000 CNY, Expenses 3,200 CNY + 50 USD @ 7.20 = 360 CNY -> Net +6,440 CNY)
        state
            .manager
            .upsert_price(RawFxRate {
                date: d(2026, 4, 1),
                base: "USD".into(),
                quote: "CNY".into(),
                rate: dec("7.20"),
                source: None,
            })
            .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "April salary".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "10000.00", "CNY", None, &[]),
                    posting("Income:Salary", "-10000.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Rent and food".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-3200.00", "CNY", None, &[]),
                    posting("Expenses:Housing:Rent", "3000.00", "CNY", None, &[]),
                    posting("Expenses:Food:Dining:Cafe", "200.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 4, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "USD groceries".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-50.00", "USD", None, &[]),
                    posting("Expenses:Food:Groceries", "50.00", "USD", None, &[]),
                ],
            },
        )
        .unwrap();

        for depth in [1_u8, 2, 3] {
            let surplus = commands::cashflow_analytics_with_cache(
                &state.manager,
                Some("2026-04-30".into()),
                None,
                Some(1),
                Some(depth),
                Some(&state.analytics_cache),
            )
            .unwrap();
            assert_no_underscore_keys(&serde_json::to_value(&surplus).unwrap(), "$");
            verify_sankey_dag_conservation(&surplus);
            assert!(
                surplus.sankey_nodes.iter().any(|n| n.id == "savings:net"),
                "surplus period must include Net Savings node"
            );
            assert!(
                !surplus
                    .sankey_nodes
                    .iter()
                    .any(|n| n.id == "income:drawdown"),
                "surplus period must not include Savings Drawdown"
            );
            if depth == 3 {
                assert!(surplus
                    .sankey_nodes
                    .iter()
                    .any(|n| n.account_prefix.as_deref() == Some("Expenses:Food:Dining:Cafe")));
            }
        }

        // May includes a refund in a separate expense category.
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 12),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "May consulting & big expense".into(),
                postings: vec![
                    posting("Expenses:Food:Groceries", "-125.00", "CNY", None, &[]),
                    posting("Assets:Bank:CNY", "-1375.00", "CNY", None, &[]),
                    posting("Income:Consulting", "-500.00", "CNY", None, &[]),
                    posting("Expenses:Housing:Rent", "2000.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        let deficit = commands::cashflow_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            Some(&RegisterFilter {
                date_from: Some(d(2026, 5, 1)),
                date_to: Some(d(2026, 5, 31)),
                ..Default::default()
            }),
            Some(1),
            Some(2),
            Some(&state.analytics_cache),
        )
        .unwrap();
        verify_sankey_dag_conservation(&deficit);
        let drawdown = deficit
            .sankey_nodes
            .iter()
            .find(|n| n.id == "income:drawdown")
            .expect("deficit period must include Savings Drawdown node");
        assert_eq!(drawdown.total.amount.as_ref().unwrap().0, "1375.00");
        assert!(!deficit.sankey_nodes.iter().any(|n| n.id == "savings:net"));
    }

    #[test]
    fn hierarchy_breakdown_handles_direct_plus_child_postings_and_unvalued_fx() {
        let (_dir, state) = sample_disk_state();
        let open_date = d(2025, 1, 1);
        for name in ["Expenses:Food", "Assets:Foreign:GBP"] {
            state
                .manager
                .upsert_account(RawAccount {
                    name: name.into(),
                    root_type: AccountType::from_account_name(name).unwrap(),
                    open_date,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                })
                .unwrap();
        }

        // Direct posting on parent `Expenses:Food` (100 CNY) + child `Expenses:Food:Groceries` (300 CNY)
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Parent + child food".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-400.00", "CNY", None, &[]),
                    posting("Expenses:Food", "100.00", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "300.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        let exp_bd = commands::hierarchy_breakdown_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            AccountType::Expenses,
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&exp_bd).unwrap(), "$");
        assert_eq!(exp_bd.root.total.amount.as_ref().unwrap().0, "400.00");
        let food = exp_bd
            .root
            .children
            .iter()
            .find(|c| c.account == "Expenses:Food")
            .expect("Expenses:Food branch");
        assert!(!food.is_leaf);
        assert_eq!(food.total.amount.as_ref().unwrap().0, "400.00");
        let direct_child = food
            .children
            .iter()
            .find(|c| c.segment == "(Direct)")
            .expect("synthetic (Direct) child must exist");
        assert!(direct_child.is_leaf);
        assert_eq!(direct_child.account, "Expenses:Food");
        assert_eq!(direct_child.label, "(Direct)");
        assert_eq!(direct_child.total.amount.as_ref().unwrap().0, "100.00");
        assert_eq!(direct_child.share_pct, Some(25.0));

        // Add unpriced GBP asset + priced CNY asset -> Assets root is Partial, GBP leaf is Unvalued (amount == None, NOT "0")
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "GBP opening".into(),
                postings: vec![
                    posting("Assets:Foreign:GBP", "250.00", "GBP", None, &[]),
                    posting("Income:Salary", "-250.00", "GBP", None, &[]),
                ],
            },
        )
        .unwrap();
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "CNY deposit".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "1000.00", "CNY", None, &[]),
                    posting("Income:Salary", "-1000.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        let assets_bd = commands::hierarchy_breakdown_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            AccountType::Assets,
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_eq!(assets_bd.root.total.status, ValuationStatusDto::Partial);
        assert_eq!(assets_bd.root.total.missing_currencies, vec!["GBP"]);
        let foreign = assets_bd
            .root
            .children
            .iter()
            .find(|c| c.account == "Assets:Foreign")
            .expect("unvalued GBP subtree must not be dropped");
        assert_eq!(foreign.total.status, ValuationStatusDto::Unvalued);
        assert!(
            foreign.total.amount.is_none(),
            "Unvalued amount must NEVER be coerced to 0"
        );
        assert!(foreign.share_pct.is_none());
        let gbp_exp = assets_bd
            .currency_exposure
            .iter()
            .find(|e| e.currency == "GBP")
            .expect("GBP currency exposure item");
        assert_eq!(gbp_exp.valued_total.status, ValuationStatusDto::Unvalued);
        assert!(gbp_exp.valued_total.amount.is_none());
    }

    #[test]
    fn net_worth_analytics_respects_owner_mode_and_grouping() {
        let (dir, state) = sample_disk_state();
        let open_date = d(2025, 1, 1);
        for name in [
            "Assets:Bohan:Checking",
            "Expenses:Bohan:Coffee",
            "Assets:Shared:Savings",
        ] {
            state
                .manager
                .upsert_account(RawAccount {
                    name: name.into(),
                    root_type: AccountType::from_account_name(name).unwrap(),
                    open_date,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                })
                .unwrap();
        }

        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 14),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Owner assets".into(),
                postings: vec![
                    posting("Assets:Bohan:Checking", "5000.00", "CNY", None, &[]),
                    posting("Assets:Bank:USD", "100.00", "USD", None, &[]),
                    posting("Liabilities:Card:Chase", "-100.00", "USD", None, &[]),
                    posting("Income:Salary", "-5000.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        // 1. owner_mode == false -> Owner falls back to Category and ownerModeEnabled == false
        let fallback = commands::net_worth_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(6),
            crate::dto::NetWorthGroupByDto::Owner,
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&fallback).unwrap(), "$");
        assert!(!fallback.owner_mode_enabled);
        assert_eq!(fallback.group_by, crate::dto::NetWorthGroupByDto::Category);
        assert!(fallback.asset_series_keys.iter().any(|k| k.key == "Bank"));

        // 2. Currency grouping
        let by_ccy = commands::net_worth_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(6),
            crate::dto::NetWorthGroupByDto::Currency,
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_eq!(by_ccy.group_by, crate::dto::NetWorthGroupByDto::Currency);
        assert!(by_ccy.asset_series_keys.iter().any(|k| k.key == "CNY"));
        assert!(by_ccy.asset_series_keys.iter().any(|k| k.key == "USD"));
        assert!(by_ccy.liability_series_keys.iter().any(|k| k.key == "USD"));

        let mut legs = vec![posting("Income:Salary", "-24006", "CNY", None, &[])];
        for (name, value) in [
            ("Other", "24000"),
            ("One", "1"),
            ("Two", "2"),
            ("Three", "3"),
        ] {
            legs.push(posting(
                &format!("Assets:{name}:Checking"),
                value,
                "CNY",
                None,
                &[],
            ));
        }
        legs.push(posting(
            "Assets:Overdraft:Checking",
            "-10000",
            "CNY",
            None,
            &[],
        ));
        legs.push(posting("Assets:Wallet:Checking", "10000", "CNY", None, &[]));
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Named Other and an overdrawn account".into(),
                postings: legs,
            },
        )
        .unwrap();
        let grouped = commands::net_worth_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(6),
            crate::dto::NetWorthGroupByDto::Category,
            Some(&state.analytics_cache),
        )
        .unwrap();
        let keys: std::collections::HashSet<_> = grouped
            .asset_series_keys
            .iter()
            .map(|s| s.key.as_str())
            .collect();
        assert_eq!(keys.len(), 6);
        assert!(keys.contains("Other") && keys.contains("Overdraft"));
        let point = grouped.points.last().unwrap();
        let sum = point
            .asset_slices
            .iter()
            .fold(ExactDecimal::ZERO, |sum, slice| {
                sum.checked_add(slice.total.amount.as_ref().unwrap().to_exact().unwrap())
                    .unwrap()
            });
        assert_eq!(
            sum,
            point
                .assets_total
                .amount
                .as_ref()
                .unwrap()
                .to_exact()
                .unwrap()
        );

        // 3. Enable owner_mode in workspace.toml -> Owner grouping active (`Bohan` + `Shared`)
        let config_path = dir.path().join("workspace.toml");
        std::fs::write(
            &config_path,
            "schema_version = 1\ndisplay_currency = \"CNY\"\ndisplay_precision = 2\nfx_stale_days = 7\nowner_mode = true\n\n[owner_emojis]\nBohan = \"🧑‍💻\"\n",
        )
        .unwrap();
        commands::reload(&state.manager).unwrap();

        let by_owner = commands::net_worth_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(6),
            crate::dto::NetWorthGroupByDto::Owner,
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert!(by_owner.owner_mode_enabled);
        assert_eq!(by_owner.group_by, crate::dto::NetWorthGroupByDto::Owner);
        assert!(by_owner.asset_series_keys.iter().any(|k| k.key == "Bohan"));
        assert!(by_owner.asset_series_keys.iter().any(|k| k.key == "Shared"));
    }

    #[test]
    fn activity_analytics_calendar_project_refund_and_upcoming_commitments() {
        let (_dir, state) = sample_disk_state();
        state
            .manager
            .upsert_project(ledger_core::RawProject {
                name: "Kitchen Remodel".into(),
                status: ledger_core::ProjectStatus::Active,
                start_date: Some(d(2026, 5, 1)),
                end_date: None,
                description: None,
            })
            .unwrap();

        let mut p_buy = posting(
            "Expenses:Food:Groceries",
            "1000.00",
            "CNY",
            Some("IKEA"),
            &["home"],
        );
        p_buy.links = vec!["rf-order1".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: Some("Kitchen Remodel".into()),
                tags: vec![],
                memo: "Initial purchase".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-1000.00", "CNY", Some("IKEA"), &[]),
                    p_buy,
                ],
            },
        )
        .unwrap();

        let mut p_refund = posting(
            "Expenses:Food:Groceries",
            "-250.00",
            "CNY",
            Some("IKEA"),
            &["home"],
        );
        p_refund.links = vec!["rf-order1".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 12),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: Some("Kitchen Remodel".into()),
                tags: vec![],
                memo: "Partial refund".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "250.00", "CNY", Some("IKEA"), &[]),
                    p_refund,
                ],
            },
        )
        .unwrap();

        // Future transactions beyond asOfDate (2026-05-31): inst-, rep-, and other in 2026-06 & 2026-07
        let mut p_inst = posting(
            "Expenses:Food:Groceries",
            "300.00",
            "CNY",
            Some("Apple"),
            &[],
        );
        p_inst.links = vec!["inst-mac".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Installment 2/3".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-300.00", "CNY", None, &[]),
                    p_inst,
                ],
            },
        )
        .unwrap();

        let mut p_rep = posting("Expenses:Food:Groceries", "120.00", "CNY", Some("Gym"), &[]);
        p_rep.links = vec!["rep-gym".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Monthly gym".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-120.00", "CNY", None, &[]),
                    p_rep,
                ],
            },
        )
        .unwrap();

        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 7, 5),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Pending,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Scheduled flight".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-800.00", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "800.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        let act = commands::activity_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(2026),
            crate::dto::ActivityDimensionDto::Project,
            Some("Kitchen Remodel".into()),
            Some(6),
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&act).unwrap(), "$");
        assert_eq!(act.daily_calendar.len(), 2);
        assert_eq!(act.daily_calendar[0].date, "2026-05-10");
        assert_eq!(
            act.daily_calendar[0].expenses.amount.as_ref().unwrap().0,
            "1000.00"
        );
        assert_eq!(act.daily_calendar[1].date, "2026-05-12");
        assert_eq!(
            act.daily_calendar[1].expenses.amount.as_ref().unwrap().0,
            "-250.00"
        );

        let sliced = commands::activity_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            Some(&RegisterFilter {
                payee: Some("Gym".into()),
                date_to: Some(d(2026, 5, 31)),
                ..Default::default()
            }),
            None,
            crate::dto::ActivityDimensionDto::Payee,
            None,
            Some(6),
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_eq!(sliced.upcoming_commitments.len(), 1);
        assert_eq!(sliced.upcoming_commitments[0].tx_count, 1);
        assert_eq!(
            sliced.upcoming_commitments[0]
                .recurring
                .amount
                .as_ref()
                .unwrap()
                .0,
            "120.00"
        );

        let proj = act
            .dimension_items
            .iter()
            .find(|i| i.key == "Kitchen Remodel")
            .expect("Kitchen Remodel breakdown item");
        assert_eq!(proj.gross_expenses.amount.as_ref().unwrap().0, "1000.00");
        assert_eq!(proj.net_expenses.amount.as_ref().unwrap().0, "750.00");

        let detail = act.project_detail.as_ref().expect("project detail series");
        assert_eq!(detail.gross_expenses.amount.as_ref().unwrap().0, "1000.00");
        assert_eq!(detail.net_expenses.amount.as_ref().unwrap().0, "750.00");
        assert_eq!(detail.cumulative_series.len(), 2);
        assert_eq!(
            detail.cumulative_series[1]
                .cumulative_expenses
                .amount
                .as_ref()
                .unwrap()
                .0,
            "750.00"
        );

        assert_eq!(act.upcoming_commitments.len(), 2);
        let jun = &act.upcoming_commitments[0];
        assert_eq!(jun.month, "2026-06");
        assert_eq!(jun.installment.amount.as_ref().unwrap().0, "300.00");
        assert_eq!(jun.recurring.amount.as_ref().unwrap().0, "120.00");
        assert_eq!(jun.other.amount.as_ref().unwrap().0, "0.00");
        assert_eq!(jun.total.amount.as_ref().unwrap().0, "420.00");
        assert_eq!(jun.tx_count, 2);

        let jul = &act.upcoming_commitments[1];
        assert_eq!(jul.month, "2026-07");
        assert_eq!(jul.other.amount.as_ref().unwrap().0, "800.00");
        assert_eq!(jul.total.amount.as_ref().unwrap().0, "800.00");
    }

    #[test]
    fn fx_history_handles_direct_and_inverse_quotes_without_lookahead() {
        let (_dir, state) = sample_disk_state();
        // Direct USD->CNY already has 2026-05-10 @ 7.20 in sample_disk_state.
        // Add inverse CNY->EUR (0.125 -> 1 EUR = 8.000000 CNY) on 2026-04-01 and direct EUR->CNY on 2026-05-01 (7.80),
        // plus a future EUR->CNY quote on 2026-06-15 (8.50) that MUST NOT leak as of 2026-05-20!
        for price in [
            RawFxRate {
                date: d(2026, 4, 1),
                base: "CNY".into(),
                quote: "EUR".into(),
                rate: dec("0.125"),
                source: None,
            },
            RawFxRate {
                date: d(2026, 5, 1),
                base: "EUR".into(),
                quote: "CNY".into(),
                rate: dec("7.80"),
                source: None,
            },
            RawFxRate {
                date: d(2026, 6, 15),
                base: "EUR".into(),
                quote: "CNY".into(),
                rate: dec("8.50"),
                source: None,
            },
        ] {
            state.manager.upsert_price(price).unwrap();
        }

        let hist = commands::fx_history_with_cache(
            &state.manager,
            "EUR".into(),
            Some("2026-05-20".into()),
            Some(12),
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&hist).unwrap(), "$");
        assert_eq!(hist.base_currency, "EUR");
        assert_eq!(hist.display_currency, "CNY");
        assert_eq!(hist.points.len(), 2);
        assert_eq!(hist.points[0].date, "2026-04-01");
        assert_eq!(hist.points[0].rate.0, "8.000000");
        assert!(!hist.points[0].is_stale);
        assert_eq!(hist.points[1].date, "2026-05-01");
        assert_eq!(hist.points[1].rate.0, "7.80");
        assert!(hist.points[1].is_stale, "19 days > 7 stale_after_days");
        assert_eq!(hist.latest_rate.as_ref().unwrap().0, "7.80");
        assert_eq!(hist.min_rate.as_ref().unwrap().0, "7.80");
        assert_eq!(hist.max_rate.as_ref().unwrap().0, "8.000000");
        assert_eq!(hist.change_pct, Some(-2.5));

        // Verify overview range_months parameter preserves default (6) and honors custom (12)
        let ov_default = commands::overview_with_cache(
            &state.manager,
            Some("2026-05-20".into()),
            None,
            None,
            None,
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(ov_default.monthly_series.len(), 6);

        let ov_12 = commands::overview_with_cache(
            &state.manager,
            Some("2026-05-20".into()),
            None,
            None,
            Some(12),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(ov_12.monthly_series.len(), 12);
    }

    #[test]
    fn overview_upcoming_expenses_orders_classifies_and_honors_slice_filters() {
        let (_dir, state) = sample_disk_state();

        // Installment (6 days ahead)
        let mut p_inst = posting(
            "Expenses:Food:Groceries",
            "300.00",
            "CNY",
            Some("Apple"),
            &[],
        );
        p_inst.links = vec!["inst-laptop".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 6),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Laptop installment #2".into(),
                postings: vec![
                    p_inst,
                    posting("Assets:Bank:CNY", "-300.00", "CNY", Some("Apple"), &[]),
                ],
            },
        )
        .unwrap();

        // Recurring (3 days ahead -> should sort BEFORE installment)
        let mut p_rep = posting(
            "Expenses:Food:Groceries",
            "120.00",
            "CNY",
            Some("Gym"),
            &[],
        );
        p_rep.links = vec!["rep-gym".into()];
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 3),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "".into(),
                postings: vec![
                    p_rep,
                    posting("Assets:Bank:CNY", "-120.00", "CNY", Some("Gym"), &[]),
                ],
            },
        )
        .unwrap();

        // Future refund (negative expense -> MUST be excluded from upcoming expenses)
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 4),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Store refund".into(),
                postings: vec![
                    posting(
                        "Expenses:Food:Groceries",
                        "-50.00",
                        "CNY",
                        Some("Apple"),
                        &[],
                    ),
                    posting("Assets:Bank:CNY", "50.00", "CNY", Some("Apple"), &[]),
                ],
            },
        )
        .unwrap();

        // Mixed-sign multi-currency future tx: +1 CNY positive expense + -10 USD refund leg.
        // Only the positive +1 CNY obligation must be accumulated (never net negative).
        commands::save_transaction(
            &state.manager,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 6, 5),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "Mixed-sign adjustment".into(),
                postings: vec![
                    posting(
                        "Expenses:Food:Groceries",
                        "1.00",
                        "CNY",
                        Some("Adjuster"),
                        &[],
                    ),
                    posting(
                        "Assets:Bank:CNY",
                        "-1.00",
                        "CNY",
                        Some("Adjuster"),
                        &[],
                    ),
                    posting(
                        "Expenses:Food:Groceries",
                        "-10.00",
                        "USD",
                        Some("Adjuster"),
                        &[],
                    ),
                    posting(
                        "Assets:Bank:USD",
                        "10.00",
                        "USD",
                        Some("Adjuster"),
                        &[],
                    ),
                ],
            },
        )
        .unwrap();

        let ov = commands::overview_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            None,
            None,
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&ov).unwrap(), "$");
        assert_eq!(ov.upcoming_expenses_count, 3);
        assert_eq!(ov.upcoming_expenses.len(), 3);
        assert_eq!(
            ov.upcoming_expenses_total.amount.as_ref().unwrap().0,
            "421.00"
        );
        assert_eq!(ov.upcoming_expenses[0].date, "2026-06-03");
        assert_eq!(ov.upcoming_expenses[0].label, "Gym");
        assert_eq!(
            ov.upcoming_expenses[0].kind,
            crate::dto::UpcomingExpenseKindDto::Recurring
        );
        assert_eq!(ov.upcoming_expenses[1].date, "2026-06-05");
        assert_eq!(ov.upcoming_expenses[1].label, "Mixed-sign adjustment");
        assert_eq!(
            ov.upcoming_expenses[1].total.amount.as_ref().unwrap().0,
            "1.00"
        );
        assert_eq!(ov.upcoming_expenses[2].date, "2026-06-06");
        assert_eq!(ov.upcoming_expenses[2].label, "Laptop installment #2");
        assert_eq!(
            ov.upcoming_expenses[2].kind,
            crate::dto::UpcomingExpenseKindDto::Installment
        );

        // Activity Runway shares the exact same positive-leg future traversal
        let act = commands::activity_analytics_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            None,
            crate::dto::ActivityDimensionDto::Payee,
            None,
            Some(6),
            Some(&state.analytics_cache),
        )
        .unwrap();
        assert_eq!(act.upcoming_commitments.len(), 1);
        assert_eq!(act.upcoming_commitments[0].tx_count, 3);
        assert_eq!(
            act.upcoming_commitments[0].total.amount.as_ref().unwrap().0,
            "421.00"
        );

        let sliced = commands::overview_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            Some(&RegisterFilter {
                payee: Some("Gym".into()),
                date_to: Some(d(2026, 5, 31)),
                ..Default::default()
            }),
            None,
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(sliced.upcoming_expenses_count, 1);
        assert_eq!(sliced.upcoming_expenses[0].label, "Gym");
        assert_eq!(
            sliced.upcoming_expenses_total.amount.as_ref().unwrap().0,
            "120.00"
        );

        // Bounded top-12 retention with same-day seq ordering across 14 total future expenses
        for i in 1..=11u32 {
            let day = 7 + (i / 2);
            let seq = if i % 2 == 0 { Some(1) } else { Some(5) };
            commands::save_transaction(
                &state.manager,
                state.manager.version(),
                RawTransaction {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 6, day),
                    kind: TransactionKind::Standard,
                    status: TransactionStatus::Cleared,
                    seq,
                    project: None,
                    tags: vec![],
                    memo: format!("Future #{i:02}"),
                    postings: vec![
                        posting(
                            "Expenses:Food:Groceries",
                            "10.00",
                            "CNY",
                            Some("Vendor"),
                            &[],
                        ),
                        posting("Assets:Bank:CNY", "-10.00", "CNY", Some("Vendor"), &[]),
                    ],
                },
            )
            .unwrap();
        }
        let bounded = commands::overview_with_cache(
            &state.manager,
            Some("2026-05-31".into()),
            None,
            None,
            None,
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(bounded.upcoming_expenses_count, 14);
        assert_eq!(bounded.upcoming_expenses.len(), 12);
        assert_eq!(
            bounded.upcoming_expenses_total.amount.as_ref().unwrap().0,
            "531.00"
        );
        // Same-day items on 2026-06-08: Future #02 (seq 1) must precede Future #03 (seq 5)
        let jun8: Vec<&str> = bounded
            .upcoming_expenses
            .iter()
            .filter(|e| e.date == "2026-06-08")
            .map(|e| e.label.as_str())
            .collect();
        assert_eq!(jun8, vec!["Future #02", "Future #03"]);
    }

    #[test]
    fn budget_and_project_commands_cache_camelcase_wire_and_undo_redo_end_to_end() {
        let (_dir, state) = sample_disk_state();

        // 1. Configure on-budget accounts and verify autocomplete + account tree expose `onBudget`
        let on_budget_res = commands::set_accounts_on_budget_in_state(
            &state,
            state.manager.version(),
            vec![
                crate::dto::AccountOnBudgetUpdateDto {
                    name: "Assets:Bank:CNY".into(),
                    on_budget: true,
                },
                crate::dto::AccountOnBudgetUpdateDto {
                    name: "Assets:Bank:USD".into(),
                    on_budget: true,
                },
                crate::dto::AccountOnBudgetUpdateDto {
                    name: "Liabilities:Card:Chase".into(),
                    on_budget: true,
                },
            ],
            None,
        )
        .unwrap();
        assert!(on_budget_res.snapshot_version >= 2);
        let version = on_budget_res.snapshot_version;
        let stale = commands::set_budget_start_date_in_state(&state, version - 1, None);
        assert!(stale.unwrap_err().contains("STALE_SNAPSHOT"));
        assert_eq!(state.manager.version(), version);

        let catalog = commands::autocomplete_catalog(&state.manager).unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&catalog).unwrap(), "$");
        let cny_cat = catalog
            .accounts
            .iter()
            .find(|a| a.name == "Assets:Bank:CNY")
            .unwrap();
        assert!(cny_cat.on_budget);

        let tree = commands::account_tree(&state.manager, Some("2026-05-15".into())).unwrap();
        assert_no_underscore_keys(&serde_json::to_value(&tree).unwrap(), "$");

        // 2. Create a Project + Project Cap + General & Project Envelopes
        commands::upsert_project_in_state(
            &state,
            ledger_core::RawProject {
                name: "Kyoto Trip".into(),
                status: ledger_core::ProjectStatus::Active,
                start_date: Some(d(2026, 5, 1)),
                end_date: Some(d(2026, 5, 25)),
                description: Some("Spring holiday".into()),
            },
        )
        .unwrap();

        commands::upsert_project_budget_cap_in_state(
            &state,
            ledger_core::RawProjectBudgetCap {
                project: "Kyoto Trip".into(),
                currency: "CNY".into(),
                target: dec("8000.00"),
            },
        )
        .unwrap();

        assert!(!commands::workspace_summary(&state.manager).has_auto_allocate_rules);
        let food_env_id = commands::upsert_budget_envelope_in_state(
            &state,
            state.manager.version(),
            ledger_core::RawBudgetEnvelope {
                id: EntityId::UNASSIGNED,
                name: "Groceries".into(),
                project: None,
                currency: "CNY".into(),
                categories: vec!["Expenses:Food".into()],
                match_all_outflows: false,
                cadence: ledger_core::BudgetCadence::Months {
                    count: 1,
                    anchor: d(2026, 5, 1),
                },
                target: dec("2000.00"),
                archived: false,
                auto_allocate_rules: vec![
                    ledger_core::AutoAllocateRule {
                        from: d(2026, 6, 1),
                        target: Some(dec("3000.00")),
                    },
                    ledger_core::AutoAllocateRule {
                        from: d(2026, 7, 1),
                        target: None,
                    },
                ],
                archived_at: None,
            },
        )
        .unwrap()
        .entity_id
        .unwrap();

        let trip_env_id = commands::upsert_budget_envelope_in_state(
            &state,
            state.manager.version(),
            ledger_core::RawBudgetEnvelope {
                id: EntityId::UNASSIGNED,
                name: "Trip All-In".into(),
                project: Some("Kyoto Trip".into()),
                currency: "CNY".into(),
                categories: vec![],
                match_all_outflows: true,
                cadence: ledger_core::BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: dec("8000.00"),
                archived: false,
                auto_allocate_rules: vec![],
                archived_at: None,
            },
        )
        .unwrap()
        .entity_id
        .unwrap();

        // 3. Fund cash pool + spend + allocate via batch & single upsert
        commands::upsert_transaction_in_state(
            &state,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "May Salary".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "15000.00", "CNY", None, &[]),
                    posting("Income:Salary", "-15000.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        let batch_allocs = commands::create_budget_allocations_batch_in_state(
            &state,
            state.manager.version(),
            vec![
                ledger_core::RawBudgetAllocation {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(EntityId::new(food_env_id).unwrap()),
                    amount: dec("2000.00"),
                    memo: Some("May groceries".into()),
                },
                ledger_core::RawBudgetAllocation {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 5, 2),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(EntityId::new(trip_env_id).unwrap()),
                    amount: dec("8000.00"),
                    memo: Some("Kyoto fund".into()),
                },
            ],
            Some("Auto-fill May targets".into()),
        )
        .unwrap();
        assert_eq!(batch_allocs.entity_ids.len(), 2);

        commands::upsert_transaction_in_state(
            &state,
            state.manager.version(),
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 10),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: Some("Kyoto Trip".into()),
                tags: vec![],
                memo: "Kyoto Ryokan".into(),
                postings: vec![
                    posting("Assets:Bank:CNY", "-5500.00", "CNY", None, &[]),
                    posting("Expenses:Food:Groceries", "5500.00", "CNY", None, &[]),
                ],
            },
        )
        .unwrap();

        // 4. Verify get_budget_overview caching by (snapshot_version, as_of_date) and camelCase JSON
        let ov1 = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-15".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        let ov2 = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-15".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(ov1, ov2);
        assert_no_underscore_keys(&serde_json::to_value(&ov1).unwrap(), "$");

        // Historical as_of_date (May 5, before 5,500 spend) hits separate cache slot cleanly
        let ov_early = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-05".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        let cny_early = ov_early.pools.iter().find(|p| p.currency == "CNY").unwrap();
        assert_eq!(cny_early.cash_pool.0, "15000.00");
        assert_eq!(cny_early.ready_to_assign.0, "5000.00");

        let cny_mid = ov1.pools.iter().find(|p| p.currency == "CNY").unwrap();
        assert_eq!(cny_mid.cash_pool.0, "9500.00");
        assert_eq!(cny_mid.ready_to_assign.0, "5000.00");
        assert_eq!(ov1.projects.len(), 1);
        assert_eq!(ov1.projects[0].name, "Kyoto Trip");
        assert_eq!(ov1.projects[0].description.as_deref(), Some("Spring holiday"));
        assert_eq!(
            ov1.projects[0].currencies[0].cap_target.as_ref().unwrap().0,
            "8000.00"
        );
        assert_eq!(
            ov1.projects[0].currencies[0]
                .available_total
                .as_ref()
                .unwrap()
                .0,
            "2500.00"
        );

        assert!(commands::workspace_summary(&state.manager).has_auto_allocate_rules);
        let june = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-06-01".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        let food = june.envelopes.iter().find(|e| e.id == food_env_id).unwrap();
        let wire = serde_json::to_value(food).unwrap();
        assert_eq!(wire["autoAllocateRules"][0]["target"], "3000.00");
        assert!(wire["autoAllocateRules"][1]["target"].is_null());
        assert_eq!(wire["autoAllocations"][0]["date"], "2026-06-01");
        assert_eq!(wire["autoAllocations"][0]["amount"], "1000.00");
        assert_eq!(wire["autoAllocationShortfall"], "0");

        let preview = |count: u32| {
            let input = serde_json::from_value(serde_json::json!({
                "kind": "envelope",
                "asOfDate": "2026-06-01",
                "expectedVersion": state.manager.version(),
                "payload": { "envelope": {
                    "id": null, "name": "Preview", "currency": "CNY", "target": "9000",
                    "cadence": { "kind": "months", "count": count, "anchor": "2026-06-01" },
                    "autoAllocateRules": [{ "from": "2026-06-01", "target": "9000" }]
                } }
            }))
            .unwrap();
            commands::preview_budget_impact_in_state(&state, input)
        };
        assert!(preview(0).is_err());
        let candidate = preview(1).unwrap();
        let new_env = candidate
            .after
            .envelopes
            .iter()
            .find(|e| e.name == "Preview")
            .unwrap();
        assert!(new_env.id > food_env_id);
        assert_eq!(new_env.reserved.0, "4000.00");

        // 5. Query allocations sorted descending by (date, id) + filtered by project / generalOnly
        let all_allocs = commands::budget_allocations(&state.manager, None).unwrap();
        assert_eq!(all_allocs.len(), 2);
        assert_no_underscore_keys(&serde_json::to_value(&all_allocs).unwrap(), "$");
        assert_eq!(all_allocs[0].date, "2026-05-02");
        assert_eq!(all_allocs[0].to_envelope_name.as_deref(), Some("Trip All-In"));
        assert_eq!(all_allocs[1].date, "2026-05-01");

        let proj_allocs = commands::budget_allocations(
            &state.manager,
            Some(&crate::dto::BudgetAllocationFilterDto {
                project: Some("Kyoto Trip".into()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(proj_allocs.len(), 1);
        assert_eq!(proj_allocs[0].amount.0, "8000.00");

        let gen_allocs = commands::budget_allocations(
            &state.manager,
            Some(&crate::dto::BudgetAllocationFilterDto {
                general_only: true,
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(gen_allocs.len(), 1);
        assert_eq!(gen_allocs[0].amount.0, "2000.00");

        // 6. Close project with sweepRemainingBalances = true -> sweeps +2500 back to ReadyToAssign, invalidates cache, and supports 1-step undo!
        commands::close_project_in_state(
            &state,
            state.manager.version(),
            crate::dto::CloseProjectInputDto {
                name: "Kyoto Trip".into(),
                status: ledger_core::ProjectStatus::Completed,
                end_date: Some("2026-05-20".into()),
                close_date: "2026-05-20".into(),
                sweep_remaining_balances: true,
            },
        )
        .unwrap();

        let ov_closed = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-25".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        let cny_closed = ov_closed.pools.iter().find(|p| p.currency == "CNY").unwrap();
        assert_eq!(cny_closed.ready_to_assign.0, "7500.00");
        assert_eq!(
            ov_closed.projects[0].status,
            ledger_core::ProjectStatus::Completed
        );

        let undo_res = commands::undo_in_state(&state).unwrap();
        assert!(undo_res.applied);
        let ov_reopened = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-25".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        let cny_reopened = ov_reopened
            .pools
            .iter()
            .find(|p| p.currency == "CNY")
            .unwrap();
        assert_eq!(cny_reopened.ready_to_assign.0, "5000.00");
        assert_eq!(
            ov_reopened.projects[0].status,
            ledger_core::ProjectStatus::Active
        );
        assert_eq!(ov_reopened.budget_start_date, None);

        // 7. set_budget_start_date invalidates cache, serializes budgetStartDate in camelCase, and supports undo/redo
        commands::set_budget_start_date_in_state(&state, state.manager.version(), Some("2026-05-25".into()))
            .unwrap();
        let ov_with_start = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-25".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(
            ov_with_start.budget_start_date.as_deref(),
            Some("2026-05-25")
        );
        let wire_json = serde_json::to_value(&ov_with_start).unwrap();
        assert_no_underscore_keys(&wire_json, "$");
        assert_eq!(wire_json["budgetStartDate"], "2026-05-25");

        commands::undo_in_state(&state).unwrap();
        let ov_after_undo = commands::budget_overview_with_cache(
            &state.manager,
            Some("2026-05-25".into()),
            Some(&state.dashboard_cache),
        )
        .unwrap();
        assert_eq!(ov_after_undo.budget_start_date, None);
    }
}

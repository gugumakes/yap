use super::*;
use crate::{AppEvent, EventSink, NoopEventSink};
use serde_json::{json, Value};
use std::sync::Mutex;
use tempfile::TempDir;

fn open(dir: &TempDir, sink: Arc<dyn EventSink>) -> WorkspaceHost {
    WorkspaceHost::open_at(
        &dir.path().join("ledger"),
        "CNY",
        dir.path().join("config/last-workspace.json"),
        sink,
    )
    .unwrap()
}

fn invoke(host: &WorkspaceHost, cmd: &str, args: Value) -> Value {
    assert!(!is_async_command(cmd), "{cmd}");
    let json = dispatch_sync(host, cmd, &args.to_string()).unwrap_or_else(|e| panic!("{cmd}: {e}"));
    serde_json::from_str(&json).unwrap()
}

#[test]
fn command_names_are_unique_and_partitioned() {
    use std::collections::HashSet;
    assert_eq!(SYNC_COMMANDS.len(), 45);
    assert_eq!(ASYNC_COMMANDS.len(), 6);
    let names: HashSet<_> = SYNC_COMMANDS.iter().chain(ASYNC_COMMANDS).collect();
    assert_eq!(names.len(), 51);
    assert!(SYNC_COMMANDS.iter().all(|cmd| !is_async_command(cmd)));
    assert!(ASYNC_COMMANDS.iter().all(|cmd| is_async_command(cmd)));
}

#[test]
fn sync_reads_match_the_desktop_wire_contract_without_a_runtime() {
    let dir = TempDir::new().unwrap();
    let host = open(&dir, Arc::new(NoopEventSink));
    let summary = host.get_workspace_summary().unwrap();
    let v = summary.snapshot_version;
    for args in ["", "{}", r#"{"locale":"zh-CN"}"#, r#"{"locale":null}"#] {
        let json = dispatch_sync(&host, "get_workspace_summary", args).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&json).unwrap(),
            json!(summary)
        );
    }

    let date = "2026-05-14";
    for (cmd, args, field) in [
        (
            "get_overview",
            json!({"asOfDate":date,"month":"2026-05","filter":null,"rangeMonths":6}),
            "netWorth",
        ),
        (
            "get_cashflow_analytics",
            json!({"asOfDate":date,"filter":{},"sankeyDepth":2,"rangeMonths":6}),
            "matchedTxCount",
        ),
        (
            "get_hierarchy_breakdown",
            json!({"rootType":"expenses","asOfDate":date,"filter":null}),
            "rootType",
        ),
        (
            "get_net_worth_analytics",
            json!({"groupBy":"currency","rangeMonths":3,"asOfDate":date,"filter":null}),
            "groupBy",
        ),
        (
            "get_activity_analytics",
            json!({"asOfDate":date,"filter":null,"year":2026,"dimension":"project","selectedProject":null,"upcomingMonths":2}),
            "dailyCalendar",
        ),
        (
            "get_fx_history",
            json!({"currency":"USD","asOfDate":date,"rangeMonths":6}),
            "baseCurrency",
        ),
        (
            "query_register",
            json!({"request":{"filter":{},"offset":0,"limit":10,"sortDirection":"desc"}}),
            "totalCount",
        ),
        (
            "get_register_archive_index",
            json!({"request":{"filter":{},"sortDirection":"asc"}}),
            "months",
        ),
        (
            "get_register_filter_options",
            json!({"filter":{},"asOfDate":null}),
            "payees",
        ),
        ("get_autocomplete_catalog", json!({}), "accounts"),
        (
            "auto_balance_postings",
            json!({"request":{"postings":[],"targetIndex":0,"kind":"standard"}}),
            "kind",
        ),
        ("get_budget_overview", json!({"asOfDate":date}), "envelopes"),
        (
            "get_budget_cash_flow",
            json!({"input":{"asOfDate":date,"expectedVersion":v,"horizon":30}}),
            "series",
        ),
        (
            "get_budget_cash_activity",
            json!({"input":{"asOfDate":date,"expectedVersion":v,"horizon":30,"currency":"CNY","offset":0,"limit":10}}),
            "rows",
        ),
        (
            "get_budget_resolution_items",
            json!({"input":{"asOfDate":date}}),
            "pendingCount",
        ),
        ("reload_workspace", json!({}), "snapshotVersion"),
    ] {
        let result = invoke(&host, cmd, args);
        assert!(result.get(field).is_some(), "{cmd}: {result}");
    }
    assert!(invoke(
        &host,
        "get_account_tree",
        json!({"asOfDate":date,"filter":null})
    )
    .is_array());
    assert_eq!(
        invoke(&host, "get_budget_allocations", json!({"filter":null})),
        json!([])
    );
    assert_eq!(
        dispatch_sync(&host, "get_overview", "").unwrap(),
        dispatch_sync(&host, "get_overview", "{}").unwrap()
    );
}

#[test]
fn malformed_arguments_and_unknown_commands_fail_before_side_effects() {
    let dir = TempDir::new().unwrap();
    let host = open(&dir, Arc::new(NoopEventSink));
    for (cmd, args) in [
        ("get_overview", r#"{"as_of_date":"2026-01-01"}"#),
        ("delete_transaction", r#"{"expected_version":1,"id":2}"#),
        ("get_workspace_summary", r#"{"locale":2}"#),
        ("query_register", "{}"),
        ("get_budget_overview", "[]"),
        ("undo_last_action", "{"),
        ("switch_workspace", r#"{"locale":"en"}"#),
        // These commands intentionally launch native programs on valid input.
        ("open_workspace_in_folder", r#"{"path":"/"}"#),
        ("open_workspace_in_terminal", r#"{"path":"/"}"#),
    ] {
        let error = dispatch_sync(&host, cmd, args).unwrap_err();
        assert!(error.starts_with(&format!("{cmd}:")), "{error}");
    }
    assert!(dispatch_sync(&host, "getOverview", "")
        .unwrap_err()
        .contains("Unknown command"));
    assert_eq!(encode(()).unwrap(), "null");
}

#[derive(Default)]
struct Events(Mutex<Vec<AppEvent>>);
impl EventSink for Events {
    fn emit(&self, event: AppEvent) {
        self.0.lock().unwrap().push(event);
    }
}

#[test]
fn mutations_round_trip_versions_amounts_and_host_events() {
    let dir = TempDir::new().unwrap();
    let events = Arc::new(Events::default());
    let host = open(&dir, events.clone());
    let v = host.get_workspace_summary().unwrap().snapshot_version;
    let date = "2026-05-14";
    let tx = json!({"id":null,"date":date,"kind":"standard","status":"cleared","memo":"Coffee","tags":[],
    "postings":[
        {"account":"Assets:Cash","amount":"-10.50","currency":"CNY","tags":[]},
        {"account":"Expenses:Food","amount":"10.50","currency":"CNY","tags":[]}
    ]});
    let saved = invoke(
        &host,
        "upsert_transaction",
        json!({"input":tx,"expectedVersion":v}),
    );
    let version = &saved["snapshotVersion"];
    assert_eq!(saved["summary"]["txCount"], 1);
    assert!(events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|ev| json!(ev)
            == json!({"type":"snapshotPublished","payload":{"snapshotVersion":version}})));
    let page = invoke(
        &host,
        "query_register",
        json!({"request":{"filter":{},"offset":0,"limit":10,"sortDirection":"desc"}}),
    );
    assert_eq!(
        page["rows"][0]["transaction"]["postings"][1]["amount"],
        "10.50"
    );
    let deleted = invoke(
        &host,
        "delete_transaction",
        json!({"expectedVersion":version,"id":saved["entityId"]}),
    );
    assert_eq!(deleted["summary"]["txCount"], 0);
    let batch = invoke(
        &host,
        "create_transactions_batch",
        json!({"expectedVersion":deleted["snapshotVersion"],"input":{"transactions":[tx]}}),
    );
    assert_eq!(batch["entityIds"].as_array().unwrap().len(), 1);
    let assertion = invoke(
        &host,
        "create_balance_assertion",
        json!({"input":{"date":"2026-05-15","account":"Assets:Cash","currency":"CNY","amount":"-10.50"}}),
    );
    let deleted = invoke(
        &host,
        "delete_balance_assertion",
        json!({"id":assertion["entityId"]}),
    );
    assert_eq!(deleted["summary"]["balanceAssertionCount"], 0);
    for cmd in ["undo_last_action", "redo_last_action"] {
        assert_eq!(invoke(&host, cmd, json!({}))["applied"], true);
    }
    let next = dir.path().join("next");
    std::fs::create_dir(&next).unwrap();
    assert_eq!(
        invoke(&host, "switch_workspace", json!({"path":next})),
        true
    );
    assert_eq!(
        invoke(
            &host,
            "switch_workspace",
            json!({"path":next,"locale":"zh-CN"})
        ),
        false
    );
    assert_eq!(host.current_root().unwrap(), next.canonicalize().unwrap());
}

#[test]
fn project_and_budget_inputs_preserve_version_checks() {
    let dir = TempDir::new().unwrap();
    let host = open(&dir, Arc::new(NoopEventSink));
    let date = "2026-05-14";
    let project = json!({"name":"Trip","status":"active"});
    let cap = json!({"project":"Trip","currency":"CNY","target":"100.00"});
    for (cmd, args) in [
        ("upsert_project", json!({"input":project})),
        (
            "upsert_project_with_caps",
            json!({"input":{"project":project,"caps":[cap]}}),
        ),
        (
            "delete_project_budget_cap",
            json!({"project":"Trip","currency":"CNY"}),
        ),
        ("upsert_project_budget_cap", json!({"input":cap})),
    ] {
        assert!(invoke(&host, cmd, args)["snapshotVersion"].is_number());
    }
    assert!(invoke(
        &host,
        "preview_close_project",
        json!({"input":{"name":"Trip","closeDate":date}})
    )
    .is_array());

    // Well-formed writes with an obsolete version must reach the service and fail there.
    let v = host.get_workspace_summary().unwrap().snapshot_version - 1;
    let resolution = json!({"input":{"expectedVersion":v,"asOfDate":date,"changes":[]}});
    let allocation = json!({"date":date,"currency":"CNY","amount":"1","toEnvelope":1});
    for (cmd, args) in [
        (
            "close_project",
            json!({"expectedVersion":v,"input":{"name":"Trip","status":"completed","closeDate":date}}),
        ),
        (
            "set_accounts_on_budget",
            json!({"expectedVersion":v,"updates":[{"name":"Assets:Cash","onBudget":true}],"budgetStartDate":date}),
        ),
        (
            "set_budget_start_date",
            json!({"expectedVersion":v,"startDate":null}),
        ),
        (
            "upsert_budget_envelope",
            json!({"expectedVersion":v,"input":{"name":"Food","currency":"CNY","categories":["Expenses:Food"],"cadence":{"kind":"total"},"target":"50"}}),
        ),
        (
            "delete_budget_envelope",
            json!({"expectedVersion":v,"id":1}),
        ),
        (
            "upsert_budget_allocation",
            json!({"expectedVersion":v,"input":allocation}),
        ),
        (
            "delete_budget_allocation",
            json!({"expectedVersion":v,"id":1}),
        ),
        (
            "create_budget_allocations_batch",
            json!({"expectedVersion":v,"allocations":[allocation],"description":null}),
        ),
        ("preview_budget_resolution", resolution.clone()),
        ("apply_budget_resolution", resolution),
        (
            "preview_budget_impact",
            json!({"input":{"expectedVersion":v,"asOfDate":date,"kind":"allocation","payload":{"allocation":allocation}}}),
        ),
    ] {
        let error = dispatch_sync(&host, cmd, &args.to_string()).unwrap_err();
        assert!(error.contains("STALE_SNAPSHOT"), "{cmd}: {error}");
    }
}

#[test]
fn async_commands_use_the_same_dtos_and_keep_switch_compatible() {
    let dir = TempDir::new().unwrap();
    let events = Arc::new(Events::default());
    let host = Arc::new(open(&dir, events.clone()));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let call = |cmd: &str, args: &str| {
        assert!(is_async_command(cmd));
        assert!(dispatch_sync(&host, cmd, args)
            .unwrap_err()
            .contains("dispatch_async"));
        runtime.block_on(dispatch_async(host.clone(), cmd, args))
    };
    // A new CNY-only ledger needs no external rate provider or remote repository.
    let fx: SyncFxRatesResultDto =
        serde_json::from_str(&call("sync_latest_fx_rates", "").unwrap()).unwrap();
    assert_eq!(fx.synced_count, 0);
    let status: GitBackupStatusDto =
        serde_json::from_str(&call("get_git_backup_status", "{}").unwrap()).unwrap();
    assert!(!status.repo_initialized);
    assert!(call("init_git_backup", r#"{"allow_nested":false}"#)
        .unwrap_err()
        .contains("allow_nested"));
    assert!(call("init_git_backup", "").is_err());
    let init: GitBackupStatusDto =
        serde_json::from_str(&call("init_git_backup", r#"{"allowNested":false}"#).unwrap())
            .unwrap();
    assert!(init.repo_initialized);
    let settings = r#"{"settings":{"enabled":false,"autoCommitDebounceSeconds":5,"autoSyncIntervalMinutes":0}}"#;
    let updated: GitBackupStatusDto =
        serde_json::from_str(&call("update_git_backup_settings", settings).unwrap()).unwrap();
    assert_eq!(updated.settings.auto_commit_debounce_seconds, 5);
    assert!(events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|ev| json!(ev)["type"] == "gitBackupStatusChanged"));
    for (cmd, args) in [
        ("sync_git_backup_now", ""),
        ("resolve_git_conflict", r#"{"action":"keep-local"}"#),
    ] {
        match call(cmd, args) {
            Ok(json) => {
                serde_json::from_str::<GitBackupStatusDto>(&json).unwrap();
            }
            Err(e) => assert!(e.to_lowercase().contains("disabled"), "{cmd}: {e}"),
        }
    }
    let args = json!({"path":host.current_root().unwrap()}).to_string();
    assert_eq!(
        runtime
            .block_on(dispatch_async(host.clone(), "switch_workspace", &args))
            .unwrap(),
        "false"
    );
    assert!(runtime
        .block_on(dispatch_async(host.clone(), "unknown", ""))
        .is_err());
}

#[test]
fn queued_git_init_is_registered_before_the_executor_can_poll_it() {
    let dir = TempDir::new().unwrap();
    let host = open(&dir, Arc::new(NoopEventSink));
    let a = host.current_root().unwrap();
    let b = dir.path().join("other");
    std::fs::create_dir(&b).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();

    // This runtime cannot poll the queued task until block_on, so the switch
    // attempt deterministically falls between submission and the first poll.
    let pinned = host.begin_async_op().unwrap();
    let id = pinned.session_id();
    let queued = runtime.spawn(dispatch_async_pinned(
        pinned,
        "init_git_backup",
        r#"{"allowNested":false}"#,
    ));
    assert!(!a.join(".git").exists());
    assert!(host.switch_workspace_to(&b).is_err());
    assert!(!b.join("workspace.toml").exists());
    let result = runtime.block_on(queued).unwrap().unwrap();
    assert!(
        serde_json::from_str::<GitBackupStatusDto>(&result)
            .unwrap()
            .repo_initialized
    );
    assert!(a.join(".git").is_dir());
    assert!(host.switch_workspace_to(&b).unwrap());
    assert!(host.begin_async_op().unwrap().session_id() > id);
    assert!(!b.join(".git").exists());
}

#[test]
fn cancellation_error_and_unwind_release_exactly_one_registration() {
    let dir = TempDir::new().unwrap();
    let host = open(&dir, Arc::new(NoopEventSink));
    let b = dir.path().join("other");
    std::fs::create_dir(&b).unwrap();
    let first = host.begin_async_op().unwrap();
    let cancelled =
        dispatch_async_pinned(host.begin_async_op().unwrap(), "get_git_backup_status", "");
    drop(cancelled);
    assert!(host.switch_workspace_to(&b).is_err());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    assert!(runtime
        .block_on(dispatch_async_pinned(first, "init_git_backup", "{}"))
        .is_err());
    let guard = host.begin_async_op().unwrap();
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = guard;
            panic!("operation failed");
        }))
        .is_err()
    );
    assert!(host.switch_workspace_to(&b).unwrap());
}

#[test]
fn direct_awaitable_calls_pin_at_construction_too() {
    let dir = TempDir::new().unwrap();
    let host = Arc::new(open(&dir, Arc::new(NoopEventSink)));
    let b = dir.path().join("other");
    std::fs::create_dir(&b).unwrap();

    let typed = host.init_git_backup(false);
    let json = dispatch_async(host.clone(), "init_git_backup", r#"{"allowNested":false}"#);
    assert!(host.switch_workspace_to(&b).is_err());
    drop(typed);
    assert!(host.switch_workspace_to(&b).is_err());
    drop(json);
    let switching = dispatch_async(host.clone(), "switch_workspace", "{}");
    assert!(host.switch_workspace_to(&b).unwrap());
    drop(switching);
}

include!("../../../../tests/fixtures/nsh.rs");

#[test]
fn baseline_direct_queries_follow_sequence_and_isolate_workspaces() {
    let dir = TempDir::new().unwrap();
    let (_, second) = baseline_roots(&dir);
    let host = open(&dir, Arc::new(NoopEventSink));
    let a = host.reload_workspace().unwrap();
    assert!(a.health.is_valid, "{:?}", a.health);
    let page = host
        .query_register(RegisterPageRequestDto {
            filter: Default::default(),
            offset: 0,
            limit: 10,
            sort_direction: SortDirectionDto::Asc,
        })
        .unwrap();
    assert_eq!(page.snapshot_version, a.snapshot_version);
    assert_eq!(page.total_count, 5);
    let transactions: Vec<_> = page
        .rows
        .iter()
        .filter_map(|r| r.transaction.as_ref())
        .collect();
    assert_eq!(
        transactions
            .iter()
            .map(|tx| (tx.id.raw(), tx.seq))
            .collect::<Vec<_>>(),
        [(3, None), (2, Some(10)), (1, Some(20)), (7, None)]
    );
    assert_eq!(transactions[0].postings[0].currency, "USD");
    assert_eq!(transactions[3].postings[1].payee.as_deref(), Some("B"));
    let assertion = page.rows[3].balance_assertion.as_ref().unwrap();
    assert!(assertion.passed);
    assert_eq!(assertion.actual.to_string(), "30");
    let budget = host.get_budget_overview(Some("2026-05-20".into())).unwrap();
    assert_eq!(budget.projects.len(), 1);
    assert_eq!(budget.envelopes.len(), 1);
    let allocations = host.get_budget_allocations(None).unwrap();
    assert_eq!(allocations[0].to_envelope_name.as_deref(), Some("Meals"));
    assert!(host.switch_workspace_to(&second).unwrap());
    let b = host.get_workspace_summary().unwrap();
    assert!(b.snapshot_version < a.snapshot_version);
    assert_eq!(b.tx_count, 0);
}

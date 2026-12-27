//! Typed desktop IPC adapter for the in-process ledger.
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
            _ => format!("Could not reopen the last workspace: {reason}\nOpened {root} instead."),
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
pub fn get_overview(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
    filter: Option<RegisterFilter>,
    range_months: Option<u32>,
) -> Result<OverviewDto, String> {
    state.get_overview(as_of_date, month, filter, range_months)
}

#[tauri::command]
#[specta::specta]
pub fn get_cashflow_analytics(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
    range_months: Option<u32>,
    sankey_depth: Option<u8>,
) -> Result<CashflowAnalyticsDto, String> {
    state.get_cashflow_analytics(as_of_date, filter, range_months, sankey_depth)
}

#[tauri::command]
#[specta::specta]
pub fn get_hierarchy_breakdown(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
    root_type: AccountRootTypeDto,
) -> Result<HierarchyBreakdownDto, String> {
    state.get_hierarchy_breakdown(as_of_date, filter, root_type)
}

#[tauri::command]
#[specta::specta]
pub fn get_net_worth_analytics(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
    range_months: Option<u32>,
    group_by: NetWorthGroupByDto,
) -> Result<NetWorthAnalyticsDto, String> {
    state.get_net_worth_analytics(as_of_date, filter, range_months, group_by)
}

#[tauri::command]
#[specta::specta]
pub fn get_activity_analytics(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
    year: Option<i32>,
    dimension: ActivityDimensionDto,
    selected_project: Option<String>,
    upcoming_months: Option<u32>,
) -> Result<ActivityAnalyticsDto, String> {
    state.get_activity_analytics(
        as_of_date,
        filter,
        year,
        dimension,
        selected_project,
        upcoming_months,
    )
}

#[tauri::command]
#[specta::specta]
pub fn get_fx_history(
    state: State<'_, WorkspaceHost>,
    currency: String,
    as_of_date: Option<IsoDate>,
    range_months: Option<u32>,
) -> Result<FxHistoryDto, String> {
    state.get_fx_history(currency, as_of_date, range_months)
}

#[tauri::command]
#[specta::specta]
pub fn get_account_tree(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
) -> Result<Vec<AccountTreeNodeDto>, String> {
    state.get_account_tree(as_of_date, filter)
}

#[tauri::command]
#[specta::specta]
pub fn query_register(
    state: State<'_, WorkspaceHost>,
    request: RegisterPageRequestDto,
) -> Result<RegisterPageResponseDto, String> {
    state.query_register(request)
}

#[tauri::command]
#[specta::specta]
pub fn get_register_archive_index(
    state: State<'_, WorkspaceHost>,
    request: RegisterArchiveIndexRequestDto,
) -> Result<RegisterArchiveIndexDto, String> {
    state.get_register_archive_index(request)
}

#[tauri::command]
#[specta::specta]
pub fn get_register_filter_options(
    state: State<'_, WorkspaceHost>,
    filter: RegisterFilter,
    as_of_date: Option<IsoDate>,
) -> Result<RegisterFilterOptionsDto, String> {
    state.get_register_filter_options(filter, as_of_date)
}

#[tauri::command]
#[specta::specta]
pub fn get_autocomplete_catalog(
    state: State<'_, WorkspaceHost>,
) -> Result<AutocompleteCatalogDto, String> {
    state.get_autocomplete_catalog()
}

#[tauri::command]
#[specta::specta]
pub fn upsert_transaction(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    input: RawTransaction,
) -> Result<MutationResultDto, String> {
    state.upsert_transaction(expected_version, input)
}

#[tauri::command]
#[specta::specta]
pub fn create_transactions_batch(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    input: CreateTransactionsBatchInputDto,
) -> Result<BatchMutationResultDto, String> {
    state.create_transactions_batch(expected_version, input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_transaction(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.delete_transaction(expected_version, id)
}

#[tauri::command]
#[specta::specta]
pub fn create_balance_assertion(
    state: State<'_, WorkspaceHost>,
    input: RawBalanceAssertion,
) -> Result<MutationResultDto, String> {
    state.create_balance_assertion(input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_balance_assertion(
    state: State<'_, WorkspaceHost>,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.delete_balance_assertion(id)
}

#[tauri::command]
#[specta::specta]
pub fn undo_last_action(state: State<'_, WorkspaceHost>) -> Result<UndoRedoResultDto, String> {
    state.undo_last_action()
}

#[tauri::command]
#[specta::specta]
pub fn redo_last_action(state: State<'_, WorkspaceHost>) -> Result<UndoRedoResultDto, String> {
    state.redo_last_action()
}

#[tauri::command]
#[specta::specta]
pub fn reload_workspace(state: State<'_, WorkspaceHost>) -> Result<WorkspaceSummaryDto, String> {
    state.reload_workspace()
}

#[tauri::command]
#[specta::specta]
pub fn auto_balance_postings(
    state: State<'_, WorkspaceHost>,
    request: AutoBalanceRequestDto,
) -> Result<AutoBalanceOutcomeDto, String> {
    state.auto_balance_postings(request)
}

#[tauri::command]
#[specta::specta]
pub async fn sync_latest_fx_rates(
    state: State<'_, WorkspaceHost>,
) -> Result<SyncFxRatesResultDto, String> {
    state.sync_latest_fx_rates().await
}

#[tauri::command]
#[specta::specta]
pub async fn get_git_backup_status(
    state: State<'_, WorkspaceHost>,
) -> Result<GitBackupStatusDto, String> {
    state.get_git_backup_status().await
}

#[tauri::command]
#[specta::specta]
pub async fn init_git_backup(
    state: State<'_, WorkspaceHost>,
    allow_nested: bool,
) -> Result<GitBackupStatusDto, String> {
    state.init_git_backup(allow_nested).await
}

#[tauri::command]
#[specta::specta]
pub async fn update_git_backup_settings(
    state: State<'_, WorkspaceHost>,
    settings: GitBackupSettingsDto,
) -> Result<GitBackupStatusDto, String> {
    state.update_git_backup_settings(settings).await
}

#[tauri::command]
#[specta::specta]
pub async fn sync_git_backup_now(
    state: State<'_, WorkspaceHost>,
) -> Result<GitBackupStatusDto, String> {
    state.sync_git_backup_now().await
}

#[tauri::command]
#[specta::specta]
pub async fn resolve_git_conflict(
    state: State<'_, WorkspaceHost>,
    action: GitResolutionActionDto,
) -> Result<GitBackupStatusDto, String> {
    state.resolve_git_conflict(action).await
}

#[tauri::command]
#[specta::specta]
pub fn open_workspace_in_terminal(state: State<'_, WorkspaceHost>) -> Result<(), String> {
    state.open_workspace_in_terminal()
}

#[tauri::command]
#[specta::specta]
pub fn open_workspace_in_folder(state: State<'_, WorkspaceHost>) -> Result<(), String> {
    state.open_workspace_in_folder()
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

#[tauri::command]
#[specta::specta]
pub fn get_budget_overview(
    state: State<'_, WorkspaceHost>,
    as_of_date: Option<IsoDate>,
) -> Result<BudgetOverviewDto, String> {
    state.get_budget_overview(as_of_date)
}

#[tauri::command]
#[specta::specta]
pub fn get_budget_cash_flow(
    state: State<'_, WorkspaceHost>,
    input: BudgetCashFlowRequest,
) -> Result<BudgetCashFlowResponse, String> {
    state.get_budget_cash_flow(input)
}

#[tauri::command]
#[specta::specta]
pub fn get_budget_cash_activity(
    state: State<'_, WorkspaceHost>,
    input: BudgetCashActivityRequest,
) -> Result<BudgetCashActivityResponse, String> {
    state.get_budget_cash_activity(input)
}

#[tauri::command]
#[specta::specta]
pub fn get_budget_allocations(
    state: State<'_, WorkspaceHost>,
    filter: Option<BudgetAllocationFilterDto>,
) -> Result<Vec<BudgetAllocationDto>, String> {
    state.get_budget_allocations(filter)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_project(
    state: State<'_, WorkspaceHost>,
    input: RawProject,
) -> Result<MutationResultDto, String> {
    state.upsert_project(input)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_project_with_caps(
    state: State<'_, WorkspaceHost>,
    input: UpsertProjectWithCapsInputDto,
) -> Result<MutationResultDto, String> {
    state.upsert_project_with_caps(input)
}

#[tauri::command]
#[specta::specta]
pub fn preview_close_project(
    state: State<'_, WorkspaceHost>,
    input: PreviewCloseProjectInputDto,
) -> Result<Vec<BudgetEnvelopeEvaluationDto>, String> {
    state.preview_close_project(input)
}

#[tauri::command]
#[specta::specta]
pub fn close_project(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    input: CloseProjectInputDto,
) -> Result<MutationResultDto, String> {
    state.close_project(expected_version, input)
}

#[tauri::command]
#[specta::specta]
pub fn set_accounts_on_budget(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    updates: Vec<AccountOnBudgetUpdateDto>,
    budget_start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    state.set_accounts_on_budget(expected_version, updates, budget_start_date)
}

#[tauri::command]
#[specta::specta]
pub fn set_budget_start_date(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    state.set_budget_start_date(expected_version, start_date)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_budget_envelope(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    input: RawBudgetEnvelope,
) -> Result<MutationResultDto, String> {
    state.upsert_budget_envelope(expected_version, input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_budget_envelope(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.delete_budget_envelope(expected_version, id)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_project_budget_cap(
    state: State<'_, WorkspaceHost>,
    input: RawProjectBudgetCap,
) -> Result<MutationResultDto, String> {
    state.upsert_project_budget_cap(input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_project_budget_cap(
    state: State<'_, WorkspaceHost>,
    project: String,
    currency: String,
) -> Result<MutationResultDto, String> {
    state.delete_project_budget_cap(project, currency)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_budget_allocation(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    input: RawBudgetAllocation,
) -> Result<MutationResultDto, String> {
    state.upsert_budget_allocation(expected_version, input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_budget_allocation(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.delete_budget_allocation(expected_version, id)
}

#[tauri::command]
#[specta::specta]
pub fn create_budget_allocations_batch(
    state: State<'_, WorkspaceHost>,
    expected_version: u64,
    allocations: Vec<RawBudgetAllocation>,
    description: Option<String>,
) -> Result<BatchMutationResultDto, String> {
    state.create_budget_allocations_batch(expected_version, allocations, description)
}

#[tauri::command]
#[specta::specta]
pub fn get_budget_resolution_items(
    state: State<'_, WorkspaceHost>,
    input: ResolutionFilter,
) -> Result<ResolutionPage, String> {
    state.get_budget_resolution_items(input)
}

#[tauri::command]
#[specta::specta]
pub fn preview_budget_resolution(
    state: State<'_, WorkspaceHost>,
    input: ResolutionRequest,
) -> Result<BudgetPreview, String> {
    state.preview_budget_resolution(input)
}

#[tauri::command]
#[specta::specta]
pub fn apply_budget_resolution(
    state: State<'_, WorkspaceHost>,
    input: ResolutionRequest,
) -> Result<MutationResultDto, String> {
    state.apply_budget_resolution(input)
}

#[tauri::command]
#[specta::specta]
pub fn preview_budget_impact(
    state: State<'_, WorkspaceHost>,
    input: BudgetImpact,
) -> Result<BudgetPreview, String> {
    state.preview_budget_impact(input)
}

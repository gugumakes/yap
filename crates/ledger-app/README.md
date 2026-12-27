# ledger-app

Use a shared `Arc<WorkspaceHost>` for the life of the client. Default features are empty.
Enable `specta` only for a host exporting type information. The following types and functions
are available at the crate root. Command inputs and outputs are in `ledger_app::dto`.

```rust
pub enum AppEvent {
    SnapshotPublished(SnapshotPublishedEvent),
    ValidityChanged(WorkspaceStatus),
    GitBackupStatusChanged(GitBackupStatusDto),
}
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: AppEvent);
}
pub struct NoopEventSink;
pub struct RestoreWarning {
    pub reason: String,
    pub fallback_root: String,
}
pub struct PinnedAsyncSession { /* private */ }
impl PinnedAsyncSession {
    pub fn session_id(&self) -> u64;
}
impl WorkspaceHost {
    pub fn begin_async_op(&self) -> Result<PinnedAsyncSession, String>;
    pub fn invalidate_events(&self);
    pub fn open_default_with_override(config_dir: PathBuf, fallback_data_dir: PathBuf, workspace_override: Option<PathBuf>, sink: Arc<dyn EventSink>) -> Result<Self, String>;
    pub fn open_default(config_dir: PathBuf, fallback_data_dir: PathBuf, sink: Arc<dyn EventSink>) -> Result<Self, String>;
    pub fn open_at(root: &Path, default_currency: &str, preference_path: PathBuf, sink: Arc<dyn EventSink>) -> Result<Self, String>;
    pub fn take_restore_warning(&self) -> Option<RestoreWarning>;
    pub fn current_root(&self) -> Result<PathBuf, String>;
    pub fn switch_workspace_to(&self, selected: &Path) -> Result<bool, String>;
}
pub fn is_async_command(cmd: &str) -> bool;
pub fn dispatch_sync(host: &WorkspaceHost, cmd: &str, args_json: &str) -> Result<String, String>;
pub fn dispatch_async<'a>(host: Arc<WorkspaceHost>, cmd: &'a str, args_json: &'a str) -> impl Future<Output = Result<String, String>> + Send + 'a;
pub async fn dispatch_async_pinned(session: PinnedAsyncSession, cmd: &str, args_json: &str) -> Result<String, String>;
```

`open_default` checks `YAP_WORKSPACE`, then `MONEY_WORKSPACE`, then
`config_dir/last-workspace.json`. The fallback is `fallback_data_dir/workspace`
with support for the legacy `app.money.ledger` directory. Read the one-shot
warning after opening. It serializes as `{"reason":"…","fallbackRoot":"…"}`.

In tests, use `open_default_with_override(config, data, None, sink)` with both
directories under a `TempDir`. This reads the supplied config's preference and
falls back to `data/workspace`. It skips both environment variables and the
legacy lookup. Pass `Some(root)` to override the preference.

## Queueing and retiring sessions

For the six commands identified by `is_async_command`, register the operation
on the submitting thread before calling `spawn`. Move the guard and owned
strings into the task.

```rust
let session = host.begin_async_op()?;
let task = runtime.spawn(async move {
    ledger_app::dispatch_async_pinned(session, &cmd, &args_json).await
});
```

`dispatch_async(host, &cmd, &args_json).await` still works for direct callers.
It reserves the session when the future is constructed. If that construction
happens inside a queued task, it is too late to protect the submission.
Switches use `switch_workspace_to` or the ordinary dispatchers without a pin.
An outstanding registration prevents switching until released. A running
blocking Git job retains its registration even if its caller is cancelled.

Call `host.invalidate_events()` when retiring a host, before replacing it
or releasing its last bridge reference. This permanently silences its sinks
even while another owner keeps it alive. Drop also invalidates automatically.
A normal in-host switch rotates the session ID automatically.

The sink may be called on a watcher, Git or command thread. Queue events and
deliver them on the JS thread. Avoid synchronous calls back into the host.
The event shape is `{"type":"snapshotPublished","payload":{"snapshotVersion":42}}`.
`validityChanged` and `gitBackupStatusChanged` carry their status objects directly.

## JSON calls and typed methods

Pass an object, or an empty string for `{}`. A `?` field may be omitted or null.
An unknown top-level key is an error. Money uses decimal strings. On success parse the
returned JSON once. Unit serializes to `null`. On failure pass the error string to the caller.

Use `is_async_command` to choose the dispatcher. The six async commands need a Tokio
runtime with I/O and time enabled for network requests. The remaining 45 run without
a runtime. Both dispatchers accept `switch_workspace` with a selected directory path.
An unchanged path returns `false`. Retry a switch after any active Git or FX request
finishes. The desktop host handles the folder picker and localization itself.

### Synchronous commands

| JSON key names | WorkspaceHost method |
| --- | --- |
| `locale?` | `pub fn get_workspace_summary(&self) -> Result<WorkspaceSummaryDto, String>` |
| `asOfDate?, month?, filter?, rangeMonths?` | `pub fn get_overview(&self, as_of_date: Option<IsoDate>, month: Option<String>, filter: Option<RegisterFilter>, range_months: Option<u32>) -> Result<OverviewDto, String>` |
| `asOfDate?, filter?, rangeMonths?, sankeyDepth?` | `pub fn get_cashflow_analytics(&self, as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>, range_months: Option<u32>, sankey_depth: Option<u8>) -> Result<CashflowAnalyticsDto, String>` |
| `asOfDate?, filter?, rootType` | `pub fn get_hierarchy_breakdown(&self, as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>, root_type: AccountRootTypeDto) -> Result<HierarchyBreakdownDto, String>` |
| `asOfDate?, filter?, rangeMonths?, groupBy` | `pub fn get_net_worth_analytics(&self, as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>, range_months: Option<u32>, group_by: NetWorthGroupByDto) -> Result<NetWorthAnalyticsDto, String>` |
| `asOfDate?, filter?, year?, dimension, selectedProject?, upcomingMonths?` | `pub fn get_activity_analytics(&self, as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>, year: Option<i32>, dimension: ActivityDimensionDto, selected_project: Option<String>, upcoming_months: Option<u32>) -> Result<ActivityAnalyticsDto, String>` |
| `currency, asOfDate?, rangeMonths?` | `pub fn get_fx_history(&self, currency: String, as_of_date: Option<IsoDate>, range_months: Option<u32>) -> Result<FxHistoryDto, String>` |
| `asOfDate?, filter?` | `pub fn get_account_tree(&self, as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>) -> Result<Vec<AccountTreeNodeDto>, String>` |
| `request` | `pub fn query_register(&self, request: RegisterPageRequestDto) -> Result<RegisterPageResponseDto, String>` |
| `request` | `pub fn get_register_archive_index(&self, request: RegisterArchiveIndexRequestDto) -> Result<RegisterArchiveIndexDto, String>` |
| `filter, asOfDate?` | `pub fn get_register_filter_options(&self, filter: RegisterFilter, as_of_date: Option<IsoDate>) -> Result<RegisterFilterOptionsDto, String>` |
| `{}` | `pub fn get_autocomplete_catalog(&self) -> Result<AutocompleteCatalogDto, String>` |
| `expectedVersion, input` | `pub fn upsert_transaction(&self, expected_version: u64, input: RawTransaction) -> Result<MutationResultDto, String>` |
| `expectedVersion, input` | `pub fn create_transactions_batch(&self, expected_version: u64, input: CreateTransactionsBatchInputDto) -> Result<BatchMutationResultDto, String>` |
| `expectedVersion, id` | `pub fn delete_transaction(&self, expected_version: u64, id: EntityIdDto) -> Result<MutationResultDto, String>` |
| `input` | `pub fn create_balance_assertion(&self, input: RawBalanceAssertion) -> Result<MutationResultDto, String>` |
| `id` | `pub fn delete_balance_assertion(&self, id: EntityIdDto) -> Result<MutationResultDto, String>` |
| `{}` | `pub fn undo_last_action(&self) -> Result<UndoRedoResultDto, String>` |
| `{}` | `pub fn redo_last_action(&self) -> Result<UndoRedoResultDto, String>` |
| `{}` | `pub fn reload_workspace(&self) -> Result<WorkspaceSummaryDto, String>` |
| `request` | `pub fn auto_balance_postings(&self, request: AutoBalanceRequestDto) -> Result<AutoBalanceOutcomeDto, String>` |
| `{}` | `pub fn open_workspace_in_terminal(&self) -> Result<(), String>` |
| `{}` | `pub fn open_workspace_in_folder(&self) -> Result<(), String>` |
| `asOfDate?` | `pub fn get_budget_overview(&self, as_of_date: Option<IsoDate>) -> Result<BudgetOverviewDto, String>` |
| `input` | `pub fn get_budget_cash_flow(&self, input: BudgetCashFlowRequest) -> Result<BudgetCashFlowResponse, String>` |
| `input` | `pub fn get_budget_cash_activity(&self, input: BudgetCashActivityRequest) -> Result<BudgetCashActivityResponse, String>` |
| `filter?` | `pub fn get_budget_allocations(&self, filter: Option<BudgetAllocationFilterDto>) -> Result<Vec<BudgetAllocationDto>, String>` |
| `input` | `pub fn upsert_project(&self, input: RawProject) -> Result<MutationResultDto, String>` |
| `input` | `pub fn upsert_project_with_caps(&self, input: UpsertProjectWithCapsInputDto) -> Result<MutationResultDto, String>` |
| `input` | `pub fn preview_close_project(&self, input: PreviewCloseProjectInputDto) -> Result<Vec<BudgetEnvelopeEvaluationDto>, String>` |
| `expectedVersion, input` | `pub fn close_project(&self, expected_version: u64, input: CloseProjectInputDto) -> Result<MutationResultDto, String>` |
| `expectedVersion, updates, budgetStartDate?` | `pub fn set_accounts_on_budget(&self, expected_version: u64, updates: Vec<AccountOnBudgetUpdateDto>, budget_start_date: Option<IsoDate>) -> Result<MutationResultDto, String>` |
| `expectedVersion, startDate?` | `pub fn set_budget_start_date(&self, expected_version: u64, start_date: Option<IsoDate>) -> Result<MutationResultDto, String>` |
| `expectedVersion, input` | `pub fn upsert_budget_envelope(&self, expected_version: u64, input: RawBudgetEnvelope) -> Result<MutationResultDto, String>` |
| `expectedVersion, id` | `pub fn delete_budget_envelope(&self, expected_version: u64, id: EntityIdDto) -> Result<MutationResultDto, String>` |
| `input` | `pub fn upsert_project_budget_cap(&self, input: RawProjectBudgetCap) -> Result<MutationResultDto, String>` |
| `project, currency` | `pub fn delete_project_budget_cap(&self, project: String, currency: String) -> Result<MutationResultDto, String>` |
| `expectedVersion, input` | `pub fn upsert_budget_allocation(&self, expected_version: u64, input: RawBudgetAllocation) -> Result<MutationResultDto, String>` |
| `expectedVersion, id` | `pub fn delete_budget_allocation(&self, expected_version: u64, id: EntityIdDto) -> Result<MutationResultDto, String>` |
| `expectedVersion, allocations, description?` | `pub fn create_budget_allocations_batch(&self, expected_version: u64, allocations: Vec<RawBudgetAllocation>, description: Option<String>) -> Result<BatchMutationResultDto, String>` |
| `input` | `pub fn get_budget_resolution_items(&self, input: ResolutionFilter) -> Result<ResolutionPage, String>` |
| `input` | `pub fn preview_budget_resolution(&self, input: ResolutionRequest) -> Result<BudgetPreview, String>` |
| `input` | `pub fn apply_budget_resolution(&self, input: ResolutionRequest) -> Result<MutationResultDto, String>` |
| `input` | `pub fn preview_budget_impact(&self, input: BudgetImpact) -> Result<BudgetPreview, String>` |
| `path, locale?` | `switch_workspace` → `pub fn switch_workspace_to(&self, selected: &Path) -> Result<bool, String>` |

### Asynchronous commands

| JSON key names | WorkspaceHost method |
| --- | --- |
| `{}` | `pub fn sync_latest_fx_rates(&self) -> impl Future<Output = Result<SyncFxRatesResultDto, String>> + Send` |
| `{}` | `pub fn get_git_backup_status(&self) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send` |
| `allowNested` | `pub fn init_git_backup(&self, allow_nested: bool) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send` |
| `settings` | `pub fn update_git_backup_settings(&self, settings: GitBackupSettingsDto) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send` |
| `{}` | `pub fn sync_git_backup_now(&self) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send` |
| `action` | `pub fn resolve_git_conflict(&self, action: GitResolutionActionDto) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send` |

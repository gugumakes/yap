//! JSON boundary used by in-process clients. Only the outer argument object
//! is defined here. Nested inputs and results share the desktop DTOs.
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{dto::*, PinnedAsyncSession, WorkspaceHost};

fn decode<'a, T: Deserialize<'a>>(cmd: &str, args: &'a str) -> Result<T, String> {
    let args = args.trim();
    let args = if args.is_empty() { "{}" } else { args };
    if !args.starts_with('{') {
        return Err(format!("{cmd}: expected a JSON argument object"));
    }
    serde_json::from_str(args).map_err(|e| format!("{cmd}: {e}"))
}

fn encode(value: impl Serialize) -> Result<String, String> {
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SummaryArgs {
    #[serde(rename = "locale")]
    _locale: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SwitchArgs {
    path: PathBuf,
    #[serde(rename = "locale")]
    _locale: Option<String>,
}

// Each declaration produces both the exact command name and its argument
// deserializer. The typed call checks argument order and types at compile time.
macro_rules! commands {
    (
        sync { $( $sync:ident ( $( $skey:ident : $sty:ty ),* ); )* }
        async { $( $async:ident ( $( $akey:ident : $aty:ty ),* ); )* }
    ) => {
        #[cfg(test)]
        const SYNC_COMMANDS: &[&str] = &["get_workspace_summary", "switch_workspace", $(stringify!($sync)),*];
        #[cfg(test)]
        const ASYNC_COMMANDS: &[&str] = &[$(stringify!($async)),*];

        pub fn is_async_command(cmd: &str) -> bool {
            matches!(cmd, $(stringify!($async))|*)
        }

        pub fn dispatch_sync(host: &WorkspaceHost, cmd: &str, args_json: &str) -> Result<String, String> {
            match cmd {
                "get_workspace_summary" => {
                    decode::<SummaryArgs>(cmd, args_json)?;
                    encode(host.get_workspace_summary()?)
                }
                "switch_workspace" => {
                    let args: SwitchArgs = decode(cmd, args_json)?;
                    encode(host.switch_workspace_to(&args.path)?)
                }
                $(stringify!($sync) => {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct Args { $( $skey: $sty, )* }
                    let Args { $( $skey, )* } = decode(cmd, args_json)?;
                    encode(host.$sync($( $skey ),*)?)
                })*
                _ if is_async_command(cmd) => Err(format!("{cmd} requires dispatch_async")),
                _ => Err(format!("Unknown command: {cmd}")),
            }
        }

        /// Consume an operation registered by WorkspaceHost::begin_async_op before enqueueing.
        pub async fn dispatch_async_pinned(
            session: PinnedAsyncSession,
            cmd: &str,
            args_json: &str,
        ) -> Result<String, String> {
            match cmd {
                $(stringify!($async) => {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct Args { $( $akey: $aty, )* }
                    let Args { $( $akey, )* } = decode(cmd, args_json)?;
                    encode(session.$async($( $akey ),*).await?)
                })*
                _ => Err(format!("Unknown async command: {cmd}")),
            }
        }
    };
}

/// Awaitable like an async fn, but registers on construction, before first poll.
/// When constructing the call *inside* a spawned task, pin outside that task
/// with begin_async_op and pass the guard to dispatch_async_pinned instead.
pub fn dispatch_async<'a>(
    host: Arc<WorkspaceHost>,
    cmd: &'a str,
    args_json: &'a str,
) -> impl Future<Output = Result<String, String>> + Send + 'a {
    let operation = (cmd != "switch_workspace").then(|| host.begin_async_op());
    async move {
        if let Some(session) = operation {
            return dispatch_async_pinned(session?, cmd, args_json).await;
        }
        let args: SwitchArgs = decode(cmd, args_json)?;
        let switched = tokio::task::spawn_blocking(move || host.switch_workspace_to(&args.path))
            .await
            .map_err(|e| e.to_string())??;
        encode(switched)
    }
}

commands! {
    sync {
        get_overview(
            as_of_date: Option<IsoDate>,
            month: Option<String>,
            filter: Option<RegisterFilter>,
            range_months: Option<u32>
        );
        get_cashflow_analytics(
            as_of_date: Option<IsoDate>,
            filter: Option<RegisterFilter>,
            range_months: Option<u32>,
            sankey_depth: Option<u8>
        );
        get_hierarchy_breakdown(
            as_of_date: Option<IsoDate>,
            filter: Option<RegisterFilter>,
            root_type: AccountRootTypeDto
        );
        get_net_worth_analytics(
            as_of_date: Option<IsoDate>,
            filter: Option<RegisterFilter>,
            range_months: Option<u32>,
            group_by: NetWorthGroupByDto
        );
        get_activity_analytics(
            as_of_date: Option<IsoDate>,
            filter: Option<RegisterFilter>,
            year: Option<i32>,
            dimension: ActivityDimensionDto,
            selected_project: Option<String>,
            upcoming_months: Option<u32>
        );
        get_fx_history(currency: String, as_of_date: Option<IsoDate>, range_months: Option<u32>);
        get_account_tree(as_of_date: Option<IsoDate>, filter: Option<RegisterFilter>);
        query_register(request: RegisterPageRequestDto);
        get_register_archive_index(request: RegisterArchiveIndexRequestDto);
        get_register_filter_options(filter: RegisterFilter, as_of_date: Option<IsoDate>);
        get_autocomplete_catalog();
        upsert_transaction(expected_version: u64, input: RawTransaction);
        create_transactions_batch(expected_version: u64, input: CreateTransactionsBatchInputDto);
        delete_transaction(expected_version: u64, id: EntityIdDto);
        create_balance_assertion(input: RawBalanceAssertion);
        delete_balance_assertion(id: EntityIdDto);
        undo_last_action();
        redo_last_action();
        reload_workspace();
        auto_balance_postings(request: AutoBalanceRequestDto);
        open_workspace_in_terminal();
        open_workspace_in_folder();
        get_budget_overview(as_of_date: Option<IsoDate>);
        get_budget_cash_flow(input: BudgetCashFlowRequest);
        get_budget_cash_activity(input: BudgetCashActivityRequest);
        get_budget_allocations(filter: Option<BudgetAllocationFilterDto>);
        upsert_project(input: RawProject);
        upsert_project_with_caps(input: UpsertProjectWithCapsInputDto);
        preview_close_project(input: PreviewCloseProjectInputDto);
        close_project(expected_version: u64, input: CloseProjectInputDto);
        set_accounts_on_budget(
            expected_version: u64,
            updates: Vec<AccountOnBudgetUpdateDto>,
            budget_start_date: Option<IsoDate>
        );
        set_budget_start_date(expected_version: u64, start_date: Option<IsoDate>);
        upsert_budget_envelope(expected_version: u64, input: RawBudgetEnvelope);
        delete_budget_envelope(expected_version: u64, id: EntityIdDto);
        upsert_project_budget_cap(input: RawProjectBudgetCap);
        delete_project_budget_cap(project: String, currency: String);
        upsert_budget_allocation(expected_version: u64, input: RawBudgetAllocation);
        delete_budget_allocation(expected_version: u64, id: EntityIdDto);
        create_budget_allocations_batch(
            expected_version: u64,
            allocations: Vec<RawBudgetAllocation>,
            description: Option<String>
        );
        get_budget_resolution_items(input: ResolutionFilter);
        preview_budget_resolution(input: ResolutionRequest);
        apply_budget_resolution(input: ResolutionRequest);
        preview_budget_impact(input: BudgetImpact);
    }
    async {
        sync_latest_fx_rates();
        get_git_backup_status();
        init_git_backup(allow_nested: bool);
        update_git_backup_settings(settings: GitBackupSettingsDto);
        sync_git_backup_now();
        resolve_git_conflict(action: GitResolutionActionDto);
    }
}

#[cfg(test)]
mod tests;

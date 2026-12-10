//! Tauri v2 typed IPC commands (`tauri-specta`) matching `src/api/client.ts` & `src/api/types.ts`.
//!
//! Each command borrows the active workspace for its full duration, including asynchronous FX sync.
//!
//! Snapshot & validity events (`ledger:snapshot-published`, `ledger:validity-changed`) are emitted
//! authoritatively via `WorkspaceManager::subscribe(...)` in `lib.rs`.

use std::sync::{Arc, Mutex, OnceLock};

use chrono::{Local, NaiveDate};
use ledger_core::{EntityId, Ledger, ValuationConfig};
use ledger_workspace::{
    prices_rel_path_for_date, WorkspaceConfig, WorkspaceError, WorkspaceManager,
};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::dto::{
    validate_safe_int, AccountTreeNodeDto, AutoBalanceOutcomeDto, AutoBalanceRequestDto,
    AutocompleteCatalogDto, BatchMutationResultDto, CreateTransactionsBatchInputDto, EntityIdDto,
    IsoDate, MutationResultDto, OverviewDto, RawBalanceAssertion, RawTransaction,
    RegisterArchiveIndexDto, RegisterArchiveIndexRequestDto, RegisterFilter,
    RegisterFilterOptionsDto, RegisterPageRequestDto, RegisterPageResponseDto,
    SyncFxRatesResultDto, UndoRedoResultDto, WorkspaceSummaryDto,
};
use crate::fx_sync::{collect_workspace_fx_currencies, fetch_latest_fx_rates, FetchedFxBatch};
use crate::mapper::{
    build_autocomplete_catalog, build_overview_with_aggregation, compute_dashboard_aggregation,
    format_iso_date, parse_iso_date, query_register_archive_index, query_register_page,
    DashboardAggregation,
};
use crate::desktop_workspace::{preference_path, DesktopWorkspaces};

pub const EVENT_SNAPSHOT_PUBLISHED: &str = "ledger:snapshot-published";
pub const EVENT_VALIDITY_CHANGED: &str = "ledger:validity-changed";

fn default_as_of_date() -> NaiveDate {
    Local::now().date_naive()
}

/// The overview and account tree are requested together. Keep their most recent
/// shared aggregation and the workspace FX currencies for the current snapshot.
#[derive(Default)]
pub(crate) struct DashboardCache {
    aggregation: Mutex<Option<Arc<CachedDashboardAggregation>>>,
    currencies: Mutex<Option<CachedFxCurrencies>>,
}

struct CachedDashboardAggregation {
    version: u64,
    as_of: NaiveDate,
    filter: RegisterFilter,
    summary: OnceLock<Result<DashboardAggregation, String>>,
}

impl CachedDashboardAggregation {
    fn summary(&self) -> &DashboardAggregation {
        self.summary
            .get()
            .and_then(|result| result.as_ref().ok())
            .expect("the cache returns only successful aggregations")
    }
}

struct CachedFxCurrencies {
    version: u64,
    display_currency: String,
    codes: Arc<[String]>,
}

impl DashboardCache {
    fn get(
        &self,
        version: u64,
        ledger: &Ledger,
        as_of: NaiveDate,
        filter: Option<&RegisterFilter>,
    ) -> Result<Option<Arc<CachedDashboardAggregation>>, String> {
        let Some(filter) = filter.filter(|filter| {
            filter.has_slice_predicates()
                || (filter.date_from.is_some() && filter.date_to.is_some())
        }) else {
            return Ok(None);
        };
        let cached = {
            let mut entry = self.aggregation.lock().expect("dashboard cache poisoned");
            if !entry.as_ref().is_some_and(|cached| {
                cached.version == version && cached.as_of == as_of && cached.filter == *filter
            }) {
                *entry = Some(Arc::new(CachedDashboardAggregation {
                    version,
                    as_of,
                    filter: filter.clone(),
                    summary: OnceLock::new(),
                }));
            }
            Arc::clone(entry.as_ref().expect("cached dashboard aggregation"))
        };
        // Only callers of this same aggregation wait on the computation.
        cached
            .summary
            .get_or_init(|| compute_dashboard_aggregation(ledger, filter, as_of))
            .as_ref()
            .map_err(Clone::clone)?;
        Ok(Some(cached))
    }

    fn fx_currencies(
        &self,
        version: u64,
        ledger: &Ledger,
        display_currency: &str,
    ) -> Arc<[String]> {
        let mut entry = self.currencies.lock().expect("FX currency cache poisoned");
        if let Some(cached) = entry.as_ref().filter(|cached| {
            cached.version == version && cached.display_currency == display_currency
        }) {
            return Arc::clone(&cached.codes);
        }
        let codes = Arc::from(collect_workspace_fx_currencies(ledger, display_currency));
        *entry = Some(CachedFxCurrencies {
            version,
            display_currency: display_currency.to_owned(),
            codes: Arc::clone(&codes),
        });
        codes
    }
}

#[cfg(test)]
#[test]
fn dashboard_slice_cache_reuses_only_matching_queries() {
    let ledger = Ledger::build(Default::default()).unwrap();
    let date = NaiveDate::from_ymd_opt(2026, 5, 31).unwrap();
    let filter = RegisterFilter {
        account_prefix: Some("Expenses".into()),
        ..Default::default()
    };
    let cache = DashboardCache::default();
    let read = |version, date, filter: &RegisterFilter| {
        cache
            .get(version, &ledger, date, Some(filter))
            .unwrap()
            .unwrap()
    };
    let first = read(1, date, &filter);
    assert!(Arc::ptr_eq(&first, &read(1, date, &filter)));

    let updated = read(2, date, &filter);
    assert!(!Arc::ptr_eq(&first, &updated));
    let date_changed = read(2, date.pred_opt().unwrap(), &filter);
    assert!(!Arc::ptr_eq(&updated, &date_changed));
    let filter_changed = RegisterFilter {
        account_prefix: Some("Assets".into()),
        ..filter
    };
    assert!(!Arc::ptr_eq(
        &date_changed,
        &read(2, date.pred_opt().unwrap(), &filter_changed)
    ));

    let bounded = RegisterFilter {
        date_from: date.pred_opt(),
        date_to: Some(date),
        ..Default::default()
    };
    let period = read(2, date, &bounded);
    assert!(matches!(period.summary(), DashboardAggregation::Period(_)));
    assert!(Arc::ptr_eq(&period, &read(2, date, &bounded)));
    let open_ended = RegisterFilter {
        date_to: None,
        ..bounded
    };
    assert!(cache
        .get(2, &ledger, date, Some(&open_ended))
        .unwrap()
        .is_none());
}

#[cfg(test)]
#[test]
fn fx_currency_cache_is_scoped_to_snapshot_and_display_currency() {
    let ledger_with_currency = |currency: &str| {
        Ledger::build(ledger_core::LedgerData {
            accounts: vec![ledger_core::RawAccount {
                name: "Assets:Bank".into(),
                root_type: ledger_core::AccountType::Assets,
                open_date: NaiveDate::from_ymd_opt(2026, 1, 1).unwrap(),
                close_date: None,
                allowed_currencies: Some(vec![currency.into()]),
            }],
            ..Default::default()
        })
        .unwrap()
    };
    let usd = ledger_with_currency("USD");
    let eur = ledger_with_currency("EUR");
    let cache = DashboardCache::default();
    let first = cache.fx_currencies(1, &usd, "CNY");
    assert_eq!(&*first, &["USD"]);
    assert!(Arc::ptr_eq(&first, &cache.fx_currencies(1, &usd, "CNY")));
    assert!(cache.fx_currencies(1, &usd, "USD").is_empty());
    assert_eq!(&*cache.fx_currencies(2, &eur, "CNY"), &["EUR"]);
}

fn with_readable_ledger<R>(
    manager: &WorkspaceManager,
    f: impl FnOnce(u64, &Ledger, &WorkspaceConfig) -> Result<R, String>,
) -> Result<R, String> {
    manager.with_state(|state| {
        let version = state.version;
        let (ledger, config) = match (state.ledger.as_ref(), state.config.as_ref()) {
            (Some(l), Some(c)) => (l, c),
            _ => {
                let msgs: Vec<String> = state
                    .status
                    .errors()
                    .map(|d| format!("[{}] {}", d.code, d.message))
                    .collect();
                return Err(if msgs.is_empty() {
                    "workspace has no readable ledger".to_string()
                } else {
                    format!("workspace invalid with no LKG snapshot: {}", msgs.join("; "))
                });
            }
        };
        f(version, ledger, config)
    })
}

pub fn workspace_summary(manager: &WorkspaceManager) -> WorkspaceSummaryDto {
    manager.with_state(|state| {
        let status = state.status.clone();
        let display_currency = state
            .config
            .as_ref()
            .map(|c| c.display_currency.clone())
            .unwrap_or_else(|| "CNY".to_string());
        let (tx_count, balance_assertion_count) = match state.ledger.as_ref() {
            Some(ledger) => (
                ledger.live_tx_count() as u32,
                ledger.balance_assertions().len() as u32,
            ),
            None => (0, 0),
        };
        let can_undo = status.is_valid && manager.can_undo();
        let can_redo = status.is_valid && manager.can_redo();

        let owner_config = state.config.as_ref().filter(|config| config.owner_mode);

        WorkspaceSummaryDto {
            workspace_path: manager.root().display().to_string(),
            display_currency,
            snapshot_version: state.version,
            tx_count,
            balance_assertion_count,
            can_undo,
            can_redo,
            undo_label: if can_undo { manager.undo_label() } else { None },
            redo_label: if can_redo { manager.redo_label() } else { None },
            owner_mode: owner_config.is_some(),
            owner_emojis: owner_config
                .map(|config| config.owner_emojis.clone())
                .unwrap_or_default(),
            health: status,
        }
    })
}

pub fn overview(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
) -> Result<OverviewDto, String> {
    overview_filtered(manager, as_of_date, month, None)
}

pub fn overview_filtered(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
    filter: Option<&RegisterFilter>,
) -> Result<OverviewDto, String> {
    overview_with_cache(manager, as_of_date, month, filter, None)
}

fn overview_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
    filter: Option<&RegisterFilter>,
    cache: Option<&DashboardCache>,
) -> Result<OverviewDto, String> {
    with_readable_ledger(manager, |version, ledger, cfg| {
        let date = match as_of_date.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_iso_date(s, "asOfDate")?,
            _ => default_as_of_date(),
        };
        let as_of = filter.and_then(|filter| filter.date_to).unwrap_or(date);
        let (aggregation, currencies) = match cache {
            Some(cache) => (
                cache.get(version, ledger, as_of, filter)?,
                Some(cache.fx_currencies(version, ledger, &cfg.display_currency)),
            ),
            None => (None, None),
        };
        let mut valuation = ValuationConfig::new(&cfg.display_currency, cfg.display_precision);
        valuation.stale_after_days = cfg.fx_stale_days.unwrap_or(7);
        build_overview_with_aggregation(
            ledger,
            date,
            month,
            filter,
            &valuation,
            aggregation
                .as_deref()
                .map(CachedDashboardAggregation::summary),
            currencies.as_deref(),
        )
    })
}

pub fn account_tree(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
) -> Result<Vec<AccountTreeNodeDto>, String> {
    account_tree_filtered(manager, as_of_date, None)
}

pub fn account_tree_filtered(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
) -> Result<Vec<AccountTreeNodeDto>, String> {
    account_tree_with_cache(manager, as_of_date, filter, None)
}

fn account_tree_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
    cache: Option<&DashboardCache>,
) -> Result<Vec<AccountTreeNodeDto>, String> {
    with_readable_ledger(manager, |version, ledger, _| {
        let fallback = match as_of_date.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => parse_iso_date(s, "asOfDate")?,
            _ => default_as_of_date(),
        };
        let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(fallback);
        let tree = if let (Some(cache), Some(filter)) = (cache, filter) {
            if let Some(aggregation) = cache.get(version, ledger, effective_as_of, Some(filter))? {
                match aggregation.summary() {
                    DashboardAggregation::Filtered(slice) => ledger.build_account_tree_for_slice(
                        effective_as_of,
                        filter,
                        &slice.balances,
                    ),
                    DashboardAggregation::Period(activity) => {
                        ledger.build_account_tree_for_period(effective_as_of, &activity.period)
                    }
                }
            } else {
                ledger.build_account_tree_filtered(effective_as_of, Some(filter))
            }
        } else {
            ledger.build_account_tree_filtered(effective_as_of, filter)
        };
        tree.map_err(|e| format!("failed to build account tree at {effective_as_of}: {e}"))
    })
}

pub fn register_page(
    manager: &WorkspaceManager,
    request: &RegisterPageRequestDto,
) -> Result<RegisterPageResponseDto, String> {
    with_readable_ledger(manager, |version, ledger, _| {
        query_register_page(ledger, version, request)
    })
}

pub fn register_archive_index(
    manager: &WorkspaceManager,
    request: &RegisterArchiveIndexRequestDto,
) -> Result<RegisterArchiveIndexDto, String> {
    with_readable_ledger(manager, |version, ledger, _| {
        Ok(query_register_archive_index(ledger, version, request))
    })
}

pub fn autocomplete_catalog(manager: &WorkspaceManager) -> Result<AutocompleteCatalogDto, String> {
    with_readable_ledger(manager, |_, ledger, cfg| {
        Ok(build_autocomplete_catalog(ledger, &cfg.display_currency))
    })
}

pub fn auto_balance(request: &AutoBalanceRequestDto) -> AutoBalanceOutcomeDto {
    ledger_core::auto_balance_draft(request)
}

fn normalize_tx_input(manager: &WorkspaceManager, tx: &mut RawTransaction, preserve_seq: bool) {
    if preserve_seq && !tx.id.is_unassigned() && tx.seq.is_none() {
        tx.seq = manager
            .with_ledger(|ledger| ledger.transaction_by_id(tx.id).and_then(|t| t.seq))
            .flatten();
    }
    tx.project = tx.project.take().filter(|s| !s.trim().is_empty());
    for p in &mut tx.postings {
        p.payee = p.payee.take().filter(|s| !s.trim().is_empty());
        p.memo = p.memo.take().filter(|s| !s.trim().is_empty());
        let mut norm_links = Vec::with_capacity(p.links.len());
        for raw in p.links.drain(..) {
            let trimmed = raw.trim().trim_start_matches('^');
            if !trimmed.is_empty() && !norm_links.iter().any(|existing| existing == trimmed) {
                norm_links.push(trimmed.to_owned());
            }
        }
        p.links = norm_links;
    }
}

pub fn save_transaction(
    manager: &WorkspaceManager,
    mut tx: RawTransaction,
) -> Result<MutationResultDto, String> {
    let is_update = !tx.id.is_unassigned();
    normalize_tx_input(manager, &mut tx, is_update);
    let outcome = if is_update {
        manager
            .update_transaction(tx)
            .map_err(|e| e.to_string())?
    } else {
        manager
            .create_transaction(tx)
            .map_err(|e| e.to_string())?
    };
    validate_safe_int(outcome.version, "snapshotVersion")?;
    if let Some(id) = outcome.entity_id {
        validate_safe_int(id, "entityId")?;
    }
    Ok(MutationResultDto {
        snapshot_version: outcome.version,
        entity_id: outcome.entity_id,
        summary: workspace_summary(manager),
    })
}

pub fn save_transactions_batch(
    manager: &WorkspaceManager,
    mut input: CreateTransactionsBatchInputDto,
) -> Result<BatchMutationResultDto, String> {
    if let Some(ref mut src) = input.source_tx_update {
        normalize_tx_input(manager, src, true);
    }
    for tx in &mut input.transactions {
        tx.id = EntityId::UNASSIGNED;
        normalize_tx_input(manager, tx, false);
    }
    let outcome = manager
        .create_transactions_batch(input.source_tx_update, input.transactions, input.description)
        .map_err(|e| e.to_string())?;
    validate_safe_int(outcome.version, "snapshotVersion")?;
    for &id in &outcome.entity_ids {
        validate_safe_int(id, "entityId")?;
    }
    if let Some(src_id) = outcome.updated_source_id {
        validate_safe_int(src_id, "updatedSourceId")?;
    }
    Ok(BatchMutationResultDto {
        snapshot_version: outcome.version,
        entity_ids: outcome.entity_ids,
        updated_source_id: outcome.updated_source_id,
        summary: workspace_summary(manager),
    })
}

pub fn remove_transaction(
    manager: &WorkspaceManager,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let outcome = manager
        .delete_transaction(id)
        .map_err(|e| e.to_string())?;
    validate_safe_int(outcome.version, "snapshotVersion")?;
    Ok(MutationResultDto {
        snapshot_version: outcome.version,
        entity_id: outcome.entity_id,
        summary: workspace_summary(manager),
    })
}

pub fn add_balance_assertion(
    manager: &WorkspaceManager,
    mut input: RawBalanceAssertion,
) -> Result<MutationResultDto, String> {
    input.id = EntityId::UNASSIGNED;
    let outcome = manager
        .upsert_balance_assertion(input)
        .map_err(|e| e.to_string())?;
    validate_safe_int(outcome.version, "snapshotVersion")?;
    if let Some(id) = outcome.entity_id {
        validate_safe_int(id, "entityId")?;
    }
    Ok(MutationResultDto {
        snapshot_version: outcome.version,
        entity_id: outcome.entity_id,
        summary: workspace_summary(manager),
    })
}

pub fn remove_balance_assertion(
    manager: &WorkspaceManager,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let outcome = manager
        .delete_balance_assertion(id)
        .map_err(|e| e.to_string())?;
    validate_safe_int(outcome.version, "snapshotVersion")?;
    Ok(MutationResultDto {
        snapshot_version: outcome.version,
        entity_id: outcome.entity_id,
        summary: workspace_summary(manager),
    })
}

pub fn undo(manager: &WorkspaceManager) -> Result<UndoRedoResultDto, String> {
    match manager.undo() {
        Ok(_) => Ok(UndoRedoResultDto {
            applied: true,
            conflict_reason: None,
            summary: workspace_summary(manager),
        }),
        Err(
            err @ (WorkspaceError::UndoPreconditionFailed { .. }
            | WorkspaceError::NothingToUndo
            | WorkspaceError::WorkspaceInvalid { .. }),
        ) => Ok(UndoRedoResultDto {
            applied: false,
            conflict_reason: Some(err.to_string()),
            summary: workspace_summary(manager),
        }),
        Err(e) => Err(e.to_string()),
    }
}

pub fn redo(manager: &WorkspaceManager) -> Result<UndoRedoResultDto, String> {
    match manager.redo() {
        Ok(_) => Ok(UndoRedoResultDto {
            applied: true,
            conflict_reason: None,
            summary: workspace_summary(manager),
        }),
        Err(
            err @ (WorkspaceError::UndoPreconditionFailed { .. }
            | WorkspaceError::NothingToRedo
            | WorkspaceError::WorkspaceInvalid { .. }),
        ) => Ok(UndoRedoResultDto {
            applied: false,
            conflict_reason: Some(err.to_string()),
            summary: workspace_summary(manager),
        }),
        Err(e) => Err(e.to_string()),
    }
}

pub fn reload(manager: &WorkspaceManager) -> Result<WorkspaceSummaryDto, String> {
    let _ = manager.reload_from_disk();
    Ok(workspace_summary(manager))
}

pub fn apply_synced_fx_batch(
    manager: &WorkspaceManager,
    today: NaiveDate,
    display_currency: &str,
    batch: FetchedFxBatch,
) -> Result<SyncFxRatesResultDto, String> {
    let date_str = format_iso_date(today);
    let price_file = prices_rel_path_for_date(today);
    let synced_count = batch.quotes_to_write.len() as u32;

    let snapshot_version = if batch.quotes_to_write.is_empty() {
        manager.with_state(|state| state.version)
    } else {
        let label = format!("Sync {synced_count} FX rates for {date_str}");
        let outcome = manager
            .upsert_prices(batch.quotes_to_write, Some(label))
            .map_err(|e| e.to_string())?;
        validate_safe_int(outcome.version, "snapshotVersion")?;
        outcome.version
    };

    Ok(SyncFxRatesResultDto {
        date: date_str,
        display_currency: display_currency.to_owned(),
        price_file,
        provider: batch.provider,
        synced_count,
        missing_currencies: batch.missing_currencies,
        rates: batch.rates,
        snapshot_version,
        summary: workspace_summary(manager),
    })
}

pub async fn sync_fx_rates(manager: &WorkspaceManager) -> Result<SyncFxRatesResultDto, String> {
    let (display_currency, target_currencies) = manager.with_state(|state| {
        if !state.status.is_valid {
            return Err("workspace is invalid; mutations are locked".to_string());
        }
        let (ledger, config) = match (state.ledger.as_ref(), state.config.as_ref()) {
            (Some(l), Some(c)) => (l, c),
            _ => return Err("workspace has no readable ledger".to_string()),
        };
        let display_currency = config.display_currency.clone();
        let currencies = collect_workspace_fx_currencies(ledger, &display_currency);
        Ok((display_currency, currencies))
    })?;

    let today = default_as_of_date();
    let batch = fetch_latest_fx_rates(&display_currency, &target_currencies, today).await?;
    apply_synced_fx_batch(manager, today, &display_currency, batch)
}

#[tauri::command]
#[specta::specta]
pub fn get_workspace_summary(
    state: State<'_, DesktopWorkspaces>,
) -> Result<WorkspaceSummaryDto, String> {
    Ok(workspace_summary(&state.current()?.manager))
}

#[tauri::command]
#[specta::specta]
pub fn get_overview(
    state: State<'_, DesktopWorkspaces>,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
    filter: Option<RegisterFilter>,
) -> Result<OverviewDto, String> {
    let state = state.current()?;
    overview_with_cache(
        &state.manager,
        as_of_date,
        month,
        filter.as_ref(),
        Some(&state.dashboard_cache),
    )
}

#[tauri::command]
#[specta::specta]
pub fn get_account_tree(
    state: State<'_, DesktopWorkspaces>,
    as_of_date: Option<IsoDate>,
    filter: Option<RegisterFilter>,
) -> Result<Vec<AccountTreeNodeDto>, String> {
    let state = state.current()?;
    account_tree_with_cache(
        &state.manager,
        as_of_date,
        filter.as_ref(),
        Some(&state.dashboard_cache),
    )
}

#[tauri::command]
#[specta::specta]
pub fn query_register(
    state: State<'_, DesktopWorkspaces>,
    request: RegisterPageRequestDto,
) -> Result<RegisterPageResponseDto, String> {
    register_page(&state.current()?.manager, &request)
}

#[tauri::command]
#[specta::specta]
pub fn get_register_archive_index(
    state: State<'_, DesktopWorkspaces>,
    request: RegisterArchiveIndexRequestDto,
) -> Result<RegisterArchiveIndexDto, String> {
    register_archive_index(&state.current()?.manager, &request)
}

#[tauri::command]
#[specta::specta]
pub fn get_register_filter_options(
    state: State<'_, DesktopWorkspaces>,
    filter: RegisterFilter,
    as_of_date: Option<IsoDate>,
) -> Result<RegisterFilterOptionsDto, String> {
    let cutoff = as_of_date
        .as_deref()
        .map(|s| parse_iso_date(s, "asOfDate"))
        .transpose()?;
    with_readable_ledger(&state.current()?.manager, |_, ledger, _| {
        Ok(crate::mapper::register_filter_options(
            ledger, &filter, cutoff,
        ))
    })
}

#[tauri::command]
#[specta::specta]
pub fn get_autocomplete_catalog(
    state: State<'_, DesktopWorkspaces>,
) -> Result<AutocompleteCatalogDto, String> {
    autocomplete_catalog(&state.current()?.manager)
}

#[tauri::command]
#[specta::specta]
pub fn upsert_transaction(
    state: State<'_, DesktopWorkspaces>,
    input: RawTransaction,
) -> Result<MutationResultDto, String> {
    save_transaction(&state.current()?.manager, input)
}

#[tauri::command]
#[specta::specta]
pub fn create_transactions_batch(
    state: State<'_, DesktopWorkspaces>,
    input: CreateTransactionsBatchInputDto,
) -> Result<BatchMutationResultDto, String> {
    save_transactions_batch(&state.current()?.manager, input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_transaction(
    state: State<'_, DesktopWorkspaces>,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    remove_transaction(&state.current()?.manager, id)
}

#[tauri::command]
#[specta::specta]
pub fn create_balance_assertion(
    state: State<'_, DesktopWorkspaces>,
    input: RawBalanceAssertion,
) -> Result<MutationResultDto, String> {
    add_balance_assertion(&state.current()?.manager, input)
}

#[tauri::command]
#[specta::specta]
pub fn delete_balance_assertion(
    state: State<'_, DesktopWorkspaces>,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    remove_balance_assertion(&state.current()?.manager, id)
}

#[tauri::command]
#[specta::specta]
pub fn undo_last_action(state: State<'_, DesktopWorkspaces>) -> Result<UndoRedoResultDto, String> {
    undo(&state.current()?.manager)
}

#[tauri::command]
#[specta::specta]
pub fn redo_last_action(state: State<'_, DesktopWorkspaces>) -> Result<UndoRedoResultDto, String> {
    redo(&state.current()?.manager)
}

#[tauri::command]
#[specta::specta]
pub fn reload_workspace(
    state: State<'_, DesktopWorkspaces>,
) -> Result<WorkspaceSummaryDto, String> {
    reload(&state.current()?.manager)
}

#[tauri::command]
#[specta::specta]
pub fn auto_balance_postings(
    request: AutoBalanceRequestDto,
) -> Result<AutoBalanceOutcomeDto, String> {
    Ok(auto_balance(&request))
}

#[tauri::command]
#[specta::specta]
pub async fn sync_latest_fx_rates(
    state: State<'_, DesktopWorkspaces>,
) -> Result<SyncFxRatesResultDto, String> {
    sync_fx_rates(&state.current()?.manager).await
}

#[tauri::command]
#[specta::specta]
pub async fn switch_workspace(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(mobile)]
    return Err("Workspace selection requires a desktop window.".into());

    #[cfg(desktop)]
    tauri::async_runtime::spawn_blocking(move || {
        let state = window.state::<DesktopWorkspaces>();
        let directory = state.current()?.manager.root().to_owned();
        let Some(selected) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Open workspace or choose an empty folder")
            .set_directory(directory)
            .blocking_pick_folder()
        else {
            return Ok(false);
        };
        let root = selected.into_path().map_err(|e| e.to_string())?;
        let app = window.app_handle();
        state.switch_to(&root, &preference_path(app)?, |session| {
            crate::subscribe_workspace(session, app);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

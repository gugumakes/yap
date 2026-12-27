//! Ledger operations, snapshot-scoped caches and typed host methods.
mod refund;

use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};

use chrono::{Local, NaiveDate};
use ledger_core::{EntityId, Ledger, ValuationConfig};
use ledger_workspace::{
    prices_rel_path_for_date, WorkspaceConfig, WorkspaceError, WorkspaceManager,
};

use crate::budget_cash_flow::{self, CashFlowIndex};
use crate::dto::{
    validate_safe_int, AccountOnBudgetUpdateDto, AccountRootTypeDto, AccountTreeNodeDto,
    ActivityAnalyticsDto, ActivityDimensionDto, AutoBalanceOutcomeDto, AutoBalanceRequestDto,
    AutocompleteCatalogDto, BatchMutationResultDto, BudgetAllocationDto, BudgetAllocationFilterDto,
    BudgetCashActivityRequest, BudgetCashActivityResponse, BudgetCashFlowRequest,
    BudgetCashFlowResponse, BudgetEnvelopeEvaluationDto, BudgetOverviewDto, CashflowAnalyticsDto,
    CloseProjectInputDto, CreateTransactionsBatchInputDto, EntityIdDto, FxHistoryDto,
    GitBackupSettingsDto, GitBackupStatusDto, GitResolutionActionDto, HierarchyBreakdownDto,
    IsoDate, MutationResultDto, NetWorthAnalyticsDto, NetWorthGroupByDto, OverviewDto,
    PreviewCloseProjectInputDto, RawBalanceAssertion, RawBudgetAllocation, RawBudgetEnvelope,
    RawProject, RawProjectBudgetCap, RawTransaction, RegisterArchiveIndexDto,
    RegisterArchiveIndexRequestDto, RegisterFilter, RegisterFilterOptionsDto,
    RegisterPageRequestDto, RegisterPageResponseDto, SyncFxRatesResultDto, UndoRedoResultDto,
    UpsertProjectWithCapsInputDto, WorkspaceSummaryDto,
};
use crate::fx_sync::{collect_workspace_fx_currencies, fetch_latest_fx_rates, FetchedFxBatch};
use crate::git_backup::external::{
    open_workspace_in_folder as launch_workspace_folder,
    open_workspace_in_terminal as launch_workspace_terminal,
};
use crate::mapper::{
    build_activity_analytics, build_autocomplete_catalog, build_budget_overview,
    build_cashflow_analytics, build_close_project_preview, build_fx_history,
    build_hierarchy_breakdown, build_net_worth_analytics, build_overview_with_aggregation,
    compute_dashboard_aggregation, format_iso_date, parse_iso_date, query_budget_allocations,
    query_register_archive_index, query_register_page, DashboardAggregation,
};
use crate::dto::{
    CatalogReadRequest, CatalogReadResponse, DashboardReadRequest, DashboardReadResponse,
    VersionedRead,
};
use crate::{AppError, AppState, PinnedAsyncSession, WorkspaceHost};

fn default_as_of_date() -> NaiveDate {
    Local::now().date_naive()
}

/// The overview, account tree, and budget overview share snapshot-versioned caches.
#[derive(Default)]
pub(crate) struct DashboardCache {
    aggregation: Mutex<Option<Arc<CachedDashboardAggregation>>>,
    currencies: Mutex<Option<Arc<CachedFxCurrencies>>>,
    budget_overviews: Mutex<(u64, BoundedSlotList<NaiveDate, Arc<CachedBudget>>)>,
}

// Keep only the derived data needed by the three readers. The full settlement
// history in BudgetSnapshot can be much larger than the overview itself.
struct CachedBudget {
    overview: BudgetOverviewDto,
    cash_flow: Result<CashFlowIndex, String>,
    conflicts: std::collections::HashSet<EntityId>,
}

struct CachedDashboardAggregation {
    version: u64,
    as_of: NaiveDate,
    filter: RegisterFilter,
    range_months: Option<u32>,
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
    codes: OnceLock<Arc<[String]>>,
}

impl DashboardCache {
    fn get(
        &self,
        version: u64,
        ledger: &Ledger,
        as_of: NaiveDate,
        filter: Option<&RegisterFilter>,
        range_months: Option<u32>,
        match_range_months: bool,
    ) -> Result<Option<Arc<CachedDashboardAggregation>>, String> {
        let Some(filter) = filter.filter(|filter| {
            filter.has_slice_predicates()
                || (filter.date_from.is_some() && filter.date_to.is_some())
        }) else {
            return Ok(None);
        };
        let cached = {
            let mut entry = self
                .aggregation
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            if !entry.as_ref().is_some_and(|cached| {
                cached.version == version
                    && cached.as_of == as_of
                    && cached.filter == *filter
                    && (!match_range_months || cached.range_months == range_months)
            }) {
                *entry = Some(Arc::new(CachedDashboardAggregation {
                    version,
                    as_of,
                    filter: filter.clone(),
                    range_months,
                    summary: OnceLock::new(),
                }));
            }
            Arc::clone(entry.as_ref().expect("cached dashboard aggregation"))
        };
        // Only callers of this same aggregation wait on the computation.
        cached
            .summary
            .get_or_init(|| {
                compute_dashboard_aggregation(ledger, filter, as_of, cached.range_months)
            })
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
        let cached = {
            let mut entry = self
                .currencies
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            if !entry.as_ref().is_some_and(|item| {
                item.version == version && item.display_currency == display_currency
            }) {
                *entry = Some(Arc::new(CachedFxCurrencies {
                    version,
                    display_currency: display_currency.to_owned(),
                    codes: OnceLock::new(),
                }));
            }
            Arc::clone(entry.as_ref().expect("initialized currency cache"))
        };
        Arc::clone(
            cached.codes.get_or_init(|| {
                Arc::from(collect_workspace_fx_currencies(ledger, display_currency))
            }),
        )
    }

    fn budget(
        &self,
        version: u64,
        ledger: &Ledger,
        as_of: NaiveDate,
        display_currency: &str,
    ) -> Result<Arc<CachedBudget>, String> {
        let cell = {
            let mut guard = self
                .budget_overviews
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            if guard.0 != version {
                guard.0 = version;
                guard.1.clear();
            }
            guard.1.cell_for(as_of)
        };
        cell.get_or_init(|| {
            validate_safe_int(version, "snapshotVersion")?;
            let snap = evaluate_budgets(ledger, as_of)
                .map_err(|e| format!("failed to evaluate budgets at {as_of}: {e}"))?;
            // A chart-specific decimal overflow must not block the overview.
            let cash_flow = CashFlowIndex::build(ledger, &snap);
            let conflicts = snap
                .items
                .iter()
                .filter(|item| item.conflict.is_some())
                .map(|item| item.transaction_id)
                .collect();
            let overview =
                crate::mapper::map_budget_snapshot(ledger, version, display_currency, snap)?;
            Ok(Arc::new(CachedBudget {
                overview,
                cash_flow,
                conflicts,
            }))
        })
        .clone()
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
            .get(version, &ledger, date, Some(filter), None, true)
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
        .get(2, &ledger, date, Some(&open_ended), None, true)
        .unwrap()
        .is_none());
}

const MAX_ANALYTICS_CACHE_ENTRIES: usize = 16;

type CachedCell<V> = Arc<OnceLock<Result<V, String>>>;

struct BoundedSlotList<K, V> {
    entries: Vec<(K, CachedCell<V>)>,
}

impl<K, V> Default for BoundedSlotList<K, V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
        }
    }
}

impl<K: PartialEq + Eq, V> BoundedSlotList<K, V> {
    fn clear(&mut self) {
        self.entries.clear();
    }

    fn cell_for(&mut self, key: K) -> CachedCell<V> {
        if let Some((_, cell)) = self.entries.iter().find(|(k, _)| *k == key) {
            return Arc::clone(cell);
        }
        if self.entries.len() >= MAX_ANALYTICS_CACHE_ENTRIES {
            self.entries.remove(0);
        }
        let cell = Arc::new(OnceLock::new());
        self.entries.push((key, Arc::clone(&cell)));
        cell
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct CashflowCacheKey {
    as_of: NaiveDate,
    filter: Option<RegisterFilter>,
    range_months: Option<u32>,
    sankey_depth: Option<u8>,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct HierarchyCacheKey {
    as_of: NaiveDate,
    filter: Option<RegisterFilter>,
    root_type: AccountRootTypeDto,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct NetWorthCacheKey {
    as_of: NaiveDate,
    filter: Option<RegisterFilter>,
    range_months: Option<u32>,
    group_by: NetWorthGroupByDto,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ActivityCacheKey {
    as_of: NaiveDate,
    filter: Option<RegisterFilter>,
    year: Option<i32>,
    dimension: ActivityDimensionDto,
    selected_project: Option<String>,
    upcoming_months: Option<u32>,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct FxHistoryCacheKey {
    currency: String,
    as_of: NaiveDate,
    range_months: Option<u32>,
}

#[derive(Default)]
struct AnalyticsCacheStore {
    version: u64,
    cashflow: BoundedSlotList<CashflowCacheKey, CashflowAnalyticsDto>,
    hierarchy: BoundedSlotList<HierarchyCacheKey, HierarchyBreakdownDto>,
    net_worth: BoundedSlotList<NetWorthCacheKey, NetWorthAnalyticsDto>,
    activity: BoundedSlotList<ActivityCacheKey, ActivityAnalyticsDto>,
    fx_history: BoundedSlotList<FxHistoryCacheKey, FxHistoryDto>,
}

impl AnalyticsCacheStore {
    fn sync_version(&mut self, version: u64) {
        if self.version != version {
            self.version = version;
            self.cashflow.clear();
            self.hierarchy.clear();
            self.net_worth.clear();
            self.activity.clear();
            self.fx_history.clear();
        }
    }
}

/// Snapshot-versioned read cache for the Analytics sub-tabs and FX history drawer.
#[derive(Default)]
pub(crate) struct AnalyticsCache {
    store: Mutex<AnalyticsCacheStore>,
}

impl AnalyticsCache {
    fn get_or_compute<K, V>(
        &self,
        version: u64,
        key: K,
        slot: impl FnOnce(&mut AnalyticsCacheStore) -> &mut BoundedSlotList<K, V>,
        compute: impl FnOnce() -> Result<V, String>,
    ) -> Result<V, String>
    where
        K: PartialEq + Eq,
        V: Clone,
    {
        let cell = {
            let mut guard = self.store.lock().unwrap_or_else(|err| err.into_inner());
            guard.sync_version(version);
            slot(&mut guard).cell_for(key)
        };
        cell.get_or_init(compute).clone()
    }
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
                on_budget: false,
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
                    format!(
                        "workspace invalid with no LKG snapshot: {}",
                        msgs.join("; ")
                    )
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
            has_auto_allocate_rules: state.ledger.as_ref().is_some_and(|ledger| {
                ledger
                    .budget_envelopes()
                    .iter()
                    .any(|e| !e.auto_allocate_rules.is_empty())
            }),
            has_budget_resolutions: state
                .ledger
                .as_ref()
                .is_some_and(|l| !l.budget_resolutions().is_empty()),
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
    overview_with_cache(manager, as_of_date, month, filter, None, None)
}

pub(crate) fn overview_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    month: Option<String>,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    cache: Option<&DashboardCache>,
) -> Result<OverviewDto, String> {
    with_readable_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        DashboardView {
            version,
            ledger,
            cfg,
            date,
            filter,
            cache,
        }
        .overview(month, range_months)
    })
}

struct DashboardView<'a> {
    version: u64,
    ledger: &'a Ledger,
    cfg: &'a WorkspaceConfig,
    date: NaiveDate,
    filter: Option<&'a RegisterFilter>,
    cache: Option<&'a DashboardCache>,
}

impl DashboardView<'_> {
    fn overview(
        &self,
        month: Option<String>,
        range_months: Option<u32>,
    ) -> Result<OverviewDto, String> {
        let Self {
            version,
            ledger,
            cfg,
            date,
            filter,
            cache,
        } = *self;
        let as_of = filter.and_then(|filter| filter.date_to).unwrap_or(date);
        let (aggregation, currencies) = match cache {
            Some(cache) => (
                cache.get(version, ledger, as_of, filter, range_months, true)?,
                Some(cache.fx_currencies(version, ledger, &cfg.display_currency)),
            ),
            None => (None, None),
        };
        let valuation = valuation_config_from_workspace(cfg);
        build_overview_with_aggregation(
            ledger,
            date,
            month,
            filter,
            range_months,
            &valuation,
            aggregation
                .as_deref()
                .map(CachedDashboardAggregation::summary),
            currencies.as_deref(),
        )
    }

    fn account_tree(&self) -> Result<Vec<AccountTreeNodeDto>, String> {
        let Self {
            version,
            ledger,
            date,
            filter,
            cache,
            ..
        } = *self;
        let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(date);
        let tree =
            if let (Some(cache), Some(filter)) = (cache, filter) {
                if let Some(aggregation) =
                    cache.get(version, ledger, effective_as_of, Some(filter), None, false)?
                {
                    match aggregation.summary() {
                        DashboardAggregation::Filtered(slice) => ledger
                            .build_account_tree_for_slice(effective_as_of, filter, &slice.balances),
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
    }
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
    with_readable_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        DashboardView {
            version,
            ledger,
            cfg,
            date,
            filter,
            cache,
        }
        .account_tree()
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

fn valuation_config_from_workspace(cfg: &WorkspaceConfig) -> ValuationConfig {
    let mut valuation = ValuationConfig::new(&cfg.display_currency, cfg.display_precision);
    valuation.stale_after_days = cfg.fx_stale_days.unwrap_or(7);
    valuation
}

fn resolve_as_of_date(as_of_date: Option<&str>) -> Result<NaiveDate, String> {
    match as_of_date.map(str::trim) {
        Some(s) if !s.is_empty() => parse_iso_date(s, "asOfDate"),
        _ => Ok(default_as_of_date()),
    }
}

fn with_versioned_ledger<T>(
    manager: &WorkspaceManager,
    read: impl FnOnce(u64, &Ledger, &WorkspaceConfig) -> Result<T, String>,
) -> Result<VersionedRead<T>, String> {
    with_readable_ledger(manager, |snapshot_version, ledger, cfg| {
        validate_safe_int(snapshot_version, "snapshotVersion")?;
        let data = read(snapshot_version, ledger, cfg)?;
        Ok(VersionedRead { snapshot_version, data })
    })
}

pub(crate) fn cashflow_analytics_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    sankey_depth: Option<u8>,
    cache: Option<&AnalyticsCache>,
) -> Result<VersionedRead<CashflowAnalyticsDto>, String> {
    with_versioned_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        let valuation = valuation_config_from_workspace(cfg);
        let compute = || {
            build_cashflow_analytics(ledger, date, filter, range_months, sankey_depth, &valuation)
        };
        if let Some(cache) = cache {
            let key = CashflowCacheKey {
                as_of: date,
                filter: filter.cloned(),
                range_months,
                sankey_depth,
            };
            cache.get_or_compute(version, key, |s| &mut s.cashflow, compute)
        } else {
            compute()
        }
    })
}

pub(crate) fn hierarchy_breakdown_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
    root_type: AccountRootTypeDto,
    cache: Option<&AnalyticsCache>,
) -> Result<VersionedRead<HierarchyBreakdownDto>, String> {
    with_versioned_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        let valuation = valuation_config_from_workspace(cfg);
        let compute = || build_hierarchy_breakdown(ledger, date, filter, root_type, &valuation);
        if let Some(cache) = cache {
            let key = HierarchyCacheKey {
                as_of: date,
                filter: filter.cloned(),
                root_type,
            };
            cache.get_or_compute(version, key, |s| &mut s.hierarchy, compute)
        } else {
            compute()
        }
    })
}

pub(crate) fn net_worth_analytics_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    group_by: NetWorthGroupByDto,
    cache: Option<&AnalyticsCache>,
) -> Result<VersionedRead<NetWorthAnalyticsDto>, String> {
    with_versioned_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        let valuation = valuation_config_from_workspace(cfg);
        let compute = || {
            build_net_worth_analytics(
                ledger,
                date,
                filter,
                range_months,
                group_by,
                cfg.owner_mode,
                &cfg.owner_emojis,
                &valuation,
            )
        };
        if let Some(cache) = cache {
            let key = NetWorthCacheKey {
                as_of: date,
                filter: filter.cloned(),
                range_months,
                group_by,
            };
            cache.get_or_compute(version, key, |s| &mut s.net_worth, compute)
        } else {
            compute()
        }
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn activity_analytics_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    filter: Option<&RegisterFilter>,
    year: Option<i32>,
    dimension: ActivityDimensionDto,
    selected_project: Option<String>,
    upcoming_months: Option<u32>,
    cache: Option<&AnalyticsCache>,
) -> Result<VersionedRead<ActivityAnalyticsDto>, String> {
    with_versioned_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        let valuation = valuation_config_from_workspace(cfg);
        let norm_proj = selected_project
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let compute = || {
            build_activity_analytics(
                ledger,
                date,
                filter,
                year,
                dimension,
                norm_proj.as_deref(),
                upcoming_months,
                &valuation,
            )
        };
        if let Some(cache) = cache {
            let key = ActivityCacheKey {
                as_of: date,
                filter: filter.cloned(),
                year,
                dimension,
                selected_project: norm_proj.clone(),
                upcoming_months,
            };
            cache.get_or_compute(version, key, |s| &mut s.activity, compute)
        } else {
            compute()
        }
    })
}

pub(crate) fn fx_history_with_cache(
    manager: &WorkspaceManager,
    currency: String,
    as_of_date: Option<IsoDate>,
    range_months: Option<u32>,
    cache: Option<&AnalyticsCache>,
) -> Result<VersionedRead<FxHistoryDto>, String> {
    with_versioned_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        let valuation = valuation_config_from_workspace(cfg);
        let norm_ccy = currency.trim().to_ascii_uppercase();
        let compute = || build_fx_history(ledger, &norm_ccy, date, range_months, &valuation);
        if let Some(cache) = cache {
            let key = FxHistoryCacheKey {
                currency: norm_ccy.clone(),
                as_of: date,
                range_months,
            };
            cache.get_or_compute(version, key, |s| &mut s.fx_history, compute)
        } else {
            compute()
        }
    })
}

pub fn auto_balance(request: &crate::dto::AutoBalanceDraftDto) -> AutoBalanceOutcomeDto {
    ledger_core::auto_balance_draft(request)
}

/// Return the complete canonical exchange, including exactly one set of
/// generated postings. Supplied system legs must already match that set.
fn exchange_preflight(
    postings: Vec<ledger_core::RawPosting>,
) -> Result<Vec<ledger_core::RawPosting>, String> {
    let (mut supplied, mut business): (Vec<_>, Vec<_>) =
        postings.into_iter().partition(|p| p.auto_trading);
    if business
        .iter()
        .any(|p| p.account.trim().is_empty() || p.account.trim() != p.account)
    {
        return Err("exchange requires a valid account on every posting".into());
    }
    let expected =
        ledger_core::generate_exchange_trading_postings(&business).map_err(|d| d.message)?;
    if business.len() + expected.len() > ledger_core::MAX_POSTINGS_PER_TX {
        return Err("too many exchange postings including trading legs".into());
    }
    supplied.sort_by(|a, b| a.currency.cmp(&b.currency));
    if !supplied.is_empty() && supplied != expected {
        return Err("invalid or duplicate auto-trading postings".into());
    }
    business.extend(expected);
    Ok(business)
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
    expected_version: u64,
    mut tx: RawTransaction,
) -> Result<MutationResultDto, String> {
    let is_update = !tx.id.is_unassigned();
    normalize_tx_input(manager, &mut tx, is_update);
    let outcome = if is_update {
        manager
            .update_transaction(expected_version, tx)
            .map_err(|e| e.to_string())?
    } else {
        manager
            .create_transaction(expected_version, tx)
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
    expected_version: u64,
    mut input: CreateTransactionsBatchInputDto,
) -> Result<BatchMutationResultDto, String> {
    if let Some(ref mut src) = input.source_tx_update {
        normalize_tx_input(manager, src, true);
    }
    for tx in &mut input.transactions {
        tx.id = EntityId::UNASSIGNED;
        normalize_tx_input(manager, tx, false);
    }
    // The manager rechecks this version under its mutation lock, then writes
    // both changes in a single journal plan and a single undo entry.
    refund::prepare(manager, expected_version, &mut input)?;
    let outcome = manager
        .create_transactions_batch(
            expected_version,
            input.source_tx_update,
            input.transactions,
            input.description,
        )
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
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let outcome = manager
        .delete_transaction(expected_version, id)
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
    input: RawBalanceAssertion,
) -> Result<MutationResultDto, String> {
    add_balance_assertion_checked(manager, input, None)
}

fn add_balance_assertion_checked(
    manager: &WorkspaceManager,
    mut input: RawBalanceAssertion,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    input.id = EntityId::UNASSIGNED;
    let outcome = manager
        .upsert_balance_assertion_checked(input, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn remove_balance_assertion(
    manager: &WorkspaceManager,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    remove_balance_assertion_checked(manager, id, None)
}

fn remove_balance_assertion_checked(
    manager: &WorkspaceManager,
    id: EntityIdDto,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let outcome = manager
        .delete_balance_assertion_checked(id, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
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
            | WorkspaceError::PreconditionFailed(_)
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
            | WorkspaceError::PreconditionFailed(_)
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

pub fn upsert_transaction_in_state(
    state: &AppState,
    expected_version: u64,
    input: RawTransaction,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_transaction(&state.manager, expected_version, input)
}

pub fn create_transactions_batch_in_state(
    state: &AppState,
    expected_version: u64,
    input: CreateTransactionsBatchInputDto,
) -> Result<BatchMutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_transactions_batch(&state.manager, expected_version, input)
}

pub fn delete_transaction_in_state(
    state: &AppState,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    remove_transaction(&state.manager, expected_version, id)
}

pub fn create_balance_assertion_in_state(
    state: &AppState,
    input: RawBalanceAssertion,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    add_balance_assertion(&state.manager, input)
}

pub fn delete_balance_assertion_in_state(
    state: &AppState,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    remove_balance_assertion(&state.manager, id)
}

pub fn undo_in_state(state: &AppState) -> Result<UndoRedoResultDto, String> {
    state.git_backup.ensure_writable()?;
    undo(&state.manager)
}

pub fn redo_in_state(state: &AppState) -> Result<UndoRedoResultDto, String> {
    state.git_backup.ensure_writable()?;
    redo(&state.manager)
}

pub fn reload_in_state(state: &AppState) -> Result<WorkspaceSummaryDto, String> {
    let summary = reload(&state.manager)?;
    let _ = state.git_backup.refresh_status();
    Ok(summary)
}

pub async fn sync_fx_rates_in_state(state: &AppState) -> Result<SyncFxRatesResultDto, String> {
    state.git_backup.ensure_writable()?;
    let (display_currency, target_currencies) = state.manager.with_state(|ws| {
        if !ws.status.is_valid {
            return Err("workspace is invalid; mutations are locked".to_string());
        }
        let (ledger, config) = match (ws.ledger.as_ref(), ws.config.as_ref()) {
            (Some(l), Some(c)) => (l, c),
            _ => return Err("workspace has no readable ledger".to_string()),
        };
        let display_currency = config.display_currency.clone();
        let currencies = collect_workspace_fx_currencies(ledger, &display_currency);
        Ok((display_currency, currencies))
    })?;

    let today = default_as_of_date();
    let batch = fetch_latest_fx_rates(&display_currency, &target_currencies, today).await?;
    state.git_backup.ensure_writable()?;
    apply_synced_fx_batch(&state.manager, today, &display_currency, batch)
}

// ============================================================================
// Multi-Currency Zero-Based Budgets & Project Lifecycle Commands
// ============================================================================

fn mutation_result_from_outcome(
    manager: &WorkspaceManager,
    outcome: ledger_workspace::MutationOutcome,
) -> Result<MutationResultDto, String> {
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

pub(crate) fn budget_overview_with_cache(
    manager: &WorkspaceManager,
    as_of_date: Option<IsoDate>,
    cache: Option<&DashboardCache>,
) -> Result<BudgetOverviewDto, String> {
    with_readable_ledger(manager, |version, ledger, cfg| {
        let date = resolve_as_of_date(as_of_date.as_deref())?;
        if let Some(cache) = cache {
            Ok(cache
                .budget(version, ledger, date, &cfg.display_currency)?
                .overview
                .clone())
        } else {
            build_budget_overview(ledger, version, date, &cfg.display_currency)
        }
    })
}

pub fn budget_allocations(
    manager: &WorkspaceManager,
    filter: Option<&BudgetAllocationFilterDto>,
) -> Result<Vec<BudgetAllocationDto>, String> {
    with_readable_ledger(manager, |_, ledger, _| {
        query_budget_allocations(ledger, filter)
    })
}

pub fn save_project(
    manager: &WorkspaceManager,
    input: RawProject,
) -> Result<MutationResultDto, String> {
    save_project_checked(manager, input, None)
}

fn save_project_checked(
    manager: &WorkspaceManager,
    mut input: RawProject,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    input.name = input.name.trim().to_owned();
    input.description = input
        .description
        .take()
        .map(|d| d.trim().to_owned())
        .filter(|d| !d.is_empty());
    let outcome = manager
        .upsert_project_checked(input, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn save_project_with_caps(
    manager: &WorkspaceManager,
    input: UpsertProjectWithCapsInputDto,
) -> Result<MutationResultDto, String> {
    save_project_with_caps_checked(manager, input, None)
}

fn save_project_with_caps_checked(
    manager: &WorkspaceManager,
    mut input: UpsertProjectWithCapsInputDto,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    input.project.name = input.project.name.trim().to_owned();
    input.project.description = input
        .project
        .description
        .take()
        .map(|d| d.trim().to_owned())
        .filter(|d| !d.is_empty());
    for cap in &mut input.caps {
        cap.project = cap.project.trim().to_owned();
        cap.currency = cap.currency.trim().to_ascii_uppercase();
    }
    let outcome = manager
        .upsert_project_with_caps_checked(input.project, input.caps, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn close_project_preview(
    manager: &WorkspaceManager,
    input: PreviewCloseProjectInputDto,
) -> Result<Vec<BudgetEnvelopeEvaluationDto>, String> {
    versioned_close_project_preview(manager, input).map(|result| result.data)
}

fn versioned_close_project_preview(
    manager: &WorkspaceManager,
    input: PreviewCloseProjectInputDto,
) -> Result<VersionedRead<Vec<BudgetEnvelopeEvaluationDto>>, String> {
    let close_date = parse_iso_date(&input.close_date, "closeDate")?;
    let end_date = input
        .end_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "endDate"))
        .transpose()?;
    with_versioned_ledger(manager, |_, ledger, _| {
        build_close_project_preview(ledger, &input.name, close_date, end_date)
    })
}

pub fn close_project_action(
    manager: &WorkspaceManager,
    expected_version: u64,
    input: CloseProjectInputDto,
) -> Result<MutationResultDto, String> {
    let end_date = input
        .end_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "endDate"))
        .transpose()?;
    let close_date = parse_iso_date(&input.close_date, "closeDate")?;
    let outcome = manager
        .close_project(
            expected_version,
            &input.name,
            input.status,
            end_date,
            close_date,
            input.sweep_remaining_balances,
        )
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn update_accounts_on_budget(
    manager: &WorkspaceManager,
    expected_version: u64,
    updates: Vec<AccountOnBudgetUpdateDto>,
    budget_start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    let pairs: Vec<(String, bool)> = updates.into_iter().map(|u| (u.name, u.on_budget)).collect();
    let target_sd: Option<Option<NaiveDate>> = budget_start_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "budgetStartDate").map(Some))
        .transpose()?;
    let outcome = manager
        .set_accounts_on_budget_with_start_date(expected_version, pairs, target_sd)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn update_budget_start_date(
    manager: &WorkspaceManager,
    expected_version: u64,
    start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    let parsed = start_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "startDate"))
        .transpose()?;
    let outcome = manager
        .set_budget_start_date(expected_version, parsed)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn save_budget_envelope(
    manager: &WorkspaceManager,
    expected_version: u64,
    input: RawBudgetEnvelope,
) -> Result<MutationResultDto, String> {
    let outcome = manager
        .upsert_budget_envelope(expected_version, input)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn remove_budget_envelope(
    manager: &WorkspaceManager,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let eid = EntityId::new(id).map_err(|e| e.to_string())?;
    let outcome = manager
        .delete_budget_envelope(expected_version, eid)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn save_project_budget_cap(
    manager: &WorkspaceManager,
    input: RawProjectBudgetCap,
) -> Result<MutationResultDto, String> {
    save_project_budget_cap_checked(manager, input, None)
}

fn save_project_budget_cap_checked(
    manager: &WorkspaceManager,
    input: RawProjectBudgetCap,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    let outcome = manager
        .upsert_project_budget_cap_checked(input, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn remove_project_budget_cap(
    manager: &WorkspaceManager,
    project: &str,
    currency: &str,
) -> Result<MutationResultDto, String> {
    remove_project_budget_cap_checked(manager, project, currency, None)
}

fn remove_project_budget_cap_checked(
    manager: &WorkspaceManager,
    project: &str,
    currency: &str,
    expected_version: Option<u64>,
) -> Result<MutationResultDto, String> {
    let outcome = manager
        .delete_project_budget_cap_checked(project, currency, expected_version)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn save_budget_allocation(
    manager: &WorkspaceManager,
    expected_version: u64,
    input: RawBudgetAllocation,
) -> Result<MutationResultDto, String> {
    let outcome = manager
        .upsert_budget_allocation(expected_version, input)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn remove_budget_allocation(
    manager: &WorkspaceManager,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    validate_safe_int(id, "id")?;
    let eid = EntityId::new(id).map_err(|e| e.to_string())?;
    let outcome = manager
        .delete_budget_allocation(expected_version, eid)
        .map_err(|e| e.to_string())?;
    mutation_result_from_outcome(manager, outcome)
}

pub fn save_budget_allocations_batch(
    manager: &WorkspaceManager,
    expected_version: u64,
    mut allocations: Vec<RawBudgetAllocation>,
    description: Option<String>,
) -> Result<BatchMutationResultDto, String> {
    for alloc in &mut allocations {
        alloc.id = EntityId::UNASSIGNED;
    }
    let outcome = manager
        .create_budget_allocations_batch_with_description(
            expected_version,
            allocations,
            description,
        )
        .map_err(|e| e.to_string())?;
    validate_safe_int(outcome.version, "snapshotVersion")?;
    for &id in &outcome.entity_ids {
        validate_safe_int(id, "entityId")?;
    }
    Ok(BatchMutationResultDto {
        snapshot_version: outcome.version,
        entity_ids: outcome.entity_ids,
        updated_source_id: None,
        summary: workspace_summary(manager),
    })
}

pub fn upsert_project_in_state(
    state: &AppState,
    input: RawProject,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_project(&state.manager, input)
}

pub fn upsert_project_with_caps_in_state(
    state: &AppState,
    input: UpsertProjectWithCapsInputDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_project_with_caps(&state.manager, input)
}

pub fn close_project_in_state(
    state: &AppState,
    expected_version: u64,
    input: CloseProjectInputDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    close_project_action(&state.manager, expected_version, input)
}

pub fn set_accounts_on_budget_in_state(
    state: &AppState,
    expected_version: u64,
    updates: Vec<AccountOnBudgetUpdateDto>,
    budget_start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    update_accounts_on_budget(&state.manager, expected_version, updates, budget_start_date)
}

pub fn set_budget_start_date_in_state(
    state: &AppState,
    expected_version: u64,
    start_date: Option<IsoDate>,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    update_budget_start_date(&state.manager, expected_version, start_date)
}

pub fn upsert_budget_envelope_in_state(
    state: &AppState,
    expected_version: u64,
    input: RawBudgetEnvelope,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_budget_envelope(&state.manager, expected_version, input)
}

pub fn delete_budget_envelope_in_state(
    state: &AppState,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    remove_budget_envelope(&state.manager, expected_version, id)
}

pub fn upsert_project_budget_cap_in_state(
    state: &AppState,
    input: RawProjectBudgetCap,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_project_budget_cap(&state.manager, input)
}

pub fn delete_project_budget_cap_in_state(
    state: &AppState,
    project: &str,
    currency: &str,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    remove_project_budget_cap(&state.manager, project, currency)
}

pub fn upsert_budget_allocation_in_state(
    state: &AppState,
    expected_version: u64,
    input: RawBudgetAllocation,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_budget_allocation(&state.manager, expected_version, input)
}

pub fn delete_budget_allocation_in_state(
    state: &AppState,
    expected_version: u64,
    id: EntityIdDto,
) -> Result<MutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    remove_budget_allocation(&state.manager, expected_version, id)
}

pub fn create_budget_allocations_batch_in_state(
    state: &AppState,
    expected_version: u64,
    allocations: Vec<RawBudgetAllocation>,
    description: Option<String>,
) -> Result<BatchMutationResultDto, String> {
    state.git_backup.ensure_writable()?;
    save_budget_allocations_batch(&state.manager, expected_version, allocations, description)
}

fn cash_flow_date(
    version: u64,
    expected: u64,
    date: &str,
    horizon: u32,
) -> Result<NaiveDate, String> {
    if version != expected {
        return Err("STALE_SNAPSHOT refresh before loading cash flow".into());
    }
    validate_safe_int(version, "snapshotVersion")?;
    budget_cash_flow::validate_horizon(horizon)?;
    parse_iso_date(date, "asOfDate")
}

#[cfg(test)]
#[test]
fn budget_snapshot_shared_by_horizons_but_isolated_by_date_and_version() {
    let ledger = Ledger::build(Default::default()).unwrap();
    let cache = DashboardCache::default();
    let date = cash_flow_date(2, 2, "2026-05-31", 30).unwrap();
    let read = |v, d| cache.budget(v, &ledger, d, "CNY").unwrap();
    let first = read(2, date);
    for horizon in [30, 90, 180] {
        let cached = read(2, date);
        assert!(Arc::ptr_eq(&first, &cached));
        cached.cash_flow.as_ref().unwrap().series(horizon).unwrap();
    }
    assert!(!Arc::ptr_eq(&first, &read(2, date.succ_opt().unwrap())));
    assert!(!Arc::ptr_eq(&first, &read(3, date)));
    assert!(cash_flow_date(3, 2, "2026-05-31", 90)
        .unwrap_err()
        .contains("STALE_SNAPSHOT"));
    assert!(cash_flow_date(2, 2, "2026-04-31", 30).is_err());
    assert!(cash_flow_date(2, 2, "2026-05-31", 60).is_err());
}

use crate::dto::{BudgetImpact, BudgetPreview, ResolutionFilter, ResolutionPage};
use ledger_core::budget::{
    evaluate_budgets, evaluate_budgets_with_overrides, prepare_resolutions, BudgetSnapshot,
    ResolutionRequest,
};

fn preview_result(
    ledger: &Ledger,
    version: u64,
    config: &WorkspaceConfig,
    after: BudgetSnapshot,
    cache: &DashboardCache,
) -> Result<BudgetPreview, String> {
    let date = after.as_of_date;
    let conflicts: Vec<_> = after
        .items
        .iter()
        .filter(|item| item.conflict.is_some())
        .map(|item| item.transaction_id)
        .collect();
    // Release the candidate history before evaluating a cold baseline.
    let after =
        crate::mapper::map_budget_snapshot(ledger, version, &config.display_currency, after)?;
    let previous = cache.budget(version, ledger, date, &config.display_currency)?;
    let affected = conflicts
        .into_iter()
        .filter(|id| !previous.conflicts.contains(id))
        .map(|id| id.raw())
        .collect();
    Ok(BudgetPreview {
        snapshot_version: version,
        as_of_date: format_iso_date(date),
        affected,
        before: previous.overview.clone(),
        after,
    })
}

pub fn preview_budget_impact_in_state(
    state: &AppState,
    input: BudgetImpact,
) -> Result<BudgetPreview, String> {
    with_readable_ledger(&state.manager, |version, ledger, config| {
        if input.expected_version != version {
            return Err("STALE_SNAPSHOT refresh before preview".into());
        }
        let mut date = parse_iso_date(&input.as_of_date, "asOfDate")?;
        let p = input.payload;
        let after = match input.kind.as_str() {
            "allocation" => {
                let mut all = ledger.raw_budget_allocations();
                let id = p
                    .allocation
                    .as_ref()
                    .map(|a| a.id.raw())
                    .or(p.delete_id)
                    .ok_or("missing allocation")?;
                all.retain(|a| a.id.raw() != id);
                if let Some(mut a) = p.allocation {
                    if a.id.is_unassigned() {
                        a.id = (1..=ledger_core::MAX_SAFE_JS_INT)
                            .filter_map(|v| EntityId::new(v).ok())
                            .find(|id| !ledger.contains_budget_allocation_id(*id))
                            .ok_or("ID overflow")?;
                    }
                    date = date.max(a.date);
                    if let Some(from) = a.from_envelope {
                        let base = evaluate_budgets_with_overrides(
                            ledger,
                            a.date,
                            None,
                            None,
                            None,
                            Some(&all),
                        )
                        .map_err(|e| e.to_string())?;
                        let e = base
                            .envelopes
                            .iter()
                            .find(|e| e.envelope.id == from)
                            .ok_or("unknown envelope")?;
                        if e.reserved < a.amount
                            || e.pending_counts.contains_key("needsSplit")
                            || e.pending_counts.contains_key("needsReview")
                        {
                            return Err("RETURN_EXCEEDS_RESERVED insufficient reserve".into());
                        }
                    }
                    all.push(a);
                }
                ledger
                    .validate_budget_state_borrowed(
                        None,
                        ledger.budget_project_caps(),
                        ledger.budget_envelopes(),
                        &all,
                    )
                    .map_err(|d| d[0].message.clone())?;
                evaluate_budgets_with_overrides(ledger, date, None, None, None, Some(&all))
            }
            "envelope" => {
                let mut all = ledger.raw_budget_envelopes();
                let id = p
                    .envelope
                    .as_ref()
                    .map(|e| e.id.raw())
                    .or(p.delete_id)
                    .ok_or("missing envelope")?;
                all.retain(|e| e.id.raw() != id);
                if let Some(mut e) = p.envelope {
                    if e.id.is_unassigned() {
                        e.id = state.manager.preview_entity_id(ledger);
                    }
                    all.push(e);
                    all.sort_by_key(|env| env.id);
                }
                ledger
                    .validate_budget_state_borrowed(
                        None,
                        ledger.budget_project_caps(),
                        &all,
                        ledger.budget_allocations(),
                    )
                    .map_err(|d| d[0].message.clone())?;
                evaluate_budgets_with_overrides(ledger, date, None, None, Some(&all), None)
            }
            "transaction" => {
                let mut catalog = ledger_core::LedgerData::default();
                let mut transaction = p.transaction;
                if let Some(t) = &mut transaction {
                    if t.kind == ledger_core::TransactionKind::Exchange {
                        t.postings = exchange_preflight(std::mem::take(&mut t.postings))?;
                    }
                    ledger_workspace::manager::extend_preview_catalog(ledger, &mut catalog, t)
                        .map_err(|e| e.to_string())?;
                }
                Ok(ledger.preview_budget_transaction(
                    date,
                    transaction.as_ref(),
                    p.delete_id,
                    &catalog.accounts,
                    catalog.projects,
                )?)
            }
            "accounts" | "startDate" => {
                let start_date = if p.start_date.is_some() || input.kind == "startDate" {
                    p.start_date
                        .as_deref()
                        .map(|s| parse_iso_date(s, "startDate"))
                        .transpose()?
                } else {
                    ledger.budget_start_date()
                };
                let updates = p
                    .updates
                    .unwrap_or_default()
                    .into_iter()
                    .map(|u| (u.name, u.on_budget));
                Ok(ledger.preview_budget_scope(date, start_date, updates)?)
            }
            _ => return Err("invalid budget impact kind".into()),
        }
        .map_err(|e| e.to_string())?;
        preview_result(ledger, version, config, after, &state.dashboard_cache)
    })
}

impl WorkspaceHost {
    pub fn get_workspace_summary(&self) -> Result<WorkspaceSummaryDto, String> {
        Ok(workspace_summary(&self.current()?.manager))
    }

    pub fn read_dashboard(
        &self,
        req: DashboardReadRequest,
    ) -> Result<DashboardReadResponse, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        let date =
            resolve_as_of_date(req.as_of_date.as_deref()).map_err(AppError::InvalidRequest)?;
        with_readable_ledger(&state.manager, |version, ledger, cfg| {
            validate_safe_int(version, "snapshotVersion")?;
            let view = DashboardView {
                version,
                ledger,
                cfg,
                date,
                filter: req.filter.as_ref(),
                cache: Some(&state.dashboard_cache),
            };
            // The tree can consume the period aggregation populated by overview.
            let overview = view.overview(req.month, req.range_months)?;
            let account_tree = req
                .include_account_tree
                .then(|| view.account_tree())
                .transpose()?;
            Ok(DashboardReadResponse {
                snapshot_version: version,
                overview,
                account_tree,
            })
        })
        .map_err(AppError::Query)
    }

    pub fn read_catalog(&self, req: CatalogReadRequest) -> Result<CatalogReadResponse, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        with_readable_ledger(&state.manager, |version, ledger, cfg| {
            crate::mapper::read_catalog(ledger, version, &cfg.display_currency, &req)
        })
        .map_err(AppError::Query)
    }

    pub fn get_overview(
        &self,
        as_of_date: Option<IsoDate>,
        month: Option<String>,
        filter: Option<RegisterFilter>,
        range_months: Option<u32>,
    ) -> Result<OverviewDto, String> {
        let state = self.current()?;
        overview_with_cache(
            &state.manager,
            as_of_date,
            month,
            filter.as_ref(),
            range_months,
            Some(&state.dashboard_cache),
        )
    }

    pub fn get_cashflow_analytics(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        range_months: Option<u32>,
        sankey_depth: Option<u8>,
    ) -> Result<CashflowAnalyticsDto, String> {
        self.read_analytics_cashflow(as_of_date, filter, range_months, sankey_depth)
            .map(|result| result.data)
            .map_err(|error| error.to_string())
    }

    pub fn read_analytics_cashflow(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        range_months: Option<u32>,
        sankey_depth: Option<u8>,
    ) -> Result<VersionedRead<CashflowAnalyticsDto>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        cashflow_analytics_with_cache(
            &state.manager,
            as_of_date,
            filter.as_ref(),
            range_months,
            sankey_depth,
            Some(&state.analytics_cache),
        )
        .map_err(AppError::Query)
    }

    pub fn get_hierarchy_breakdown(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        root_type: AccountRootTypeDto,
    ) -> Result<HierarchyBreakdownDto, String> {
        self.read_analytics_hierarchy(as_of_date, filter, root_type)
            .map(|result| result.data)
            .map_err(|error| error.to_string())
    }

    pub fn read_analytics_hierarchy(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        root_type: AccountRootTypeDto,
    ) -> Result<VersionedRead<HierarchyBreakdownDto>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        hierarchy_breakdown_with_cache(
            &state.manager,
            as_of_date,
            filter.as_ref(),
            root_type,
            Some(&state.analytics_cache),
        )
        .map_err(AppError::Query)
    }

    pub fn get_net_worth_analytics(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        range_months: Option<u32>,
        group_by: NetWorthGroupByDto,
    ) -> Result<NetWorthAnalyticsDto, String> {
        self.read_analytics_net_worth(as_of_date, filter, range_months, group_by)
            .map(|result| result.data)
            .map_err(|error| error.to_string())
    }

    pub fn read_analytics_net_worth(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        range_months: Option<u32>,
        group_by: NetWorthGroupByDto,
    ) -> Result<VersionedRead<NetWorthAnalyticsDto>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        net_worth_analytics_with_cache(
            &state.manager,
            as_of_date,
            filter.as_ref(),
            range_months,
            group_by,
            Some(&state.analytics_cache),
        )
        .map_err(AppError::Query)
    }

    pub fn get_activity_analytics(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        year: Option<i32>,
        dimension: ActivityDimensionDto,
        selected_project: Option<String>,
        upcoming_months: Option<u32>,
    ) -> Result<ActivityAnalyticsDto, String> {
        self.read_analytics_activity(
            as_of_date,
            filter,
            year,
            dimension,
            selected_project,
            upcoming_months,
        )
        .map(|result| result.data)
        .map_err(|error| error.to_string())
    }

    pub fn read_analytics_activity(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
        year: Option<i32>,
        dimension: ActivityDimensionDto,
        selected_project: Option<String>,
        upcoming_months: Option<u32>,
    ) -> Result<VersionedRead<ActivityAnalyticsDto>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        activity_analytics_with_cache(
            &state.manager,
            as_of_date,
            filter.as_ref(),
            year,
            dimension,
            selected_project,
            upcoming_months,
            Some(&state.analytics_cache),
        )
        .map_err(AppError::Query)
    }

    pub fn get_fx_history(
        &self,
        currency: String,
        as_of_date: Option<IsoDate>,
        range_months: Option<u32>,
    ) -> Result<FxHistoryDto, String> {
        self.read_analytics_fx_history(currency, as_of_date, range_months)
            .map(|result| result.data)
            .map_err(|error| error.to_string())
    }

    pub fn read_analytics_fx_history(
        &self,
        currency: String,
        as_of_date: Option<IsoDate>,
        range_months: Option<u32>,
    ) -> Result<VersionedRead<FxHistoryDto>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        fx_history_with_cache(
            &state.manager,
            currency,
            as_of_date,
            range_months,
            Some(&state.analytics_cache),
        )
        .map_err(AppError::Query)
    }

    pub fn get_account_tree(
        &self,
        as_of_date: Option<IsoDate>,
        filter: Option<RegisterFilter>,
    ) -> Result<Vec<AccountTreeNodeDto>, String> {
        let state = self.current()?;
        account_tree_with_cache(
            &state.manager,
            as_of_date,
            filter.as_ref(),
            Some(&state.dashboard_cache),
        )
    }

    pub fn query_register(
        &self,
        request: RegisterPageRequestDto,
    ) -> Result<RegisterPageResponseDto, String> {
        register_page(&self.current()?.manager, &request)
    }

    pub fn read_register_window(
        &self,
        req: crate::dto::RegisterWindowRequest,
    ) -> Result<crate::dto::RegisterWindowResponse, crate::AppError> {
        let state = self.current().map_err(crate::AppError::Workspace)?;
        with_readable_ledger(&state.manager, |version, ledger, _| {
            Ok(crate::mapper::read_register_window(ledger, version, &req))
        })
        .map_err(crate::AppError::Workspace)?
    }

    pub fn get_register_archive_index(
        &self,
        request: RegisterArchiveIndexRequestDto,
    ) -> Result<RegisterArchiveIndexDto, String> {
        register_archive_index(&self.current()?.manager, &request)
    }

    pub fn get_register_filter_options(
        &self,
        filter: RegisterFilter,
        as_of_date: Option<IsoDate>,
    ) -> Result<RegisterFilterOptionsDto, String> {
        let cutoff = as_of_date
            .as_deref()
            .map(|s| parse_iso_date(s, "asOfDate"))
            .transpose()?;
        with_readable_ledger(&self.current()?.manager, |_, ledger, _| {
            Ok(crate::mapper::register_filter_options(
                ledger, &filter, cutoff,
            ))
        })
    }

    pub fn get_autocomplete_catalog(&self) -> Result<AutocompleteCatalogDto, String> {
        autocomplete_catalog(&self.current()?.manager)
    }

    pub fn upsert_transaction(
        &self,
        expected_version: u64,
        input: RawTransaction,
    ) -> Result<MutationResultDto, String> {
        upsert_transaction_in_state(&*self.current()?, expected_version, input)
    }

    pub fn create_transactions_batch(
        &self,
        expected_version: u64,
        input: CreateTransactionsBatchInputDto,
    ) -> Result<BatchMutationResultDto, String> {
        create_transactions_batch_in_state(&*self.current()?, expected_version, input)
    }

    pub fn delete_transaction(
        &self,
        expected_version: u64,
        id: EntityIdDto,
    ) -> Result<MutationResultDto, String> {
        delete_transaction_in_state(&*self.current()?, expected_version, id)
    }

    pub fn create_balance_assertion(
        &self,
        input: RawBalanceAssertion,
    ) -> Result<MutationResultDto, String> {
        create_balance_assertion_in_state(&*self.current()?, input)
    }

    pub fn create_balance_assertion_checked(
        &self,
        input: RawBalanceAssertion,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        add_balance_assertion_checked(&state.manager, input, expected_version)
    }

    pub fn delete_balance_assertion(&self, id: EntityIdDto) -> Result<MutationResultDto, String> {
        delete_balance_assertion_in_state(&*self.current()?, id)
    }

    pub fn delete_balance_assertion_checked(
        &self,
        id: EntityIdDto,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        remove_balance_assertion_checked(&state.manager, id, expected_version)
    }

    pub fn undo_last_action(&self) -> Result<UndoRedoResultDto, String> {
        undo_in_state(&*self.current()?)
    }

    pub fn redo_last_action(&self) -> Result<UndoRedoResultDto, String> {
        redo_in_state(&*self.current()?)
    }

    pub fn reload_workspace(&self) -> Result<WorkspaceSummaryDto, String> {
        reload_in_state(&*self.current()?)
    }

    pub fn auto_balance_postings(
        &self,
        request: AutoBalanceRequestDto,
    ) -> Result<AutoBalanceOutcomeDto, String> {
        match request {
            AutoBalanceRequestDto::Draft(draft) => Ok(auto_balance(&draft)),
            AutoBalanceRequestDto::Exchange {
                exchange_preflight: postings,
            } => Ok(AutoBalanceOutcomeDto::ExchangePreview {
                postings: exchange_preflight(postings)?,
            }),
        }
    }

    // Register at call time even if the resulting future waits in a queue.
    pub fn sync_latest_fx_rates(
        &self,
    ) -> impl Future<Output = Result<SyncFxRatesResultDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.sync_latest_fx_rates().await }
    }

    pub fn get_git_backup_status(
        &self,
    ) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.get_git_backup_status().await }
    }

    pub fn init_git_backup(
        &self,
        allow_nested: bool,
    ) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.init_git_backup(allow_nested).await }
    }

    pub fn update_git_backup_settings(
        &self,
        settings: GitBackupSettingsDto,
    ) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.update_git_backup_settings(settings).await }
    }

    pub fn sync_git_backup_now(
        &self,
    ) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.sync_git_backup_now().await }
    }

    pub fn resolve_git_conflict(
        &self,
        action: GitResolutionActionDto,
    ) -> impl Future<Output = Result<GitBackupStatusDto, String>> + Send {
        let session = self.begin_async_op();
        async move { session?.resolve_git_conflict(action).await }
    }

    pub fn open_workspace_in_terminal(&self) -> Result<(), String> {
        let current = self.current()?;
        launch_workspace_terminal(current.manager.root())
    }

    pub fn open_workspace_in_folder(&self) -> Result<(), String> {
        let current = self.current()?;
        launch_workspace_folder(current.manager.root())
    }

    pub fn get_budget_overview(
        &self,
        as_of_date: Option<IsoDate>,
    ) -> Result<BudgetOverviewDto, String> {
        let state = self.current()?;
        budget_overview_with_cache(&state.manager, as_of_date, Some(&state.dashboard_cache))
    }

    /// BudgetOverviewDto already carries the cache snapshot version.
    pub fn read_budget_overview(
        &self,
        as_of_date: Option<IsoDate>,
    ) -> Result<BudgetOverviewDto, AppError> {
        self.get_budget_overview(as_of_date)
            .map_err(AppError::Query)
    }

    pub fn get_budget_cash_flow(
        &self,
        input: BudgetCashFlowRequest,
    ) -> Result<BudgetCashFlowResponse, String> {
        let state = self.current()?;
        with_readable_ledger(&state.manager, |version, ledger, cfg| {
            let date = cash_flow_date(
                version,
                input.expected_version,
                &input.as_of_date,
                input.horizon,
            )?;
            let cached =
                state
                    .dashboard_cache
                    .budget(version, ledger, date, &cfg.display_currency)?;
            let index = cached.cash_flow.as_ref().map_err(Clone::clone)?;
            Ok(BudgetCashFlowResponse {
                snapshot_version: version,
                as_of_date: input.as_of_date,
                series: index.series(input.horizon)?,
            })
        })
    }

    pub fn get_budget_cash_activity(
        &self,
        input: BudgetCashActivityRequest,
    ) -> Result<BudgetCashActivityResponse, String> {
        let state = self.current()?;
        with_readable_ledger(&state.manager, |version, ledger, cfg| {
            let date = cash_flow_date(
                version,
                input.expected_version,
                &input.as_of_date,
                input.horizon,
            )?;
            if !ledger_core::is_valid_currency_code(&input.currency)
                || !(1..=200).contains(&input.limit)
            {
                return Err("invalid cash flow currency or page size".into());
            }
            let cached =
                state
                    .dashboard_cache
                    .budget(version, ledger, date, &cfg.display_currency)?;
            let (rows, total) = budget_cash_flow::activity(
                ledger,
                &cached.overview.envelopes,
                date,
                input.horizon,
                &input.currency,
                input.offset,
                input.limit,
            )?;
            Ok(BudgetCashActivityResponse {
                snapshot_version: version,
                as_of_date: input.as_of_date,
                total,
                rows,
            })
        })
    }

    pub fn get_budget_allocations(
        &self,
        filter: Option<BudgetAllocationFilterDto>,
    ) -> Result<Vec<BudgetAllocationDto>, String> {
        let state = self.current()?;
        budget_allocations(&state.manager, filter.as_ref())
    }

    pub fn upsert_project(&self, input: RawProject) -> Result<MutationResultDto, String> {
        upsert_project_in_state(&*self.current()?, input)
    }

    pub fn upsert_project_checked(
        &self,
        input: RawProject,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        save_project_checked(&state.manager, input, expected_version)
    }

    pub fn upsert_project_with_caps(
        &self,
        input: UpsertProjectWithCapsInputDto,
    ) -> Result<MutationResultDto, String> {
        upsert_project_with_caps_in_state(&*self.current()?, input)
    }

    pub fn upsert_project_with_caps_checked(
        &self,
        input: UpsertProjectWithCapsInputDto,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        save_project_with_caps_checked(&state.manager, input, expected_version)
    }

    pub fn preview_close_project(
        &self,
        input: PreviewCloseProjectInputDto,
    ) -> Result<Vec<BudgetEnvelopeEvaluationDto>, String> {
        let state = self.current()?;
        close_project_preview(&state.manager, input)
    }

    pub fn read_preview_close_project(
        &self,
        input: PreviewCloseProjectInputDto,
    ) -> Result<VersionedRead<Vec<BudgetEnvelopeEvaluationDto>>, AppError> {
        let state = self.current().map_err(AppError::Workspace)?;
        versioned_close_project_preview(&state.manager, input).map_err(AppError::Query)
    }

    pub fn close_project(
        &self,
        expected_version: u64,
        input: CloseProjectInputDto,
    ) -> Result<MutationResultDto, String> {
        close_project_in_state(&*self.current()?, expected_version, input)
    }

    pub fn set_accounts_on_budget(
        &self,
        expected_version: u64,
        updates: Vec<AccountOnBudgetUpdateDto>,
        budget_start_date: Option<IsoDate>,
    ) -> Result<MutationResultDto, String> {
        set_accounts_on_budget_in_state(
            &*self.current()?,
            expected_version,
            updates,
            budget_start_date,
        )
    }

    pub fn set_budget_start_date(
        &self,
        expected_version: u64,
        start_date: Option<IsoDate>,
    ) -> Result<MutationResultDto, String> {
        set_budget_start_date_in_state(&*self.current()?, expected_version, start_date)
    }

    pub fn upsert_budget_envelope(
        &self,
        expected_version: u64,
        input: RawBudgetEnvelope,
    ) -> Result<MutationResultDto, String> {
        upsert_budget_envelope_in_state(&*self.current()?, expected_version, input)
    }

    pub fn delete_budget_envelope(
        &self,
        expected_version: u64,
        id: EntityIdDto,
    ) -> Result<MutationResultDto, String> {
        delete_budget_envelope_in_state(&*self.current()?, expected_version, id)
    }

    pub fn upsert_project_budget_cap(
        &self,
        input: RawProjectBudgetCap,
    ) -> Result<MutationResultDto, String> {
        upsert_project_budget_cap_in_state(&*self.current()?, input)
    }

    pub fn upsert_project_budget_cap_checked(
        &self,
        input: RawProjectBudgetCap,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        save_project_budget_cap_checked(&state.manager, input, expected_version)
    }

    pub fn delete_project_budget_cap(
        &self,
        project: String,
        currency: String,
    ) -> Result<MutationResultDto, String> {
        delete_project_budget_cap_in_state(&*self.current()?, &project, &currency)
    }

    pub fn delete_project_budget_cap_checked(
        &self,
        project: String,
        currency: String,
        expected_version: Option<u64>,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        remove_project_budget_cap_checked(&state.manager, &project, &currency, expected_version)
    }

    pub fn upsert_budget_allocation(
        &self,
        expected_version: u64,
        input: RawBudgetAllocation,
    ) -> Result<MutationResultDto, String> {
        upsert_budget_allocation_in_state(&*self.current()?, expected_version, input)
    }

    pub fn delete_budget_allocation(
        &self,
        expected_version: u64,
        id: EntityIdDto,
    ) -> Result<MutationResultDto, String> {
        delete_budget_allocation_in_state(&*self.current()?, expected_version, id)
    }

    pub fn create_budget_allocations_batch(
        &self,
        expected_version: u64,
        allocations: Vec<RawBudgetAllocation>,
        description: Option<String>,
    ) -> Result<BatchMutationResultDto, String> {
        create_budget_allocations_batch_in_state(
            &*self.current()?,
            expected_version,
            allocations,
            description,
        )
    }

    pub fn get_budget_resolution_items(
        &self,
        input: ResolutionFilter,
    ) -> Result<ResolutionPage, String> {
        let state = self.current()?;
        with_readable_ledger(&state.manager, |version, ledger, _| {
            let date = parse_iso_date(&input.as_of_date, "asOfDate")?;
            let mut items = ledger_core::budget::budget_resolution_items(ledger, date)
                .map_err(|e| e.to_string())?;
            if let Some(ids) = input.history_envelope_ids {
                let ids: std::collections::HashSet<_> = ids.into_iter().collect();
                let latest = |item: &ledger_core::budget::ResolutionItem| {
                    item.history
                        .iter()
                        .rev()
                        .find(|r| {
                            r.parts
                                .iter()
                                .any(|p| p.envelope_id.is_some_and(|id| ids.contains(&id.raw())))
                        })
                        .map(|r| (r.date, r.id))
                };
                items.retain(|i| latest(i).is_some());
                items.sort_by_cached_key(|i| std::cmp::Reverse(latest(i)));
            }
            if let Some(id) = input.refund_for {
                let refund = items
                    .iter()
                    .find(|i| i.transaction_id.raw() == id)
                    .ok_or("SOURCE_CHANGED missing refund")?;
                let date = refund.date;
                let links = refund
                    .payments
                    .iter()
                    .chain(&refund.expenses)
                    .flat_map(|l| &l.links)
                    .filter(|s| s.starts_with("rf-"))
                    .cloned()
                    .collect::<std::collections::HashSet<_>>();
                let selected = refund
                    .parts
                    .iter()
                    .filter_map(|p| p.original_transaction_id)
                    .collect::<std::collections::HashSet<_>>();
                items.retain(|i| {
                    i.date <= date
                        && i.transaction_id.raw() != id
                        && i.conflict.is_none()
                        && i.parts.iter().any(|p| {
                            p.kind == ledger_core::budget::PartKind::Expense
                                && p.paid_amount.is_some()
                                && p.envelope_id.is_some()
                                && (p.id.is_some() || i.parts.len() == 1)
                        })
                });
                items.sort_by_key(|i| {
                    let linked = i
                        .payments
                        .iter()
                        .chain(&i.expenses)
                        .flat_map(|l| &l.links)
                        .any(|l| links.contains(l));
                    (!selected.contains(&i.transaction_id), !linked)
                });
            }
            items.retain(|i| {
                input
                    .transaction_id
                    .is_none_or(|id| id == i.transaction_id.raw())
                    && input.envelope_id.is_none_or(|id| {
                        i.parts
                            .iter()
                            .chain(i.history.iter().flat_map(|r| &r.parts))
                            .any(|p| p.envelope_id.map(EntityId::raw) == Some(id))
                    })
                    && input.status.as_ref().is_none_or(|s| i.statuses.contains(s))
            });
            // Count transactions, not parts, before applying the tab and pagination.
            let matched_total = items.len();
            let mut pending_count = 0;
            items.retain(|item| {
                let pending = item
                    .statuses
                    .iter()
                    .any(|s| matches!(s.as_str(), "needsSplit" | "needsValue" | "needsReview"));
                pending_count += usize::from(pending);
                input.pending.is_none_or(|required| required == pending)
            });
            let total = items.len();
            let items: Vec<_> = items
                .into_iter()
                .skip(input.offset.unwrap_or(0))
                .take(input.limit.unwrap_or(100).min(200))
                .collect();
            let memos = items
                .iter()
                .filter_map(|item| ledger.transaction_by_id(item.transaction_id))
                .map(|tx| (tx.id.raw(), tx.memo.clone()))
                .collect();
            Ok(ResolutionPage {
                memos,
                matched_total,
                pending_count,
                snapshot_version: validate_safe_int(version, "snapshotVersion")?,
                as_of_date: input.as_of_date,
                total,
                items,
            })
        })
    }

    pub fn preview_budget_resolution(
        &self,
        input: ResolutionRequest,
    ) -> Result<BudgetPreview, String> {
        let state = self.current()?;
        with_readable_ledger(&state.manager, |version, ledger, config| {
            if input.expected_version != version {
                return Err("STALE_SNAPSHOT refresh before preview".into());
            }
            let (_, after) = prepare_resolutions(ledger, &input, default_as_of_date())?;
            preview_result(ledger, version, config, after, &state.dashboard_cache)
        })
    }

    pub fn apply_budget_resolution(
        &self,
        input: ResolutionRequest,
    ) -> Result<MutationResultDto, String> {
        let state = self.current()?;
        state.git_backup.ensure_writable()?;
        let outcome = state
            .manager
            .apply_budget_resolution(&input, default_as_of_date())
            .map_err(|e| match e {
                WorkspaceError::ValidationFailed(message) => message,
                other => other.to_string(),
            })?;
        mutation_result_from_outcome(&state.manager, outcome)
    }

    pub fn preview_budget_impact(&self, input: BudgetImpact) -> Result<BudgetPreview, String> {
        preview_budget_impact_in_state(&*self.current()?, input)
    }
}

impl PinnedAsyncSession {
    async fn git(
        self,
        operation: impl FnOnce(&crate::git_backup::GitBackupController) -> Result<GitBackupStatusDto, String>
            + Send
            + 'static,
    ) -> Result<GitBackupStatusDto, String> {
        tokio::task::spawn_blocking(move || {
            // Cancellation of the awaiting task cannot stop running Git I/O.
            // Keep the entire registration alive until the worker itself exits.
            let session = self;
            operation(&session.state.git_backup)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub(crate) async fn sync_latest_fx_rates(self) -> Result<SyncFxRatesResultDto, String> {
        sync_fx_rates_in_state(&self.state).await
    }

    pub(crate) async fn get_git_backup_status(self) -> Result<GitBackupStatusDto, String> {
        self.git(move |git| Ok(git.refresh_status())).await
    }

    pub(crate) async fn init_git_backup(
        self,
        allow_nested: bool,
    ) -> Result<GitBackupStatusDto, String> {
        self.git(move |git| git.init_backup(allow_nested)).await
    }

    pub(crate) async fn update_git_backup_settings(
        self,
        settings: GitBackupSettingsDto,
    ) -> Result<GitBackupStatusDto, String> {
        self.git(move |git| git.update_settings(settings)).await
    }

    pub(crate) async fn sync_git_backup_now(self) -> Result<GitBackupStatusDto, String> {
        self.git(move |git| git.sync_now()).await
    }

    pub(crate) async fn resolve_git_conflict(
        self,
        action: GitResolutionActionDto,
    ) -> Result<GitBackupStatusDto, String> {
        self.git(move |git| git.resolve_conflict(action)).await
    }
}

#[cfg(test)]
#[test]
fn snapshot_reads_share_cache_cells_with_classic_reads_until_version_changes() {
    let dir = tempfile::tempdir().unwrap();
    let host = WorkspaceHost::open_at(
        &dir.path().join("ledger"),
        "CNY",
        dir.path().join("prefs"),
        Arc::new(crate::NoopEventSink),
    )
    .unwrap();
    let date = || Some("2026-05-20".to_owned());
    let query = DashboardReadRequest {
        as_of_date: date(),
        filter: Some(RegisterFilter {
            account_prefix: Some("Assets".into()),
            ..Default::default()
        }),
        include_account_tree: true,
        ..Default::default()
    };
    let cells = || {
        let state = host.current().unwrap();
        let dashboard = state
            .dashboard_cache
            .aggregation
            .lock()
            .unwrap()
            .clone()
            .unwrap();
        let cashflow = state.analytics_cache.store.lock().unwrap().cashflow.entries[0]
            .1
            .clone();
        let budget = state
            .dashboard_cache
            .budget_overviews
            .lock()
            .unwrap()
            .1
            .entries[0]
            .1
            .clone();
        (dashboard, cashflow, budget)
    };
    let read = || {
        host.read_dashboard(query.clone()).unwrap();
        host.read_analytics_cashflow(date(), None, Some(1), Some(1))
            .unwrap();
        host.read_budget_overview(date()).unwrap();
    };
    read();
    let old = cells();
    host.get_overview(date(), None, query.filter.clone(), None)
        .unwrap();
    host.get_cashflow_analytics(date(), None, Some(1), Some(1))
        .unwrap();
    host.get_budget_overview(date()).unwrap();
    host.read_analytics_cashflow(date(), None, Some(1), Some(2))
        .unwrap();
    assert_eq!(
        host.current()
            .unwrap()
            .analytics_cache
            .store
            .lock()
            .unwrap()
            .cashflow
            .entries
            .len(),
        2
    );
    let same = cells();
    assert!(Arc::ptr_eq(&old.0, &same.0));
    assert!(Arc::ptr_eq(&old.1, &same.1));
    assert!(Arc::ptr_eq(&old.2, &same.2));
    host.reload_workspace().unwrap();
    read();
    let next = cells();
    assert!(!Arc::ptr_eq(&old.0, &next.0));
    assert!(!Arc::ptr_eq(&old.1, &next.1));
    assert!(!Arc::ptr_eq(&old.2, &next.2));
}

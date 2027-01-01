//! Typed in-process `Dashboard`, `Catalog`, `Analytics`, and `Budgets` NSH modules.
//!
//! Methods call `ledger_app::WorkspaceHost` directly without
//! `dispatch_sync` or JSON serialization.

use std::collections::BTreeMap;

use crate::transactions::MutationResult;
use crate::wire::{SafeU64, try_all};
use ledger_app::{dto as app, mapper::format_iso_date};
use nsh_core::{
    element::{JsHost, JsIn, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

use crate::register::{RegisterBalanceAssertion, RegisterCurrencyAmount, RegisterFilterInput};

// Shared Enums & Supporting Output DTOs

native_enums! {
    /// Top-level accounting classification of an account.
    AccountRootType(app::AccountRootTypeDto) { Assets, Liabilities, Equity, Income, Expenses }

    /// Lifecycle status of a project.
    ProjectStatus(app::ProjectStatusDto) { Active, Completed, Archived }

    /// Display FX valuation completeness state.
    ValuationStatus(app::ValuationStatusDto) { Complete, Stale, Partial, Unvalued }

    /// Classification of an upcoming scheduled expense.
    UpcomingExpenseKind(app::UpcomingExpenseKindDto) { Installment, Recurring, Scheduled }

    /// Column placement for a cashflow Sankey node.
    SankeyColumn(app::SankeyColumnDto) { Income, Hub, Expense, Savings }

    /// Grouping dimension for net-worth series analytics.
    NetWorthGroupBy(app::NetWorthGroupByDto) { Category, Currency, Owner }

    /// Grouping dimension for activity analytics.
    ActivityDimension(app::ActivityDimensionDto) { Project, Tag, Payee }
}

native_objects! {
    /// Display-currency valued total paired with native currency breakdown.
    from ValuedTotal(dto: app::ValuedTotalDto) {
        display_currency: String,
        #[prop(nullable)] amount: Option<String>,
        status: ValuationStatus,
        #[prop(nullable)] oldest_quote_date: Option<String>,
        missing_currencies: Vec<String>,
        stale_currencies: Vec<String>,
        native_breakdown: Vec<RegisterCurrencyAmount>,
    }

    /// Latest FX quote surfaced on the dashboard overview.
    from FxQuoteDisplay(dto: app::FxQuoteDisplayDto) {
        currency: String,
        #[prop(nullable)] rate: Option<String>,
        #[prop(nullable)] quote_date: Option<String>,
        is_stale: bool,
    }

    /// One monthly point in the dashboard series.
    from DashboardMonthPoint(dto: app::DashboardMonthPointDto) {
        #[prop(nullable)] savings_rate_pct_exact: Option<String>,
        month: String,
        income: ValuedTotal,
        expenses: ValuedTotal,
        net_savings: ValuedTotal,
        net_worth: ValuedTotal,
    }

    /// Top-category breakdown entry on the dashboard or project detail.
    from DashboardCategoryItem(dto: app::DashboardCategoryItemDto) {
        account: String,
        label: String,
        total: ValuedTotal,
    }

    /// Upcoming scheduled expense entry on the dashboard overview.
    try_from UpcomingExpenseItem(dto: app::UpcomingExpenseItemDto) {
        id: SafeU64 = SafeU64::new(dto.id, "upcomingExpense.id")?,
        date: String,
        label: String,
        account: String,
        kind: UpcomingExpenseKind,
        total: ValuedTotal,
    }

    /// Dashboard overview payload.
    try_from Overview(dto: app::OverviewDto) {
        #[prop(nullable)] savings_rate_pct_exact: Option<String>,
        as_of_date: String,
        month: String,
        display_currency: String,
        assets: ValuedTotal,
        liabilities: ValuedTotal,
        net_worth: ValuedTotal,
        monthly_income: ValuedTotal,
        monthly_expenses: ValuedTotal,
        monthly_net_savings: ValuedTotal,
        fx_coverage_status: ValuationStatus,
        #[prop(nullable)] oldest_fx_date: Option<String>,
        missing_fx_currencies: Vec<String>,
        stale_fx_currencies: Vec<String>,
        fx_quotes: Vec<FxQuoteDisplay>,
        is_filtered: bool,
        matched_tx_count: u32,
        #[prop(nullable)] period_from: Option<String>,
        period_to: String,
        monthly_series: Vec<DashboardMonthPoint>,
        top_expenses: Vec<DashboardCategoryItem>,
        asset_allocation: Vec<DashboardCategoryItem>,
        pending_tx_count: u32,
        failed_assertions: Vec<RegisterBalanceAssertion> = try_all(dto.failed_assertions)?,
        upcoming_expenses: Vec<UpcomingExpenseItem> = try_all(dto.upcoming_expenses)?,
        upcoming_expenses_total: ValuedTotal,
        upcoming_expenses_count: u32,
    }

    /// Hierarchical account tree node with direct, rollup, and display balances.
    try_from AccountTreeNode(dto: app::AccountTreeNodeDto) {
        name: String,
        segment: String,
        root_type: AccountRootType,
        is_virtual: bool,
        is_closed: bool,
        #[prop(nullable)] open_date: Option<String> = dto.open_date.map(format_iso_date),
        #[prop(nullable)] close_date: Option<String> = dto.close_date.map(format_iso_date),
        allowed_currencies: Vec<String>,
        on_budget: bool,
        direct_balances: Vec<RegisterCurrencyAmount>,
        rollup_balances: Vec<RegisterCurrencyAmount>,
        display_rollup_balances: Vec<RegisterCurrencyAmount>,
        #[prop(nullable)]
        latest_assertion: Option<RegisterBalanceAssertion> =
            dto.latest_assertion.map(TryInto::try_into).transpose()?,
        children: Vec<AccountTreeNode> = try_all(dto.children)?,
    }
}

// Dashboard Module

wire_object! {
    /// Request payload for `Dashboard.read`.
    #[derive(Default)]
    try_into DashboardReadRequestInput(r => app::DashboardReadRequest) {
        as_of_date as "asOfDate": Option<String> = None,
        month: Option<String> = None,
        filter: Option<RegisterFilterInput> = None => filter(r.filter)?,
        range_months as "rangeMonths": Option<u32> = None,
        include_account_tree as "includeAccountTree": bool = false,
    }
}

wire_object! {
    /// Snapshot-consistent dashboard overview (and optional account tree) returned by `Dashboard.read`.
    try_from DashboardReadResponse(dto: app::DashboardReadResponse) {
        snapshot_version as "snapshotVersion": SafeU64 =>
            SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        overview: Overview => dto.overview.try_into()?,
        #[skip_none] account_tree as "accountTree": Option<Vec<AccountTreeNode>> =>
            dto.account_tree.map(try_all).transpose()?,
    }
}

host_methods! {
    /// Typed in-process dashboard module exported to TSX.
    Dashboard(host);

    /// Read dashboard overview and optional account tree from one workspace snapshot.
    fn read(request: Option<DashboardReadRequestInput>) -> DashboardReadResponse
        => host.read_dashboard(request.unwrap_or_default().try_into()?);
}

// Catalog Module

native_objects! {
    /// Available filter choices computed for the active register slice.
    from RegisterFilterOptions(dto: app::RegisterFilterOptionsDto) {
        projects: Vec<String>,
        accounts: Vec<String>,
        tags: Vec<String>,
        payees: Vec<String>,
    }

    /// Account autocomplete entry.
    from AutocompleteAccountItem(dto: app::AutocompleteAccountItemDto) {
        name: String,
        root_type: AccountRootType,
        allowed_currencies: Vec<String>,
        #[prop(nullable)] autofill_currency: Option<String>,
        on_budget: bool,
        favourite: bool,
        usage_count: u32,
        #[prop(nullable)] last_used_date: Option<String>,
    }

    /// Payee autocomplete entry.
    from AutocompletePayeeItem(dto: app::AutocompletePayeeItemDto) {
        name: String,
        usage_count: u32,
        #[prop(nullable)] last_used_date: Option<String>,
    }

    /// Tag autocomplete entry.
    from AutocompleteTagItem(dto: app::AutocompleteTagItemDto) {
        name: String,
        #[prop(nullable)] color: Option<String>,
        usage_count: u32,
        #[prop(nullable)] last_used_date: Option<String>,
    }

    /// Project autocomplete entry.
    from AutocompleteProjectItem(dto: app::AutocompleteProjectItemDto) {
        name: String,
        status: ProjectStatus,
        usage_count: u32,
        #[prop(nullable)] last_used_date: Option<String>,
    }

    /// Full autocomplete catalog for accounts, payees, tags, projects, and currencies.
    from AutocompleteCatalog(dto: app::AutocompleteCatalogDto) {
        accounts: Vec<AutocompleteAccountItem>,
        payees: Vec<AutocompletePayeeItem>,
        tags: Vec<AutocompleteTagItem>,
        projects: Vec<AutocompleteProjectItem>,
        currencies: Vec<String>,
    }
}

wire_object! {
    /// Request payload for `Catalog.read`.
    #[derive(Default)]
    try_into CatalogReadRequestInput(r => app::CatalogReadRequest) {
        as_of_date as "asOfDate": Option<String> = None,
        filter: RegisterFilterInput = RegisterFilterInput::default() => r.filter.try_into()?,
        include_filter_options as "includeFilterOptions": bool = false,
        include_autocomplete_catalog as "includeAutocompleteCatalog": bool = false,
    }
}

wire_object! {
    /// Snapshot-consistent filter options and/or autocomplete catalog returned by `Catalog.read`.
    try_from CatalogReadResponse(dto: app::CatalogReadResponse) {
        snapshot_version as "snapshotVersion": SafeU64 =>
            SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        #[skip_none] filter_options as "filterOptions": Option<RegisterFilterOptions> =>
            dto.filter_options.map(Into::into),
        #[skip_none] autocomplete_catalog as "autocompleteCatalog": Option<AutocompleteCatalog> =>
            dto.autocomplete_catalog.map(Into::into),
    }
}

native_objects! {
    writes {
        /// Request payload for `Catalog.setAccountFavourite`.
        SetAccountFavouriteRequestInput { name: String, favourite: bool }
    }
}

host_methods! {
    /// Typed in-process catalog module exported to TSX.
    Catalog(host);

    /// Read filter options and/or autocomplete catalog from one workspace snapshot.
    fn read(request: Option<CatalogReadRequestInput>) -> CatalogReadResponse
        => host.read_catalog(request.unwrap_or_default().try_into()?);

    /// Update the favourite marker of a registered account.
    fn set_account_favourite(request: SetAccountFavouriteRequestInput) -> MutationResult
        => host.set_account_favourite(request.expected_version.0, request.name, request.favourite);
}

// Analytics Module

native_objects! {
    /// Monthly cashflow point.
    from CashflowMonthPoint(dto: app::CashflowMonthPointDto) [float] {
        #[prop(nullable)] savings_rate_pct_exact: Option<String>,
        month: String,
        income: ValuedTotal,
        expenses: ValuedTotal,
        net_savings: ValuedTotal,
        #[prop(nullable)] savings_rate_pct: Option<f64>,
    }

    /// Cashflow Sankey node.
    from SankeyNode(dto: app::SankeyNodeDto) {
        id: String,
        label: String,
        #[prop(nullable)] account_prefix: Option<String>,
        column: SankeyColumn,
        depth: u32,
        total: ValuedTotal,
    }

    /// Cashflow Sankey directed edge.
    from SankeyLink(dto: app::SankeyLinkDto) {
        source: String,
        target: String,
        value: String,
        total: ValuedTotal,
    }

    /// Cashflow analytics report payload.
    from CashflowAnalytics(dto: app::CashflowAnalyticsDto) [float] {
        #[prop(nullable)] savings_rate_pct_exact: Option<String>,
        as_of_date: String,
        #[prop(nullable)] period_from: Option<String>,
        period_to: String,
        display_currency: String,
        is_filtered: bool,
        matched_tx_count: u32,
        total_income: ValuedTotal,
        total_expenses: ValuedTotal,
        net_savings: ValuedTotal,
        #[prop(nullable)] savings_rate_pct: Option<f64>,
        monthly_series: Vec<CashflowMonthPoint>,
        sankey_nodes: Vec<SankeyNode>,
        sankey_links: Vec<SankeyLink>,
    }

    /// Hierarchical breakdown tree node.
    from HierarchyBreakdownNode(dto: app::HierarchyBreakdownNodeDto) [float] {
        account: String,
        segment: String,
        label: String,
        depth: u32,
        is_leaf: bool,
        total: ValuedTotal,
        #[prop(nullable)] share_pct: Option<f64>,
        children: Vec<HierarchyBreakdownNode>,
    }

    /// Currency exposure item in a hierarchy breakdown.
    from CurrencyExposureItem(dto: app::CurrencyExposureItemDto) [float] {
        currency: String,
        native_amount: String,
        valued_total: ValuedTotal,
        #[prop(nullable)] share_pct: Option<f64>,
    }

    /// Hierarchy breakdown analytics payload.
    from HierarchyBreakdown(dto: app::HierarchyBreakdownDto) [float] {
        as_of_date: String,
        #[prop(nullable)] period_from: Option<String>,
        period_to: String,
        display_currency: String,
        root_type: AccountRootType,
        is_filtered: bool,
        root: HierarchyBreakdownNode,
        currency_exposure: Vec<CurrencyExposureItem>,
    }

    /// Series legend descriptor for net-worth analytics.
    from SeriesKey(dto: app::SeriesKeyDto) {
        key: String,
        label: String,
        #[prop(nullable)] account_prefix: Option<String>,
    }

    /// Single valued slice inside a net-worth series point.
    from SeriesSlice(dto: app::SeriesSliceDto) {
        key: String,
        total: ValuedTotal,
    }

    /// Monthly point in the net-worth analytics series.
    from NetWorthSeriesPoint(dto: app::NetWorthSeriesPointDto) {
        month: String,
        date: String,
        assets_total: ValuedTotal,
        liabilities_total: ValuedTotal,
        net_worth: ValuedTotal,
        asset_slices: Vec<SeriesSlice>,
        liability_slices: Vec<SeriesSlice>,
    }

    /// Net-worth analytics payload.
    from NetWorthAnalytics(dto: app::NetWorthAnalyticsDto) {
        as_of_date: String,
        display_currency: String,
        group_by: NetWorthGroupBy,
        owner_mode_enabled: bool,
        is_filtered: bool,
        asset_series_keys: Vec<SeriesKey>,
        liability_series_keys: Vec<SeriesKey>,
        points: Vec<NetWorthSeriesPoint>,
    }

    /// Daily calendar cell for activity analytics.
    from DailyActivityCell(dto: app::DailyActivityCellDto) {
        date: String,
        tx_count: u32,
        expenses: ValuedTotal,
        income: ValuedTotal,
        net: ValuedTotal,
    }

    /// Dimension item for project/tag/payee activity analytics.
    from DimensionBreakdownItem(dto: app::DimensionBreakdownItemDto) {
        key: String,
        label: String,
        tx_count: u32,
        gross_expenses: ValuedTotal,
        net_expenses: ValuedTotal,
        income: ValuedTotal,
        #[prop(nullable)] status: Option<ProjectStatus>,
        #[prop(nullable)] start_date: Option<String>,
        #[prop(nullable)] end_date: Option<String>,
    }

    /// Daily cumulative expense point inside a project detail series.
    from ProjectDayPoint(dto: app::ProjectDayPointDto) {
        date: String,
        daily_expenses: ValuedTotal,
        cumulative_expenses: ValuedTotal,
    }

    /// Selected project detail series inside activity analytics.
    from ProjectDetailSeries(dto: app::ProjectDetailSeriesDto) {
        project: String,
        #[prop(nullable)] status: Option<ProjectStatus>,
        #[prop(nullable)] start_date: Option<String>,
        #[prop(nullable)] end_date: Option<String>,
        tx_count: u32,
        gross_expenses: ValuedTotal,
        net_expenses: ValuedTotal,
        cumulative_series: Vec<ProjectDayPoint>,
        category_breakdown: Vec<DashboardCategoryItem>,
    }

    /// Monthly upcoming commitment totals inside activity analytics.
    from UpcomingCommitmentMonth(dto: app::UpcomingCommitmentMonthDto) {
        month: String,
        installment: ValuedTotal,
        recurring: ValuedTotal,
        other: ValuedTotal,
        total: ValuedTotal,
        tx_count: u32,
    }

    /// Activity analytics payload.
    from ActivityAnalytics(dto: app::ActivityAnalyticsDto) {
        as_of_date: String,
        display_currency: String,
        year: i32,
        available_years: Vec<i32>,
        dimension: ActivityDimension,
        daily_calendar: Vec<DailyActivityCell>,
        dimension_items: Vec<DimensionBreakdownItem>,
        #[prop(nullable)]
        project_detail: Option<ProjectDetailSeries>,
        upcoming_commitments: Vec<UpcomingCommitmentMonth>,
    }

    /// Single FX rate history point.
    from FxHistoryPoint(dto: app::FxHistoryPointDto) {
        date: String,
        rate: String,
        is_stale: bool,
    }

    /// FX rate history report payload.
    from FxHistory(dto: app::FxHistoryDto) [float] {
        base_currency: String,
        display_currency: String,
        as_of_date: String,
        points: Vec<FxHistoryPoint>,
        #[prop(nullable)] latest_rate: Option<String>,
        #[prop(nullable)] latest_date: Option<String>,
        #[prop(nullable)] min_rate: Option<String>,
        #[prop(nullable)] max_rate: Option<String>,
        #[prop(nullable)] change_pct: Option<f64>,
    }
}

native_objects! {
    requests {
        /// Request payload for `Analytics.readCashflow`.
        #[derive(Default)]
        pub struct CashflowAnalyticsRequestInput {
            pub as_of_date: Option<String>,
            pub filter: Option<RegisterFilterInput>,
            pub range_months: Option<u32>,
            /// Optional Sankey depth (`0..=255`).
            pub sankey_depth: Option<u32>,
        }

        /// Request payload for `Analytics.readHierarchy`.
        pub struct HierarchyBreakdownRequestInput {
            pub as_of_date: Option<String>,
            pub filter: Option<RegisterFilterInput>,
            pub root_type: AccountRootType,
        }

        /// Request payload for `Analytics.readNetWorth`.
        pub struct NetWorthAnalyticsRequestInput {
            pub as_of_date: Option<String>,
            pub filter: Option<RegisterFilterInput>,
            pub range_months: Option<u32>,
            pub group_by: NetWorthGroupBy,
        }

        /// Request payload for `Analytics.readActivity`.
        pub struct ActivityAnalyticsRequestInput {
            pub as_of_date: Option<String>,
            pub filter: Option<RegisterFilterInput>,
            pub year: Option<i32>,
            pub dimension: ActivityDimension,
            pub selected_project: Option<String>,
            pub upcoming_months: Option<u32>,
        }

        /// Request payload for `Analytics.readFxHistory`.
        pub struct FxHistoryRequestInput {
            pub currency: String,
            pub as_of_date: Option<String>,
            pub range_months: Option<u32>,
        }

        /// Request payload for `Budgets.readOverview`.
        #[derive(Default)]
        pub struct BudgetOverviewRequestInput { pub as_of_date: Option<String> }
    }
}

// Keep the five public result names for generated TypeScript, with one
// checked conversion from the host's generic snapshot result.
macro_rules! versioned_reports {
    ($(#[doc = $doc:literal] $name:ident($data:ident, $dto:ty) $([$float:ident])?;)*) => {
        native_objects! { $(
            #[doc = $doc]
            try_from $name(read: app::VersionedRead<$dto>) $([$float])? {
                snapshot_version: SafeU64 = SafeU64::new(read.snapshot_version, "snapshotVersion")?,
                data: $data,
            }
        )* }
    };
}

versioned_reports! {
    /// Versioned wrapper returned by `Analytics.readCashflow`.
    VersionedCashflowAnalytics(CashflowAnalytics, app::CashflowAnalyticsDto) [float];
    /// Versioned wrapper returned by `Analytics.readHierarchy`.
    VersionedHierarchyBreakdown(HierarchyBreakdown, app::HierarchyBreakdownDto) [float];
    /// Versioned wrapper returned by `Analytics.readNetWorth`.
    VersionedNetWorthAnalytics(NetWorthAnalytics, app::NetWorthAnalyticsDto);
    /// Versioned wrapper returned by `Analytics.readActivity`.
    VersionedActivityAnalytics(ActivityAnalytics, app::ActivityAnalyticsDto);
    /// Versioned wrapper returned by `Analytics.readFxHistory`.
    VersionedFxHistory(FxHistory, app::FxHistoryDto) [float];
}

fn filter(input: Option<RegisterFilterInput>) -> Result<Option<app::RegisterFilter>, String> {
    input.map(TryInto::try_into).transpose()
}

host_methods! {
    /// Typed in-process analytics module exported to TSX.
    Analytics(host);

    /// Read snapshot-versioned cashflow analytics.
    fn read_cashflow(request: Option<CashflowAnalyticsRequestInput>) -> VersionedCashflowAnalytics
        => {
            let r = request.unwrap_or_default();
            let filter = filter(r.filter)?;
            let depth = r.sankey_depth.map(|d| {
                u8::try_from(d).map_err(|_| format!("sankeyDepth value {d} exceeds u8 bound 255"))
            }).transpose()?;
            host.read_analytics_cashflow(r.as_of_date, filter, r.range_months, depth)
        };

    /// Read snapshot-versioned hierarchy breakdown analytics.
    fn read_hierarchy(request: HierarchyBreakdownRequestInput) -> VersionedHierarchyBreakdown
        => host.read_analytics_hierarchy(
            request.as_of_date,
            filter(request.filter)?,
            request.root_type.into(),
        );

    /// Read snapshot-versioned net-worth analytics.
    fn read_net_worth(request: NetWorthAnalyticsRequestInput) -> VersionedNetWorthAnalytics
        => host.read_analytics_net_worth(
            request.as_of_date,
            filter(request.filter)?,
            request.range_months,
            request.group_by.into(),
        );

    /// Read snapshot-versioned activity analytics.
    fn read_activity(request: ActivityAnalyticsRequestInput) -> VersionedActivityAnalytics
        => host.read_analytics_activity(
            request.as_of_date,
            filter(request.filter)?,
            request.year,
            request.dimension.into(),
            request.selected_project,
            request.upcoming_months,
        );

    /// Read snapshot-versioned FX history analytics.
    fn read_fx_history(request: FxHistoryRequestInput) -> VersionedFxHistory
        => host.read_analytics_fx_history(request.currency, request.as_of_date, request.range_months);
}

// Budgets Module (`Budgets.readOverview`)

native_objects! {
    /// Unbudgeted outflow summary entry.
    try_from UnbudgetedOutflowItem(dto: app::UnbudgetedOutflowItemDto) {
        #[prop(nullable)] project: Option<String>,
        account: String,
        amount: String,
        tx_count: u32,
        tx_ids: Vec<SafeU64> = SafeU64::list(dto.tx_ids, "unbudgetedItem.txIds")?,
    }

    /// Per-currency cash pool summary inside `BudgetOverview`.
    try_from CurrencyBudgetPool(dto: app::CurrencyBudgetPoolDto) {
        currency: String,
        cash_pool: String,
        reserved_total: String,
        ready_to_assign: String,
        is_complete: bool,
        unbudgeted_outflow_total: String,
        unbudgeted_items: Vec<UnbudgetedOutflowItem> = try_all(dto.unbudgeted_items)?,
    }

    /// Per-currency summary for a project budget.
    from ProjectBudgetCurrencySummary(dto: app::ProjectBudgetCurrencySummaryDto) {
        reserved_total: String,
        is_complete: bool,
        currency: String,
        #[prop(nullable)] cap_target: Option<String>,
        envelopes_target_total: String,
        assigned_total: String,
        #[prop(nullable)] activity_total: Option<String>,
        scheduled_total: String,
        #[prop(nullable)] available_total: Option<String>,
        unbudgeted_outflow_total: String,
    }

    /// Project budget overview entry.
    from ProjectBudgetSummary(dto: app::ProjectBudgetSummaryDto) {
        name: String,
        status: ProjectStatus,
        #[prop(nullable)] start_date: Option<String>,
        #[prop(nullable)] end_date: Option<String>,
        #[prop(nullable)] description: Option<String>,
        currencies: Vec<ProjectBudgetCurrencySummary>,
    }

    /// Project budget cap definition.
    from ProjectBudgetCap(dto: app::RawProjectBudgetCap) {
        project: String,
        currency: String,
        target: String = dto.target.to_wire().0,
    }

    /// Automatic funding target rule effective from a date.
    from AutoAllocateRuleOutput(dto: ledger_core::AutoAllocateRule) {
        from: String = format_iso_date(dto.from),
        #[prop(nullable)] target: Option<String> = dto.target.map(|t| t.to_wire().0),
    }

    /// Derived automatic funding grant.
    from AutoAllocationOutput(dto: ledger_core::AutoAllocation) {
        date: String = format_iso_date(dto.date),
        amount: String = dto.amount.to_wire().0,
    }

    /// Per-currency true balance breakdown on an evaluated budget envelope.
    from BudgetTrueBalance(dto: ledger_core::budget::TrueBalance) {
        currency: String,
        assigned: String = dto.assigned.to_wire().0,
        spent: String = dto.spent.to_wire().0,
        available: String = dto.available.to_wire().0,
        overflow: String = dto.overflow.to_wire().0,
    }
}

pub use crate::budgets::BudgetCadenceOutput;

native_objects! {
    /// Evaluated budget envelope inside `BudgetOverview`.
    try_from BudgetEnvelopeEvaluation(dto: app::BudgetEnvelopeEvaluationDto) {
        auto_allocate_rules: Vec<AutoAllocateRuleOutput>,
        auto_allocations: Vec<AutoAllocationOutput>,
        auto_allocation_shortfall: String,
        reserved: String,
        true_balances: Vec<BudgetTrueBalance>,
        confirmed_spent: String,
        show_assigned: String,
        is_complete: bool,
        pending_counts: BTreeMap<String, u32>,
        sweepable: String,
        id: SafeU64 = SafeU64::new(dto.id, "envelope.id")?,
        name: String,
        #[prop(nullable)] project: Option<String>,
        currency: String,
        categories: Vec<String>,
        match_all_outflows: bool,
        cadence: BudgetCadenceOutput,
        target: String,
        archived: bool,
        #[prop(skip_none, ts = "string")] archived_at: Option<String>,
        #[prop(nullable)] period_start: Option<String>,
        #[prop(nullable)] period_end: Option<String>,
        carryover_in: String,
        period_assigned: String,
        #[prop(nullable)] period_activity: Option<String>,
        period_activity_tx_ids: Vec<SafeU64> =
            SafeU64::list(dto.period_activity_tx_ids, "envelope.periodActivityTxIds")?,
        cumulative_assigned: String,
        #[prop(nullable)] cumulative_activity: Option<String> =
            dto.cumulative_activity.map(|w| w.0),
        scheduled_in_period: String,
        #[prop(nullable)] available: Option<String>,
        underfunded: String,
    }

    /// Snapshot-consistent budget overview returned by `Budgets.readOverview`.
    try_from BudgetOverview(dto: app::BudgetOverviewDto) {
        pending_counts: BTreeMap<String, u32>,
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        as_of_date: String,
        #[prop(nullable)] budget_start_date: Option<String>,
        display_currency: String,
        on_budget_accounts: Vec<String>,
        pools: Vec<CurrencyBudgetPool> = try_all(dto.pools)?,
        projects: Vec<ProjectBudgetSummary>,
        project_caps: Vec<ProjectBudgetCap>,
        envelopes: Vec<BudgetEnvelopeEvaluation> = try_all(dto.envelopes)?,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        budgets::Budgets,
        tests::{TestBridge, enter_lkg},
    };
    use nsh_core::element::to_json;
    use serde_json::json;

    // TS has one numeric type. Normalize numeric leaves for reports with
    // floats while still comparing the entire tree (keys, nulls and order).
    fn js_numbers(mut value: serde_json::Value) -> serde_json::Value {
        fn visit(value: &mut serde_json::Value) {
            use serde_json::Value;
            match value {
                Value::Number(n) => *value = json!(n.as_f64().unwrap()),
                Value::Array(items) => items.iter_mut().for_each(visit),
                Value::Object(obj) => obj.values_mut().for_each(visit),
                _ => {}
            }
        }
        visit(&mut value);
        value
    }

    #[test]
    fn t07_input_validation_enforces_exact_keys_and_non_null_defaults() {
        let dash = check_input! { DashboardReadRequestInput, {};
            includeAccountTree: null;
            extra: 1 => "unknown field `extra`";
        };
        assert!(!dash.include_account_tree);
        assert!(dash.filter.is_none());

        let cat = check_input! { CatalogReadRequestInput, {};
            filter: null;
            includeFilterOptions: null;
            includeAutocompleteCatalog: null;
            bogus: true => "unknown field `bogus`";
        };
        assert!(!cat.include_filter_options);
        assert!(!cat.include_autocomplete_catalog);

        check_input!(HierarchyBreakdownRequestInput, { "rootType": "assets" }; rootType: "ASSETS");
        check_input!(NetWorthAnalyticsRequestInput, { "groupBy": "owner" }; groupBy: "bad");
        check_input!(ActivityAnalyticsRequestInput, { "dimension": "tag" }; dimension: "unknown");
        check_input!(FxHistoryRequestInput, { "currency": "USD" }; extra: 1);
        check_input!(BudgetOverviewRequestInput, {}; extra: 1);
    }

    #[test]
    fn t07_dashboard_catalog_analytics_and_budgets_match_rust_and_propagate_snapshot_version() {
        let tmp = TestBridge::new();
        let (first, _) = tmp.baseline();
        let host = crate::ensure_host(None).unwrap();

        let date = "2026-05-20";
        let as_of = || Some(date.to_string());
        let dashboard = invoke!(Dashboard::read, {
            "asOfDate": date, "month": "2026-05", "rangeMonths": 6, "includeAccountTree": true
        });
        let expected = host
            .read_dashboard(app::DashboardReadRequest {
                as_of_date: as_of(),
                month: Some("2026-05".into()),
                range_months: Some(6),
                include_account_tree: true,
                filter: None,
            })
            .unwrap();
        assert!(dashboard.account_tree.is_some());
        assert_eq!(to_json(&dashboard).unwrap(), json!(expected));
        let summary = invoke!(Dashboard::read, { "asOfDate": date });
        assert!(summary.account_tree.is_none());
        assert!(to_json(&summary).unwrap().get("accountTree").is_none());

        macro_rules! matches_host {
            ($method:path, $request:tt, $direct:expr $(, $normalize:ident)? $(,)?) => {{
                let actual = invoke!($method, $request);
                assert_eq!(actual.snapshot_version, dashboard.snapshot_version);
                let output = to_json(&actual).unwrap();
                let expected = json!($direct.unwrap());
                $(let (output, expected) = ($normalize(output), $normalize(expected));)?
                assert_eq!(output, expected, "{}", stringify!($method));
            }};
        }

        matches_host!(Catalog::read,
            { "asOfDate": date, "includeFilterOptions": true, "includeAutocompleteCatalog": true },
            host.read_catalog(app::CatalogReadRequest {
                as_of_date: as_of(), include_filter_options: true,
                include_autocomplete_catalog: true, ..Default::default()
            }),
        );
        matches_host!(Analytics::read_cashflow,
            { "asOfDate": date, "rangeMonths": 6, "sankeyDepth": 2 },
            host.read_analytics_cashflow(as_of(), None, Some(6), Some(2)), js_numbers,
        );
        let depth_err = try_invoke!(Analytics::read_cashflow, { "sankeyDepth": 256 }).unwrap_err();
        assert!(depth_err.contains("exceeds u8 bound"));

        matches_host!(Analytics::read_hierarchy,
            { "asOfDate": date, "rootType": "expenses" },
            host.read_analytics_hierarchy(as_of(), None, app::AccountRootTypeDto::Expenses), js_numbers,
        );
        matches_host!(Analytics::read_net_worth,
            { "asOfDate": date, "rangeMonths": 6, "groupBy": "category" },
            host.read_analytics_net_worth(as_of(), None, Some(6), app::NetWorthGroupByDto::Category),
        );
        matches_host!(Analytics::read_activity,
            { "asOfDate": date, "year": 2026, "dimension": "project",
              "selectedProject": "Trip", "upcomingMonths": 3 },
            host.read_analytics_activity(
                as_of(), None, Some(2026), app::ActivityDimensionDto::Project, Some("Trip".into()), Some(3)
            ),
        );
        matches_host!(Analytics::read_fx_history,
            { "currency": "USD", "asOfDate": date, "rangeMonths": 6 },
            host.read_analytics_fx_history("USD".into(), as_of(), Some(6)), js_numbers,
        );
        matches_host!(Budgets::read_overview,
            { "asOfDate": date }, host.read_budget_overview(as_of()),
        );

        // LKG fallback stays readable when workspace.toml becomes invalid, while invalid date fails cleanly.
        assert!(try_invoke!(Dashboard::read, { "asOfDate": "not-a-date" }).is_err());

        enter_lkg(&first);
        let lkg_dash = invoke!(Dashboard::read, { "asOfDate": "2026-05-20" });
        assert_eq!(lkg_dash.overview.display_currency, "CNY");
        assert!(lkg_dash.snapshot_version.0 > dashboard.snapshot_version.0);
    }
}

//! Typed in-process `Dashboard`, `Catalog`, `Analytics`, and `Budgets` NSH modules.
//!
//! All methods call `ledger_app::WorkspaceHost::read_*` directly without
//! `dispatch_sync` or JSON serialization. Reuses the strict input validation
//! (`reject_unknown_keys`, `read_nullable_field`, `read_defaulted_non_null_field`,
//! `SafeU64`) and non-null `skip_none` output conventions established in `register.rs`.

use std::collections::BTreeMap;

use ledger_app::{
    dto::{
        AccountRootTypeDto, AccountTreeNodeDto, ActivityAnalyticsDto, ActivityDimensionDto,
        AutocompleteAccountItemDto, AutocompleteCatalogDto, AutocompletePayeeItemDto,
        AutocompleteProjectItemDto, AutocompleteTagItemDto, BudgetCadence,
        BudgetEnvelopeEvaluationDto, BudgetOverviewDto, CashflowAnalyticsDto,
        CashflowMonthPointDto, CatalogReadRequest, CatalogReadResponse as CatalogReadResponseDto,
        CurrencyBudgetPoolDto, CurrencyExposureItemDto, DailyActivityCellDto,
        DashboardCategoryItemDto, DashboardMonthPointDto, DashboardReadRequest,
        DashboardReadResponse as DashboardReadResponseDto, DimensionBreakdownItemDto, FxHistoryDto,
        FxHistoryPointDto, FxQuoteDisplayDto, HierarchyBreakdownDto, HierarchyBreakdownNodeDto,
        NetWorthAnalyticsDto, NetWorthGroupByDto, NetWorthSeriesPointDto, OverviewDto,
        ProjectBudgetCurrencySummaryDto, ProjectBudgetSummaryDto, ProjectDayPointDto,
        ProjectDetailSeriesDto, ProjectStatusDto, RawProjectBudgetCap, RegisterFilterOptionsDto,
        SankeyColumnDto, SankeyLinkDto, SankeyNodeDto, SeriesKeyDto, SeriesSliceDto,
        UnbudgetedOutflowItemDto, UpcomingCommitmentMonthDto, UpcomingExpenseItemDto,
        UpcomingExpenseKindDto, ValuationStatusDto, ValuedTotalDto,
    },
    mapper::format_iso_date,
};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

use crate::register::{
    RegisterBalanceAssertion, RegisterCurrencyAmount, RegisterFilterInput, SafeU64,
    read_defaulted_non_null_field, read_nullable_field, read_required_field, reject_unknown_keys,
};

// ---------------------------------------------------------------------------
// Shared Enums & Supporting Output DTOs
// ---------------------------------------------------------------------------

/// Top-level accounting classification of an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum AccountRootType {
    Assets,
    Liabilities,
    Equity,
    Income,
    Expenses,
}

impl From<AccountRootType> for AccountRootTypeDto {
    fn from(value: AccountRootType) -> Self {
        match value {
            AccountRootType::Assets => Self::Assets,
            AccountRootType::Liabilities => Self::Liabilities,
            AccountRootType::Equity => Self::Equity,
            AccountRootType::Income => Self::Income,
            AccountRootType::Expenses => Self::Expenses,
        }
    }
}

impl From<AccountRootTypeDto> for AccountRootType {
    fn from(value: AccountRootTypeDto) -> Self {
        match value {
            AccountRootTypeDto::Assets => Self::Assets,
            AccountRootTypeDto::Liabilities => Self::Liabilities,
            AccountRootTypeDto::Equity => Self::Equity,
            AccountRootTypeDto::Income => Self::Income,
            AccountRootTypeDto::Expenses => Self::Expenses,
        }
    }
}

/// Lifecycle status of a project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ProjectStatus {
    Active,
    Completed,
    Archived,
}

impl From<ProjectStatusDto> for ProjectStatus {
    fn from(value: ProjectStatusDto) -> Self {
        match value {
            ProjectStatusDto::Active => Self::Active,
            ProjectStatusDto::Completed => Self::Completed,
            ProjectStatusDto::Archived => Self::Archived,
        }
    }
}

/// Display FX valuation completeness state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ValuationStatus {
    Complete,
    Stale,
    Partial,
    Unvalued,
}

impl From<ValuationStatusDto> for ValuationStatus {
    fn from(value: ValuationStatusDto) -> Self {
        match value {
            ValuationStatusDto::Complete => Self::Complete,
            ValuationStatusDto::Stale => Self::Stale,
            ValuationStatusDto::Partial => Self::Partial,
            ValuationStatusDto::Unvalued => Self::Unvalued,
        }
    }
}

/// Classification of an upcoming scheduled expense.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum UpcomingExpenseKind {
    Installment,
    Recurring,
    Scheduled,
}

impl From<UpcomingExpenseKindDto> for UpcomingExpenseKind {
    fn from(value: UpcomingExpenseKindDto) -> Self {
        match value {
            UpcomingExpenseKindDto::Installment => Self::Installment,
            UpcomingExpenseKindDto::Recurring => Self::Recurring,
            UpcomingExpenseKindDto::Scheduled => Self::Scheduled,
        }
    }
}

/// Column placement for a cashflow Sankey node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum SankeyColumn {
    Income,
    Hub,
    Expense,
    Savings,
}

impl From<SankeyColumnDto> for SankeyColumn {
    fn from(value: SankeyColumnDto) -> Self {
        match value {
            SankeyColumnDto::Income => Self::Income,
            SankeyColumnDto::Hub => Self::Hub,
            SankeyColumnDto::Expense => Self::Expense,
            SankeyColumnDto::Savings => Self::Savings,
        }
    }
}

/// Grouping dimension for net-worth series analytics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum NetWorthGroupBy {
    Category,
    Currency,
    Owner,
}

impl From<NetWorthGroupBy> for NetWorthGroupByDto {
    fn from(value: NetWorthGroupBy) -> Self {
        match value {
            NetWorthGroupBy::Category => Self::Category,
            NetWorthGroupBy::Currency => Self::Currency,
            NetWorthGroupBy::Owner => Self::Owner,
        }
    }
}

impl From<NetWorthGroupByDto> for NetWorthGroupBy {
    fn from(value: NetWorthGroupByDto) -> Self {
        match value {
            NetWorthGroupByDto::Category => Self::Category,
            NetWorthGroupByDto::Currency => Self::Currency,
            NetWorthGroupByDto::Owner => Self::Owner,
        }
    }
}

/// Grouping dimension for activity analytics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ActivityDimension {
    Project,
    Tag,
    Payee,
}

impl From<ActivityDimension> for ActivityDimensionDto {
    fn from(value: ActivityDimension) -> Self {
        match value {
            ActivityDimension::Project => Self::Project,
            ActivityDimension::Tag => Self::Tag,
            ActivityDimension::Payee => Self::Payee,
        }
    }
}

impl From<ActivityDimensionDto> for ActivityDimension {
    fn from(value: ActivityDimensionDto) -> Self {
        match value {
            ActivityDimensionDto::Project => Self::Project,
            ActivityDimensionDto::Tag => Self::Tag,
            ActivityDimensionDto::Payee => Self::Payee,
        }
    }
}

/// Display-currency valued total paired with native currency breakdown.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ValuedTotal {
    pub display_currency: String,
    #[prop(nullable)]
    pub amount: Option<String>,
    pub status: ValuationStatus,
    #[prop(nullable)]
    pub oldest_quote_date: Option<String>,
    pub missing_currencies: Vec<String>,
    pub stale_currencies: Vec<String>,
    pub native_breakdown: Vec<RegisterCurrencyAmount>,
}

impl From<ValuedTotalDto> for ValuedTotal {
    fn from(dto: ValuedTotalDto) -> Self {
        Self {
            display_currency: dto.display_currency,
            amount: dto.amount.map(|w| w.0),
            status: dto.status.into(),
            oldest_quote_date: dto.oldest_quote_date,
            missing_currencies: dto.missing_currencies,
            stale_currencies: dto.stale_currencies,
            native_breakdown: dto.native_breakdown.into_iter().map(Into::into).collect(),
        }
    }
}

/// Latest FX quote surfaced on the dashboard overview.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct FxQuoteDisplay {
    pub currency: String,
    #[prop(nullable)]
    pub rate: Option<String>,
    #[prop(nullable)]
    pub quote_date: Option<String>,
    pub is_stale: bool,
}

impl From<FxQuoteDisplayDto> for FxQuoteDisplay {
    fn from(dto: FxQuoteDisplayDto) -> Self {
        Self {
            currency: dto.currency,
            rate: dto.rate.map(|w| w.0),
            quote_date: dto.quote_date,
            is_stale: dto.is_stale,
        }
    }
}

/// One monthly point in the dashboard series.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct DashboardMonthPoint {
    #[prop(nullable)]
    pub savings_rate_pct_exact: Option<String>,
    pub month: String,
    pub income: ValuedTotal,
    pub expenses: ValuedTotal,
    pub net_savings: ValuedTotal,
    pub net_worth: ValuedTotal,
}

impl From<DashboardMonthPointDto> for DashboardMonthPoint {
    fn from(dto: DashboardMonthPointDto) -> Self {
        Self {
            savings_rate_pct_exact: dto.savings_rate_pct_exact,
            month: dto.month,
            income: dto.income.into(),
            expenses: dto.expenses.into(),
            net_savings: dto.net_savings.into(),
            net_worth: dto.net_worth.into(),
        }
    }
}

/// Top-category breakdown entry on the dashboard or project detail.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct DashboardCategoryItem {
    pub account: String,
    pub label: String,
    pub total: ValuedTotal,
}

impl From<DashboardCategoryItemDto> for DashboardCategoryItem {
    fn from(dto: DashboardCategoryItemDto) -> Self {
        Self {
            account: dto.account,
            label: dto.label,
            total: dto.total.into(),
        }
    }
}

/// Upcoming scheduled expense entry on the dashboard overview.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct UpcomingExpenseItem {
    pub id: SafeU64,
    pub date: String,
    pub label: String,
    pub account: String,
    pub kind: UpcomingExpenseKind,
    pub total: ValuedTotal,
}

impl TryFrom<UpcomingExpenseItemDto> for UpcomingExpenseItem {
    type Error = String;

    fn try_from(dto: UpcomingExpenseItemDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: SafeU64::new(dto.id, "upcomingExpense.id")?,
            date: dto.date,
            label: dto.label,
            account: dto.account,
            kind: dto.kind.into(),
            total: dto.total.into(),
        })
    }
}

/// Dashboard overview payload.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct Overview {
    #[prop(nullable)]
    pub savings_rate_pct_exact: Option<String>,
    pub as_of_date: String,
    pub month: String,
    pub display_currency: String,
    pub assets: ValuedTotal,
    pub liabilities: ValuedTotal,
    pub net_worth: ValuedTotal,
    pub monthly_income: ValuedTotal,
    pub monthly_expenses: ValuedTotal,
    pub monthly_net_savings: ValuedTotal,
    pub fx_coverage_status: ValuationStatus,
    #[prop(nullable)]
    pub oldest_fx_date: Option<String>,
    pub missing_fx_currencies: Vec<String>,
    pub stale_fx_currencies: Vec<String>,
    pub fx_quotes: Vec<FxQuoteDisplay>,
    pub is_filtered: bool,
    pub matched_tx_count: u32,
    #[prop(nullable)]
    pub period_from: Option<String>,
    pub period_to: String,
    pub monthly_series: Vec<DashboardMonthPoint>,
    pub top_expenses: Vec<DashboardCategoryItem>,
    pub asset_allocation: Vec<DashboardCategoryItem>,
    pub pending_tx_count: u32,
    pub failed_assertions: Vec<RegisterBalanceAssertion>,
    pub upcoming_expenses: Vec<UpcomingExpenseItem>,
    pub upcoming_expenses_total: ValuedTotal,
    pub upcoming_expenses_count: u32,
}

impl TryFrom<OverviewDto> for Overview {
    type Error = String;

    fn try_from(dto: OverviewDto) -> Result<Self, Self::Error> {
        Ok(Self {
            savings_rate_pct_exact: dto.savings_rate_pct_exact,
            as_of_date: dto.as_of_date,
            month: dto.month,
            display_currency: dto.display_currency,
            assets: dto.assets.into(),
            liabilities: dto.liabilities.into(),
            net_worth: dto.net_worth.into(),
            monthly_income: dto.monthly_income.into(),
            monthly_expenses: dto.monthly_expenses.into(),
            monthly_net_savings: dto.monthly_net_savings.into(),
            fx_coverage_status: dto.fx_coverage_status.into(),
            oldest_fx_date: dto.oldest_fx_date,
            missing_fx_currencies: dto.missing_fx_currencies,
            stale_fx_currencies: dto.stale_fx_currencies,
            fx_quotes: dto.fx_quotes.into_iter().map(Into::into).collect(),
            is_filtered: dto.is_filtered,
            matched_tx_count: dto.matched_tx_count,
            period_from: dto.period_from,
            period_to: dto.period_to,
            monthly_series: dto.monthly_series.into_iter().map(Into::into).collect(),
            top_expenses: dto.top_expenses.into_iter().map(Into::into).collect(),
            asset_allocation: dto.asset_allocation.into_iter().map(Into::into).collect(),
            pending_tx_count: dto.pending_tx_count,
            failed_assertions: dto
                .failed_assertions
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            upcoming_expenses: dto
                .upcoming_expenses
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            upcoming_expenses_total: dto.upcoming_expenses_total.into(),
            upcoming_expenses_count: dto.upcoming_expenses_count,
        })
    }
}

/// Hierarchical account tree node with direct, rollup, and display balances.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AccountTreeNode {
    pub name: String,
    pub segment: String,
    pub root_type: AccountRootType,
    pub is_virtual: bool,
    pub is_closed: bool,
    #[prop(nullable)]
    pub open_date: Option<String>,
    #[prop(nullable)]
    pub close_date: Option<String>,
    pub allowed_currencies: Vec<String>,
    pub on_budget: bool,
    pub direct_balances: Vec<RegisterCurrencyAmount>,
    pub rollup_balances: Vec<RegisterCurrencyAmount>,
    pub display_rollup_balances: Vec<RegisterCurrencyAmount>,
    #[prop(nullable)]
    pub latest_assertion: Option<RegisterBalanceAssertion>,
    pub children: Vec<AccountTreeNode>,
}

impl TryFrom<AccountTreeNodeDto> for AccountTreeNode {
    type Error = String;

    fn try_from(dto: AccountTreeNodeDto) -> Result<Self, Self::Error> {
        Ok(Self {
            name: dto.name,
            segment: dto.segment,
            root_type: dto.root_type.into(),
            is_virtual: dto.is_virtual,
            is_closed: dto.is_closed,
            open_date: dto.open_date.map(format_iso_date),
            close_date: dto.close_date.map(format_iso_date),
            allowed_currencies: dto.allowed_currencies,
            on_budget: dto.on_budget,
            direct_balances: dto.direct_balances.into_iter().map(Into::into).collect(),
            rollup_balances: dto.rollup_balances.into_iter().map(Into::into).collect(),
            display_rollup_balances: dto
                .display_rollup_balances
                .into_iter()
                .map(Into::into)
                .collect(),
            latest_assertion: dto.latest_assertion.map(TryInto::try_into).transpose()?,
            children: dto
                .children
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

// ---------------------------------------------------------------------------
// Dashboard Module
// ---------------------------------------------------------------------------

/// Request payload for `Dashboard.read`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DashboardReadRequestInput {
    pub as_of_date: Option<String>,
    pub month: Option<String>,
    pub filter: Option<RegisterFilterInput>,
    pub range_months: Option<u32>,
    pub include_account_tree: bool,
}

const DASHBOARD_READ_KEYS: &[&str] = &[
    "asOfDate",
    "month",
    "filter",
    "rangeMonths",
    "includeAccountTree",
];

impl JsValue for DashboardReadRequestInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("DashboardReadRequestInput", |types| {
                let filter = RegisterFilterInput::ts_type(types);
                format!(
                    "/** Request payload for `Dashboard.read`. */\n\
                     export interface DashboardReadRequestInput {{\n\
                     \x20 asOfDate?: string | null;\n\
                     \x20 month?: string | null;\n\
                     \x20 filter?: {filter} | null;\n\
                     \x20 rangeMonths?: number | null;\n\
                     \x20 includeAccountTree?: boolean;\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object"));
        }
        reject_unknown_keys(value, DASHBOARD_READ_KEYS)?;
        Ok(Self {
            as_of_date: read_nullable_field(value, "asOfDate")?,
            month: read_nullable_field(value, "month")?,
            filter: read_nullable_field(value, "filter")?,
            range_months: read_nullable_field(value, "rangeMonths")?,
            include_account_tree: read_defaulted_non_null_field(
                value,
                "includeAccountTree",
                || false,
            )?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "asOfDate", self.as_of_date.to_js(host)?.into_raw())?;
        host.set_field(obj, "month", self.month.to_js(host)?.into_raw())?;
        host.set_field(obj, "filter", self.filter.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "rangeMonths",
            self.range_months.to_js(host)?.into_raw(),
        )?;
        host.set_field(
            obj,
            "includeAccountTree",
            self.include_account_tree.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

impl DashboardReadRequestInput {
    fn into_dto(self) -> Result<DashboardReadRequest, String> {
        Ok(DashboardReadRequest {
            as_of_date: self.as_of_date,
            month: self.month,
            filter: self.filter.map(RegisterFilterInput::into_core).transpose()?,
            range_months: self.range_months,
            include_account_tree: self.include_account_tree,
        })
    }
}

/// Snapshot-consistent dashboard overview (and optional account tree) returned by `Dashboard.read`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashboardReadResponse {
    pub snapshot_version: SafeU64,
    pub overview: Overview,
    pub account_tree: Option<Vec<AccountTreeNode>>,
}

impl TryFrom<DashboardReadResponseDto> for DashboardReadResponse {
    type Error = String;

    fn try_from(dto: DashboardReadResponseDto) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            overview: dto.overview.try_into()?,
            account_tree: dto
                .account_tree
                .map(|nodes| {
                    nodes
                        .into_iter()
                        .map(TryInto::try_into)
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?,
        })
    }
}

impl JsValue for DashboardReadResponse {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("DashboardReadResponse", |types| {
                let overview = Overview::ts_type(types);
                let node = AccountTreeNode::ts_type(types);
                format!(
                    "/** Snapshot-consistent dashboard overview (and optional account tree) returned by `Dashboard.read`. */\n\
                     export interface DashboardReadResponse {{\n\
                     \x20 snapshotVersion: number;\n\
                     \x20 overview: {overview};\n\
                     \x20 accountTree?: {node}[];\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("DashboardReadResponse is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(
            obj,
            "snapshotVersion",
            self.snapshot_version.to_js(host)?.into_raw(),
        )?;
        host.set_field(obj, "overview", self.overview.to_js(host)?.into_raw())?;
        if let Some(ref tree) = self.account_tree {
            host.set_field(obj, "accountTree", tree.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

/// Typed in-process dashboard module exported to TSX.
#[module]
pub struct Dashboard;

#[module]
impl Dashboard {
    /// Read dashboard overview and optional account tree from one workspace snapshot.
    pub fn read(
        request: Option<DashboardReadRequestInput>,
        sys: System,
    ) -> Result<DashboardReadResponse, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let dto_req = request.unwrap_or_default().into_dto()?;
        let response = host.read_dashboard(dto_req).map_err(|e| e.to_string())?;
        DashboardReadResponse::try_from(response)
    }
}

// ---------------------------------------------------------------------------
// Catalog Module
// ---------------------------------------------------------------------------

/// Available filter choices computed for the active register slice.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterFilterOptions {
    pub projects: Vec<String>,
    pub accounts: Vec<String>,
    pub tags: Vec<String>,
    pub payees: Vec<String>,
}

impl From<RegisterFilterOptionsDto> for RegisterFilterOptions {
    fn from(dto: RegisterFilterOptionsDto) -> Self {
        Self {
            projects: dto.projects,
            accounts: dto.accounts,
            tags: dto.tags,
            payees: dto.payees,
        }
    }
}

/// Account autocomplete entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutocompleteAccountItem {
    pub name: String,
    pub root_type: AccountRootType,
    pub allowed_currencies: Vec<String>,
    #[prop(nullable)]
    pub autofill_currency: Option<String>,
    pub on_budget: bool,
    pub usage_count: u32,
    #[prop(nullable)]
    pub last_used_date: Option<String>,
}

impl From<AutocompleteAccountItemDto> for AutocompleteAccountItem {
    fn from(dto: AutocompleteAccountItemDto) -> Self {
        Self {
            name: dto.name,
            root_type: dto.root_type.into(),
            allowed_currencies: dto.allowed_currencies,
            autofill_currency: dto.autofill_currency,
            on_budget: dto.on_budget,
            usage_count: dto.usage_count,
            last_used_date: dto.last_used_date,
        }
    }
}

/// Payee autocomplete entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutocompletePayeeItem {
    pub name: String,
    pub usage_count: u32,
    #[prop(nullable)]
    pub last_used_date: Option<String>,
}

impl From<AutocompletePayeeItemDto> for AutocompletePayeeItem {
    fn from(dto: AutocompletePayeeItemDto) -> Self {
        Self {
            name: dto.name,
            usage_count: dto.usage_count,
            last_used_date: dto.last_used_date,
        }
    }
}

/// Tag autocomplete entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutocompleteTagItem {
    pub name: String,
    #[prop(nullable)]
    pub color: Option<String>,
    pub usage_count: u32,
    #[prop(nullable)]
    pub last_used_date: Option<String>,
}

impl From<AutocompleteTagItemDto> for AutocompleteTagItem {
    fn from(dto: AutocompleteTagItemDto) -> Self {
        Self {
            name: dto.name,
            color: dto.color,
            usage_count: dto.usage_count,
            last_used_date: dto.last_used_date,
        }
    }
}

/// Project autocomplete entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutocompleteProjectItem {
    pub name: String,
    pub status: ProjectStatus,
    pub usage_count: u32,
    #[prop(nullable)]
    pub last_used_date: Option<String>,
}

impl From<AutocompleteProjectItemDto> for AutocompleteProjectItem {
    fn from(dto: AutocompleteProjectItemDto) -> Self {
        Self {
            name: dto.name,
            status: dto.status.into(),
            usage_count: dto.usage_count,
            last_used_date: dto.last_used_date,
        }
    }
}

/// Full autocomplete catalog for accounts, payees, tags, projects, and currencies.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutocompleteCatalog {
    pub accounts: Vec<AutocompleteAccountItem>,
    pub payees: Vec<AutocompletePayeeItem>,
    pub tags: Vec<AutocompleteTagItem>,
    pub projects: Vec<AutocompleteProjectItem>,
    pub currencies: Vec<String>,
}

impl From<AutocompleteCatalogDto> for AutocompleteCatalog {
    fn from(dto: AutocompleteCatalogDto) -> Self {
        Self {
            accounts: dto.accounts.into_iter().map(Into::into).collect(),
            payees: dto.payees.into_iter().map(Into::into).collect(),
            tags: dto.tags.into_iter().map(Into::into).collect(),
            projects: dto.projects.into_iter().map(Into::into).collect(),
            currencies: dto.currencies,
        }
    }
}

/// Request payload for `Catalog.read`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogReadRequestInput {
    pub as_of_date: Option<String>,
    pub filter: RegisterFilterInput,
    pub include_filter_options: bool,
    pub include_autocomplete_catalog: bool,
}

const CATALOG_READ_KEYS: &[&str] = &[
    "asOfDate",
    "filter",
    "includeFilterOptions",
    "includeAutocompleteCatalog",
];

impl JsValue for CatalogReadRequestInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("CatalogReadRequestInput", |types| {
                let filter = RegisterFilterInput::ts_type(types);
                format!(
                    "/** Request payload for `Catalog.read`. */\n\
                     export interface CatalogReadRequestInput {{\n\
                     \x20 asOfDate?: string | null;\n\
                     \x20 filter?: {filter};\n\
                     \x20 includeFilterOptions?: boolean;\n\
                     \x20 includeAutocompleteCatalog?: boolean;\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object"));
        }
        reject_unknown_keys(value, CATALOG_READ_KEYS)?;
        Ok(Self {
            as_of_date: read_nullable_field(value, "asOfDate")?,
            filter: read_defaulted_non_null_field(value, "filter", RegisterFilterInput::default)?,
            include_filter_options: read_defaulted_non_null_field(
                value,
                "includeFilterOptions",
                || false,
            )?,
            include_autocomplete_catalog: read_defaulted_non_null_field(
                value,
                "includeAutocompleteCatalog",
                || false,
            )?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "asOfDate", self.as_of_date.to_js(host)?.into_raw())?;
        host.set_field(obj, "filter", self.filter.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "includeFilterOptions",
            self.include_filter_options.to_js(host)?.into_raw(),
        )?;
        host.set_field(
            obj,
            "includeAutocompleteCatalog",
            self.include_autocomplete_catalog.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

impl CatalogReadRequestInput {
    fn into_dto(self) -> Result<CatalogReadRequest, String> {
        Ok(CatalogReadRequest {
            as_of_date: self.as_of_date,
            filter: self.filter.into_core()?,
            include_filter_options: self.include_filter_options,
            include_autocomplete_catalog: self.include_autocomplete_catalog,
        })
    }
}

/// Snapshot-consistent filter options and/or autocomplete catalog returned by `Catalog.read`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogReadResponse {
    pub snapshot_version: SafeU64,
    pub filter_options: Option<RegisterFilterOptions>,
    pub autocomplete_catalog: Option<AutocompleteCatalog>,
}

impl TryFrom<CatalogReadResponseDto> for CatalogReadResponse {
    type Error = String;

    fn try_from(dto: CatalogReadResponseDto) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            filter_options: dto.filter_options.map(Into::into),
            autocomplete_catalog: dto.autocomplete_catalog.map(Into::into),
        })
    }
}

impl JsValue for CatalogReadResponse {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("CatalogReadResponse", |types| {
                let options = RegisterFilterOptions::ts_type(types);
                let catalog = AutocompleteCatalog::ts_type(types);
                format!(
                    "/** Snapshot-consistent filter options and/or autocomplete catalog returned by `Catalog.read`. */\n\
                     export interface CatalogReadResponse {{\n\
                     \x20 snapshotVersion: number;\n\
                     \x20 filterOptions?: {options};\n\
                     \x20 autocompleteCatalog?: {catalog};\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("CatalogReadResponse is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(
            obj,
            "snapshotVersion",
            self.snapshot_version.to_js(host)?.into_raw(),
        )?;
        if let Some(ref options) = self.filter_options {
            host.set_field(obj, "filterOptions", options.to_js(host)?.into_raw())?;
        }
        if let Some(ref catalog) = self.autocomplete_catalog {
            host.set_field(obj, "autocompleteCatalog", catalog.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

/// Typed in-process catalog module exported to TSX.
#[module]
pub struct Catalog;

#[module]
impl Catalog {
    /// Read filter options and/or autocomplete catalog from one workspace snapshot.
    pub fn read(
        request: Option<CatalogReadRequestInput>,
        sys: System,
    ) -> Result<CatalogReadResponse, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let dto_req = request.unwrap_or_default().into_dto()?;
        let response = host.read_catalog(dto_req).map_err(|e| e.to_string())?;
        CatalogReadResponse::try_from(response)
    }
}

// ---------------------------------------------------------------------------
// Analytics Module
// ---------------------------------------------------------------------------

/// Monthly cashflow point.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CashflowMonthPoint {
    #[prop(nullable)]
    pub savings_rate_pct_exact: Option<String>,
    pub month: String,
    pub income: ValuedTotal,
    pub expenses: ValuedTotal,
    pub net_savings: ValuedTotal,
    #[prop(nullable)]
    pub savings_rate_pct: Option<f64>,
}

impl From<CashflowMonthPointDto> for CashflowMonthPoint {
    fn from(dto: CashflowMonthPointDto) -> Self {
        Self {
            savings_rate_pct_exact: dto.savings_rate_pct_exact,
            month: dto.month,
            income: dto.income.into(),
            expenses: dto.expenses.into(),
            net_savings: dto.net_savings.into(),
            savings_rate_pct: dto.savings_rate_pct,
        }
    }
}

/// Cashflow Sankey node.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SankeyNode {
    pub id: String,
    pub label: String,
    #[prop(nullable)]
    pub account_prefix: Option<String>,
    pub column: SankeyColumn,
    pub depth: u32,
    pub total: ValuedTotal,
}

impl From<SankeyNodeDto> for SankeyNode {
    fn from(dto: SankeyNodeDto) -> Self {
        Self {
            id: dto.id,
            label: dto.label,
            account_prefix: dto.account_prefix,
            column: dto.column.into(),
            depth: dto.depth,
            total: dto.total.into(),
        }
    }
}

/// Cashflow Sankey directed edge.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SankeyLink {
    pub source: String,
    pub target: String,
    pub value: String,
    pub total: ValuedTotal,
}

impl From<SankeyLinkDto> for SankeyLink {
    fn from(dto: SankeyLinkDto) -> Self {
        Self {
            source: dto.source,
            target: dto.target,
            value: dto.value.0,
            total: dto.total.into(),
        }
    }
}

/// Cashflow analytics report payload.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CashflowAnalytics {
    #[prop(nullable)]
    pub savings_rate_pct_exact: Option<String>,
    pub as_of_date: String,
    #[prop(nullable)]
    pub period_from: Option<String>,
    pub period_to: String,
    pub display_currency: String,
    pub is_filtered: bool,
    pub matched_tx_count: u32,
    pub total_income: ValuedTotal,
    pub total_expenses: ValuedTotal,
    pub net_savings: ValuedTotal,
    #[prop(nullable)]
    pub savings_rate_pct: Option<f64>,
    pub monthly_series: Vec<CashflowMonthPoint>,
    pub sankey_nodes: Vec<SankeyNode>,
    pub sankey_links: Vec<SankeyLink>,
}

impl From<CashflowAnalyticsDto> for CashflowAnalytics {
    fn from(dto: CashflowAnalyticsDto) -> Self {
        Self {
            savings_rate_pct_exact: dto.savings_rate_pct_exact,
            as_of_date: dto.as_of_date,
            period_from: dto.period_from,
            period_to: dto.period_to,
            display_currency: dto.display_currency,
            is_filtered: dto.is_filtered,
            matched_tx_count: dto.matched_tx_count,
            total_income: dto.total_income.into(),
            total_expenses: dto.total_expenses.into(),
            net_savings: dto.net_savings.into(),
            savings_rate_pct: dto.savings_rate_pct,
            monthly_series: dto.monthly_series.into_iter().map(Into::into).collect(),
            sankey_nodes: dto.sankey_nodes.into_iter().map(Into::into).collect(),
            sankey_links: dto.sankey_links.into_iter().map(Into::into).collect(),
        }
    }
}

/// Versioned wrapper returned by `Analytics.readCashflow`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct VersionedCashflowAnalytics {
    pub snapshot_version: SafeU64,
    pub data: CashflowAnalytics,
}

/// Request payload for `Analytics.readCashflow`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct CashflowAnalyticsRequestInput {
    pub as_of_date: Option<String>,
    pub filter: Option<RegisterFilterInput>,
    pub range_months: Option<u32>,
    /// Optional Sankey depth (`0..=255`).
    pub sankey_depth: Option<u32>,
}

/// Hierarchical breakdown tree node.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HierarchyBreakdownNode {
    pub account: String,
    pub segment: String,
    pub label: String,
    pub depth: u32,
    pub is_leaf: bool,
    pub total: ValuedTotal,
    #[prop(nullable)]
    pub share_pct: Option<f64>,
    pub children: Vec<HierarchyBreakdownNode>,
}

impl From<HierarchyBreakdownNodeDto> for HierarchyBreakdownNode {
    fn from(dto: HierarchyBreakdownNodeDto) -> Self {
        Self {
            account: dto.account,
            segment: dto.segment,
            label: dto.label,
            depth: dto.depth,
            is_leaf: dto.is_leaf,
            total: dto.total.into(),
            share_pct: dto.share_pct,
            children: dto.children.into_iter().map(Into::into).collect(),
        }
    }
}

/// Currency exposure item in a hierarchy breakdown.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CurrencyExposureItem {
    pub currency: String,
    pub native_amount: String,
    pub valued_total: ValuedTotal,
    #[prop(nullable)]
    pub share_pct: Option<f64>,
}

impl From<CurrencyExposureItemDto> for CurrencyExposureItem {
    fn from(dto: CurrencyExposureItemDto) -> Self {
        Self {
            currency: dto.currency,
            native_amount: dto.native_amount.0,
            valued_total: dto.valued_total.into(),
            share_pct: dto.share_pct,
        }
    }
}

/// Hierarchy breakdown analytics payload.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HierarchyBreakdown {
    pub as_of_date: String,
    #[prop(nullable)]
    pub period_from: Option<String>,
    pub period_to: String,
    pub display_currency: String,
    pub root_type: AccountRootType,
    pub is_filtered: bool,
    pub root: HierarchyBreakdownNode,
    pub currency_exposure: Vec<CurrencyExposureItem>,
}

impl From<HierarchyBreakdownDto> for HierarchyBreakdown {
    fn from(dto: HierarchyBreakdownDto) -> Self {
        Self {
            as_of_date: dto.as_of_date,
            period_from: dto.period_from,
            period_to: dto.period_to,
            display_currency: dto.display_currency,
            root_type: dto.root_type.into(),
            is_filtered: dto.is_filtered,
            root: dto.root.into(),
            currency_exposure: dto.currency_exposure.into_iter().map(Into::into).collect(),
        }
    }
}

/// Versioned wrapper returned by `Analytics.readHierarchy`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct VersionedHierarchyBreakdown {
    pub snapshot_version: SafeU64,
    pub data: HierarchyBreakdown,
}

/// Request payload for `Analytics.readHierarchy`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct HierarchyBreakdownRequestInput {
    pub as_of_date: Option<String>,
    pub filter: Option<RegisterFilterInput>,
    pub root_type: AccountRootType,
}

/// Series legend descriptor for net-worth analytics.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SeriesKey {
    pub key: String,
    pub label: String,
    #[prop(nullable)]
    pub account_prefix: Option<String>,
}

impl From<SeriesKeyDto> for SeriesKey {
    fn from(dto: SeriesKeyDto) -> Self {
        Self {
            key: dto.key,
            label: dto.label,
            account_prefix: dto.account_prefix,
        }
    }
}

/// Single valued slice inside a net-worth series point.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SeriesSlice {
    pub key: String,
    pub total: ValuedTotal,
}

impl From<SeriesSliceDto> for SeriesSlice {
    fn from(dto: SeriesSliceDto) -> Self {
        Self {
            key: dto.key,
            total: dto.total.into(),
        }
    }
}

/// Monthly point in the net-worth analytics series.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct NetWorthSeriesPoint {
    pub month: String,
    pub date: String,
    pub assets_total: ValuedTotal,
    pub liabilities_total: ValuedTotal,
    pub net_worth: ValuedTotal,
    pub asset_slices: Vec<SeriesSlice>,
    pub liability_slices: Vec<SeriesSlice>,
}

impl From<NetWorthSeriesPointDto> for NetWorthSeriesPoint {
    fn from(dto: NetWorthSeriesPointDto) -> Self {
        Self {
            month: dto.month,
            date: dto.date,
            assets_total: dto.assets_total.into(),
            liabilities_total: dto.liabilities_total.into(),
            net_worth: dto.net_worth.into(),
            asset_slices: dto.asset_slices.into_iter().map(Into::into).collect(),
            liability_slices: dto.liability_slices.into_iter().map(Into::into).collect(),
        }
    }
}

/// Net-worth analytics payload.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct NetWorthAnalytics {
    pub as_of_date: String,
    pub display_currency: String,
    pub group_by: NetWorthGroupBy,
    pub owner_mode_enabled: bool,
    pub is_filtered: bool,
    pub asset_series_keys: Vec<SeriesKey>,
    pub liability_series_keys: Vec<SeriesKey>,
    pub points: Vec<NetWorthSeriesPoint>,
}

impl From<NetWorthAnalyticsDto> for NetWorthAnalytics {
    fn from(dto: NetWorthAnalyticsDto) -> Self {
        Self {
            as_of_date: dto.as_of_date,
            display_currency: dto.display_currency,
            group_by: dto.group_by.into(),
            owner_mode_enabled: dto.owner_mode_enabled,
            is_filtered: dto.is_filtered,
            asset_series_keys: dto.asset_series_keys.into_iter().map(Into::into).collect(),
            liability_series_keys: dto
                .liability_series_keys
                .into_iter()
                .map(Into::into)
                .collect(),
            points: dto.points.into_iter().map(Into::into).collect(),
        }
    }
}

/// Versioned wrapper returned by `Analytics.readNetWorth`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct VersionedNetWorthAnalytics {
    pub snapshot_version: SafeU64,
    pub data: NetWorthAnalytics,
}

/// Request payload for `Analytics.readNetWorth`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct NetWorthAnalyticsRequestInput {
    pub as_of_date: Option<String>,
    pub filter: Option<RegisterFilterInput>,
    pub range_months: Option<u32>,
    pub group_by: NetWorthGroupBy,
}

/// Daily calendar cell for activity analytics.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct DailyActivityCell {
    pub date: String,
    pub tx_count: u32,
    pub expenses: ValuedTotal,
    pub income: ValuedTotal,
    pub net: ValuedTotal,
}

impl From<DailyActivityCellDto> for DailyActivityCell {
    fn from(dto: DailyActivityCellDto) -> Self {
        Self {
            date: dto.date,
            tx_count: dto.tx_count,
            expenses: dto.expenses.into(),
            income: dto.income.into(),
            net: dto.net.into(),
        }
    }
}

/// Dimension item for project/tag/payee activity analytics.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct DimensionBreakdownItem {
    pub key: String,
    pub label: String,
    pub tx_count: u32,
    pub gross_expenses: ValuedTotal,
    pub net_expenses: ValuedTotal,
    pub income: ValuedTotal,
    #[prop(nullable)]
    pub status: Option<ProjectStatus>,
    #[prop(nullable)]
    pub start_date: Option<String>,
    #[prop(nullable)]
    pub end_date: Option<String>,
}

impl From<DimensionBreakdownItemDto> for DimensionBreakdownItem {
    fn from(dto: DimensionBreakdownItemDto) -> Self {
        Self {
            key: dto.key,
            label: dto.label,
            tx_count: dto.tx_count,
            gross_expenses: dto.gross_expenses.into(),
            net_expenses: dto.net_expenses.into(),
            income: dto.income.into(),
            status: dto.status.map(Into::into),
            start_date: dto.start_date,
            end_date: dto.end_date,
        }
    }
}

/// Daily cumulative expense point inside a project detail series.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ProjectDayPoint {
    pub date: String,
    pub daily_expenses: ValuedTotal,
    pub cumulative_expenses: ValuedTotal,
}

impl From<ProjectDayPointDto> for ProjectDayPoint {
    fn from(dto: ProjectDayPointDto) -> Self {
        Self {
            date: dto.date,
            daily_expenses: dto.daily_expenses.into(),
            cumulative_expenses: dto.cumulative_expenses.into(),
        }
    }
}

/// Selected project detail series inside activity analytics.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ProjectDetailSeries {
    pub project: String,
    #[prop(nullable)]
    pub status: Option<ProjectStatus>,
    #[prop(nullable)]
    pub start_date: Option<String>,
    #[prop(nullable)]
    pub end_date: Option<String>,
    pub tx_count: u32,
    pub gross_expenses: ValuedTotal,
    pub net_expenses: ValuedTotal,
    pub cumulative_series: Vec<ProjectDayPoint>,
    pub category_breakdown: Vec<DashboardCategoryItem>,
}

impl From<ProjectDetailSeriesDto> for ProjectDetailSeries {
    fn from(dto: ProjectDetailSeriesDto) -> Self {
        Self {
            project: dto.project,
            status: dto.status.map(Into::into),
            start_date: dto.start_date,
            end_date: dto.end_date,
            tx_count: dto.tx_count,
            gross_expenses: dto.gross_expenses.into(),
            net_expenses: dto.net_expenses.into(),
            cumulative_series: dto.cumulative_series.into_iter().map(Into::into).collect(),
            category_breakdown: dto
                .category_breakdown
                .into_iter()
                .map(Into::into)
                .collect(),
        }
    }
}

/// Monthly upcoming commitment totals inside activity analytics.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct UpcomingCommitmentMonth {
    pub month: String,
    pub installment: ValuedTotal,
    pub recurring: ValuedTotal,
    pub other: ValuedTotal,
    pub total: ValuedTotal,
    pub tx_count: u32,
}

impl From<UpcomingCommitmentMonthDto> for UpcomingCommitmentMonth {
    fn from(dto: UpcomingCommitmentMonthDto) -> Self {
        Self {
            month: dto.month,
            installment: dto.installment.into(),
            recurring: dto.recurring.into(),
            other: dto.other.into(),
            total: dto.total.into(),
            tx_count: dto.tx_count,
        }
    }
}

/// Activity analytics payload.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ActivityAnalytics {
    pub as_of_date: String,
    pub display_currency: String,
    pub year: i32,
    pub available_years: Vec<i32>,
    pub dimension: ActivityDimension,
    pub daily_calendar: Vec<DailyActivityCell>,
    pub dimension_items: Vec<DimensionBreakdownItem>,
    #[prop(nullable)]
    pub project_detail: Option<ProjectDetailSeries>,
    pub upcoming_commitments: Vec<UpcomingCommitmentMonth>,
}

impl From<ActivityAnalyticsDto> for ActivityAnalytics {
    fn from(dto: ActivityAnalyticsDto) -> Self {
        Self {
            as_of_date: dto.as_of_date,
            display_currency: dto.display_currency,
            year: dto.year,
            available_years: dto.available_years,
            dimension: dto.dimension.into(),
            daily_calendar: dto.daily_calendar.into_iter().map(Into::into).collect(),
            dimension_items: dto.dimension_items.into_iter().map(Into::into).collect(),
            project_detail: dto.project_detail.map(Into::into),
            upcoming_commitments: dto
                .upcoming_commitments
                .into_iter()
                .map(Into::into)
                .collect(),
        }
    }
}

/// Versioned wrapper returned by `Analytics.readActivity`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct VersionedActivityAnalytics {
    pub snapshot_version: SafeU64,
    pub data: ActivityAnalytics,
}

/// Request payload for `Analytics.readActivity`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct ActivityAnalyticsRequestInput {
    pub as_of_date: Option<String>,
    pub filter: Option<RegisterFilterInput>,
    pub year: Option<i32>,
    pub dimension: ActivityDimension,
    pub selected_project: Option<String>,
    pub upcoming_months: Option<u32>,
}

/// Single FX rate history point.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct FxHistoryPoint {
    pub date: String,
    pub rate: String,
    pub is_stale: bool,
}

impl From<FxHistoryPointDto> for FxHistoryPoint {
    fn from(dto: FxHistoryPointDto) -> Self {
        Self {
            date: dto.date,
            rate: dto.rate.0,
            is_stale: dto.is_stale,
        }
    }
}

/// FX rate history report payload.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FxHistory {
    pub base_currency: String,
    pub display_currency: String,
    pub as_of_date: String,
    pub points: Vec<FxHistoryPoint>,
    #[prop(nullable)]
    pub latest_rate: Option<String>,
    #[prop(nullable)]
    pub latest_date: Option<String>,
    #[prop(nullable)]
    pub min_rate: Option<String>,
    #[prop(nullable)]
    pub max_rate: Option<String>,
    #[prop(nullable)]
    pub change_pct: Option<f64>,
}

impl From<FxHistoryDto> for FxHistory {
    fn from(dto: FxHistoryDto) -> Self {
        Self {
            base_currency: dto.base_currency,
            display_currency: dto.display_currency,
            as_of_date: dto.as_of_date,
            points: dto.points.into_iter().map(Into::into).collect(),
            latest_rate: dto.latest_rate.map(|w| w.0),
            latest_date: dto.latest_date,
            min_rate: dto.min_rate.map(|w| w.0),
            max_rate: dto.max_rate.map(|w| w.0),
            change_pct: dto.change_pct,
        }
    }
}

/// Versioned wrapper returned by `Analytics.readFxHistory`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct VersionedFxHistory {
    pub snapshot_version: SafeU64,
    pub data: FxHistory,
}

/// Request payload for `Analytics.readFxHistory`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct FxHistoryRequestInput {
    pub currency: String,
    pub as_of_date: Option<String>,
    pub range_months: Option<u32>,
}

/// Typed in-process analytics module exported to TSX.
#[module]
pub struct Analytics;

#[module]
impl Analytics {
    /// Read snapshot-versioned cashflow analytics.
    pub fn read_cashflow(
        request: Option<CashflowAnalyticsRequestInput>,
        sys: System,
    ) -> Result<VersionedCashflowAnalytics, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let req = request.unwrap_or_default();
        let filter = req.filter.map(RegisterFilterInput::into_core).transpose()?;
        let sankey_depth = req
            .sankey_depth
            .map(|d| {
                u8::try_from(d).map_err(|_| format!("sankeyDepth value {d} exceeds u8 bound 255"))
            })
            .transpose()?;
        let result = host
            .read_analytics_cashflow(req.as_of_date, filter, req.range_months, sankey_depth)
            .map_err(|e| e.to_string())?;
        Ok(VersionedCashflowAnalytics {
            snapshot_version: SafeU64::new(result.snapshot_version, "snapshotVersion")?,
            data: result.data.into(),
        })
    }

    /// Read snapshot-versioned hierarchy breakdown analytics.
    pub fn read_hierarchy(
        request: HierarchyBreakdownRequestInput,
        sys: System,
    ) -> Result<VersionedHierarchyBreakdown, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let filter = request
            .filter
            .map(RegisterFilterInput::into_core)
            .transpose()?;
        let result = host
            .read_analytics_hierarchy(request.as_of_date, filter, request.root_type.into())
            .map_err(|e| e.to_string())?;
        Ok(VersionedHierarchyBreakdown {
            snapshot_version: SafeU64::new(result.snapshot_version, "snapshotVersion")?,
            data: result.data.into(),
        })
    }

    /// Read snapshot-versioned net-worth analytics.
    pub fn read_net_worth(
        request: NetWorthAnalyticsRequestInput,
        sys: System,
    ) -> Result<VersionedNetWorthAnalytics, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let filter = request
            .filter
            .map(RegisterFilterInput::into_core)
            .transpose()?;
        let result = host
            .read_analytics_net_worth(
                request.as_of_date,
                filter,
                request.range_months,
                request.group_by.into(),
            )
            .map_err(|e| e.to_string())?;
        Ok(VersionedNetWorthAnalytics {
            snapshot_version: SafeU64::new(result.snapshot_version, "snapshotVersion")?,
            data: result.data.into(),
        })
    }

    /// Read snapshot-versioned activity analytics.
    pub fn read_activity(
        request: ActivityAnalyticsRequestInput,
        sys: System,
    ) -> Result<VersionedActivityAnalytics, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let filter = request
            .filter
            .map(RegisterFilterInput::into_core)
            .transpose()?;
        let result = host
            .read_analytics_activity(
                request.as_of_date,
                filter,
                request.year,
                request.dimension.into(),
                request.selected_project,
                request.upcoming_months,
            )
            .map_err(|e| e.to_string())?;
        Ok(VersionedActivityAnalytics {
            snapshot_version: SafeU64::new(result.snapshot_version, "snapshotVersion")?,
            data: result.data.into(),
        })
    }

    /// Read snapshot-versioned FX history analytics.
    pub fn read_fx_history(
        request: FxHistoryRequestInput,
        sys: System,
    ) -> Result<VersionedFxHistory, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let result = host
            .read_analytics_fx_history(request.currency, request.as_of_date, request.range_months)
            .map_err(|e| e.to_string())?;
        Ok(VersionedFxHistory {
            snapshot_version: SafeU64::new(result.snapshot_version, "snapshotVersion")?,
            data: result.data.into(),
        })
    }
}

// ---------------------------------------------------------------------------
// Budgets Module (`Budgets.readOverview`)
// ---------------------------------------------------------------------------

/// Unbudgeted outflow summary entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct UnbudgetedOutflowItem {
    #[prop(nullable)]
    pub project: Option<String>,
    pub account: String,
    pub amount: String,
    pub tx_count: u32,
    pub tx_ids: Vec<SafeU64>,
}

impl TryFrom<UnbudgetedOutflowItemDto> for UnbudgetedOutflowItem {
    type Error = String;

    fn try_from(dto: UnbudgetedOutflowItemDto) -> Result<Self, Self::Error> {
        let tx_ids = dto
            .tx_ids
            .into_iter()
            .map(|id| SafeU64::new(id, "unbudgetedItem.txIds"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            project: dto.project,
            account: dto.account,
            amount: dto.amount.0,
            tx_count: dto.tx_count,
            tx_ids,
        })
    }
}

/// Per-currency cash pool summary inside `BudgetOverview`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct CurrencyBudgetPool {
    pub currency: String,
    pub cash_pool: String,
    pub reserved_total: String,
    pub ready_to_assign: String,
    pub is_complete: bool,
    pub unbudgeted_outflow_total: String,
    pub unbudgeted_items: Vec<UnbudgetedOutflowItem>,
}

impl TryFrom<CurrencyBudgetPoolDto> for CurrencyBudgetPool {
    type Error = String;

    fn try_from(dto: CurrencyBudgetPoolDto) -> Result<Self, Self::Error> {
        Ok(Self {
            currency: dto.currency,
            cash_pool: dto.cash_pool.0,
            reserved_total: dto.reserved_total.0,
            ready_to_assign: dto.ready_to_assign.0,
            is_complete: dto.is_complete,
            unbudgeted_outflow_total: dto.unbudgeted_outflow_total.0,
            unbudgeted_items: dto
                .unbudgeted_items
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// Per-currency summary for a project budget.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ProjectBudgetCurrencySummary {
    pub reserved_total: String,
    pub is_complete: bool,
    pub currency: String,
    #[prop(nullable)]
    pub cap_target: Option<String>,
    pub envelopes_target_total: String,
    pub assigned_total: String,
    #[prop(nullable)]
    pub activity_total: Option<String>,
    pub scheduled_total: String,
    #[prop(nullable)]
    pub available_total: Option<String>,
    pub unbudgeted_outflow_total: String,
}

impl From<ProjectBudgetCurrencySummaryDto> for ProjectBudgetCurrencySummary {
    fn from(dto: ProjectBudgetCurrencySummaryDto) -> Self {
        Self {
            reserved_total: dto.reserved_total.0,
            is_complete: dto.is_complete,
            currency: dto.currency,
            cap_target: dto.cap_target.map(|w| w.0),
            envelopes_target_total: dto.envelopes_target_total.0,
            assigned_total: dto.assigned_total.0,
            activity_total: dto.activity_total.map(|w| w.0),
            scheduled_total: dto.scheduled_total.0,
            available_total: dto.available_total.map(|w| w.0),
            unbudgeted_outflow_total: dto.unbudgeted_outflow_total.0,
        }
    }
}

/// Project budget overview entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ProjectBudgetSummary {
    pub name: String,
    pub status: ProjectStatus,
    #[prop(nullable)]
    pub start_date: Option<String>,
    #[prop(nullable)]
    pub end_date: Option<String>,
    #[prop(nullable)]
    pub description: Option<String>,
    pub currencies: Vec<ProjectBudgetCurrencySummary>,
}

impl From<ProjectBudgetSummaryDto> for ProjectBudgetSummary {
    fn from(dto: ProjectBudgetSummaryDto) -> Self {
        Self {
            name: dto.name,
            status: dto.status.into(),
            start_date: dto.start_date,
            end_date: dto.end_date,
            description: dto.description,
            currencies: dto.currencies.into_iter().map(Into::into).collect(),
        }
    }
}

/// Project budget cap definition.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ProjectBudgetCap {
    pub project: String,
    pub currency: String,
    pub target: String,
}

impl From<RawProjectBudgetCap> for ProjectBudgetCap {
    fn from(dto: RawProjectBudgetCap) -> Self {
        Self {
            project: dto.project,
            currency: dto.currency,
            target: dto.target.to_wire().0,
        }
    }
}

/// Automatic funding target rule effective from a date.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutoAllocateRuleOutput {
    pub from: String,
    #[prop(nullable)]
    pub target: Option<String>,
}

/// Derived automatic funding grant.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct AutoAllocationOutput {
    pub date: String,
    pub amount: String,
}

/// Per-currency true balance breakdown on an evaluated budget envelope.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetTrueBalance {
    pub currency: String,
    pub assigned: String,
    pub spent: String,
    pub available: String,
    pub overflow: String,
}

/// Tagged cadence schedule of a budget envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BudgetCadenceOutput {
    Total {
        start: Option<String>,
        end: Option<String>,
    },
    Days {
        count: u32,
        anchor: String,
    },
    Weeks {
        count: u32,
        anchor: String,
    },
    Months {
        count: u32,
        anchor: String,
    },
    Years {
        count: u32,
        anchor: String,
    },
}

impl From<BudgetCadence> for BudgetCadenceOutput {
    fn from(cadence: BudgetCadence) -> Self {
        match cadence {
            BudgetCadence::Total { start, end } => Self::Total {
                start: start.map(format_iso_date),
                end: end.map(format_iso_date),
            },
            BudgetCadence::Days { count, anchor } => Self::Days {
                count,
                anchor: format_iso_date(anchor),
            },
            BudgetCadence::Weeks { count, anchor } => Self::Weeks {
                count,
                anchor: format_iso_date(anchor),
            },
            BudgetCadence::Months { count, anchor } => Self::Months {
                count,
                anchor: format_iso_date(anchor),
            },
            BudgetCadence::Years { count, anchor } => Self::Years {
                count,
                anchor: format_iso_date(anchor),
            },
        }
    }
}

impl JsValue for BudgetCadenceOutput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("BudgetCadenceOutput", |_| {
                "/** Tagged cadence schedule of a budget envelope. */\n\
                 export type BudgetCadenceOutput =\n\
                 \x20 | { kind: \"total\"; start?: string; end?: string }\n\
                 \x20 | { kind: \"days\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"weeks\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"months\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"years\"; count: number; anchor: string };"
                    .to_owned()
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("BudgetCadenceOutput is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        match self {
            Self::Total { start, end } => {
                host.set_field(obj, "kind", "total".to_owned().to_js(host)?.into_raw())?;
                if let Some(s) = start {
                    host.set_field(obj, "start", s.to_js(host)?.into_raw())?;
                }
                if let Some(e) = end {
                    host.set_field(obj, "end", e.to_js(host)?.into_raw())?;
                }
            }
            Self::Days { count, anchor }
            | Self::Weeks { count, anchor }
            | Self::Months { count, anchor }
            | Self::Years { count, anchor } => {
                let kind = match self {
                    Self::Days { .. } => "days",
                    Self::Weeks { .. } => "weeks",
                    Self::Months { .. } => "months",
                    Self::Years { .. } => "years",
                    Self::Total { .. } => unreachable!(),
                };
                host.set_field(obj, "kind", kind.to_owned().to_js(host)?.into_raw())?;
                host.set_field(obj, "count", count.to_js(host)?.into_raw())?;
                host.set_field(obj, "anchor", anchor.to_js(host)?.into_raw())?;
            }
        }
        Ok(owned)
    }
}

/// Evaluated budget envelope inside `BudgetOverview`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetEnvelopeEvaluation {
    pub auto_allocate_rules: Vec<AutoAllocateRuleOutput>,
    pub auto_allocations: Vec<AutoAllocationOutput>,
    pub auto_allocation_shortfall: String,
    pub reserved: String,
    pub true_balances: Vec<BudgetTrueBalance>,
    pub confirmed_spent: String,
    pub show_assigned: String,
    pub is_complete: bool,
    pub pending_counts: BTreeMap<String, u32>,
    pub sweepable: String,
    pub id: SafeU64,
    pub name: String,
    #[prop(nullable)]
    pub project: Option<String>,
    pub currency: String,
    pub categories: Vec<String>,
    pub match_all_outflows: bool,
    pub cadence: BudgetCadenceOutput,
    pub target: String,
    pub archived: bool,
    #[prop(skip_none, ts = "string")]
    pub archived_at: Option<String>,
    #[prop(nullable)]
    pub period_start: Option<String>,
    #[prop(nullable)]
    pub period_end: Option<String>,
    pub carryover_in: String,
    pub period_assigned: String,
    #[prop(nullable)]
    pub period_activity: Option<String>,
    pub period_activity_tx_ids: Vec<SafeU64>,
    pub cumulative_assigned: String,
    #[prop(nullable)]
    pub cumulative_activity: Option<String>,
    pub scheduled_in_period: String,
    #[prop(nullable)]
    pub available: Option<String>,
    pub underfunded: String,
}

impl TryFrom<BudgetEnvelopeEvaluationDto> for BudgetEnvelopeEvaluation {
    type Error = String;

    fn try_from(dto: BudgetEnvelopeEvaluationDto) -> Result<Self, Self::Error> {
        let id = SafeU64::new(dto.id, "envelope.id")?;
        let period_activity_tx_ids = dto
            .period_activity_tx_ids
            .into_iter()
            .map(|tx_id| SafeU64::new(tx_id, "envelope.periodActivityTxIds"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            auto_allocate_rules: dto
                .auto_allocate_rules
                .into_iter()
                .map(|r| AutoAllocateRuleOutput {
                    from: format_iso_date(r.from),
                    target: r.target.map(|t| t.to_wire().0),
                })
                .collect(),
            auto_allocations: dto
                .auto_allocations
                .into_iter()
                .map(|a| AutoAllocationOutput {
                    date: format_iso_date(a.date),
                    amount: a.amount.to_wire().0,
                })
                .collect(),
            auto_allocation_shortfall: dto.auto_allocation_shortfall.0,
            reserved: dto.reserved.0,
            true_balances: dto
                .true_balances
                .into_iter()
                .map(|tb| BudgetTrueBalance {
                    currency: tb.currency,
                    assigned: tb.assigned.to_wire().0,
                    spent: tb.spent.to_wire().0,
                    available: tb.available.to_wire().0,
                    overflow: tb.overflow.to_wire().0,
                })
                .collect(),
            confirmed_spent: dto.confirmed_spent.0,
            show_assigned: dto.show_assigned.0,
            is_complete: dto.is_complete,
            pending_counts: dto.pending_counts,
            sweepable: dto.sweepable.0,
            id,
            name: dto.name,
            project: dto.project,
            currency: dto.currency,
            categories: dto.categories,
            match_all_outflows: dto.match_all_outflows,
            cadence: dto.cadence.into(),
            target: dto.target.0,
            archived: dto.archived,
            archived_at: dto.archived_at,
            period_start: dto.period_start,
            period_end: dto.period_end,
            carryover_in: dto.carryover_in.0,
            period_assigned: dto.period_assigned.0,
            period_activity: dto.period_activity.map(|w| w.0),
            period_activity_tx_ids,
            cumulative_assigned: dto.cumulative_assigned.0,
            cumulative_activity: dto.cumulative_activity.map(|w| w.0),
            scheduled_in_period: dto.scheduled_in_period.0,
            available: dto.available.map(|w| w.0),
            underfunded: dto.underfunded.0,
        })
    }
}

/// Snapshot-consistent budget overview returned by `Budgets.readOverview`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetOverview {
    pub pending_counts: BTreeMap<String, u32>,
    pub snapshot_version: SafeU64,
    pub as_of_date: String,
    #[prop(nullable)]
    pub budget_start_date: Option<String>,
    pub display_currency: String,
    pub on_budget_accounts: Vec<String>,
    pub pools: Vec<CurrencyBudgetPool>,
    pub projects: Vec<ProjectBudgetSummary>,
    pub project_caps: Vec<ProjectBudgetCap>,
    pub envelopes: Vec<BudgetEnvelopeEvaluation>,
}

impl TryFrom<BudgetOverviewDto> for BudgetOverview {
    type Error = String;

    fn try_from(dto: BudgetOverviewDto) -> Result<Self, Self::Error> {
        Ok(Self {
            pending_counts: dto.pending_counts,
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            as_of_date: dto.as_of_date,
            budget_start_date: dto.budget_start_date,
            display_currency: dto.display_currency,
            on_budget_accounts: dto.on_budget_accounts,
            pools: dto
                .pools
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            projects: dto.projects.into_iter().map(Into::into).collect(),
            project_caps: dto.project_caps.into_iter().map(Into::into).collect(),
            envelopes: dto
                .envelopes
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// Request payload for `Budgets.readOverview`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetOverviewRequestInput {
    pub as_of_date: Option<String>,
}

/// Typed in-process budgets read module exported to TSX.
#[module]
pub struct Budgets;

#[module]
impl Budgets {
    /// Read the snapshot-versioned budget overview as of an optional ISO date.
    pub fn read_overview(
        request: Option<BudgetOverviewRequestInput>,
        sys: System,
    ) -> Result<BudgetOverview, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let as_of_date = request.and_then(|r| r.as_of_date);
        let dto = host
            .read_budget_overview(as_of_date)
            .map_err(|e| e.to_string())?;
        BudgetOverview::try_from(dto)
    }
}

// Keep `read_required_field` imported cleanly for future inputs in this module.
#[allow(dead_code)]
fn _keep_read_required_imported<T: JsValue>(v: JsIn<'_>, k: &str) -> Result<T, PropError> {
    read_required_field(v, k)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{LedgerBridge, tests::lock_bridge};
    use nsh_core::element::{from_json, to_json};
    use serde_json::json;
    use std::fs;

    include!("../../../tests/fixtures/nsh.rs");

    /// Compare two `serde_json::Value` trees with JS numeric equality (`100 === 100.0`),
    /// while strictly checking keys, nulls, booleans, strings, and array order.
    fn assert_js_json_eq(left: &serde_json::Value, right: &serde_json::Value) {
        use serde_json::Value;
        match (left, right) {
            (Value::Number(a), Value::Number(b)) => {
                assert_eq!(a.as_f64(), b.as_f64(), "number mismatch: {a} vs {b}");
            }
            (Value::Array(a), Value::Array(b)) => {
                assert_eq!(a.len(), b.len(), "array length mismatch: {a:?} vs {b:?}");
                for (x, y) in a.iter().zip(b.iter()) {
                    assert_js_json_eq(x, y);
                }
            }
            (Value::Object(a), Value::Object(b)) => {
                assert_eq!(a.len(), b.len(), "object key count mismatch: {a:?} vs {b:?}");
                for (k, v) in a {
                    let other = b
                        .get(k)
                        .unwrap_or_else(|| panic!("missing key `{k}` in right object"));
                    assert_js_json_eq(v, other);
                }
            }
            _ => assert_eq!(left, right),
        }
    }

    #[test]
    fn t07_input_validation_enforces_exact_keys_and_non_null_defaults() {
        // Dashboard defaults and unknown-key / null-on-bool rejection.
        let dash: DashboardReadRequestInput = from_json(&json!({})).unwrap();
        assert!(!dash.include_account_tree);
        assert!(dash.filter.is_none());

        assert!(
            from_json::<DashboardReadRequestInput>(&json!({ "includeAccountTree": null })).is_err()
        );
        let err = from_json::<DashboardReadRequestInput>(&json!({ "extra": 1 })).unwrap_err();
        assert!(err.0.contains("unknown field `extra`"));

        // Catalog defaults and unknown-key / null-on-non-nullable rejection.
        let cat: CatalogReadRequestInput = from_json(&json!({})).unwrap();
        assert!(!cat.include_filter_options);
        assert!(!cat.include_autocomplete_catalog);
        assert!(from_json::<CatalogReadRequestInput>(&json!({ "filter": null })).is_err());
        assert!(
            from_json::<CatalogReadRequestInput>(&json!({ "includeFilterOptions": null })).is_err()
        );
        assert!(
            from_json::<CatalogReadRequestInput>(&json!({ "bogus": true }))
                .unwrap_err()
                .0
                .contains("unknown field `bogus`")
        );

        // Analytics exact keys + enum validation + sankeyDepth u8 bound.
        assert!(
            from_json::<HierarchyBreakdownRequestInput>(&json!({ "rootType": "ASSETS" })).is_err()
        );
        assert!(from_json::<NetWorthAnalyticsRequestInput>(&json!({ "groupBy": "bad" })).is_err());
        assert!(
            from_json::<ActivityAnalyticsRequestInput>(&json!({ "dimension": "unknown" })).is_err()
        );
        assert!(
            from_json::<FxHistoryRequestInput>(&json!({ "currency": "USD", "extra": 1 })).is_err()
        );
        assert!(from_json::<BudgetOverviewRequestInput>(&json!({ "extra": 1 })).is_err());
    }

    #[test]
    fn t07_dashboard_catalog_analytics_and_budgets_match_rust_and_propagate_snapshot_version() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, _) = baseline_roots(&tmp);
        LedgerBridge::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let host = crate::ensure_host(None).unwrap();

        // 1. Dashboard.read (with and without accountTree)
        let dash_req: DashboardReadRequestInput = from_json(&json!({
            "asOfDate": "2026-05-20",
            "month": "2026-05",
            "rangeMonths": 6,
            "includeAccountTree": true,
        }))
        .unwrap();
        let direct_dash = host
            .read_dashboard(dash_req.clone().into_dto().unwrap())
            .unwrap();
        let typed_dash = Dashboard::read(Some(dash_req), System::default()).unwrap();
        assert_eq!(
            typed_dash.snapshot_version,
            SafeU64(direct_dash.snapshot_version)
        );
        assert!(typed_dash.account_tree.is_some());
        assert_eq!(
            to_json(&typed_dash).unwrap(),
            serde_json::to_value(&direct_dash).unwrap()
        );

        let dash_no_tree = Dashboard::read(
            Some(from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap()),
            System::default(),
        )
        .unwrap();
        assert!(dash_no_tree.account_tree.is_none());
        assert!(
            to_json(&dash_no_tree)
                .unwrap()
                .as_object()
                .unwrap()
                .get("accountTree")
                .is_none(),
            "omitted accountTree key must not be present when includeAccountTree=false"
        );

        // 2. Catalog.read
        let cat_req: CatalogReadRequestInput = from_json(&json!({
            "asOfDate": "2026-05-20",
            "includeFilterOptions": true,
            "includeAutocompleteCatalog": true,
        }))
        .unwrap();
        let direct_cat = host
            .read_catalog(cat_req.clone().into_dto().unwrap())
            .unwrap();
        let typed_cat = Catalog::read(Some(cat_req), System::default()).unwrap();
        assert_eq!(typed_cat.snapshot_version, typed_dash.snapshot_version);
        assert_eq!(
            to_json(&typed_cat).unwrap(),
            serde_json::to_value(&direct_cat).unwrap()
        );

        // 3. Analytics.readCashflow / readHierarchy / readNetWorth / readActivity / readFxHistory
        let cf = Analytics::read_cashflow(
            Some(
                from_json(&json!({
                    "asOfDate": "2026-05-20",
                    "rangeMonths": 6,
                    "sankeyDepth": 2,
                }))
                .unwrap(),
            ),
            System::default(),
        )
        .unwrap();
        let direct_cf = host
            .read_analytics_cashflow(Some("2026-05-20".into()), None, Some(6), Some(2))
            .unwrap();
        assert_eq!(cf.snapshot_version, typed_dash.snapshot_version);
        assert_js_json_eq(&to_json(&cf).unwrap(), &serde_json::to_value(&direct_cf).unwrap());

        // sankeyDepth > 255 rejected cleanly.
        let depth_err = Analytics::read_cashflow(
            Some(from_json(&json!({ "sankeyDepth": 256 })).unwrap()),
            System::default(),
        )
        .unwrap_err();
        assert!(depth_err.contains("exceeds u8 bound"));

        let hier = Analytics::read_hierarchy(
            from_json(&json!({
                "asOfDate": "2026-05-20",
                "rootType": "expenses",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let direct_hier = host
            .read_analytics_hierarchy(Some("2026-05-20".into()), None, AccountRootTypeDto::Expenses)
            .unwrap();
        assert_eq!(hier.snapshot_version, typed_dash.snapshot_version);
        assert_js_json_eq(
            &to_json(&hier).unwrap(),
            &serde_json::to_value(&direct_hier).unwrap(),
        );

        let nw = Analytics::read_net_worth(
            from_json(&json!({
                "asOfDate": "2026-05-20",
                "rangeMonths": 6,
                "groupBy": "category",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let direct_nw = host
            .read_analytics_net_worth(
                Some("2026-05-20".into()),
                None,
                Some(6),
                NetWorthGroupByDto::Category,
            )
            .unwrap();
        assert_eq!(nw.snapshot_version, typed_dash.snapshot_version);
        assert_eq!(to_json(&nw).unwrap(), serde_json::to_value(&direct_nw).unwrap());

        let act = Analytics::read_activity(
            from_json(&json!({
                "asOfDate": "2026-05-20",
                "year": 2026,
                "dimension": "project",
                "selectedProject": "Trip",
                "upcomingMonths": 3,
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let direct_act = host
            .read_analytics_activity(
                Some("2026-05-20".into()),
                None,
                Some(2026),
                ActivityDimensionDto::Project,
                Some("Trip".into()),
                Some(3),
            )
            .unwrap();
        assert_eq!(act.snapshot_version, typed_dash.snapshot_version);
        assert_eq!(
            to_json(&act).unwrap(),
            serde_json::to_value(&direct_act).unwrap()
        );

        let fx = Analytics::read_fx_history(
            from_json(&json!({
                "currency": "USD",
                "asOfDate": "2026-05-20",
                "rangeMonths": 6,
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let direct_fx = host
            .read_analytics_fx_history("USD".into(), Some("2026-05-20".into()), Some(6))
            .unwrap();
        assert_eq!(fx.snapshot_version, typed_dash.snapshot_version);
        assert_js_json_eq(&to_json(&fx).unwrap(), &serde_json::to_value(&direct_fx).unwrap());

        // 4. Budgets.readOverview
        let budget = Budgets::read_overview(
            Some(from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap()),
            System::default(),
        )
        .unwrap();
        let direct_budget = host
            .read_budget_overview(Some("2026-05-20".into()))
            .unwrap();
        assert_eq!(budget.snapshot_version, typed_dash.snapshot_version);
        assert_eq!(
            to_json(&budget).unwrap(),
            serde_json::to_value(&direct_budget).unwrap()
        );

        // 5. LKG fallback stays readable when workspace.toml becomes invalid, while invalid date fails cleanly.
        assert!(
            Dashboard::read(
                Some(from_json(&json!({ "asOfDate": "not-a-date" })).unwrap()),
                System::default(),
            )
            .is_err()
        );

        fs::write(first.join("workspace.toml"), b"[").unwrap();
        let lkg_summary: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync("reload_workspace".into(), "{}".into(), System::default())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(lkg_summary["health"]["isValid"], false);
        assert_eq!(lkg_summary["health"]["usingLkg"], true);

        let lkg_dash = Dashboard::read(
            Some(from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap()),
            System::default(),
        )
        .unwrap();
        assert_eq!(lkg_dash.overview.display_currency, "CNY");
        assert!(lkg_dash.snapshot_version.0 > typed_dash.snapshot_version.0);

        LedgerBridge::reset();
    }
}

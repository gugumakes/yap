//! Typed IPC Data Transfer Objects for ledger clients.
//!
//! Contract invariants (§3.1 & §4.1):
//! - Monetary amounts cross IPC strictly as exact decimal strings (`WireDecimal`), never JS floats.
//! - Persistent entity IDs and snapshot versions are strictly `<= JS_MAX_SAFE_INTEGER` (`2^53 - 1`).
//! - JSON wire format uses `camelCase` field names and lowercase enum tags.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub use ledger_core::budget::{
    BudgetCadence, RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap, ResolutionRequest,
};
pub use ledger_core::decimal::WireDecimal;
pub use ledger_core::display::{
    AccountTreeViewNode as AccountTreeNodeDto, CurrencyAmount as CurrencyAmountDto,
};
pub use ledger_core::id::MAX_SAFE_JS_INT as JS_MAX_SAFE_INTEGER;
pub use ledger_core::index::{RegisterFilter, TagFilterScope};
pub use ledger_core::ledger::{
    AutoBalanceOutcome as AutoBalanceOutcomeDto,
    AutoBalancePostingInput as AutoBalancePostingInputDto,
    AutoBalanceRequest as AutoBalanceDraftDto, BalanceAssertionResult, Diagnostic,
    DiagnosticCode, DiagnosticSeverity as DiagnosticSeverityDto,
};
pub use ledger_core::model::{
    AccountType as AccountRootTypeDto, ProjectStatus as ProjectStatusDto, RawBalanceAssertion,
    RawPosting, RawProject, RawTransaction, TransactionKind as TxKindDto,
    TransactionStatus as TxStatusDto,
};
pub use ledger_workspace::WorkspaceStatus;

/// Both shapes travel over the existing auto_balance_postings command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(untagged)]
pub enum AutoBalanceRequestDto {
    Exchange {
        #[serde(rename = "exchangePreflight")]
        exchange_preflight: Vec<RawPosting>,
    },
    Draft(AutoBalanceDraftDto),
}

/// Validates that an entity ID or snapshot version fits within JS safe integer range (`<= 2^53 - 1`).
pub fn validate_safe_int(value: u64, field: &str) -> Result<u64, String> {
    if value > JS_MAX_SAFE_INTEGER {
        return Err(format!(
            "{field} value {value} exceeds JS safe integer bound {JS_MAX_SAFE_INTEGER}"
        ));
    }
    Ok(value)
}

pub type EntityIdDto = u64;
pub type IsoDate = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum ValuationStatusDto {
    Complete,
    Stale,
    Partial,
    Unvalued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum SortDirectionDto {
    Desc,
    Asc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum RegisterRowKindDto {
    Transaction,
    Balance,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterFilterOptionsDto {
    pub projects: Vec<String>,
    pub accounts: Vec<String>,
    pub tags: Vec<String>,
    pub payees: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterPageRequestDto {
    pub filter: RegisterFilter,
    pub offset: u32,
    pub limit: u32,
    pub sort_direction: SortDirectionDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterRowDto {
    pub kind: RegisterRowKindDto,
    pub transaction: Option<RawTransaction>,
    pub balance_assertion: Option<BalanceAssertionResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_balance: Option<Vec<CurrencyAmountDto>>,
    /// Original transaction.postings offsets, before hiding auto-trading legs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matched_posting_indices: Vec<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matched_net: Vec<CurrencyAmountDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterPageResponseDto {
    pub snapshot_version: u64,
    pub total_count: u32,
    pub offset: u32,
    pub rows: Vec<RegisterRowDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_balance: Option<Vec<CurrencyAmountDto>>,
    /// Present for account filters, even if no rows match. Counts span all pages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_stats: Option<RegisterAccountStatsDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterWindowRequest {
    pub filter: RegisterFilter,
    pub sort_direction: SortDirectionDto,
    #[serde(default)]
    pub offset: u32,
    /// Zero requests no flat rows. All flat and month limits share one budget.
    pub limit: u32,
    #[serde(default)]
    pub selected_id: Option<EntityIdDto>,
    #[serde(default)]
    pub expanded_months: Vec<RegisterMonthRange>,
    #[serde(default)]
    pub include_archive_index: bool,
    #[serde(default)]
    pub include_account_stats: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterMonthRange {
    pub year_month: String,
    #[serde(default)]
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterWindowResponse {
    pub snapshot_version: u64,
    pub total_count: u32,
    pub offset: u32,
    pub rows: Vec<RegisterRowDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_balance: Option<Vec<CurrencyAmountDto>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<RegisterWindowSelection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_index: Option<RegisterArchiveIndexDto>,
    pub months: Vec<RegisterMonthWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_stats: Option<RegisterAccountStatsDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterWindowSelection {
    /// Zero-based position in the full filtered display order, even outside the window.
    pub index: u32,
    pub row: RegisterRowDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterMonthWindow {
    pub year_month: String,
    /// Balances follow the intersection of the month and the outer filter.
    pub page: RegisterPageResponseDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterAccountStatsDto {
    pub tx_count: u32,
    pub posting_count: u32,
    pub currencies: Vec<RegisterCurrencyStatsDto>,
}

/// Values retain ledger signs. Flow classification uses the natural account sign.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterCurrencyStatsDto {
    pub currency: String,
    pub posting_count: u32,
    pub net: WireDecimal,
    pub inflow: WireDecimal,
    pub outflow: WireDecimal,
    pub refund: WireDecimal,
    pub months: Vec<RegisterMonthNetDto>,
    pub monthly_average: WireDecimal,
    pub eod: Vec<RegisterDayDto>,
    pub top_payees: Vec<RegisterPayeeDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterMonthNetDto {
    pub month: String,
    pub net: WireDecimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterDayDto {
    pub date: IsoDate,
    pub balance: WireDecimal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assertion_passed: Option<bool>,
    /// Only assertion-only points are absolute. Other balances exclude opening.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub assertion_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterPayeeDto {
    pub payee: String,
    pub amount: WireDecimal,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterArchiveIndexRequestDto {
    pub filter: RegisterFilter,
    pub sort_direction: SortDirectionDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterMonthBucketDto {
    pub year: i32,
    pub month: u8,
    pub year_month: String,
    pub tx_count: u32,
    pub balance_count: u32,
    pub day_count: u32,
    pub pending_count: u32,
    pub failed_assertion_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterArchiveIndexDto {
    pub snapshot_version: u64,
    pub total_count: u32,
    pub years: Vec<i32>,
    pub months: Vec<RegisterMonthBucketDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ValuedTotalDto {
    pub display_currency: String,
    pub amount: Option<WireDecimal>,
    pub status: ValuationStatusDto,
    pub oldest_quote_date: Option<IsoDate>,
    pub missing_currencies: Vec<String>,
    pub stale_currencies: Vec<String>,
    pub native_breakdown: Vec<CurrencyAmountDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct FxQuoteDisplayDto {
    pub currency: String,
    pub rate: Option<WireDecimal>,
    pub quote_date: Option<IsoDate>,
    pub is_stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DashboardMonthPointDto {
    /// One decimal place, without the percent suffix. Null for unavailable rates.
    #[serde(default)]
    pub savings_rate_pct_exact: Option<String>,
    pub month: String,
    pub income: ValuedTotalDto,
    pub expenses: ValuedTotalDto,
    pub net_savings: ValuedTotalDto,
    pub net_worth: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DashboardCategoryItemDto {
    pub account: String,
    pub label: String,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum UpcomingExpenseKindDto {
    Installment,
    Recurring,
    Scheduled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct UpcomingExpenseItemDto {
    pub id: EntityIdDto,
    pub date: IsoDate,
    pub label: String,
    pub account: String,
    pub kind: UpcomingExpenseKindDto,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct OverviewDto {
    /// One decimal place, without the percent suffix. Null for unavailable rates.
    #[serde(default)]
    pub savings_rate_pct_exact: Option<String>,
    pub as_of_date: IsoDate,
    pub month: String,
    pub display_currency: String,
    pub assets: ValuedTotalDto,
    pub liabilities: ValuedTotalDto,
    pub net_worth: ValuedTotalDto,
    pub monthly_income: ValuedTotalDto,
    pub monthly_expenses: ValuedTotalDto,
    pub monthly_net_savings: ValuedTotalDto,
    pub fx_coverage_status: ValuationStatusDto,
    pub oldest_fx_date: Option<IsoDate>,
    pub missing_fx_currencies: Vec<String>,
    pub stale_fx_currencies: Vec<String>,
    pub fx_quotes: Vec<FxQuoteDisplayDto>,
    pub is_filtered: bool,
    pub matched_tx_count: u32,
    pub period_from: Option<IsoDate>,
    pub period_to: IsoDate,
    pub monthly_series: Vec<DashboardMonthPointDto>,
    pub top_expenses: Vec<DashboardCategoryItemDto>,
    pub asset_allocation: Vec<DashboardCategoryItemDto>,
    pub pending_tx_count: u32,
    pub failed_assertions: Vec<BalanceAssertionResult>,
    pub upcoming_expenses: Vec<UpcomingExpenseItemDto>,
    pub upcoming_expenses_total: ValuedTotalDto,
    pub upcoming_expenses_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum SankeyColumnDto {
    Income,
    Hub,
    Expense,
    Savings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CashflowMonthPointDto {
    /// One decimal place, without the percent suffix. Null for unavailable rates.
    #[serde(default)]
    pub savings_rate_pct_exact: Option<String>,
    pub month: String,
    pub income: ValuedTotalDto,
    pub expenses: ValuedTotalDto,
    pub net_savings: ValuedTotalDto,
    pub savings_rate_pct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SankeyNodeDto {
    pub id: String,
    pub label: String,
    pub account_prefix: Option<String>,
    pub column: SankeyColumnDto,
    pub depth: u32,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SankeyLinkDto {
    pub source: String,
    pub target: String,
    pub value: WireDecimal,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CashflowAnalyticsDto {
    /// One decimal place, without the percent suffix. Null for unavailable rates.
    #[serde(default)]
    pub savings_rate_pct_exact: Option<String>,
    pub as_of_date: IsoDate,
    pub period_from: Option<IsoDate>,
    pub period_to: IsoDate,
    pub display_currency: String,
    pub is_filtered: bool,
    pub matched_tx_count: u32,
    pub total_income: ValuedTotalDto,
    pub total_expenses: ValuedTotalDto,
    pub net_savings: ValuedTotalDto,
    pub savings_rate_pct: Option<f64>,
    pub monthly_series: Vec<CashflowMonthPointDto>,
    pub sankey_nodes: Vec<SankeyNodeDto>,
    pub sankey_links: Vec<SankeyLinkDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct HierarchyBreakdownNodeDto {
    pub account: String,
    pub segment: String,
    pub label: String,
    pub depth: u32,
    pub is_leaf: bool,
    pub total: ValuedTotalDto,
    pub share_pct: Option<f64>,
    pub children: Vec<HierarchyBreakdownNodeDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CurrencyExposureItemDto {
    pub currency: String,
    pub native_amount: WireDecimal,
    pub valued_total: ValuedTotalDto,
    pub share_pct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct HierarchyBreakdownDto {
    pub as_of_date: IsoDate,
    pub period_from: Option<IsoDate>,
    pub period_to: IsoDate,
    pub display_currency: String,
    pub root_type: AccountRootTypeDto,
    pub is_filtered: bool,
    pub root: HierarchyBreakdownNodeDto,
    pub currency_exposure: Vec<CurrencyExposureItemDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum NetWorthGroupByDto {
    Category,
    Currency,
    Owner,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SeriesKeyDto {
    pub key: String,
    pub label: String,
    pub account_prefix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SeriesSliceDto {
    pub key: String,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct NetWorthSeriesPointDto {
    pub month: String,
    pub date: IsoDate,
    pub assets_total: ValuedTotalDto,
    pub liabilities_total: ValuedTotalDto,
    pub net_worth: ValuedTotalDto,
    pub asset_slices: Vec<SeriesSliceDto>,
    pub liability_slices: Vec<SeriesSliceDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct NetWorthAnalyticsDto {
    pub as_of_date: IsoDate,
    pub display_currency: String,
    pub group_by: NetWorthGroupByDto,
    pub owner_mode_enabled: bool,
    pub is_filtered: bool,
    pub asset_series_keys: Vec<SeriesKeyDto>,
    pub liability_series_keys: Vec<SeriesKeyDto>,
    pub points: Vec<NetWorthSeriesPointDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum ActivityDimensionDto {
    Project,
    Tag,
    Payee,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DailyActivityCellDto {
    pub date: IsoDate,
    pub tx_count: u32,
    pub expenses: ValuedTotalDto,
    pub income: ValuedTotalDto,
    pub net: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DimensionBreakdownItemDto {
    pub key: String,
    pub label: String,
    pub tx_count: u32,
    pub gross_expenses: ValuedTotalDto,
    pub net_expenses: ValuedTotalDto,
    pub income: ValuedTotalDto,
    pub status: Option<ProjectStatusDto>,
    pub start_date: Option<IsoDate>,
    pub end_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ProjectDayPointDto {
    pub date: IsoDate,
    pub daily_expenses: ValuedTotalDto,
    pub cumulative_expenses: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ProjectDetailSeriesDto {
    pub project: String,
    pub status: Option<ProjectStatusDto>,
    pub start_date: Option<IsoDate>,
    pub end_date: Option<IsoDate>,
    pub tx_count: u32,
    pub gross_expenses: ValuedTotalDto,
    pub net_expenses: ValuedTotalDto,
    pub cumulative_series: Vec<ProjectDayPointDto>,
    pub category_breakdown: Vec<DashboardCategoryItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct UpcomingCommitmentMonthDto {
    pub month: String,
    pub installment: ValuedTotalDto,
    pub recurring: ValuedTotalDto,
    pub other: ValuedTotalDto,
    pub total: ValuedTotalDto,
    pub tx_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ActivityAnalyticsDto {
    pub as_of_date: IsoDate,
    pub display_currency: String,
    pub year: i32,
    pub available_years: Vec<i32>,
    pub dimension: ActivityDimensionDto,
    pub daily_calendar: Vec<DailyActivityCellDto>,
    pub dimension_items: Vec<DimensionBreakdownItemDto>,
    pub project_detail: Option<ProjectDetailSeriesDto>,
    pub upcoming_commitments: Vec<UpcomingCommitmentMonthDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct FxHistoryPointDto {
    pub date: IsoDate,
    pub rate: WireDecimal,
    pub is_stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct FxHistoryDto {
    pub base_currency: String,
    pub display_currency: String,
    pub as_of_date: IsoDate,
    pub points: Vec<FxHistoryPointDto>,
    pub latest_rate: Option<WireDecimal>,
    pub latest_date: Option<IsoDate>,
    pub min_rate: Option<WireDecimal>,
    pub max_rate: Option<WireDecimal>,
    pub change_pct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteAccountItemDto {
    pub name: String,
    pub root_type: AccountRootTypeDto,
    pub allowed_currencies: Vec<String>,
    pub autofill_currency: Option<String>,
    #[serde(default)]
    pub on_budget: bool,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutocompletePayeeItemDto {
    pub name: String,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteTagItemDto {
    pub name: String,
    pub color: Option<String>,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteProjectItemDto {
    pub name: String,
    pub status: ProjectStatusDto,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteCatalogDto {
    pub accounts: Vec<AutocompleteAccountItemDto>,
    pub payees: Vec<AutocompletePayeeItemDto>,
    pub tags: Vec<AutocompleteTagItemDto>,
    pub projects: Vec<AutocompleteProjectItemDto>,
    pub currencies: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummaryDto {
    pub has_budget_resolutions: bool,
    pub has_auto_allocate_rules: bool,
    pub workspace_path: String,
    pub display_currency: String,
    pub snapshot_version: u64,
    pub tx_count: u32,
    pub balance_assertion_count: u32,
    pub can_undo: bool,
    pub can_redo: bool,
    pub undo_label: Option<String>,
    pub redo_label: Option<String>,
    #[serde(default)]
    pub owner_mode: bool,
    #[serde(default)]
    pub owner_emojis: BTreeMap<String, String>,
    pub health: WorkspaceStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MutationResultDto {
    pub snapshot_version: u64,
    pub entity_id: Option<EntityIdDto>,
    pub summary: WorkspaceSummaryDto,
}

/// Indices refer to business postings, excluding generated trading legs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefundRequest {
    pub source_id: EntityIdDto,
    pub source_posting_index: u32,
    pub refund_posting_index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CreateTransactionsBatchInputDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refund: Option<RefundRequest>,
    #[serde(default)]
    pub source_tx_update: Option<RawTransaction>,
    pub transactions: Vec<RawTransaction>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BatchMutationResultDto {
    pub snapshot_version: u64,
    pub entity_ids: Vec<EntityIdDto>,
    pub updated_source_id: Option<EntityIdDto>,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct UndoRedoResultDto {
    pub applied: bool,
    pub conflict_reason: Option<String>,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SyncedFxRateDto {
    pub currency: String,
    pub rate: Option<WireDecimal>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SyncFxRatesResultDto {
    pub date: IsoDate,
    pub display_currency: String,
    pub price_file: String,
    pub provider: Option<String>,
    pub synced_count: u32,
    pub missing_currencies: Vec<String>,
    pub rates: Vec<SyncedFxRateDto>,
    pub snapshot_version: u64,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPublishedEvent {
    pub snapshot_version: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum GitBackupPhaseDto {
    Disabled,
    GitMissing,
    NotInitialized,
    NeedsIdentity,
    LocalOnly,
    NeedsUpstream,
    Idle,
    Syncing,
    DivergedMergeable,
    DivergedConflict,
    AuthRequired,
    SyncError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum GitConflictKindDto {
    GitConflict,
    LedgerValidation,
    InProgressMerge,
    UnsupportedGit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum GitResolutionActionDto {
    Merge,
    KeepLocal,
    UseRemote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct GitBackupSettingsDto {
    pub enabled: bool,
    pub auto_commit_debounce_seconds: u32,
    pub auto_sync_interval_minutes: u32,
}

impl Default for GitBackupSettingsDto {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_commit_debounce_seconds: 30,
            auto_sync_interval_minutes: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct GitDivergenceInfoDto {
    pub local_ahead: u32,
    pub remote_behind: u32,
    pub local_commits: Vec<String>,
    pub remote_commits: Vec<String>,
    pub can_auto_merge: bool,
    pub conflict_kind: Option<GitConflictKindDto>,
    pub conflicted_files: Vec<String>,
    pub validation_errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct GitBackupStatusDto {
    pub status_version: u64,
    pub phase: GitBackupPhaseDto,
    pub mutations_locked: bool,
    pub settings: GitBackupSettingsDto,
    pub git_available: bool,
    pub git_version: Option<String>,
    pub repo_initialized: bool,
    pub nested_in_parent_repo: bool,
    pub parent_repo_root: Option<String>,
    pub branch: Option<String>,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub upstream_ref: Option<String>,
    pub identity_configured: bool,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub has_uncommitted_changes: bool,
    pub ahead: u32,
    pub behind: u32,
    pub last_commit_at: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub last_backup_branch: Option<String>,
    pub divergence: Option<GitDivergenceInfoDto>,
}

// ---------------------------------------------------------------------------
// Multi-Currency Zero-Based Budgets & Project Lifecycle DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountOnBudgetUpdateDto {
    pub name: String,
    pub on_budget: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsertProjectWithCapsInputDto {
    pub project: RawProject,
    #[serde(default)]
    pub caps: Vec<RawProjectBudgetCap>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloseProjectInputDto {
    pub name: String,
    pub status: ProjectStatusDto,
    #[serde(default)]
    pub end_date: Option<IsoDate>,
    pub close_date: IsoDate,
    #[serde(default)]
    pub sweep_remaining_balances: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewCloseProjectInputDto {
    pub name: String,
    pub close_date: IsoDate,
    #[serde(default)]
    pub end_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct UnbudgetedOutflowItemDto {
    pub project: Option<String>,
    pub account: String,
    pub amount: WireDecimal,
    pub tx_count: u32,
    pub tx_ids: Vec<EntityIdDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CurrencyBudgetPoolDto {
    pub currency: String,
    pub cash_pool: WireDecimal,
    pub reserved_total: WireDecimal,
    pub ready_to_assign: WireDecimal,
    pub is_complete: bool,
    pub unbudgeted_outflow_total: WireDecimal,
    pub unbudgeted_items: Vec<UnbudgetedOutflowItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetEnvelopeEvaluationDto {
    pub auto_allocate_rules: Vec<ledger_core::AutoAllocateRule>,
    pub auto_allocations: Vec<ledger_core::AutoAllocation>,
    pub auto_allocation_shortfall: WireDecimal,
    pub reserved: WireDecimal,
    pub true_balances: Vec<ledger_core::budget::TrueBalance>,
    pub confirmed_spent: WireDecimal,
    pub show_assigned: WireDecimal,
    pub is_complete: bool,
    pub pending_counts: BTreeMap<String, u32>,
    pub sweepable: WireDecimal,
    pub id: EntityIdDto,
    pub name: String,
    pub project: Option<String>,
    pub currency: String,
    pub categories: Vec<String>,
    pub match_all_outflows: bool,
    pub cadence: BudgetCadence,
    pub target: WireDecimal,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<IsoDate>,
    pub period_start: Option<IsoDate>,
    pub period_end: Option<IsoDate>,
    pub carryover_in: WireDecimal,
    pub period_assigned: WireDecimal,
    pub period_activity: Option<WireDecimal>,
    pub period_activity_tx_ids: Vec<EntityIdDto>,
    pub cumulative_assigned: WireDecimal,
    pub cumulative_activity: Option<WireDecimal>,
    pub scheduled_in_period: WireDecimal,
    pub available: Option<WireDecimal>,
    pub underfunded: WireDecimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ProjectBudgetCurrencySummaryDto {
    pub reserved_total: WireDecimal,
    pub is_complete: bool,
    pub currency: String,
    pub cap_target: Option<WireDecimal>,
    pub envelopes_target_total: WireDecimal,
    pub assigned_total: WireDecimal,
    pub activity_total: Option<WireDecimal>,
    pub scheduled_total: WireDecimal,
    pub available_total: Option<WireDecimal>,
    pub unbudgeted_outflow_total: WireDecimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ProjectBudgetSummaryDto {
    pub name: String,
    pub status: ProjectStatusDto,
    pub start_date: Option<IsoDate>,
    pub end_date: Option<IsoDate>,
    pub description: Option<String>,
    pub currencies: Vec<ProjectBudgetCurrencySummaryDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetOverviewDto {
    pub pending_counts: BTreeMap<String, u32>,
    pub snapshot_version: u64,
    pub as_of_date: IsoDate,
    pub budget_start_date: Option<IsoDate>,
    pub display_currency: String,
    pub on_budget_accounts: Vec<String>,
    pub pools: Vec<CurrencyBudgetPoolDto>,
    pub projects: Vec<ProjectBudgetSummaryDto>,
    pub project_caps: Vec<RawProjectBudgetCap>,
    pub envelopes: Vec<BudgetEnvelopeEvaluationDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetCashFlowRequest {
    pub as_of_date: IsoDate,
    pub expected_version: u64,
    pub horizon: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetCashPointDto {
    pub date: IsoDate,
    pub values: [String; 3],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetCashSeriesDto {
    pub currency: String,
    pub opening: String,
    pub points: Vec<BudgetCashPointDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetCashFlowResponse {
    pub snapshot_version: u64,
    pub as_of_date: IsoDate,
    pub series: Vec<BudgetCashSeriesDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetCashActivityRequest {
    pub as_of_date: IsoDate,
    pub expected_version: u64,
    pub horizon: u32,
    pub currency: String,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetCashMovementDto {
    pub date: IsoDate,
    pub transaction_id: Option<EntityIdDto>,
    pub name: String,
    pub amount: String,
    pub series: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetCashActivityResponse {
    pub snapshot_version: u64,
    pub as_of_date: IsoDate,
    pub total: u32,
    pub rows: Vec<BudgetCashMovementDto>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetAllocationFilterDto {
    #[serde(default)]
    pub envelope_id: Option<EntityIdDto>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub general_only: bool,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub date_from: Option<IsoDate>,
    #[serde(default)]
    pub date_to: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetAllocationDto {
    pub id: EntityIdDto,
    pub date: IsoDate,
    pub currency: String,
    pub from_envelope: Option<EntityIdDto>,
    pub from_envelope_name: Option<String>,
    pub to_envelope: Option<EntityIdDto>,
    pub to_envelope_name: Option<String>,
    pub amount: WireDecimal,
    pub memo: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_ipc_input_dtos_accept_valid_frontend_payloads_and_deny_unknown_fields() {
        // 1. CloseProjectInputDto
        let valid_close = r#"{"name":"Trip","status":"completed","endDate":"2026-05-20","closeDate":"2026-05-20","sweepRemainingBalances":true}"#;
        let parsed_close: CloseProjectInputDto = serde_json::from_str(valid_close).unwrap();
        assert!(parsed_close.sweep_remaining_balances);

        let typo_close = r#"{"name":"Trip","status":"completed","closeDate":"2026-05-20","sweepRemainingBalance":true}"#;
        assert!(serde_json::from_str::<CloseProjectInputDto>(typo_close).is_err());

        // 2. BudgetAllocationFilterDto
        let valid_filter =
            r#"{"envelopeId":7,"project":"Trip","generalOnly":false,"currency":"CNY","dateFrom":"2026-01-01","dateTo":"2026-12-31"}"#;
        let parsed_filter: BudgetAllocationFilterDto = serde_json::from_str(valid_filter).unwrap();
        assert_eq!(parsed_filter.envelope_id, Some(7));

        let typo_filter = r#"{"envelopeID":7}"#;
        assert!(serde_json::from_str::<BudgetAllocationFilterDto>(typo_filter).is_err());

        // 3. AccountOnBudgetUpdateDto
        let valid_acc = r#"{"name":"Assets:Checking","onBudget":true}"#;
        let parsed_acc: AccountOnBudgetUpdateDto = serde_json::from_str(valid_acc).unwrap();
        assert!(parsed_acc.on_budget);

        let typo_acc = r#"{"name":"Assets:Checking","on_budget":true}"#;
        assert!(serde_json::from_str::<AccountOnBudgetUpdateDto>(typo_acc).is_err());

        // 4. BudgetCadence
        let valid_cadence = r#"{"kind":"months","count":1,"anchor":"2026-01-01"}"#;
        assert!(serde_json::from_str::<BudgetCadence>(valid_cadence).is_ok());

        let typo_cadence =
            r#"{"kind":"months","count":1,"anchor":"2026-01-01","anchorDate":"2026-01-01"}"#;
        assert!(serde_json::from_str::<BudgetCadence>(typo_cadence).is_err());

        // 5. UpsertProjectWithCapsInputDto
        let valid_proj_caps = r#"{"project":{"name":"Trip","status":"active","startDate":"2026-05-01","endDate":null,"description":null},"caps":[{"project":"Trip","currency":"CNY","target":"10000.00"}]}"#;
        let parsed_proj_caps: UpsertProjectWithCapsInputDto =
            serde_json::from_str(valid_proj_caps).unwrap();
        assert_eq!(parsed_proj_caps.caps.len(), 1);

        let typo_proj_caps = r#"{"project":{"name":"Trip","status":"active"},"budgetCaps":[]}"#;
        assert!(serde_json::from_str::<UpsertProjectWithCapsInputDto>(typo_proj_caps).is_err());
    }
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolutionFilter {
    pub pending: Option<bool>,
    pub history_envelope_ids: Option<Vec<EntityIdDto>>,
    pub refund_for: Option<EntityIdDto>,
    pub as_of_date: IsoDate,
    pub envelope_id: Option<EntityIdDto>,
    pub transaction_id: Option<EntityIdDto>,
    pub status: Option<String>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
}
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ResolutionPage {
    pub memos: BTreeMap<EntityIdDto, String>,
    pub matched_total: usize,
    pub pending_count: usize,
    pub snapshot_version: u64,
    pub as_of_date: IsoDate,
    pub total: usize,
    pub items: Vec<ledger_core::budget::ResolutionItem>,
}
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetPreview {
    pub snapshot_version: u64,
    pub as_of_date: IsoDate,
    pub before: BudgetOverviewDto,
    pub after: BudgetOverviewDto,
    pub affected: Vec<EntityIdDto>,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetImpact {
    pub expected_version: u64,
    pub as_of_date: IsoDate,
    pub kind: String,
    pub payload: ImpactPayload,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImpactPayload {
    pub delete_id: Option<EntityIdDto>,
    pub allocation: Option<RawBudgetAllocation>,
    pub envelope: Option<RawBudgetEnvelope>,
    pub transaction: Option<RawTransaction>,
    pub start_date: Option<IsoDate>,
    pub updates: Option<Vec<AccountOnBudgetUpdateDto>>,
}

/// The version is captured by the same read that supplied the payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct VersionedRead<T> {
    pub snapshot_version: u64,
    pub data: T,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DashboardReadRequest {
    pub as_of_date: Option<IsoDate>,
    pub month: Option<String>,
    pub filter: Option<RegisterFilter>,
    pub range_months: Option<u32>,
    #[serde(default)]
    pub include_account_tree: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DashboardReadResponse {
    pub snapshot_version: u64,
    pub overview: OverviewDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_tree: Option<Vec<AccountTreeNodeDto>>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogReadRequest {
    pub as_of_date: Option<IsoDate>,
    #[serde(default)]
    pub filter: RegisterFilter,
    #[serde(default)]
    pub include_filter_options: bool,
    #[serde(default)]
    pub include_autocomplete_catalog: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CatalogReadResponse {
    pub snapshot_version: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_options: Option<RegisterFilterOptionsDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autocomplete_catalog: Option<AutocompleteCatalogDto>,
}

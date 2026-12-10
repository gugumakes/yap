//! Typed IPC Data Transfer Objects shared between `src-tauri` and the Svelte 5 frontend (`src/api/types.ts`).
//!
//! Contract invariants (§3.1 & §4.1):
//! - Monetary amounts cross IPC strictly as exact decimal strings (`WireDecimal`), never JS floats.
//! - Persistent entity IDs and snapshot versions are strictly `<= JS_MAX_SAFE_INTEGER` (`2^53 - 1`).
//! - JSON wire format uses `camelCase` field names and lowercase enum tags.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use specta::Type;

pub use ledger_core::decimal::WireDecimal;
pub use ledger_core::display::{
    AccountTreeViewNode as AccountTreeNodeDto, CurrencyAmount as CurrencyAmountDto,
};
pub use ledger_core::id::MAX_SAFE_JS_INT as JS_MAX_SAFE_INTEGER;
pub use ledger_core::index::{RegisterFilter, TagFilterScope};
pub use ledger_core::ledger::{
    AutoBalanceOutcome as AutoBalanceOutcomeDto,
    AutoBalancePostingInput as AutoBalancePostingInputDto,
    AutoBalanceRequest as AutoBalanceRequestDto, BalanceAssertionResult, Diagnostic,
    DiagnosticCode, DiagnosticSeverity as DiagnosticSeverityDto,
};
pub use ledger_core::model::{
    AccountType as AccountRootTypeDto, ProjectStatus as ProjectStatusDto, RawBalanceAssertion,
    RawPosting, RawTransaction, TransactionKind as TxKindDto, TransactionStatus as TxStatusDto,
};
pub use ledger_workspace::WorkspaceStatus;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum ValuationStatusDto {
    Complete,
    Stale,
    Partial,
    Unvalued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum SortDirectionDto {
    Desc,
    Asc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum RegisterRowKindDto {
    Transaction,
    Balance,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterFilterOptionsDto {
    pub projects: Vec<String>,
    pub accounts: Vec<String>,
    pub tags: Vec<String>,
    pub payees: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterPageRequestDto {
    pub filter: RegisterFilter,
    pub offset: u32,
    pub limit: u32,
    pub sort_direction: SortDirectionDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRowDto {
    pub kind: RegisterRowKindDto,
    pub transaction: Option<RawTransaction>,
    pub balance_assertion: Option<BalanceAssertionResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_balance: Option<Vec<CurrencyAmountDto>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterPageResponseDto {
    pub snapshot_version: u64,
    pub total_count: u32,
    pub offset: u32,
    pub rows: Vec<RegisterRowDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_balance: Option<Vec<CurrencyAmountDto>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterArchiveIndexRequestDto {
    pub filter: RegisterFilter,
    pub sort_direction: SortDirectionDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RegisterArchiveIndexDto {
    pub snapshot_version: u64,
    pub total_count: u32,
    pub years: Vec<i32>,
    pub months: Vec<RegisterMonthBucketDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FxQuoteDisplayDto {
    pub currency: String,
    pub rate: Option<WireDecimal>,
    pub quote_date: Option<IsoDate>,
    pub is_stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DashboardMonthPointDto {
    pub month: String,
    pub income: ValuedTotalDto,
    pub expenses: ValuedTotalDto,
    pub net_savings: ValuedTotalDto,
    pub net_worth: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DashboardCategoryItemDto {
    pub account: String,
    pub label: String,
    pub total: ValuedTotalDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OverviewDto {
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteAccountItemDto {
    pub name: String,
    pub root_type: AccountRootTypeDto,
    pub allowed_currencies: Vec<String>,
    pub autofill_currency: Option<String>,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutocompletePayeeItemDto {
    pub name: String,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteTagItemDto {
    pub name: String,
    pub color: Option<String>,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteProjectItemDto {
    pub name: String,
    pub status: ProjectStatusDto,
    pub usage_count: u32,
    pub last_used_date: Option<IsoDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteCatalogDto {
    pub accounts: Vec<AutocompleteAccountItemDto>,
    pub payees: Vec<AutocompletePayeeItemDto>,
    pub tags: Vec<AutocompleteTagItemDto>,
    pub projects: Vec<AutocompleteProjectItemDto>,
    pub currencies: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummaryDto {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MutationResultDto {
    pub snapshot_version: u64,
    pub entity_id: Option<EntityIdDto>,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateTransactionsBatchInputDto {
    #[serde(default)]
    pub source_tx_update: Option<RawTransaction>,
    pub transactions: Vec<RawTransaction>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BatchMutationResultDto {
    pub snapshot_version: u64,
    pub entity_ids: Vec<EntityIdDto>,
    pub updated_source_id: Option<EntityIdDto>,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UndoRedoResultDto {
    pub applied: bool,
    pub conflict_reason: Option<String>,
    pub summary: WorkspaceSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncedFxRateDto {
    pub currency: String,
    pub rate: Option<WireDecimal>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPublishedEvent {
    pub snapshot_version: u64,
}

impl tauri_specta::Event for SnapshotPublishedEvent {
    const NAME: &'static str = "ledger:snapshot-published";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(transparent)]
pub struct ValidityChangedEvent(pub WorkspaceStatus);

impl tauri_specta::Event for ValidityChangedEvent {
    const NAME: &'static str = "ledger:validity-changed";
}

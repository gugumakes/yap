use std::collections::{BTreeMap, BTreeSet};

use chrono::{Datelike, NaiveDate};
use ledger_core::index::month_end_date;
use serde::{Deserialize, Serialize};

pub use ledger_core::budget::{
    BudgetCadence, RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap,
};
pub use ledger_core::id::{EntityId, MAX_SAFE_JS_INT};
pub use ledger_core::model::{
    AccountType, LedgerData, ProjectStatus, RawAccount, RawBalanceAssertion, RawFxRate, RawPosting,
    RawProject, RawTagMeta, RawTransaction, TransactionKind, TransactionStatus,
};

pub const CURRENT_SCHEMA_VERSION: u32 = 1;

/// Root `workspace.toml` configuration.
/// Monthly journals (`journals/YYYY-MM.toml`) and annual prices (`prices/YYYY.toml`)
/// are discovered automatically by canonical filename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceConfig {
    pub schema_version: u32,
    pub display_currency: String,
    #[serde(default = "default_display_precision")]
    pub display_precision: u8,
    #[serde(default)]
    pub fx_stale_days: Option<u32>,
    #[serde(default)]
    pub owner_mode: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub owner_emojis: BTreeMap<String, String>,
}

fn default_display_precision() -> u8 {
    2
}

impl WorkspaceConfig {
    pub fn new(display_currency: impl Into<String>) -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            display_currency: display_currency.into(),
            display_precision: 2,
            fx_stale_days: Some(7),
            owner_mode: false,
            owner_emojis: BTreeMap::new(),
        }
    }
}

/// Decoded `accounts.toml` file envelope (items use `ledger_core::model::RawAccount` directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountsFile {
    pub schema_version: u32,
    pub accounts: Vec<RawAccount>,
}

impl Default for AccountsFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            accounts: Vec::new(),
        }
    }
}

/// Decoded `metadata/projects.toml` file envelope (items use `ledger_core::model::RawProject` directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectsFile {
    pub schema_version: u32,
    pub projects: Vec<RawProject>,
}

impl Default for ProjectsFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            projects: Vec::new(),
        }
    }
}

/// Decoded `metadata/tags.toml` file envelope (items use `ledger_core::model::RawTagMeta` directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagsFile {
    pub schema_version: u32,
    pub tags: Vec<RawTagMeta>,
}

impl Default for TagsFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            tags: Vec::new(),
        }
    }
}

/// Decoded `journals/YYYY-MM.toml` file envelope (items use `RawTransaction` / `RawBalanceAssertion`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalFile {
    pub schema_version: u32,
    pub transactions: Vec<RawTransaction>,
    pub balances: Vec<RawBalanceAssertion>,
}

impl Default for JournalFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            transactions: Vec::new(),
            balances: Vec::new(),
        }
    }
}

/// Decoded `prices/YYYY.toml` file envelope (items use `ledger_core::model::RawFxRate` directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PricesFile {
    pub schema_version: u32,
    pub prices: Vec<RawFxRate>,
}

impl Default for PricesFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            prices: Vec::new(),
        }
    }
}

/// Decoded `budgets/envelopes.toml` file envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetEnvelopesFile {
    pub schema_version: u32,
    pub start_date: Option<NaiveDate>,
    pub project_caps: Vec<RawProjectBudgetCap>,
    pub envelopes: Vec<RawBudgetEnvelope>,
}

impl Default for BudgetEnvelopesFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            start_date: None,
            project_caps: Vec::new(),
            envelopes: Vec::new(),
        }
    }
}

/// Decoded `budgets/allocations/YYYY.toml` file envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetAllocationsFile {
    pub schema_version: u32,
    pub allocations: Vec<RawBudgetAllocation>,
}

impl Default for BudgetAllocationsFile {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            allocations: Vec::new(),
        }
    }
}

/// Complete decoded workspace dataset plus SHA-256 hashes of all managed files read from disk.
#[derive(Debug, Clone)]
pub struct RawWorkspaceData {
    pub config: WorkspaceConfig,
    pub data: LedgerData,
    /// SHA-256 hash of every managed file that exists on disk.
    pub file_hashes: BTreeMap<String, String>,
    /// Journal shards requiring canonicalization, including migrated project references.
    pub dirty_journals: BTreeSet<String>,
    /// Rewrite projects.toml to remove legacy identifiers after migrating journal references.
    pub rewrite_projects: bool,
    /// Price shards requiring relocation because an FX quote was stored outside its canonical `YYYY.toml`.
    pub dirty_prices: BTreeSet<String>,
    /// Budget allocation shards requiring relocation because an allocation was stored outside its canonical `YYYY.toml`.
    pub dirty_budget_settlements: BTreeSet<String>,
    pub dirty_budget_allocations: BTreeSet<String>,
    /// Actual source file path for misplaced entities
    pub misplaced_entity_files: BTreeMap<EntityId, String>,
    /// Actual source file path for misplaced FX quotes
    pub misplaced_price_files: BTreeMap<NaiveDate, String>,
    /// Actual source file path for misplaced budget allocations
    pub misplaced_allocation_files: BTreeMap<EntityId, String>,
}

/// Helper to compute the canonical monthly journal relative path for a business date.
pub fn journal_rel_path_for_date(date: NaiveDate) -> String {
    format!("journals/{:04}-{:02}.toml", date.year(), date.month())
}

/// Parse a canonical `journals/YYYY-MM.toml` relative path into its inclusive `(first_day, last_day)` range.
/// Returns `None` for any non-canonical filename (which is ignored by journal loading).
pub fn parse_canonical_journal_month(rel_path: &str) -> Option<(NaiveDate, NaiveDate)> {
    let stem = rel_path.strip_prefix("journals/")?.strip_suffix(".toml")?;
    let (y_str, m_str) = stem.split_once('-')?;
    if y_str.len() != 4
        || m_str.len() != 2
        || !y_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let year: i32 = y_str.parse().ok()?;
    let month: u32 = m_str.parse().ok()?;
    let from = NaiveDate::from_ymd_opt(year, month, 1)?;
    let to = month_end_date(year, month as u8);
    Some((from, to))
}

/// Helper to compute the canonical annual prices relative path for a price date.
pub fn prices_rel_path_for_date(date: NaiveDate) -> String {
    format!("prices/{:04}.toml", date.year())
}

/// Parse a canonical `prices/YYYY.toml` relative path into its year.
/// Returns `None` for any non-canonical filename (which is ignored by price loading).
pub fn parse_canonical_prices_year(rel_path: &str) -> Option<i32> {
    let stem = rel_path.strip_prefix("prices/")?.strip_suffix(".toml")?;
    if stem.len() != 4 || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    stem.parse().ok()
}

/// Helper to compute the canonical annual budget allocations relative path for an allocation date.
pub fn budget_allocations_rel_path_for_date(date: NaiveDate) -> String {
    format!("budgets/allocations/{:04}.toml", date.year())
}

/// Parse a canonical `budgets/allocations/YYYY.toml` relative path into its year.
/// Returns `None` for any non-canonical filename (which is ignored by allocation loading).
pub fn parse_canonical_budget_allocations_year(rel_path: &str) -> Option<i32> {
    let stem = rel_path
        .strip_prefix("budgets/allocations/")?
        .strip_suffix(".toml")?;
    if stem.len() != 4 || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    stem.parse().ok()
}

pub fn budget_settlements_rel_path_for_date(date: NaiveDate) -> String {
    format!("budgets/settlements/{:04}.toml", date.year())
}
pub fn parse_canonical_budget_settlements_year(path: &str) -> Option<i32> {
    let year = path
        .strip_prefix("budgets/settlements/")?
        .strip_suffix(".toml")?;
    (year.len() == 4 && year.bytes().all(|b| b.is_ascii_digit()))
        .then(|| year.parse().ok())
        .flatten()
        .filter(|y| *y > 0)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BudgetSettlementsFile {
    pub schema_version: u32,
    #[serde(default)]
    pub resolution: Vec<SettlementRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementRecord {
    pub id: EntityId,
    pub date: toml::value::Date,
    pub transaction_id: EntityId,
    pub source_hash: String,
    pub part: Vec<SettlementPart>,
}
use ledger_core::{
    budget::{PartKind, ResolutionPart, ValueSource},
    ExactDecimal,
};
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementPart {
    pub id: Option<EntityId>,
    #[serde(default)]
    pub kind: PartKind,
    pub envelope_id: Option<EntityId>,
    pub payment_index: Option<usize>,
    pub expense_index: Option<usize>,
    pub paid_currency: Option<String>,
    pub paid_amount: Option<ExactDecimal>,
    pub expense_currency: Option<String>,
    pub expense_amount: Option<ExactDecimal>,
    pub target_currency: Option<String>,
    pub target_amount: Option<ExactDecimal>,
    #[serde(default)]
    pub value_source: ValueSource,
    #[serde(default)]
    pub settled: bool,
    pub original_transaction_id: Option<EntityId>,
    pub original_part_id: Option<EntityId>,
    pub reversed_paid_amount: Option<ExactDecimal>,
}
impl From<SettlementPart> for ResolutionPart {
    fn from(p: SettlementPart) -> Self {
        Self {
            id: p.id,
            kind: p.kind,
            envelope_id: p.envelope_id,
            payment_index: p.payment_index,
            expense_index: p.expense_index,
            paid_currency: p.paid_currency,
            paid_amount: p.paid_amount,
            expense_currency: p.expense_currency,
            expense_amount: p.expense_amount,
            target_currency: p.target_currency,
            target_amount: p.target_amount,
            value_source: p.value_source,
            settled: p.settled,
            original_transaction_id: p.original_transaction_id,
            original_part_id: p.original_part_id,
            reversed_paid_amount: p.reversed_paid_amount,
        }
    }
}
impl From<ResolutionPart> for SettlementPart {
    fn from(p: ResolutionPart) -> Self {
        Self {
            id: p.id,
            kind: p.kind,
            envelope_id: p.envelope_id,
            payment_index: p.payment_index,
            expense_index: p.expense_index,
            paid_currency: p.paid_currency,
            paid_amount: p.paid_amount,
            expense_currency: p.expense_currency,
            expense_amount: p.expense_amount,
            target_currency: p.target_currency,
            target_amount: p.target_amount,
            value_source: p.value_source,
            settled: p.settled,
            original_transaction_id: p.original_transaction_id,
            original_part_id: p.original_part_id,
            reversed_paid_amount: p.reversed_paid_amount,
        }
    }
}

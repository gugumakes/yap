//! Double-entry validation, canonical deterministic ordering, `Exchange` trading auto-balancing,
//! End-of-Day `BalanceAssertion` evaluation, and atomic incremental recompute engine.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use chrono::NaiveDate;
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};

use crate::budget::{
    validate_budget_state, validate_project_total_envelopes, RawBudgetAllocation,
    RawBudgetEnvelope, RawProjectBudgetCap,
};
use crate::decimal::{DecimalError, ExactDecimal, PostingAmount, WireDecimal, MAX_SCALE};
use crate::display::{
    balance_to_currency_amounts, balance_to_display_currency_amounts, AccountTreeViewNode,
    CurrencyAmount,
};
use crate::id::{AccountId, CurrencyId, EntityId, PayeeId, PostingIdx, ProjectId, TagId, TxIdx};
use crate::index::{
    build_checkpoints_from, fuzzy_search as run_fuzzy_search, AccountTree, BalanceMap, FuzzyMatch,
    FuzzyMatcher, InvertedIndexes, MonthCheckpoint, RegisterFilter, TagFilterScope, YearMonth,
};
use crate::model::{
    is_reserved_trading_account_name, is_valid_currency_code, trading_account_currency,
    trading_account_name, Account, AccountBalance, AccountType, BalanceAssertion, FxRate,
    LedgerData, Posting, PostingLoc, Project, RawAccount, RawBalanceAssertion, RawFxRate,
    RawPosting, RawProject, RawTagMeta, RawTransaction, SymbolTable, TagMeta, Transaction,
    TransactionKind, TransactionStatus, MAX_POSTINGS_PER_TX,
};

mod batch;
pub use batch::TransactionBatchSlots;
use batch::{BatchTransactionPlan, TransactionOverlay};

pub type AccountBalances = BTreeMap<AccountId, AccountBalance>;

#[derive(Debug, Default)]
pub struct FilteredPostingSummary {
    pub balances: AccountBalances,
    /// Same order as the requested chart months. A month overflow is local to that chart point.
    pub monthly: Vec<Result<AccountBalances, DecimalError>>,
    pub matched: u32,
    pub pending: u32,
}

/// Canonical event kind precedence within the same business date (§4.2).
///
/// `AccountOpen (0) < Transaction (1) < BalanceAssertion (2) < AccountClose (3)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum KindOrder {
    AccountOpen = 0,
    Transaction = 1,
    BalanceAssertion = 2,
    AccountClose = 3,
}

/// 100% deterministic global ordering key independent of file names or line numbers (§4.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SortKey {
    pub date: NaiveDate,
    pub kind_order: KindOrder,
    pub id: EntityId,
}

impl SortKey {
    #[inline]
    pub const fn new(date: NaiveDate, kind_order: KindOrder, id: EntityId) -> Self {
        Self {
            date,
            kind_order,
            id,
        }
    }
}

/// Severity level for ledger diagnostics.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
    Error,
    Warning,
}

impl DiagnosticSeverity {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            DiagnosticSeverity::Error => "error",
            DiagnosticSeverity::Warning => "warning",
        }
    }
}

impl fmt::Display for DiagnosticSeverity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Structured machine-readable diagnostic code.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCode {
    InvalidAccountName,
    AccountRootMismatch,
    DuplicateAccount,
    InvalidAccountDates,
    InvalidOnBudgetAccount,
    DuplicateProject,
    InvalidProjectDates,
    UnknownProject,
    DuplicateId,
    UnknownAccount,
    AccountNotOpen,
    AccountClosed,
    CurrencyNotAllowed,
    EmptyCurrency,
    InvalidCurrencyCode,
    TooFewPostings,
    TooManyPostings,
    UnbalancedTransaction,
    ReservedTradingAccount,
    InvalidAutoTradingPosting,
    InvalidExchangeNetSigns,
    ArithmeticOverflow,
    BalanceAssertionMismatch,
    InvalidFxRate,
    ConflictingFxRate,
    InvalidBudgetEnvelope,
    InvalidBudgetProjectCap,
    InvalidBudgetAllocation,
    EntityNotFound,
    LoadError,
    WorkspaceInFlux,
    SyncConflict,
}

impl DiagnosticCode {
    #[inline]
    pub const fn as_str(&self) -> &'static str {
        match self {
            DiagnosticCode::InvalidAccountName => "invalid_account_name",
            DiagnosticCode::AccountRootMismatch => "account_root_mismatch",
            DiagnosticCode::DuplicateAccount => "duplicate_account",
            DiagnosticCode::InvalidAccountDates => "invalid_account_dates",
            DiagnosticCode::InvalidOnBudgetAccount => "invalid_on_budget_account",
            DiagnosticCode::DuplicateProject => "duplicate_project",
            DiagnosticCode::InvalidProjectDates => "invalid_project_dates",
            DiagnosticCode::UnknownProject => "unknown_project",
            DiagnosticCode::DuplicateId => "duplicate_id",
            DiagnosticCode::UnknownAccount => "unknown_account",
            DiagnosticCode::AccountNotOpen => "account_not_open",
            DiagnosticCode::AccountClosed => "account_closed",
            DiagnosticCode::CurrencyNotAllowed => "currency_not_allowed",
            DiagnosticCode::EmptyCurrency => "empty_currency",
            DiagnosticCode::InvalidCurrencyCode => "invalid_currency_code",
            DiagnosticCode::TooFewPostings => "too_few_postings",
            DiagnosticCode::TooManyPostings => "too_many_postings",
            DiagnosticCode::UnbalancedTransaction => "unbalanced_transaction",
            DiagnosticCode::ReservedTradingAccount => "reserved_trading_account",
            DiagnosticCode::InvalidAutoTradingPosting => "invalid_auto_trading_posting",
            DiagnosticCode::InvalidExchangeNetSigns => "invalid_exchange_net_signs",
            DiagnosticCode::ArithmeticOverflow => "arithmetic_overflow",
            DiagnosticCode::BalanceAssertionMismatch => "balance_assertion_mismatch",
            DiagnosticCode::InvalidFxRate => "invalid_fx_rate",
            DiagnosticCode::ConflictingFxRate => "conflicting_fx_rate",
            DiagnosticCode::InvalidBudgetEnvelope => "invalid_budget_envelope",
            DiagnosticCode::InvalidBudgetProjectCap => "invalid_budget_project_cap",
            DiagnosticCode::InvalidBudgetAllocation => "invalid_budget_allocation",
            DiagnosticCode::EntityNotFound => "entity_not_found",
            DiagnosticCode::LoadError => "load_error",
            DiagnosticCode::WorkspaceInFlux => "workspace_in_flux",
            DiagnosticCode::SyncConflict => "sync_conflict",
        }
    }
}

impl fmt::Display for DiagnosticCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Structured validation / assertion / workspace diagnostic surfaced to CLI and UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: DiagnosticCode,
    pub severity: DiagnosticSeverity,
    #[serde(default)]
    pub file: Option<String>,
    pub message: String,
    #[serde(default)]
    pub entity_id: Option<EntityId>,
    #[serde(skip)]
    pub account: Option<String>,
    #[serde(skip)]
    pub date: Option<NaiveDate>,
}

impl Diagnostic {
    pub fn error(code: DiagnosticCode, message: impl Into<String>) -> Self {
        Self {
            code,
            severity: DiagnosticSeverity::Error,
            file: None,
            message: message.into(),
            entity_id: None,
            account: None,
            date: None,
        }
    }

    pub fn warning(code: DiagnosticCode, message: impl Into<String>) -> Self {
        Self {
            code,
            severity: DiagnosticSeverity::Warning,
            file: None,
            message: message.into(),
            entity_id: None,
            account: None,
            date: None,
        }
    }

    pub fn with_file(mut self, file: impl Into<String>) -> Self {
        self.file = Some(file.into());
        self
    }

    pub fn with_file_opt(mut self, file: Option<String>) -> Self {
        self.file = file;
        self
    }

    pub fn with_entity(mut self, id: EntityId) -> Self {
        self.entity_id = Some(id);
        self
    }

    pub fn with_account(mut self, account: impl Into<String>) -> Self {
        self.account = Some(account.into());
        self
    }

    pub fn with_date(mut self, date: NaiveDate) -> Self {
        self.date = Some(date);
        self
    }
}

/// Native account-subtree balances in register order. Only requested transactions carry row totals.
#[derive(Default)]
pub struct RegisterAccountBalances {
    pub by_transaction: HashMap<EntityId, Vec<CurrencyAmount>>,
    pub final_balance: Vec<CurrencyAmount>,
}

/// Evaluation result of a single End-of-Day `BalanceAssertion`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BalanceAssertionResult {
    pub id: EntityId,
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub date: NaiveDate,
    #[serde(skip)]
    pub account_id: AccountId,
    #[serde(rename = "account")]
    pub account_name: String,
    #[serde(skip)]
    pub currency_id: CurrencyId,
    #[serde(rename = "currency")]
    pub currency_code: String,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub expected: ExactDecimal,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub actual: ExactDecimal,
    /// `actual - expected` (strictly `0` iff `passed == true`).
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub difference: ExactDecimal,
    pub passed: bool,
}

/// Incremental mutation command accepted by `Ledger::apply_delta`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedgerDelta {
    InsertTransaction(RawTransaction),
    UpdateTransaction(RawTransaction),
    DeleteTransaction(EntityId),
    InsertBalanceAssertion(RawBalanceAssertion),
    UpdateBalanceAssertion(RawBalanceAssertion),
    DeleteBalanceAssertion(EntityId),
}

/// Telemetry returned by `Ledger::apply_delta` and `Ledger::toggle_tx_change` showing incremental scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecomputeStats {
    pub dirty_date: NaiveDate,
    pub used_tail_fast_path: bool,
    pub checkpoints_recomputed: usize,
    pub assertions_recomputed: usize,
    /// Slot tombstoned by this operation (for `UpdateTransaction`, `DeleteTransaction`, or `toggle_tx_change`).
    pub removed_tx_idx: Option<TxIdx>,
    /// Slot appended/restored by this operation (for `InsertTransaction`, `UpdateTransaction`, or `toggle_tx_change`).
    pub added_tx_idx: Option<TxIdx>,
}

fn validate_currency_code(code: &str) -> Result<(), Diagnostic> {
    if code.is_empty() {
        return Err(Diagnostic::error(
            DiagnosticCode::EmptyCurrency,
            "currency code must not be empty",
        ));
    }
    if !is_valid_currency_code(code) {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidCurrencyCode,
            format!(
                "invalid currency code '{code}': must be 1..=24 ASCII characters starting with alphanumeric, containing only [A-Za-z0-9._-] (no ':' or whitespace)"
            ),
        ));
    }
    Ok(())
}

/// Validate a single-currency posting draft and compute the exact zero-sum balancing amount.
///
/// Useful for form auto-balance (`=` / `Tab` on empty final posting row).
pub fn auto_balance_single_currency(
    postings: &[RawPosting],
) -> Result<(String, ExactDecimal), Diagnostic> {
    if postings.is_empty() {
        return Err(Diagnostic::error(
            DiagnosticCode::TooFewPostings,
            "cannot auto-balance an empty posting list",
        ));
    }
    let currency = postings[0].currency.clone();
    validate_currency_code(&currency)?;
    let mut sum = ExactDecimal::ZERO;
    for p in postings {
        validate_currency_code(&p.currency)?;
        if p.currency != currency {
            return Err(Diagnostic::error(
                DiagnosticCode::UnbalancedTransaction,
                format!(
                    "single-currency auto-balance encountered multiple currencies ({currency} vs {}); use exchange mode",
                    p.currency
                ),
            ));
        }
        sum = sum.checked_add(p.amount.sum()).map_err(|e| {
            Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow while auto-balancing: {e}"),
            )
        })?;
    }
    let needed = sum.checked_neg().map_err(|e| {
        Diagnostic::error(
            DiagnosticCode::ArithmeticOverflow,
            format!("overflow negating auto-balance sum: {e}"),
        )
    })?;
    Ok((currency, needed))
}

/// Draft posting row passed from the edit UI for backend-driven auto-balancing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutoBalancePostingInput {
    pub amount: String,
    pub currency: String,
}

/// Request payload for backend-driven transaction auto-balancing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AutoBalanceRequest {
    pub postings: Vec<AutoBalancePostingInput>,
    pub target_index: u32,
    pub kind: TransactionKind,
}

/// Result of backend-driven transaction auto-balancing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum AutoBalanceOutcome {
    Filled {
        currency: String,
        amount: WireDecimal,
    },
    SwitchExchange,
    Noop,
    Error {
        message: String,
    },
}

/// Parse raw posting amount texts (including `+` / `-` expressions) and compute the
/// exact auto-balance action for `req.target_index` without touching any floating-point math.
///
/// Preserves multi-currency Exchange legs: if two or more distinct currencies have populated
/// amounts across all business rows (including `target_index`), returns `SwitchExchange`
/// instead of overwriting the target row.
pub fn auto_balance_draft(req: &AutoBalanceRequest) -> AutoBalanceOutcome {
    let target_idx = req.target_index as usize;
    let Some(target) = req.postings.get(target_idx) else {
        return AutoBalanceOutcome::Noop;
    };

    let mut all_populated_currencies: BTreeSet<String> = BTreeSet::new();
    let mut other_sums: BTreeMap<String, ExactDecimal> = BTreeMap::new();
    let mut other_empty_ccy_row: Option<usize> = None;

    for (i, p) in req.postings.iter().enumerate() {
        let raw = p.amount.trim();
        if raw.is_empty() {
            continue;
        }

        let parsed = match PostingAmount::parse(raw) {
            Ok(v) => v,
            Err(e) => {
                return AutoBalanceOutcome::Error {
                    message: format!("Cannot auto-balance: row #{} — {e}", i + 1),
                };
            }
        };

        let ccy = p.currency.trim().to_ascii_uppercase();
        if !ccy.is_empty() {
            if !is_valid_currency_code(&ccy) {
                return AutoBalanceOutcome::Error {
                    message: format!(
                        "Cannot auto-balance: row #{} has invalid currency '{}'",
                        i + 1,
                        p.currency.trim()
                    ),
                };
            }
            all_populated_currencies.insert(ccy.clone());
        } else if i != target_idx && other_empty_ccy_row.is_none() {
            other_empty_ccy_row = Some(i + 1);
        }

        if i != target_idx {
            let sum_val = parsed.sum();
            match other_sums.entry(ccy) {
                std::collections::btree_map::Entry::Vacant(e) => {
                    e.insert(sum_val);
                }
                std::collections::btree_map::Entry::Occupied(mut e) => {
                    match e.get().checked_add(sum_val) {
                        Ok(next) => *e.get_mut() = next,
                        Err(err) => {
                            return AutoBalanceOutcome::Error {
                                message: format!("Cannot auto-balance: {err}"),
                            };
                        }
                    }
                }
            }
        }
    }

    // Multiple distinct currencies already populated across business rows -> preserve all legs!
    if all_populated_currencies.len() >= 2 {
        return AutoBalanceOutcome::SwitchExchange;
    }

    if let Some(empty_row) = other_empty_ccy_row {
        if !all_populated_currencies.is_empty() {
            return AutoBalanceOutcome::Error {
                message: format!("Cannot auto-balance: row #{empty_row} is missing a currency."),
            };
        }
    }

    let non_zero_other: Vec<(String, ExactDecimal)> = other_sums
        .into_iter()
        .filter(|(_, v)| !v.is_zero())
        .collect();

    if non_zero_other.is_empty() {
        return AutoBalanceOutcome::Noop;
    }

    if non_zero_other.len() >= 2 {
        return AutoBalanceOutcome::SwitchExchange;
    }

    let (only_ccy, sum_val) = non_zero_other.into_iter().next().unwrap();
    let target_ccy = target.currency.trim().to_ascii_uppercase();
    if !target_ccy.is_empty() && !is_valid_currency_code(&target_ccy) {
        return AutoBalanceOutcome::Error {
            message: format!(
                "Cannot auto-balance: row #{} has invalid currency '{}'",
                target_idx + 1,
                target.currency.trim()
            ),
        };
    }

    // In Exchange mode with a distinct currency on the target row, don't clobber its currency.
    if req.kind == TransactionKind::Exchange
        && !only_ccy.is_empty()
        && !target_ccy.is_empty()
        && target_ccy != only_ccy
    {
        return AutoBalanceOutcome::SwitchExchange;
    }

    let balanced = match sum_val.checked_neg() {
        Ok(v) => v,
        Err(e) => {
            return AutoBalanceOutcome::Error {
                message: format!("Cannot auto-balance: {e}"),
            };
        }
    };

    let resolved_ccy = if only_ccy.is_empty() {
        target_ccy
    } else {
        only_ccy
    };

    AutoBalanceOutcome::Filled {
        currency: resolved_ccy,
        amount: balanced.to_wire(),
    }
}

/// Validate business postings of an `Exchange` transaction and compute the symmetric
/// `Equity:Trading:<CCY>` auto-balancing postings (§3.2).
///
/// Enforces:
/// - Strict currency code grammar on every posting.
/// - No business posting may directly target `Equity:Trading` / `Equity:Trading:*`.
/// - At least 1 business currency has a strictly negative net sum AND at least 1 has a strictly positive net sum.
/// - Returns symmetric `Equity:Trading:<CCY>` (`auto_trading = true`) legs sorted by currency code.
pub fn generate_exchange_trading_postings(
    business_postings: &[RawPosting],
) -> Result<Vec<RawPosting>, Diagnostic> {
    exchange_trading_postings(business_postings)
}

fn exchange_trading_postings<'a>(
    business_postings: impl IntoIterator<Item = &'a RawPosting>,
) -> Result<Vec<RawPosting>, Diagnostic> {
    let mut net_by_ccy: BTreeMap<&str, ExactDecimal> = BTreeMap::new();

    for p in business_postings {
        if p.auto_trading {
            return Err(Diagnostic::error(
                DiagnosticCode::InvalidAutoTradingPosting,
                "business postings passed to exchange generator must not have auto_trading=true",
            ));
        }
        if is_reserved_trading_account_name(&p.account) {
            return Err(Diagnostic::error(
                DiagnosticCode::ReservedTradingAccount,
                format!(
                    "account '{}' is in the reserved Equity:Trading:* namespace",
                    p.account
                ),
            )
            .with_account(&p.account));
        }
        validate_currency_code(&p.currency)?;
        let entry = net_by_ccy
            .entry(p.currency.as_str())
            .or_insert(ExactDecimal::ZERO);
        *entry = entry.checked_add(p.amount.sum()).map_err(|e| {
            Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow summing exchange currency {}: {e}", p.currency),
            )
        })?;
    }

    let has_negative = net_by_ccy.values().any(|v| v.is_negative());
    let has_positive = net_by_ccy.values().any(|v| v.is_positive());
    if !has_negative || !has_positive {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidExchangeNetSigns,
            "exchange transaction must have at least one net-negative currency and at least one net-positive currency",
        ));
    }

    let mut trading_legs = Vec::new();
    for (ccy, net) in net_by_ccy {
        if net.is_zero() {
            continue;
        }
        let offset = net.checked_neg().map_err(|e| {
            Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow negating trading leg for {ccy}: {e}"),
            )
        })?;
        trading_legs.push(RawPosting {
            account: trading_account_name(ccy),
            amount: PostingAmount::from_single(offset),
            currency: ccy.to_owned(),
            payee: None,
            tags: Vec::new(),
            links: Vec::new(),
            memo: None,
            auto_trading: true,
        });
    }

    Ok(trading_legs)
}

/// An owned, single-use edit prepared against a particular ledger snapshot.
/// Dropping it discards all candidate state, including newly interned names.
#[must_use]
pub struct PreparedChange {
    revision: Arc<()>,
    base_symbols: SymbolTable,
    next_symbols: SymbolTable,
    change: Option<PlannedChange>,
}

struct PlannedChange {
    edit: PlannedEdit,
    assertion_results: Vec<BalanceAssertionResult>,
    stats: RecomputeStats,
}

enum PlannedEdit {
    Transactions {
        appended: Option<Transaction>,
        trading: Option<Box<TradingAccountPlan>>,
        checkpoints: CheckpointPatch,
    },
    TransactionBatch(Box<BatchTransactionPlan>),
    Assertions {
        assertions: Vec<BalanceAssertion>,
        id: EntityId,
        delete: bool,
    },
}

/// Pure in-memory compiled double-entry ledger with append-only storage, tombstone inverted indexes,
/// and incremental monthly checkpoints.
#[derive(Clone, Debug)]
pub struct Ledger {
    // Clones share a revision until either branch mutates. Outstanding prepared edits
    // retain the old identity; make_mut only allocates when that identity is shared.
    revision: Arc<()>,
    pub symbols: SymbolTable,
    accounts: Vec<Account>,
    account_by_id: HashMap<AccountId, usize>,
    trading_refcounts: HashMap<AccountId, usize>,
    projects: Vec<Project>,
    project_by_id: HashMap<ProjectId, usize>,
    tag_metas: Vec<TagMeta>,
    transactions: Vec<Transaction>,
    posting_locs: Vec<PostingLoc>,
    balance_assertions: Vec<BalanceAssertion>,
    balance_assertion_results: Vec<BalanceAssertionResult>,
    fx_rates: Vec<FxRate>,
    budget_start_date: Option<NaiveDate>,
    budget_project_caps: Vec<RawProjectBudgetCap>,
    budget_envelopes: Vec<RawBudgetEnvelope>,
    budget_allocations: Vec<RawBudgetAllocation>,
    budget_resolutions: Vec<crate::budget::RawBudgetResolution>,
    budget_allocation_ids: HashSet<EntityId>,
    entity_ids: HashSet<EntityId>,
    account_tree: AccountTree,
    indexes: InvertedIndexes,
    checkpoints: BTreeMap<YearMonth, MonthCheckpoint>,
}

impl Ledger {
    /// Validate and compile a full `LedgerData` snapshot into an indexed in-memory `Ledger`.
    ///
    /// Structural/accounting rule violations (unbalanced tx, unknown/closed account, unknown project,
    /// invalid currency code, duplicate ID, reserved `Equity:Trading:*` declaration, conflicting FX quotes,
    /// invalid exchange signs/auto legs, overflow) return `Err(Vec<Diagnostic>)`.
    /// End-of-Day `BalanceAssertion` mismatches are evaluated and stored in
    /// `balance_assertion_results()` / `diagnostics()` so UI can render red/green statuses
    /// while `validate_strict()` fails if any assertion is unsatisfied.
    pub fn build(data: LedgerData) -> Result<Self, Vec<Diagnostic>> {
        let mut errors: Vec<Diagnostic> = Vec::new();
        let mut symbols = SymbolTable::new();

        let mut accounts: Vec<Account> = Vec::new();
        let mut account_by_id: HashMap<AccountId, usize> = HashMap::new();
        let mut seen_account_names: HashSet<String> = HashSet::new();

        // 1. Validate and intern declared accounts (reject reserved Equity:Trading:* declarations!)
        for raw_acc in &data.accounts {
            if !validate_raw_account(raw_acc, &mut seen_account_names, &mut errors) {
                continue;
            }
            let id = symbols.intern_account(&raw_acc.name);
            let allowed_currencies = raw_acc.allowed_currencies.as_ref().map(|list| {
                list.iter()
                    .map(|c| symbols.intern_currency(c))
                    .collect::<Vec<_>>()
            });
            let idx = accounts.len();
            accounts.push(Account {
                id,
                name: raw_acc.name.clone(),
                root_type: raw_acc.root_type,
                open_date: raw_acc.open_date,
                close_date: raw_acc.close_date,
                allowed_currencies,
                on_budget: raw_acc.on_budget,
                is_system_trading: false,
            });
            account_by_id.insert(id, idx);
        }

        // 2. Validate and intern projects & tag metadata
        let mut projects: Vec<Project> = Vec::new();
        let mut project_by_id: HashMap<ProjectId, usize> = HashMap::new();

        for raw_proj in data.projects {
            if raw_proj.name.is_empty() || raw_proj.name.trim() != raw_proj.name {
                errors.push(Diagnostic::error(
                    DiagnosticCode::DuplicateProject,
                    format!("invalid project name '{}'", raw_proj.name),
                ));
                continue;
            }
            if let Err(mut date_diags) = validate_project_dates(&raw_proj) {
                errors.append(&mut date_diags);
                continue;
            }
            let id = symbols.intern_project(&raw_proj.name);
            if project_by_id.contains_key(&id) {
                errors.push(Diagnostic::error(
                    DiagnosticCode::DuplicateProject,
                    format!("duplicate project name '{}'", raw_proj.name),
                ));
                continue;
            }
            let idx = projects.len();
            projects.push(raw_proj.into_project(id));
            project_by_id.insert(id, idx);
        }

        let tag_metas = data
            .tags
            .into_iter()
            .map(|tag| {
                let id = symbols.intern_tag(&tag.name);
                tag.into_metadata(id)
            })
            .collect();

        // 3. Workspace-wide unique ID check + compile transactions
        let mut entity_ids: HashSet<EntityId> = HashSet::with_capacity(
            data.transactions.len() + data.balance_assertions.len(),
        );
        let mut transactions: Vec<Transaction> = Vec::with_capacity(data.transactions.len());

        for raw_tx in &data.transactions {
            if !entity_ids.insert(raw_tx.id) {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::DuplicateId,
                        format!("duplicate entity id {} across workspace", raw_tx.id),
                    )
                    .with_entity(raw_tx.id)
                    .with_date(raw_tx.date),
                );
                continue;
            }

            match compile_transaction(
                raw_tx,
                &mut symbols,
                &accounts,
                &account_by_id,
                &project_by_id,
            ) {
                Ok(tx) => transactions.push(tx),
                Err(mut tx_errs) => errors.append(&mut tx_errs),
            }
        }

        // Compilation interns implicit trading names after all declared account names.
        for (id, name) in symbols.accounts.iter().skip(accounts.len()) {
            let id = AccountId(id);
            account_by_id.insert(id, accounts.len());
            accounts.push(system_trading_account(id, name));
        }

        // 4. Validate and compile balance assertions
        let mut balance_assertions: Vec<BalanceAssertion> =
            Vec::with_capacity(data.balance_assertions.len());
        for raw_ba in &data.balance_assertions {
            if !entity_ids.insert(raw_ba.id) {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::DuplicateId,
                        format!("duplicate entity id {} across workspace", raw_ba.id),
                    )
                    .with_entity(raw_ba.id)
                    .with_date(raw_ba.date),
                );
                continue;
            }

            match compile_balance_assertion(raw_ba, &mut symbols, &accounts, &account_by_id) {
                Ok(ba) => balance_assertions.push(ba),
                Err(mut ba_errs) => errors.append(&mut ba_errs),
            }
        }

        // 5. Validate and compile display-only FX rates (strict currency grammar + conflict rejection)
        let fx_rates = match compile_fx_rates(&data.fx_rates, &mut symbols) {
            Ok(rates) => rates,
            Err(mut fx_errs) => {
                errors.append(&mut fx_errs);
                Vec::new()
            }
        };

        if let Err(msg) = crate::budget::validate_resolutions(&data.budget_resolutions) {
            errors.push(Diagnostic::error(
                DiagnosticCode::InvalidBudgetAllocation,
                msg,
            ));
        }
        // 5b. Validate budget caps, envelopes, and allocations
        if let Err(mut budget_errs) = validate_budget_state(
            &accounts,
            &projects,
            data.budget_start_date,
            &data.budget_project_caps,
            &data.budget_envelopes,
            &data.budget_allocations,
        ) {
            errors.append(&mut budget_errs);
        }

        if !errors.is_empty() {
            return Err(errors);
        }

        let mut budget_project_caps = data.budget_project_caps;
        budget_project_caps.sort_by(|a, b| {
            a.project
                .cmp(&b.project)
                .then_with(|| a.currency.cmp(&b.currency))
        });

        let mut budget_envelopes = data.budget_envelopes;
        budget_envelopes.sort_by_key(|e| e.id);
        for env in &budget_envelopes {
            symbols.intern_currency(&env.currency);
        }

        let mut budget_allocations = data.budget_allocations;
        budget_allocations.sort_by_key(|a| (a.date, a.id));
        let mut budget_allocation_ids = HashSet::with_capacity(budget_allocations.len());
        for alloc in &budget_allocations {
            symbols.intern_currency(&alloc.currency);
            budget_allocation_ids.insert(alloc.id);
        }

        // 6. Canonical deterministic sort: (date, kind_order, id)
        transactions.sort_by_key(|tx| SortKey::new(tx.date, KindOrder::Transaction, tx.id));
        balance_assertions
            .sort_by_key(|ba| SortKey::new(ba.date, KindOrder::BalanceAssertion, ba.id));

        // 7. Count implicit Equity:Trading:<CCY> references across live transactions
        let mut trading_refcounts: HashMap<AccountId, usize> = HashMap::new();
        for tx in &transactions {
            for p in &tx.postings {
                if p.auto_trading {
                    *trading_refcounts.entry(p.account_id).or_insert(0) += 1;
                }
            }
        }

        // 8. Build tree, inverted indexes, monthly Arc checkpoints
        let account_tree = AccountTree::build(&accounts);
        let (indexes, posting_locs) = InvertedIndexes::build(&transactions);

        let mut checkpoints = BTreeMap::new();
        if let Err(e) =
            build_checkpoints_from(&transactions, 0, BalanceMap::new(), &mut checkpoints)
        {
            return Err(vec![Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow building monthly balance checkpoints: {e}"),
            )]);
        }

        // 9. Evaluate all End-of-Day balance assertions
        let (balance_assertion_results, _) = evaluate_assertions_with_overlay(
            &transactions,
            &indexes,
            &checkpoints,
            None,
            TransactionOverlay::default(),
            &symbols,
            &balance_assertions,
            &[],
            NaiveDate::MIN,
        )?;

        Ok(Self {
            revision: Arc::new(()),
            symbols,
            accounts,
            account_by_id,
            trading_refcounts,
            projects,
            project_by_id,
            tag_metas,
            transactions,
            posting_locs,
            balance_assertions,
            balance_assertion_results,
            fx_rates,
            budget_start_date: data.budget_start_date,
            budget_project_caps,
            budget_envelopes,
            budget_allocations,
            budget_resolutions: data.budget_resolutions,
            budget_allocation_ids,
            entity_ids,
            account_tree,
            indexes,
            checkpoints,
        })
    }

    /// Strict validation check (for `ledger-cli check`): fails if ANY balance assertion failed.
    pub fn validate_strict(&self) -> Result<(), Vec<Diagnostic>> {
        let diags = self.diagnostics();
        if diags.is_empty() {
            Ok(())
        } else {
            Err(diags)
        }
    }

    /// Return all active diagnostics on the compiled ledger (e.g., failed End-of-Day balance assertions).
    pub fn diagnostics(&self) -> Vec<Diagnostic> {
        self.balance_assertion_results
            .iter()
            .filter(|r| !r.passed)
            .map(|r| {
                Diagnostic::error(
                    DiagnosticCode::BalanceAssertionMismatch,
                    format!(
                        "balance assertion failed on {} for {} ({}): expected {}, actual {} (diff {})",
                        r.date, r.account_name, r.currency_code, r.expected, r.actual, r.difference
                    ),
                )
                .with_entity(r.id)
                .with_account(r.account_name.clone())
                .with_date(r.date)
            })
            .collect()
    }

    // -----------------------------------------------------------------------
    // Read accessors
    // -----------------------------------------------------------------------

    #[inline]
    pub fn accounts(&self) -> &[Account] {
        &self.accounts
    }

    #[inline]
    pub fn account(&self, id: AccountId) -> Option<&Account> {
        self.account_by_id.get(&id).map(|&idx| &self.accounts[idx])
    }

    #[inline]
    pub fn account_by_name(&self, name: &str) -> Option<&Account> {
        let id = self.symbols.get_account(name)?;
        self.account(id)
    }

    #[inline]
    pub fn projects(&self) -> &[Project] {
        &self.projects
    }

    #[inline]
    pub fn project(&self, id: ProjectId) -> Option<&Project> {
        self.project_by_id.get(&id).map(|&idx| &self.projects[idx])
    }

    /// Validate a candidate `RawProject` upsert read-only (including name, date range, and
    /// effective `Total` cadence bounds of any existing envelopes attached to the project).
    pub fn validate_project_upsert(&self, raw: &RawProject) -> Result<(), Diagnostic> {
        if raw.name.is_empty() || raw.name.trim() != raw.name {
            return Err(Diagnostic::error(
                DiagnosticCode::DuplicateProject,
                format!("invalid project name '{}'", raw.name),
            ));
        }
        if let Err(diags) = validate_project_dates(raw) {
            return Err(diags
                .into_iter()
                .next()
                .expect("non-empty project date diagnostics"));
        }
        validate_project_total_envelopes(
            &raw.name,
            raw.start_date,
            raw.end_date,
            &self.budget_envelopes,
        )?;
        Ok(())
    }

    /// Insert or update a project without renumbering projects already used by transactions.
    pub fn upsert_project(&mut self, raw: RawProject) -> Result<(), Diagnostic> {
        self.validate_project_upsert(&raw)?;
        Arc::make_mut(&mut self.revision);
        let id = self.symbols.intern_project(&raw.name);
        let project = raw.into_project(id);
        if let Some(&index) = self.project_by_id.get(&id) {
            self.projects[index] = project;
        } else {
            self.project_by_id.insert(id, self.projects.len());
            self.projects.push(project);
        }
        Ok(())
    }

    /// Validate that no live transactions or budget envelopes reference `name`
    /// (used when removing a project together with its own budget caps).
    pub fn validate_project_removal_without_caps(&self, name: &str) -> Result<(), Diagnostic> {
        if let Some(txs) = self
            .symbols
            .get_project(name)
            .and_then(|id| self.indexes.tx_by_project.get(&id))
        {
            if self.indexes.has_live_txs(txs) {
                return Err(Diagnostic::error(
                    DiagnosticCode::UnknownProject,
                    format!("live transactions still reference project '{name}'"),
                ));
            }
        }
        if self
            .budget_envelopes
            .iter()
            .any(|e| e.project.as_deref() == Some(name))
        {
            return Err(Diagnostic::error(
                DiagnosticCode::UnknownProject,
                format!("budget envelopes still reference project '{name}'"),
            ));
        }
        Ok(())
    }

    /// Used before writing an undo that would remove a newly created project.
    pub fn validate_project_removal(&self, name: &str) -> Result<(), Diagnostic> {
        self.validate_project_removal_without_caps(name)?;
        if self.budget_project_caps.iter().any(|c| c.project == name) {
            return Err(Diagnostic::error(
                DiagnosticCode::UnknownProject,
                format!("project budget caps still reference project '{name}'"),
            ));
        }
        Ok(())
    }

    pub fn remove_project(&mut self, name: &str) -> Result<(), Diagnostic> {
        self.validate_project_removal(name)?;
        if let Some(index) = self
            .symbols
            .get_project(name)
            .and_then(|id| self.project_by_id.remove(&id))
        {
            Arc::make_mut(&mut self.revision);
            self.projects.swap_remove(index);
            if let Some(moved) = self.projects.get(index) {
                self.project_by_id.insert(moved.id, index);
            }
        }
        Ok(())
    }

    pub fn upsert_tag_meta(&mut self, raw: RawTagMeta) {
        Arc::make_mut(&mut self.revision);
        let id = self.symbols.intern_tag(&raw.name);
        let tag = raw.into_metadata(id);
        if let Some(existing) = self.tag_metas.iter_mut().find(|t| t.id == id) {
            *existing = tag;
        } else {
            self.tag_metas.push(tag);
        }
    }

    /// Removing display metadata leaves tags on transactions and postings intact.
    pub fn remove_tag_meta(&mut self, name: &str) {
        Arc::make_mut(&mut self.revision);
        self.tag_metas.retain(|tag| tag.name != name);
    }

    #[inline]
    pub fn tag_metas(&self) -> &[TagMeta] {
        &self.tag_metas
    }

    /// Number of live (non-tombstoned) transactions.
    #[inline]
    pub fn live_tx_count(&self) -> usize {
        self.indexes.live_tx_count()
    }

    /// Check the shared transaction and assertion ID namespace.
    pub fn contains_entity_id(&self, id: EntityId) -> bool {
        self.entity_ids.contains(&id)
    }

    /// Iterate all live transactions in canonical `(date, kind, id)` order.
    pub fn live_transactions(&self) -> impl DoubleEndedIterator<Item = &Transaction> {
        self.indexes
            .order
            .values()
            .map(|&idx| &self.transactions[idx.as_usize()])
    }

    /// Iterate live transactions whose `date` falls in `[from, to]` inclusive in O(log N + K) time.
    pub fn live_transactions_in_date_range(
        &self,
        from: NaiveDate,
        to: NaiveDate,
    ) -> impl DoubleEndedIterator<Item = &Transaction> {
        use std::ops::Bound;
        let start = Bound::Included(SortKey::new(
            from,
            KindOrder::AccountOpen,
            EntityId::UNASSIGNED,
        ));
        let end = match to.succ_opt() {
            Some(next_day) => Bound::Excluded(SortKey::new(
                next_day,
                KindOrder::AccountOpen,
                EntityId::UNASSIGNED,
            )),
            None => Bound::Unbounded,
        };
        self.indexes
            .order
            .range((start, end))
            .map(|(_, &idx)| &self.transactions[idx.as_usize()])
    }

    /// Iterate all live `TxIdx`s in canonical `(date, kind, id)` order.
    pub fn live_transaction_indices(&self) -> impl DoubleEndedIterator<Item = TxIdx> + '_ {
        self.indexes.order.values().copied()
    }

    /// Latest business date among live transactions, if any.
    #[inline]
    pub fn latest_transaction_date(&self) -> Option<NaiveDate> {
        self.indexes.order.last_key_value().map(|(k, _)| k.date)
    }

    /// Backing append-only transaction storage (includes tombstoned slots; prefer [`live_transactions`]).
    #[inline]
    pub fn raw_transactions(&self) -> &[Transaction] {
        &self.transactions
    }

    /// Look up a live transaction by dense `TxIdx`. Returns `None` if out of bounds or tombstoned.
    #[inline]
    pub fn transaction(&self, idx: TxIdx) -> Option<&Transaction> {
        if self.indexes.is_tx_deleted(idx) {
            return None;
        }
        self.transactions.get(idx.as_usize())
    }

    /// Look up any transaction slot by `TxIdx`, even if currently tombstoned (used by undo/redo).
    #[inline]
    pub fn transaction_slot(&self, idx: TxIdx) -> Option<&Transaction> {
        self.transactions.get(idx.as_usize())
    }

    #[inline]
    pub fn transaction_by_id(&self, id: EntityId) -> Option<&Transaction> {
        let idx = *self.indexes.tx_idx_by_id.get(&id)?;
        self.transactions.get(idx.as_usize())
    }

    #[inline]
    pub fn posting_locs(&self) -> &[PostingLoc] {
        &self.posting_locs
    }

    #[inline]
    pub fn posting(&self, idx: PostingIdx) -> Option<(&Transaction, &Posting)> {
        if self.indexes.is_posting_deleted(idx) {
            return None;
        }
        let loc = *self.posting_locs.get(idx.as_usize())?;
        let tx = self.transactions.get(loc.tx_idx.as_usize())?;
        let posting = tx.postings.get(loc.index_in_tx as usize)?;
        Some((tx, posting))
    }

    #[inline]
    pub fn balance_assertions(&self) -> &[BalanceAssertion] {
        &self.balance_assertions
    }

    #[inline]
    pub fn balance_assertion_results(&self) -> &[BalanceAssertionResult] {
        &self.balance_assertion_results
    }

    /// Return the latest End-of-Day assertion result for a specific account (if any).
    pub fn latest_assertion_for_account(
        &self,
        account_id: AccountId,
    ) -> Option<&BalanceAssertionResult> {
        self.balance_assertion_results
            .iter()
            .rev()
            .find(|r| r.account_id == account_id)
    }

    #[inline]
    pub fn fx_rates(&self) -> &[FxRate] {
        &self.fx_rates
    }

    #[inline]
    pub fn budget_start_date(&self) -> Option<NaiveDate> {
        self.budget_start_date
    }

    pub fn set_budget_start_date_unchecked(&mut self, date: Option<NaiveDate>) {
        Arc::make_mut(&mut self.revision);
        self.budget_start_date = date;
    }

    #[inline]
    pub fn budget_project_caps(&self) -> &[RawProjectBudgetCap] {
        &self.budget_project_caps
    }

    #[inline]
    pub fn budget_envelopes(&self) -> &[RawBudgetEnvelope] {
        &self.budget_envelopes
    }

    #[inline]
    pub fn budget_resolutions(&self) -> &[crate::budget::RawBudgetResolution] {
        &self.budget_resolutions
    }
    pub fn replace_resolutions_unchecked(
        &mut self,
        records: Vec<crate::budget::RawBudgetResolution>,
    ) {
        self.budget_resolutions = records;
    }
    pub fn budget_allocations(&self) -> &[RawBudgetAllocation] {
        &self.budget_allocations
    }

    #[inline]
    pub fn contains_budget_envelope_id(&self, id: EntityId) -> bool {
        self.budget_envelopes.binary_search_by_key(&id, |e| e.id).is_ok()
    }

    #[inline]
    pub fn contains_budget_allocation_id(&self, id: EntityId) -> bool {
        self.budget_allocation_ids.contains(&id)
    }

    /// Insert or update an account definition with full validation (including `on_budget` rules).
    pub fn upsert_account(&mut self, raw: RawAccount) -> Result<(), Vec<Diagnostic>> {
        let mut data = self.to_raw_data();
        data.accounts.retain(|a| a.name != raw.name);
        data.accounts.push(raw);
        let rebuilt = Self::build(data)?;
        *self = rebuilt;
        Ok(())
    }

    /// Validate a batch of `(account_name, on_budget)` flag updates read-only without mutating `self`.
    pub fn validate_accounts_on_budget(
        &self,
        updates: &[(String, bool)],
    ) -> Result<(), Vec<Diagnostic>> {
        let mut candidate_accounts = self.accounts.clone();
        let mut errors = Vec::new();
        for (name, on_budget) in updates {
            if is_reserved_trading_account_name(name) {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::ReservedTradingAccount,
                        format!("reserved trading account '{name}' cannot be configured on-budget"),
                    )
                    .with_account(name),
                );
                continue;
            }
            let Some(acc_id) = self.symbols.get_account(name) else {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::UnknownAccount,
                        format!("unknown account '{name}'"),
                    )
                    .with_account(name),
                );
                continue;
            };
            let Some(&idx) = self.account_by_id.get(&acc_id) else {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::UnknownAccount,
                        format!("unknown account '{name}'"),
                    )
                    .with_account(name),
                );
                continue;
            };
            if candidate_accounts[idx].is_system_trading {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::ReservedTradingAccount,
                        format!("reserved trading account '{name}' cannot be configured on-budget"),
                    )
                    .with_account(name),
                );
                continue;
            }
            if *on_budget
                && !matches!(
                    candidate_accounts[idx].root_type,
                    AccountType::Assets | AccountType::Liabilities
                )
            {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::InvalidOnBudgetAccount,
                        format!(
                            "account '{name}' ({}) cannot set on_budget=true; only Assets and Liabilities may be on-budget",
                            candidate_accounts[idx].root_type
                        ),
                    )
                    .with_account(name),
                );
                continue;
            }
            candidate_accounts[idx].on_budget = *on_budget;
        }
        if !errors.is_empty() {
            return Err(errors);
        }
        validate_budget_state(
            &candidate_accounts,
            &self.projects,
            self.budget_start_date,
            &self.budget_project_caps,
            &self.budget_envelopes,
            &self.budget_allocations,
        )
    }

    /// Update `on_budget` flags in-place without rebuilding transaction indexes or checkpoints.
    pub fn set_accounts_on_budget(
        &mut self,
        updates: &[(String, bool)],
    ) -> Result<(), Vec<Diagnostic>> {
        self.validate_accounts_on_budget(updates)?;
        Arc::make_mut(&mut self.revision);
        for (name, on_budget) in updates {
            if let Some(id) = self.symbols.get_account(name) {
                if let Some(&idx) = self.account_by_id.get(&id) {
                    self.accounts[idx].on_budget = *on_budget;
                }
            }
        }
        Ok(())
    }

    /// Validate candidate budget caps, envelopes, and allocations read-only against current accounts & projects.
    pub fn validate_budget_state(
        &self,
        caps: &[RawProjectBudgetCap],
        envelopes: &[RawBudgetEnvelope],
        allocations: &[RawBudgetAllocation],
    ) -> Result<(), Vec<Diagnostic>> {
        self.validate_budget_state_borrowed(None, caps, envelopes, allocations)
    }

    /// Validate borrowed budget slices against current accounts and either current or overridden projects
    /// without cloning untouched vectors.
    pub fn validate_budget_state_borrowed(
        &self,
        projects_override: Option<&[Project]>,
        caps: &[RawProjectBudgetCap],
        envelopes: &[RawBudgetEnvelope],
        allocations: &[RawBudgetAllocation],
    ) -> Result<(), Vec<Diagnostic>> {
        let projects = projects_override.unwrap_or(&self.projects);
        validate_budget_state(
            &self.accounts,
            projects,
            self.budget_start_date,
            caps,
            envelopes,
            allocations,
        )
    }

    /// Atomically replace budget caps, envelopes, and allocations after full validation.
    pub fn replace_budget_state(
        &mut self,
        mut caps: Vec<RawProjectBudgetCap>,
        mut envelopes: Vec<RawBudgetEnvelope>,
        mut allocations: Vec<RawBudgetAllocation>,
    ) -> Result<(), Vec<Diagnostic>> {
        self.validate_budget_state(&caps, &envelopes, &allocations)?;
        caps.sort_by(|a, b| {
            a.project
                .cmp(&b.project)
                .then_with(|| a.currency.cmp(&b.currency))
        });
        envelopes.sort_by_key(|e| e.id);
        allocations.sort_by_key(|a| (a.date, a.id));

        Arc::make_mut(&mut self.revision);
        for env in &envelopes {
            self.symbols.intern_currency(&env.currency);
        }
        let mut allocation_ids = HashSet::with_capacity(allocations.len());
        for alloc in &allocations {
            self.symbols.intern_currency(&alloc.currency);
            allocation_ids.insert(alloc.id);
        }
        self.budget_project_caps = caps;
        self.budget_envelopes = envelopes;
        self.budget_allocations = allocations;
        self.budget_allocation_ids = allocation_ids;
        Ok(())
    }

    /// Apply a pre-validated single-envelope upsert and/or removal in-place, maintaining
    /// `budget_envelopes` sorted by `id` without cloning caps or allocations.
    pub fn apply_budget_envelope_unchecked(
        &mut self,
        upsert: Option<RawBudgetEnvelope>,
        remove_id: Option<EntityId>,
    ) {
        Arc::make_mut(&mut self.revision);
        if let Some(rem_id) = remove_id {
            if let Ok(idx) = self
                .budget_envelopes
                .binary_search_by_key(&rem_id, |e| e.id)
            {
                self.budget_envelopes.remove(idx);
            }
        }
        if let Some(env) = upsert {
            self.symbols.intern_currency(&env.currency);
            match self
                .budget_envelopes
                .binary_search_by_key(&env.id, |e| e.id)
            {
                Ok(idx) => self.budget_envelopes[idx] = env,
                Err(idx) => self.budget_envelopes.insert(idx, env),
            }
        }
    }

    /// Apply a pre-validated single project-budget-cap upsert and/or removal in-place, maintaining
    /// `budget_project_caps` sorted by `(project, currency)` without cloning envelopes or allocations.
    pub fn apply_project_budget_cap_unchecked(
        &mut self,
        upsert: Option<RawProjectBudgetCap>,
        remove_key: Option<(&str, &str)>,
    ) {
        Arc::make_mut(&mut self.revision);
        if let Some((proj, ccy)) = remove_key {
            if let Ok(idx) = self.budget_project_caps.binary_search_by(|c| {
                c.project
                    .as_str()
                    .cmp(proj)
                    .then_with(|| c.currency.as_str().cmp(ccy))
            }) {
                self.budget_project_caps.remove(idx);
            }
        }
        if let Some(cap) = upsert {
            match self.budget_project_caps.binary_search_by(|c| {
                c.project
                    .cmp(&cap.project)
                    .then_with(|| c.currency.cmp(&cap.currency))
            }) {
                Ok(idx) => self.budget_project_caps[idx] = cap,
                Err(idx) => self.budget_project_caps.insert(idx, cap),
            }
        }
    }

    /// Replace all pre-validated project budget caps belonging to `project` in-place, maintaining
    /// `budget_project_caps` sorted by `(project, currency)`.
    pub fn apply_project_caps_replace_unchecked(
        &mut self,
        project: &str,
        caps: Vec<RawProjectBudgetCap>,
    ) {
        Arc::make_mut(&mut self.revision);
        self.budget_project_caps.retain(|c| c.project != project);
        if !caps.is_empty() {
            self.budget_project_caps.extend(caps);
            self.budget_project_caps.sort_by(|a, b| {
                a.project
                    .cmp(&b.project)
                    .then_with(|| a.currency.cmp(&b.currency))
            });
        }
    }

    /// Apply pre-validated budget allocation removals and additions in-place, maintaining
    /// `budget_allocations` sorted by `(date, id)` and `budget_allocation_ids` in sync.
    pub fn apply_budget_allocations_delta_unchecked(
        &mut self,
        remove_ids: &[EntityId],
        add: Vec<RawBudgetAllocation>,
    ) {
        Arc::make_mut(&mut self.revision);
        if !remove_ids.is_empty() {
            for &id in remove_ids {
                self.budget_allocation_ids.remove(&id);
            }
            if remove_ids.len() == 1 {
                let target = remove_ids[0];
                self.budget_allocations.retain(|a| a.id != target);
            } else {
                let rem_set: HashSet<EntityId> = remove_ids.iter().copied().collect();
                self.budget_allocations.retain(|a| !rem_set.contains(&a.id));
            }
        }
        if !add.is_empty() {
            for item in &add {
                if !self.budget_allocation_ids.insert(item.id) {
                    self.budget_allocations.retain(|a| a.id != item.id);
                }
                self.symbols.intern_currency(&item.currency);
            }
            self.budget_allocations.extend(add);
            self.budget_allocations.sort_by_key(|a| (a.date, a.id));
        }
    }

    #[inline]
    pub fn account_tree(&self) -> &AccountTree {
        &self.account_tree
    }

    #[inline]
    pub fn indexes(&self) -> &InvertedIndexes {
        &self.indexes
    }

    #[inline]
    pub fn checkpoints(&self) -> &BTreeMap<YearMonth, MonthCheckpoint> {
        &self.checkpoints
    }

    /// Validate display-only FX rates read-only without mutating `self`.
    pub fn validate_fx_rates(&self, raw_rates: &[RawFxRate]) -> Result<(), Vec<Diagnostic>> {
        let mut syms = self.symbols.clone();
        compile_fx_rates(raw_rates, &mut syms)?;
        Ok(())
    }

    /// Replace display-only FX rates atomically without recomputing accounting balances (§4.2).
    pub fn update_fx_rates(&mut self, raw_rates: &[RawFxRate]) -> Result<(), Vec<Diagnostic>> {
        let saved_lens = self.symbols.lens();
        match compile_fx_rates(raw_rates, &mut self.symbols) {
            Ok(new_rates) => {
                Arc::make_mut(&mut self.revision);
                self.fx_rates = new_rates;
                Ok(())
            }
            Err(diags) => {
                self.symbols.truncate(saved_lens);
                Err(diags)
            }
        }
    }

    // -----------------------------------------------------------------------
    // Real-time balance queries (checkpoint + <= 31 days delta replay)
    // -----------------------------------------------------------------------

    /// Compute the exact raw accounting balance of a single account at end of `date`.
    pub fn balance_at(
        &self,
        account_id: AccountId,
        date: NaiveDate,
    ) -> Result<AccountBalance, DecimalError> {
        balance_at_with_overlay(
            &self.transactions,
            &self.indexes,
            &self.checkpoints,
            None,
            TransactionOverlay::default(),
            account_id,
            date,
        )
    }

    /// Compute exact raw accounting balances for ALL accounts at end of `date`.
    pub fn all_balances_at(&self, date: NaiveDate) -> Result<Arc<BalanceMap>, DecimalError> {
        let (base_cp, replay_after) = match checkpoint_on_or_before(&self.checkpoints, date) {
            Some(cp) => (Some(Arc::clone(&cp.balances)), Some(cp.end_date)),
            None => (None, None),
        };

        if replay_after.is_some_and(|after_date| after_date >= date) {
            return Ok(base_cp.unwrap_or_else(|| Arc::new(BalanceMap::new())));
        }

        let mut iter = self.indexes.order_range_after(replay_after, date).peekable();
        // Fast path: no live transactions fall in `(replay_after, date]` -> share checkpoint Arc directly!
        if iter.peek().is_none() {
            return Ok(base_cp.unwrap_or_else(|| Arc::new(BalanceMap::new())));
        }

        let mut map = base_cp
            .map(|arc| (*arc).clone())
            .unwrap_or_default();
        let mut touched: BTreeMap<AccountId, AccountBalance> = BTreeMap::new();
        for tx_idx in iter {
            let tx = &self.transactions[tx_idx.as_usize()];
            for p in &tx.postings {
                let entry = touched.entry(p.account_id).or_insert_with(|| {
                    map.get(&p.account_id)
                        .map(|arc| (**arc).clone())
                        .unwrap_or_default()
                });
                entry.add_amount(p.currency_id, p.amount.sum())?;
            }
        }

        for (acc_id, bal) in touched {
            if bal.is_empty() {
                map.remove(&acc_id);
            } else {
                map.insert(acc_id, Arc::new(bal));
            }
        }

        Ok(Arc::new(map))
    }

    /// Build the full account tree from the as-of checkpoint and replay.
    pub fn build_account_tree(
        &self,
        as_of_date: NaiveDate,
    ) -> Result<Vec<AccountTreeViewNode>, DecimalError> {
        let balances = self.all_balances_at(as_of_date)?;
        self.render_account_tree(
            as_of_date,
            |id, _| balances.get(&id).map(Arc::as_ref),
            false,
            true,
        )
    }

    /// Aggregate exact per-account raw balances from postings matching `filter`, returning
    /// `(balances_by_account, touched_accounts, matched_tx_count)`.
    ///
    /// Posting-scoped predicates (`account_prefix`, `payee`, `tag` with `Effective`/`Posting` scope,
    /// `link`) restrict which legs within matching transactions contribute, matching
    /// [`Self::register_account_balances`].
    pub fn filtered_posting_balances(
        &self,
        filter: &RegisterFilter,
    ) -> Result<(AccountBalances, HashSet<AccountId>, u32), DecimalError> {
        let mut summary = self.filtered_posting_summary(filter, &[], NaiveDate::MAX)?;
        let touched = summary.balances.keys().copied().collect();
        summary.balances.retain(|_, balance| !balance.is_empty());
        Ok((summary.balances, touched, summary.matched))
    }

    /// Aggregate a filtered slice, its ascending chart months, and both counts in one pass.
    /// Zero rows remain in the total map so the account tree can retain touched accounts.
    /// The chart cutoff only limits monthly balances.
    pub fn filtered_posting_summary(
        &self,
        filter: &RegisterFilter,
        months: &[YearMonth],
        chart_through: NaiveDate,
    ) -> Result<FilteredPostingSummary, DecimalError> {
        let mut summary = FilteredPostingSummary {
            monthly: months.iter().map(|_| Ok(AccountBalances::new())).collect(),
            ..Default::default()
        };
        let tx_indices = self.query_transactions(filter);
        if tx_indices.is_empty() {
            return Ok(summary);
        }

        let account_filter = filter
            .account_prefix
            .as_deref()
            .and_then(|prefix| self.account_tree.node_by_name(prefix));
        let payee_id = match filter.payee.as_deref() {
            Some(name) => match self.symbols.get_payee(name) {
                Some(id) => Some(id),
                None => return Ok(summary),
            },
            None => None,
        };
        let tag_id = match filter.tag.as_deref() {
            Some(name) => match self.symbols.get_tag(name) {
                Some(id) => Some(id),
                None => return Ok(summary),
            },
            None => None,
        };
        let link_id = match filter
            .link
            .as_deref()
            .map(|s| s.trim().trim_start_matches('^'))
        {
            Some(name) if !name.is_empty() => match self.symbols.get_link(name) {
                Some(id) => Some(id),
                None => return Ok(summary),
            },
            _ => None,
        };

        summary.matched = tx_indices.len() as u32;
        let mut month_selection = months
            .iter()
            .copied()
            .zip(summary.monthly.iter_mut())
            .peekable();
        for tx_idx in tx_indices {
            let tx = &self.transactions[tx_idx.as_usize()];
            summary.pending += u32::from(tx.status == TransactionStatus::Pending);
            let tx_month = YearMonth::from_date(tx.date);
            while month_selection
                .peek()
                .is_some_and(|(month, _)| *month < tx_month)
            {
                month_selection.next();
            }
            let mut monthly = month_selection
                .peek_mut()
                .filter(|(month, _)| *month == tx_month && tx.date <= chart_through)
                .map(|(_, result)| &mut **result);
            let required_tag = tag_id.filter(|id| match filter.tag_scope {
                TagFilterScope::Transaction => false,
                TagFilterScope::Effective => !tx.tag_ids.contains(id),
                TagFilterScope::Posting => true,
            });
            for posting in &tx.postings {
                if account_filter.is_some_and(|parent| {
                    self.account_tree
                        .node_by_account_id(posting.account_id)
                        .is_none_or(|node| !parent.contains(node))
                }) || payee_id.is_some_and(|id| posting.payee_id != Some(id))
                    || required_tag.is_some_and(|id| !posting.tag_ids.contains(&id))
                    || link_id.is_some_and(|id| !posting.link_ids.contains(&id))
                {
                    continue;
                }
                let amount = posting.amount.sum();
                summary
                    .balances
                    .entry(posting.account_id)
                    .or_default()
                    .add_amount(posting.currency_id, amount)?;
                if let Some(result) = monthly.as_deref_mut() {
                    if let Ok(balances) = result {
                        if let Err(error) = balances
                            .entry(posting.account_id)
                            .or_default()
                            .add_amount(posting.currency_id, amount)
                        {
                            *result = Err(error);
                        }
                    }
                }
            }
        }
        Ok(summary)
    }

    /// Build the global account tree strictly following `filter`.
    ///
    /// - No filter: cumulative balances as of `as_of_date`.
    /// - Slice predicates active: aggregates matching postings and prunes untouched branches.
    /// - Date range (`date_from` set, no slice): accumulates postings in `date_from..=date_to`
    ///   across ALL roots (`Assets`, `Liabilities`, `Equity`, `Income`, `Expenses`).
    /// - `date_from` unset, `date_to` set: cumulative balances up to `date_to` via checkpoints.
    /// - Both `date_from` and `date_to` unset: cumulative balances across all live postings.
    pub fn build_account_tree_filtered(
        &self,
        as_of_date: NaiveDate,
        filter: Option<&RegisterFilter>,
    ) -> Result<Vec<AccountTreeViewNode>, DecimalError> {
        if let Some(filter) = filter {
            if filter.has_slice_predicates() {
                let summary = self.filtered_posting_summary(filter, &[], NaiveDate::MAX)?;
                return self.build_account_tree_for_slice(as_of_date, filter, &summary.balances);
            }
            let upper = filter.date_to.unwrap_or(NaiveDate::MAX);
            if let Some(from) = filter.date_from {
                let activity = self.period_activity(from, upper)?;
                return self.build_account_tree_for_period(as_of_date, &activity);
            }
            if filter.date_to.is_none() {
                let all = self.all_balances_at(NaiveDate::MAX)?;
                return self.render_account_tree(
                    as_of_date,
                    |id, _| all.get(&id).map(Arc::as_ref),
                    false,
                    true,
                );
            }
            return self.build_account_tree(upper);
        }
        self.build_account_tree(as_of_date)
    }

    /// Render the full account tree using already aggregated period activity.
    pub fn build_account_tree_for_period(
        &self,
        as_of_date: NaiveDate,
        balances: &AccountBalances,
    ) -> Result<Vec<AccountTreeViewNode>, DecimalError> {
        self.render_account_tree(as_of_date, |id, _| balances.get(&id), false, true)
    }

    /// Render a filtered tree from balances that were already computed for the dashboard.
    pub fn build_account_tree_for_slice(
        &self,
        as_of_date: NaiveDate,
        filter: &RegisterFilter,
        balances: &AccountBalances,
    ) -> Result<Vec<AccountTreeViewNode>, DecimalError> {
        let include_assertions = filter.project.is_none()
            && filter.tag.is_none()
            && filter.payee.is_none()
            && filter.link.is_none()
            && filter.status.is_none()
            && filter.kind.is_none()
            && filter.tx_ids.is_none()
            && filter
                .search
                .as_deref()
                .is_none_or(|search| search.trim().is_empty());
        self.render_account_tree(
            as_of_date,
            |id, _| balances.get(&id),
            true,
            include_assertions,
        )
    }

    fn render_account_tree<'a>(
        &self,
        as_of_date: NaiveDate,
        balance: impl Fn(AccountId, AccountType) -> Option<&'a AccountBalance>,
        prune: bool,
        include_assertions: bool,
    ) -> Result<Vec<AccountTreeViewNode>, DecimalError> {
        let mut assertions = HashMap::new();
        if include_assertions {
            for assertion in self.balance_assertion_results.iter().rev() {
                if assertion.date <= as_of_date {
                    assertions.entry(assertion.account_id).or_insert(assertion);
                }
            }
        }

        let mut roots = Vec::with_capacity(self.account_tree.roots().len());
        // Grouping child totals is equivalent when every intermediate sum can fit.
        // For extreme amounts retain the original preorder arithmetic and overflow behavior.
        let safe_mantissa = (i128::MAX as u128)
            / 10_u128.pow(u32::from(MAX_SCALE))
            / self.accounts.len().max(1) as u128;
        let use_child_totals = self.accounts.iter().all(|account| {
            balance(account.id, account.root_type).is_none_or(|bal| {
                bal.iter()
                    .all(|(_, amount)| amount.mantissa().unsigned_abs() <= safe_mantissa)
            })
        });
        for &root in self.account_tree.roots() {
            let result = if use_child_totals {
                self.render_account_node::<true>(root, &balance, &assertions, as_of_date, prune)?
            } else {
                self.render_account_node::<false>(root, &balance, &assertions, as_of_date, prune)?
            };
            if let Some((node, _)) = result {
                roots.push(node);
            }
        }
        Ok(roots)
    }

    fn render_account_node<'a, const CHILD_TOTALS: bool>(
        &self,
        index: usize,
        balance: &impl Fn(AccountId, AccountType) -> Option<&'a AccountBalance>,
        assertions: &HashMap<AccountId, &BalanceAssertionResult>,
        as_of_date: NaiveDate,
        prune: bool,
    ) -> Result<Option<(AccountTreeViewNode, Cow<'a, AccountBalance>)>, DecimalError> {
        let node = &self.account_tree.nodes()[index];
        let direct = node.account_id.and_then(|id| balance(id, node.root_type));
        let mut rollup = direct
            .filter(|_| CHILD_TOTALS)
            .map_or_else(|| Cow::Owned(AccountBalance::empty()), Cow::Borrowed);
        let mut children = Vec::new();
        for &child in &node.children {
            if let Some((view, total)) = self.render_account_node::<CHILD_TOTALS>(
                child, balance, assertions, as_of_date, prune,
            )? {
                if CHILD_TOTALS && !total.is_empty() {
                    if rollup.is_empty() {
                        rollup = total;
                    } else {
                        rollup.to_mut().merge(&total)?;
                    }
                }
                children.push(view);
            }
        }
        if prune && node.parent.is_some() && direct.is_none() && children.is_empty() {
            return Ok(None);
        }
        if !CHILD_TOTALS {
            for &index in &self.account_tree.preorder()[node.enter as usize..=node.exit as usize] {
                let child = &self.account_tree.nodes()[index];
                if let Some(amount) = child.account_id.and_then(|id| balance(id, child.root_type)) {
                    rollup.to_mut().merge(amount)?;
                }
            }
        }
        let account = node.account_id.and_then(|id| self.account(id));
        let allowed_currencies = account
            .and_then(|a| a.allowed_currencies.as_ref())
            .into_iter()
            .flatten()
            .filter_map(|&id| self.symbols.currency_code(id).map(str::to_owned))
            .collect();
        let display_rollup_balances =
            balance_to_display_currency_amounts(&self.symbols, node.root_type, &rollup)?;
        Ok(Some((
            AccountTreeViewNode {
                name: node.name.clone(),
                segment: node.segment.clone(),
                root_type: node.root_type,
                is_virtual: account.is_none(),
                is_closed: account
                    .and_then(|a| a.close_date)
                    .is_some_and(|date| date <= as_of_date),
                open_date: account.map(|a| a.open_date),
                close_date: account.and_then(|a| a.close_date),
                allowed_currencies,
                on_budget: account.is_some_and(|a| a.on_budget),
                direct_balances: direct
                    .map(|bal| balance_to_currency_amounts(&self.symbols, bal))
                    .unwrap_or_default(),
                rollup_balances: balance_to_currency_amounts(&self.symbols, &rollup),
                display_rollup_balances,
                latest_assertion: node
                    .account_id
                    .and_then(|id| assertions.get(&id))
                    .map(|r| (*r).clone()),
                children,
            },
            rollup,
        )))
    }

    /// Count live transactions and pending transactions in the same indexed date range.
    pub fn count_transactions_in_range(
        &self,
        from: Option<NaiveDate>,
        to: NaiveDate,
    ) -> (u32, u32) {
        if from.is_some_and(|date| date > to) {
            return (0, 0);
        }
        self.indexes
            .order_range_dates(from, Some(to))
            .fold((0, 0), |(total, pending), index| {
                let is_pending =
                    self.transactions[index.as_usize()].status == TransactionStatus::Pending;
                (total + 1, pending + u32::from(is_pending))
            })
    }

    /// Compute exact period activity (sum of postings in `from..=to`) in deterministic `AccountId` order.
    pub fn period_activity(
        &self,
        from: NaiveDate,
        to: NaiveDate,
    ) -> Result<BTreeMap<AccountId, AccountBalance>, DecimalError> {
        let mut out: BTreeMap<AccountId, AccountBalance> = BTreeMap::new();
        if from > to {
            return Ok(out);
        }
        for tx_idx in self.indexes.order_range_dates(Some(from), Some(to)) {
            let tx = &self.transactions[tx_idx.as_usize()];
            for p in &tx.postings {
                out.entry(p.account_id)
                    .or_default()
                    .add_amount(p.currency_id, p.amount.sum())?;
            }
        }
        out.retain(|_, bal| !bal.is_empty());
        Ok(out)
    }

    /// Compute exact subtree rollup balance for any account path (including parent/root nodes) at `date`.
    pub fn subtree_balance_at(
        &self,
        account_path: &str,
        date: NaiveDate,
    ) -> Result<AccountBalance, DecimalError> {
        let all = self.all_balances_at(date)?;
        self.account_tree.rollup_balance(account_path, &all)
    }

    /// Resolve all non-zero account balances at `date` into string-keyed maps (ideal for CLI/IPC/tests).
    pub fn resolved_balances_at(
        &self,
        date: NaiveDate,
    ) -> Result<BTreeMap<String, BTreeMap<String, ExactDecimal>>, DecimalError> {
        let raw = self.all_balances_at(date)?;
        Ok(self.resolve_balance_map(&raw))
    }

    /// Resolve all monthly checkpoints into string-keyed maps (for deterministic `Incremental == Full` checks).
    pub fn resolved_checkpoints(
        &self,
    ) -> BTreeMap<YearMonth, BTreeMap<String, BTreeMap<String, ExactDecimal>>> {
        self.checkpoints
            .iter()
            .map(|(&ym, cp)| (ym, self.resolve_balance_map(&cp.balances)))
            .collect()
    }

    fn resolve_balance_map(
        &self,
        map: &BalanceMap,
    ) -> BTreeMap<String, BTreeMap<String, ExactDecimal>> {
        let mut out = BTreeMap::new();
        for (&acc_id, bal) in map {
            if bal.is_empty() {
                continue;
            }
            let acc_name = self
                .symbols
                .account_name(acc_id)
                .unwrap_or("<unknown>")
                .to_owned();
            let mut ccys = BTreeMap::new();
            for (ccy_id, amt) in bal.iter() {
                if amt.is_zero() {
                    continue;
                }
                let code = self
                    .symbols
                    .currency_code(ccy_id)
                    .unwrap_or("<unknown>")
                    .to_owned();
                ccys.insert(code, amt);
            }
            if !ccys.is_empty() {
                out.insert(acc_name, ccys);
            }
        }
        out
    }

    // -----------------------------------------------------------------------
    // Multi-dimensional queries & metadata aggregations (§3.3, §4.2, §6.2)
    // -----------------------------------------------------------------------

    /// Filter transactions in canonical order using inverted indexes + account subtree + fuzzy search.
    ///
    /// When multiple posting-scoped filters (`account_prefix`, `payee`, `tag` with `Effective`/`Posting` scope)
    /// are active simultaneously, they are intersected at the posting (`PostingIdx`) level so at least
    /// one single posting leg must satisfy all active posting-level predicates.
    pub fn query_transactions(&self, filter: &RegisterFilter) -> Vec<TxIdx> {
        if let (Some(from), Some(to)) = (filter.date_from, filter.date_to) {
            if from > to {
                return Vec::new();
            }
        }

        // Transaction-scoped bitmap filters
        let proj_bm = match filter.project {
            Some(ref project_name) => {
                let Some(proj_id) = self.symbols.get_project(project_name) else {
                    return Vec::new();
                };
                let Some(bm) = self.indexes.tx_by_project.get(&proj_id) else {
                    return Vec::new();
                };
                if !self.indexes.has_live_txs(bm) {
                    return Vec::new();
                }
                Some(bm)
            }
            None => None,
        };

        let tx_tag_bm = match (&filter.tag, filter.tag_scope) {
            (Some(tag_name), TagFilterScope::Transaction) => {
                let Some(tag_id) = self.symbols.get_tag(tag_name) else {
                    return Vec::new();
                };
                let Some(bm) = self.indexes.tx_by_tag.get(&tag_id) else {
                    return Vec::new();
                };
                if !self.indexes.has_live_txs(bm) {
                    return Vec::new();
                }
                Some(bm)
            }
            _ => None,
        };

        let tx_ids_bm = match filter.tx_ids {
            Some(ref ids) => {
                if ids.is_empty() {
                    return Vec::new();
                }
                let mut bm = RoaringBitmap::new();
                for id in ids {
                    if let Some(&tx_idx) = self.indexes.tx_idx_by_id.get(id) {
                        if !self.indexes.deleted_txs.contains(tx_idx.0) {
                            bm.insert(tx_idx.0);
                        }
                    }
                }
                if bm.is_empty() {
                    return Vec::new();
                }
                Some(bm)
            }
            None => None,
        };

        let mut tx_bms: Vec<&RoaringBitmap> = [proj_bm, tx_tag_bm, tx_ids_bm.as_ref()]
            .into_iter()
            .flatten()
            .collect();
        tx_bms.sort_unstable_by_key(|b| b.len());

        // Posting-scoped bitmap filters (intersected at PostingIdx granularity for same-leg semantics)
        let mut allowed_postings: Option<RoaringBitmap> = None;

        // Account subtree filter via Euler [enter, exit]
        if let Some(ref prefix) = filter.account_prefix {
            let acc_ids = self.account_tree.subtree_account_ids(prefix);
            if acc_ids.is_empty() {
                return Vec::new();
            }
            let mut subtree_postings = RoaringBitmap::new();
            for acc_id in acc_ids {
                if let Some(bm) = self.indexes.postings_by_account.get(&acc_id) {
                    subtree_postings |= bm;
                }
            }
            if subtree_postings.is_empty() {
                return Vec::new();
            }
            allowed_postings = Some(subtree_postings);
        }

        // Posting-level payee filter
        if let Some(ref payee_name) = filter.payee {
            let Some(payee_id) = self.symbols.get_payee(payee_name) else {
                return Vec::new();
            };
            let Some(bm) = self.indexes.postings_by_payee.get(&payee_id) else {
                return Vec::new();
            };
            if bm.is_empty() {
                return Vec::new();
            }
            intersect_bitmap(&mut allowed_postings, bm);
        }

        // Posting-level causal link filter (`^rf-*`, `^inst-*`, etc.)
        if let Some(ref raw_link) = filter.link {
            let normalized = raw_link.trim().trim_start_matches('^');
            let Some(link_id) = self.symbols.get_link(normalized) else {
                return Vec::new();
            };
            let Some(bm) = self.indexes.postings_by_link.get(&link_id) else {
                return Vec::new();
            };
            if bm.is_empty() {
                return Vec::new();
            }
            intersect_bitmap(&mut allowed_postings, bm);
        }

        // Posting-scoped tag filter: `Effective` (tx.tags ∪ posting.tags) or `Posting` (posting.tags only)
        let posting_tag_id = match (&filter.tag, filter.tag_scope) {
            (Some(tag_name), TagFilterScope::Effective | TagFilterScope::Posting) => {
                let Some(tag_id) = self.symbols.get_tag(tag_name) else {
                    return Vec::new();
                };
                let Some(bm) = self.indexes.postings_by_tag.get(&tag_id) else {
                    return Vec::new();
                };
                if bm.is_empty() {
                    return Vec::new();
                }
                intersect_bitmap(&mut allowed_postings, bm);
                (filter.tag_scope == TagFilterScope::Posting).then_some(tag_id)
            }
            _ => None,
        };

        let mut search_matcher = filter.search_matcher();

        let mut results = Vec::new();

        if let Some(mut p_bm) = allowed_postings {
            p_bm -= &self.indexes.deleted_postings;
            if p_bm.is_empty() {
                return results;
            }
            let mut last_done_tx: Option<u32> = None;
            for p_idx in p_bm.iter() {
                let loc = self.posting_locs[p_idx as usize];
                let tx_u32 = loc.tx_idx.0;
                if last_done_tx == Some(tx_u32) {
                    continue;
                }
                if tx_bms.iter().any(|b| !b.contains(tx_u32)) {
                    last_done_tx = Some(tx_u32);
                    continue;
                }
                let tx = &self.transactions[loc.tx_idx.as_usize()];
                if filter.date_from.is_some_and(|from| tx.date < from)
                    || filter.date_to.is_some_and(|to| tx.date > to)
                {
                    last_done_tx = Some(tx_u32);
                    continue;
                }
                if let Some(status) = filter.status {
                    if tx.status != status {
                        last_done_tx = Some(tx_u32);
                        continue;
                    }
                }
                if let Some(kind) = filter.kind {
                    if tx.kind != kind {
                        last_done_tx = Some(tx_u32);
                        continue;
                    }
                }
                if let Some(ptag) = posting_tag_id {
                    if !tx.postings[loc.index_in_tx as usize].tag_ids.contains(&ptag) {
                        continue;
                    }
                }
                if let Some(ref mut matcher) = search_matcher {
                    if !self.transaction_matches_search(tx, matcher) {
                        last_done_tx = Some(tx_u32);
                        continue;
                    }
                }
                results.push(loc.tx_idx);
                last_done_tx = Some(tx_u32);
            }
            results.sort_unstable_by_key(|&idx| {
                let tx = &self.transactions[idx.as_usize()];
                SortKey::new(tx.date, KindOrder::Transaction, tx.id)
            });
            return results;
        }

        if let Some((&driver, secondaries)) = tx_bms.split_first() {
            for tx_u32 in driver.iter() {
                if self.indexes.deleted_txs.contains(tx_u32) {
                    continue;
                }
                if secondaries.iter().any(|b| !b.contains(tx_u32)) {
                    continue;
                }
                let tx = &self.transactions[tx_u32 as usize];
                if filter.date_from.is_some_and(|from| tx.date < from)
                    || filter.date_to.is_some_and(|to| tx.date > to)
                {
                    continue;
                }
                if let Some(status) = filter.status {
                    if tx.status != status {
                        continue;
                    }
                }
                if let Some(kind) = filter.kind {
                    if tx.kind != kind {
                        continue;
                    }
                }
                if let Some(ref mut matcher) = search_matcher {
                    if !self.transaction_matches_search(tx, matcher) {
                        continue;
                    }
                }
                results.push(TxIdx(tx_u32));
            }
            results.sort_unstable_by_key(|&idx| {
                let tx = &self.transactions[idx.as_usize()];
                SortKey::new(tx.date, KindOrder::Transaction, tx.id)
            });
            return results;
        }

        // Unfiltered by inverted bitmaps: iterate `indexes.order` directly (live-only & canonical order!).
        for tx_idx in self.indexes.order_range_dates(filter.date_from, filter.date_to) {
            let tx = &self.transactions[tx_idx.as_usize()];
            if let Some(status) = filter.status {
                if tx.status != status {
                    continue;
                }
            }
            if let Some(kind) = filter.kind {
                if tx.kind != kind {
                    continue;
                }
            }
            if let Some(ref mut matcher) = search_matcher {
                if !self.transaction_matches_search(tx, matcher) {
                    continue;
                }
            }
            results.push(tx_idx);
        }

        results
    }

    /// Sum the register's filtered transactions in chronological (date, sequence, ID) order.
    /// Posting-scoped filters also restrict which legs contribute within a split transaction.
    pub fn register_account_balances<'a>(
        &self,
        filter: &RegisterFilter,
        ordered_matches: impl Iterator<Item = &'a Transaction>,
        page_ids: impl Iterator<Item = EntityId>,
    ) -> Result<Option<RegisterAccountBalances>, DecimalError> {
        let Some(account) = &filter.account_prefix else {
            return Ok(None);
        };
        let page_ids: HashSet<_> = page_ids.collect();
        let accounts: HashSet<_> = self
            .account_tree
            .subtree_account_ids(account)
            .into_iter()
            .collect();
        let payee = filter
            .payee
            .as_deref()
            .and_then(|name| self.symbols.get_payee(name));
        let tag = filter
            .tag
            .as_deref()
            .and_then(|name| self.symbols.get_tag(name));
        let link = filter
            .link
            .as_deref()
            .map(|name| name.trim().trim_start_matches('^'))
            .and_then(|name| self.symbols.get_link(name));
        let mut totals = BTreeMap::<&str, ExactDecimal>::new();
        let mut balances = RegisterAccountBalances::default();
        for tx in ordered_matches {
            // Transaction tags have already been checked by the register query. An inherited
            // effective tag qualifies every posting, while an explicit posting tag qualifies one leg.
            let required_tag = tag.filter(|id| match filter.tag_scope {
                TagFilterScope::Transaction => false,
                TagFilterScope::Effective => !tx.tag_ids.contains(id),
                TagFilterScope::Posting => true,
            });
            let on_page = page_ids.contains(&tx.id);
            // Net same-currency legs before adding the transaction to the subtree balance.
            let mut changes = BTreeMap::new();
            for posting in &tx.postings {
                if !accounts.contains(&posting.account_id)
                    || payee.is_some_and(|id| posting.payee_id != Some(id))
                    || required_tag.is_some_and(|id| !posting.tag_ids.contains(&id))
                    || link.is_some_and(|id| !posting.link_ids.contains(&id))
                {
                    continue;
                }
                let code = self
                    .symbols
                    .currency_code(posting.currency_id)
                    .expect("interned currency");
                let delta = changes.entry(code).or_insert(ExactDecimal::ZERO);
                *delta = delta.checked_add(posting.amount.sum())?;
            }
            let mut row = Vec::new();
            for (code, delta) in changes {
                let total = totals.entry(code).or_insert(ExactDecimal::ZERO);
                *total = total.checked_add(delta)?;
                if on_page {
                    row.push(CurrencyAmount {
                        currency: code.to_owned(),
                        amount: total.to_wire(),
                    });
                }
            }
            if on_page {
                balances.by_transaction.insert(tx.id, row);
            }
        }
        balances.final_balance = totals
            .into_iter()
            .map(|(code, total)| CurrencyAmount {
                currency: code.to_owned(),
                amount: total.to_wire(),
            })
            .collect();
        Ok(Some(balances))
    }

    /// Filter evaluated end-of-day assertions by date, account subtree, and fuzzy search.
    /// Assertions have no transaction or posting metadata, so those filters exclude them.
    pub fn query_balance_assertions(&self, filter: &RegisterFilter) -> Vec<&BalanceAssertionResult> {
        if filter.project.is_some()
            || filter.tag.is_some()
            || filter.payee.is_some()
            || filter.link.is_some()
            || filter.status.is_some()
            || filter.kind.is_some()
            || filter.tx_ids.is_some()
        {
            return Vec::new();
        }

        let mut search_matcher = filter.search_matcher();

        let mut results = Vec::new();
        for result in &self.balance_assertion_results {
            if filter.date_from.is_some_and(|from| result.date < from)
                || filter.date_to.is_some_and(|to| result.date > to)
            {
                continue;
            }
            if let Some(prefix) = filter.account_prefix.as_deref() {
                if result.account_name != prefix
                    && !result
                        .account_name
                        .strip_prefix(prefix)
                        .is_some_and(|rest| rest.starts_with(':'))
                {
                    continue;
                }
            }
            if let Some(matcher) = &mut search_matcher {
                if !matcher.matches(&result.account_name)
                    && !matcher.matches(&result.currency_code)
                    && !matcher.matches(&result.expected.to_string())
                    && !matcher.matches(&result.date.to_string())
                {
                    continue;
                }
            }
            results.push(result);
        }
        results
    }

    fn transaction_matches_search(&self, tx: &Transaction, matcher: &mut FuzzyMatcher) -> bool {
        if matcher.matches(&tx.memo) {
            return true;
        }
        if let Some(proj_id) = tx.project_id {
            if let Some(name) = self.symbols.project_name(proj_id) {
                if matcher.matches(name) {
                    return true;
                }
            }
        }
        for &tag_id in &tx.tag_ids {
            if let Some(t) = self.symbols.tag_name(tag_id) {
                if matcher.matches(t) {
                    return true;
                }
            }
        }
        for p in &tx.postings {
            if let Some(acc) = self.symbols.account_name(p.account_id) {
                if matcher.matches(acc) {
                    return true;
                }
            }
            if let Some(pid) = p.payee_id {
                if let Some(payee) = self.symbols.payee_name(pid) {
                    if matcher.matches(payee) {
                        return true;
                    }
                }
            }
            if let Some(ref memo) = p.memo {
                if matcher.matches(memo) {
                    return true;
                }
            }
            for &tag_id in &p.tag_ids {
                if let Some(t) = self.symbols.tag_name(tag_id) {
                    if matcher.matches(t) {
                        return true;
                    }
                }
            }
            for &link_id in &p.link_ids {
                if let Some(l) = self.symbols.link_name(link_id) {
                    if matcher.matches(l) || matcher.matches(&format!("^{l}")) {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// On-demand `nucleo-matcher` fuzzy search across active accounts, payees, tags, projects, and memos.
    pub fn fuzzy_search(&self, query: &str, limit: usize) -> Vec<FuzzyMatch> {
        run_fuzzy_search(
            &self.symbols,
            &self.accounts,
            &self.projects,
            &self.tag_metas,
            &self.indexes,
            &self.transactions,
            query,
            limit,
        )
    }

    /// Project P&L summary (§3.3): aggregates ONLY P&L postings (`Expenses` / `Income`) for the project,
    /// never mixing funding legs (`Assets` / `Liabilities`) into the net income/expense total.
    pub fn project_pnl_summary(&self, project_id: ProjectId) -> Result<AccountBalance, DecimalError> {
        let mut total = AccountBalance::empty();
        let Some(bm) = self.indexes.tx_by_project.get(&project_id) else {
            return Ok(total);
        };
        for tx_i in bm.iter() {
            if self.indexes.deleted_txs.contains(tx_i) {
                continue;
            }
            let tx = &self.transactions[tx_i as usize];
            for p in &tx.postings {
                if let Some(acc) = self.account(p.account_id) {
                    if acc.root_type.is_pnl() {
                        total.add_amount(p.currency_id, p.amount.sum())?;
                    }
                }
            }
        }
        Ok(total)
    }

    /// Posting-level `Payee` summary (§3.3): aggregates exact amounts of postings attributed to `payee_id`.
    pub fn payee_posting_summary(
        &self,
        payee_id: PayeeId,
        only_pnl: bool,
    ) -> Result<AccountBalance, DecimalError> {
        let mut total = AccountBalance::empty();
        let Some(bm) = self.indexes.postings_by_payee.get(&payee_id) else {
            return Ok(total);
        };
        for p_idx in bm.iter() {
            let Some((_, p)) = self.posting(PostingIdx(p_idx)) else {
                continue;
            };
            if only_pnl {
                if let Some(acc) = self.account(p.account_id) {
                    if !acc.root_type.is_pnl() {
                        continue;
                    }
                }
            }
            total.add_amount(p.currency_id, p.amount.sum())?;
        }
        Ok(total)
    }

    /// Posting-level effective tag summary (`tx.tags ∪ posting.tags`).
    pub fn effective_tag_posting_summary(
        &self,
        tag_id: TagId,
        only_pnl: bool,
    ) -> Result<AccountBalance, DecimalError> {
        let mut total = AccountBalance::empty();
        let Some(bm) = self.indexes.postings_by_tag.get(&tag_id) else {
            return Ok(total);
        };
        for p_idx in bm.iter() {
            let Some((_, p)) = self.posting(PostingIdx(p_idx)) else {
                continue;
            };
            if only_pnl {
                if let Some(acc) = self.account(p.account_id) {
                    if !acc.root_type.is_pnl() {
                        continue;
                    }
                }
            }
            total.add_amount(p.currency_id, p.amount.sum())?;
        }
        Ok(total)
    }

    // -----------------------------------------------------------------------
    // Atomic incremental recompute & tombstone toggle engine (§4.2)
    // -----------------------------------------------------------------------

    /// Prepare a disk-first edit without changing the published snapshot.
    pub fn prepare_delta(&self, delta: &LedgerDelta) -> Result<PreparedChange, Vec<Diagnostic>> {
        let mut symbols = self.symbols.clone();
        let change = self.plan_delta(delta, &mut symbols)?;
        Ok(self.prepared(Some(change), symbols))
    }

    /// Check a delta without publishing any part of it.
    pub fn validate_delta(&self, delta: &LedgerDelta) -> Result<(), Vec<Diagnostic>> {
        self.plan_delta(delta, &mut self.symbols.clone()).map(drop)
    }

    /// Apply immediately, using the same planner as disk-first edits. In this exclusive
    /// path compilation can intern names directly and roll them back if validation fails.
    pub fn apply_delta(&mut self, delta: LedgerDelta) -> Result<RecomputeStats, Vec<Diagnostic>> {
        let mut symbols = std::mem::take(&mut self.symbols);
        let lens = symbols.lens();
        let change = self.plan_delta(&delta, &mut symbols);
        if change.is_err() {
            symbols.truncate(lens);
        }
        self.symbols = symbols;
        Ok(self.commit_change(Some(change?)))
    }

    fn prepared(&self, change: Option<PlannedChange>, next_symbols: SymbolTable) -> PreparedChange {
        PreparedChange {
            revision: Arc::clone(&self.revision),
            base_symbols: self.symbols.clone(),
            next_symbols,
            change,
        }
    }

    /// Consume a prepared edit. A different or subsequently edited snapshot is rejected
    /// before any mutation. The workspace serializes writers across preparation and commit.
    pub fn commit_prepared(
        &mut self,
        prepared: PreparedChange,
    ) -> Result<RecomputeStats, &'static str> {
        if !Arc::ptr_eq(&self.revision, &prepared.revision) || self.symbols != prepared.base_symbols
        {
            return Err("ledger changed since this edit was prepared");
        }
        drop(prepared.revision);
        self.symbols = prepared.next_symbols;
        Ok(self.commit_change(prepared.change))
    }

    fn plan_delta(
        &self,
        delta: &LedgerDelta,
        symbols: &mut SymbolTable,
    ) -> Result<PlannedChange, Vec<Diagnostic>> {
        match delta {
            LedgerDelta::InsertTransaction(raw) | LedgerDelta::UpdateTransaction(raw) => {
                let remove = if matches!(delta, LedgerDelta::UpdateTransaction(_)) {
                    Some(self.live_slot(raw.id, "update")?)
                } else {
                    self.require_unused_id(raw.id, raw.date)?;
                    None
                };
                let tx = compile_transaction(
                    raw,
                    symbols,
                    &self.accounts,
                    &self.account_by_id,
                    &self.project_by_id,
                )?;
                let slot = self.check_append_capacity(tx.postings.len())?;
                let is_tail = remove.is_none()
                    && self.indexes.order.last_key_value().is_none_or(|(last, _)| {
                        *last < SortKey::new(tx.date, KindOrder::Transaction, tx.id)
                    });
                self.plan_transactions(remove, Some((slot, Cow::Owned(tx))), symbols, is_tail)
            }
            LedgerDelta::DeleteTransaction(id) => {
                let remove = self.live_slot(*id, "delete")?;
                self.plan_transactions(Some(remove), None, symbols, false)
            }
            LedgerDelta::InsertBalanceAssertion(raw) => {
                self.require_unused_id(raw.id, raw.date)?;
                self.plan_assertion(None, Some(raw), symbols)
            }
            LedgerDelta::UpdateBalanceAssertion(raw) => {
                let pos = self.assertion_position(raw.id, "update")?;
                self.plan_assertion(Some(pos), Some(raw), symbols)
            }
            LedgerDelta::DeleteBalanceAssertion(id) => {
                let pos = self.assertion_position(*id, "delete")?;
                self.plan_assertion(Some(pos), None, symbols)
            }
        }
    }

    fn require_unused_id(&self, id: EntityId, date: NaiveDate) -> Result<(), Vec<Diagnostic>> {
        if self.entity_ids.contains(&id) {
            return Err(vec![Diagnostic::error(
                DiagnosticCode::DuplicateId,
                format!("duplicate entity id {id} across workspace"),
            )
            .with_entity(id)
            .with_date(date)]);
        }
        Ok(())
    }

    fn live_slot(&self, id: EntityId, action: &str) -> Result<TxIdx, Vec<Diagnostic>> {
        self.indexes.tx_idx_by_id.get(&id).copied().ok_or_else(|| {
            vec![Diagnostic::error(
                DiagnosticCode::EntityNotFound,
                format!("transaction {id} not found for {action}"),
            )
            .with_entity(id)]
        })
    }

    fn assertion_position(&self, id: EntityId, action: &str) -> Result<usize, Vec<Diagnostic>> {
        self.balance_assertions
            .iter()
            .position(|b| b.id == id)
            .ok_or_else(|| {
                vec![Diagnostic::error(
                    DiagnosticCode::EntityNotFound,
                    format!("balance assertion {id} not found for {action}"),
                )
                .with_entity(id)]
            })
    }

    fn plan_assertion(
        &self,
        old: Option<usize>,
        raw: Option<&RawBalanceAssertion>,
        symbols: &mut SymbolTable,
    ) -> Result<PlannedChange, Vec<Diagnostic>> {
        let mut assertions = self.balance_assertions.clone();
        let previous = old.map(|pos| assertions.remove(pos));
        let (id, dirty_date) = if let Some(raw) = raw {
            let compiled =
                compile_balance_assertion(raw, symbols, &self.accounts, &self.account_by_id)?;
            let pos = assertions.partition_point(|a| (a.date, a.id) < (compiled.date, compiled.id));
            assertions.insert(pos, compiled);
            (raw.id, previous.map_or(raw.date, |a| a.date.min(raw.date)))
        } else {
            let removed = previous.expect("a deletion has an existing assertion");
            (removed.id, removed.date)
        };
        let (assertion_results, assertions_recomputed) = evaluate_assertions_with_overlay(
            &self.transactions,
            &self.indexes,
            &self.checkpoints,
            None,
            TransactionOverlay::default(),
            symbols,
            &assertions,
            &self.balance_assertion_results,
            dirty_date,
        )?;
        Ok(PlannedChange {
            edit: PlannedEdit::Assertions {
                assertions,
                id,
                delete: raw.is_none(),
            },
            assertion_results,
            stats: RecomputeStats {
                dirty_date,
                used_tail_fast_path: old.is_none(),
                checkpoints_recomputed: 0,
                assertions_recomputed,
                removed_tx_idx: None,
                added_tx_idx: None,
            },
        })
    }

    pub fn validate_toggle_tx_change(
        &self,
        remove: Option<TxIdx>,
        add: Option<TxIdx>,
    ) -> Result<(), Vec<Diagnostic>> {
        self.plan_toggle(remove, add).map(drop)
    }

    /// Prepare a tombstone/restore operation against the current snapshot.
    pub fn prepare_toggle_tx_change(
        &self,
        remove: Option<TxIdx>,
        add: Option<TxIdx>,
    ) -> Result<PreparedChange, Vec<Diagnostic>> {
        Ok(self.prepared(self.plan_toggle(remove, add)?, self.symbols.clone()))
    }

    /// Immediately tombstone and/or restore existing transaction slots.
    pub fn toggle_tx_change(
        &mut self,
        remove: Option<TxIdx>,
        add: Option<TxIdx>,
    ) -> Result<RecomputeStats, Vec<Diagnostic>> {
        let change = self.plan_toggle(remove, add)?;
        Ok(self.commit_change(change))
    }

    fn plan_toggle(
        &self,
        remove: Option<TxIdx>,
        add: Option<TxIdx>,
    ) -> Result<Option<PlannedChange>, Vec<Diagnostic>> {
        if remove.is_none() && add.is_none() {
            return Ok(None);
        }
        if let Some(r) = remove {
            let Some(tx) = self.transactions.get(r.as_usize()) else {
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::EntityNotFound,
                    format!("transaction slot {} out of bounds for tombstone", r.0),
                )]);
            };
            if self.indexes.is_tx_deleted(r) {
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::EntityNotFound,
                    format!("transaction slot {} is already tombstoned", r.0),
                )
                .with_entity(tx.id)]);
            }
        }

        let add_tx = match add {
            Some(a) => {
                let Some(tx) = self.transactions.get(a.as_usize()) else {
                    return Err(vec![Diagnostic::error(
                        DiagnosticCode::EntityNotFound,
                        format!("transaction slot {} out of bounds for restore", a.0),
                    )]);
                };
                if !self.indexes.is_tx_deleted(a) {
                    return Err(vec![Diagnostic::error(
                        DiagnosticCode::DuplicateId,
                        format!("transaction slot {} is already live", a.0),
                    )
                    .with_entity(tx.id)]);
                }
                if tx
                    .project_id
                    .is_some_and(|id| !self.project_by_id.contains_key(&id))
                {
                    return Err(vec![Diagnostic::error(
                        DiagnosticCode::UnknownProject,
                        format!(
                            "cannot restore transaction {} with an unregistered project",
                            tx.id
                        ),
                    )
                    .with_entity(tx.id)
                    .with_date(tx.date)]);
                }
                let same_id_as_removed =
                    remove.is_some_and(|idx| self.transactions[idx.as_usize()].id == tx.id);
                if !same_id_as_removed && self.entity_ids.contains(&tx.id) {
                    return Err(vec![Diagnostic::error(
                        DiagnosticCode::DuplicateId,
                        format!("cannot restore transaction {}: id already exists", tx.id),
                    )
                    .with_entity(tx.id)
                    .with_date(tx.date)]);
                }
                Some((a, Cow::Borrowed(tx)))
            }
            None => None,
        };

        self.plan_transactions(remove, add_tx, &self.symbols, true)
            .map(Some)
    }

    fn plan_transactions(
        &self,
        remove: Option<TxIdx>,
        add: Option<(TxIdx, Cow<'_, Transaction>)>,
        symbols: &SymbolTable,
        is_tail: bool,
    ) -> Result<PlannedChange, Vec<Diagnostic>> {
        let remove_pair = remove.map(|idx| (idx, &self.transactions[idx.as_usize()]));
        let add_tx = add.as_ref().map(|(_, tx)| tx.as_ref());
        let dirty_date = match (remove_pair, add_tx) {
            (Some((_, r)), Some(a)) => r.date.min(a.date),
            (Some((_, r)), None) => r.date,
            (None, Some(a)) => a.date,
            (None, None) => unreachable!(),
        };

        let trading_plan = plan_trading_account_changes(
            remove_pair.map(|(_, tx)| tx),
            add_tx,
            &self.trading_refcounts,
            &self.balance_assertions,
            &self.accounts,
            &self.account_by_id,
        )?;

        let cp_patch = plan_checkpoint_delta(&self.checkpoints, &self.indexes, remove_pair, add_tx)
            .map_err(|e| {
                vec![Diagnostic::error(
                    DiagnosticCode::ArithmeticOverflow,
                    format!("overflow recomputing checkpoints: {e}"),
                )]
            })?;

        let (next_assertion_results, assertions_recomputed) = evaluate_assertions_with_overlay(
            &self.transactions,
            &self.indexes,
            &self.checkpoints,
            Some(&cp_patch),
            TransactionOverlay::new(remove.as_slice(), add_tx.as_slice()),
            symbols,
            &self.balance_assertions,
            &self.balance_assertion_results,
            dirty_date,
        )?;

        Ok(PlannedChange {
            stats: RecomputeStats {
                dirty_date,
                used_tail_fast_path: is_tail,
                checkpoints_recomputed: cp_patch.changes.len(),
                assertions_recomputed,
                removed_tx_idx: remove,
                added_tx_idx: add.as_ref().map(|(slot, _)| *slot),
            },
            edit: PlannedEdit::Transactions {
                appended: match add {
                    Some((_, Cow::Owned(tx))) => Some(tx),
                    _ => None,
                },
                trading: trading_plan,
                checkpoints: cp_patch,
            },
            assertion_results: next_assertion_results,
        })
    }

    fn commit_change(&mut self, change: Option<PlannedChange>) -> RecomputeStats {
        let Some(change) = change else {
            return RecomputeStats {
                dirty_date: NaiveDate::MIN,
                used_tail_fast_path: true,
                checkpoints_recomputed: 0,
                assertions_recomputed: 0,
                removed_tx_idx: None,
                added_tx_idx: None,
            };
        };
        Arc::make_mut(&mut self.revision);
        let stats = change.stats;
        match change.edit {
            PlannedEdit::Transactions {
                appended,
                trading,
                checkpoints,
            } => {
                self.commit_transaction_edits(
                    stats.removed_tx_idx,
                    stats.added_tx_idx.map(|slot| (slot, appended)),
                    trading,
                    checkpoints,
                );
            }
            PlannedEdit::TransactionBatch(batch) => {
                self.commit_transaction_edits(
                    batch.removed,
                    batch.added,
                    batch.trading,
                    batch.checkpoints,
                );
            }
            PlannedEdit::Assertions {
                assertions,
                id,
                delete,
            } => {
                if delete {
                    self.entity_ids.remove(&id);
                } else {
                    self.entity_ids.insert(id);
                }
                self.balance_assertions = assertions;
            }
        }
        self.balance_assertion_results = change.assertion_results;
        stats
    }

    fn commit_transaction_edits(
        &mut self,
        removed: impl IntoIterator<Item = TxIdx>,
        added: impl IntoIterator<Item = (TxIdx, Option<Transaction>)>,
        trading: Option<Box<TradingAccountPlan>>,
        checkpoints: CheckpointPatch,
    ) {
        if let Some(plan) = trading {
            let changed = commit_trading_account_changes(
                &plan,
                &self.symbols,
                &mut self.trading_refcounts,
                &mut self.accounts,
                &mut self.account_by_id,
            );
            if changed {
                self.account_tree = AccountTree::build(&self.accounts);
            }
        }
        for slot in removed {
            let tx = &self.transactions[slot.as_usize()];
            self.indexes.tombstone_tx(slot, tx);
            self.entity_ids.remove(&tx.id);
        }
        for (slot, appended) in added {
            if let Some(tx) = appended {
                self.entity_ids.insert(tx.id);
                self.indexes
                    .index_transaction(slot, &tx, &mut self.posting_locs);
                self.transactions.push(tx);
            } else {
                let tx = &self.transactions[slot.as_usize()];
                self.indexes.restore_tx(slot, tx);
                self.entity_ids.insert(tx.id);
            }
        }
        commit_checkpoint_patch(&mut self.checkpoints, checkpoints);
    }

    fn check_append_capacity(&self, new_postings: usize) -> Result<TxIdx, Vec<Diagnostic>> {
        let tx_idx = TxIdx(u32::try_from(self.transactions.len()).map_err(|_| {
            vec![Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                "transaction count exceeds u32::MAX",
            )]
        })?);
        let next_posting_count = self
            .posting_locs
            .len()
            .checked_add(new_postings)
            .ok_or_else(|| {
                vec![Diagnostic::error(
                    DiagnosticCode::ArithmeticOverflow,
                    "posting count overflow",
                )]
            })?;
        if u32::try_from(next_posting_count).is_err() {
            return Err(vec![Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                "posting count exceeds u32::MAX",
            )]);
        }
        Ok(tx_idx)
    }

    /// Export user-declared accounts (excluding implicit `Equity:Trading:*` system accounts).
    pub fn raw_accounts(&self) -> Vec<RawAccount> {
        self.accounts
            .iter()
            .filter(|a| !a.is_system_trading)
            .map(|a| RawAccount {
                name: a.name.clone(),
                root_type: a.root_type,
                open_date: a.open_date,
                close_date: a.close_date,
                allowed_currencies: a.allowed_currencies.as_ref().map(|ccys| {
                    ccys.iter()
                        .filter_map(|&cid| self.symbols.currency_code(cid).map(str::to_owned))
                        .collect()
                }),
                on_budget: a.on_budget,
            })
            .collect()
    }

    /// Export declared projects back into `RawProject` form.
    pub fn raw_projects(&self) -> Vec<RawProject> {
        self.projects
            .iter()
            .map(|p| RawProject {
                name: p.name.clone(),
                status: p.status,
                start_date: p.start_date,
                end_date: p.end_date,
                description: p.description.clone(),
            })
            .collect()
    }

    /// Export declared tag metadata back into `RawTagMeta` form.
    pub fn raw_tags(&self) -> Vec<RawTagMeta> {
        self.tag_metas
            .iter()
            .map(|t| RawTagMeta {
                name: t.name.clone(),
                color: t.color.clone(),
                group: t.group.clone(),
                description: t.description.clone(),
            })
            .collect()
    }

    /// Convert a single compiled `BalanceAssertion` back into `RawBalanceAssertion`.
    pub fn balance_assertion_to_raw(&self, ba: &BalanceAssertion) -> RawBalanceAssertion {
        RawBalanceAssertion {
            id: ba.id,
            date: ba.date,
            account: self
                .symbols
                .account_name(ba.account_id)
                .unwrap_or_default()
                .to_owned(),
            amount: ba.amount,
            currency: self
                .symbols
                .currency_code(ba.currency_id)
                .unwrap_or_default()
                .to_owned(),
        }
    }

    /// Convert a single compiled `FxRate` back into `RawFxRate`.
    pub fn fx_rate_to_raw(&self, fx: &FxRate) -> RawFxRate {
        RawFxRate {
            date: fx.date,
            base: self
                .symbols
                .currency_code(fx.base_currency)
                .unwrap_or_default()
                .to_owned(),
            quote: self
                .symbols
                .currency_code(fx.quote_currency)
                .unwrap_or_default()
                .to_owned(),
            rate: fx.rate,
            source: None,
        }
    }

    /// Export all compiled FX rates back into `RawFxRate` records.
    pub fn raw_fx_rates(&self) -> Vec<RawFxRate> {
        self.fx_rates
            .iter()
            .map(|fx| self.fx_rate_to_raw(fx))
            .collect()
    }

    pub fn raw_budget_project_caps(&self) -> Vec<RawProjectBudgetCap> {
        self.budget_project_caps.clone()
    }

    pub fn raw_budget_envelopes(&self) -> Vec<RawBudgetEnvelope> {
        self.budget_envelopes.clone()
    }

    pub fn raw_budget_allocations(&self) -> Vec<RawBudgetAllocation> {
        self.budget_allocations.clone()
    }

    /// Export current compiled ledger state back into uninterned `LedgerData`
    /// (including normalized auto-generated `Equity:Trading:*` postings).
    pub fn to_raw_data(&self) -> LedgerData {
        let accounts = self.raw_accounts();
        let projects = self.raw_projects();
        let tags = self.raw_tags();

        let transactions = self
            .live_transactions()
            .map(|tx| self.transaction_to_raw(tx))
            .collect();

        let balance_assertions = self
            .balance_assertions
            .iter()
            .map(|ba| self.balance_assertion_to_raw(ba))
            .collect();

        let fx_rates = self.raw_fx_rates();

        LedgerData {
            accounts,
            projects,
            tags,
            transactions,
            balance_assertions,
            fx_rates,
            budget_start_date: self.budget_start_date,
            budget_project_caps: self.budget_project_caps.clone(),
            budget_envelopes: self.budget_envelopes.clone(),
            budget_allocations: self.budget_allocations.clone(),
            budget_resolutions: self.budget_resolutions.clone(),
        }
    }

    /// Convert a single compiled `Transaction` back into `RawTransaction` (with string names).
    pub fn transaction_to_raw(&self, tx: &Transaction) -> RawTransaction {
        RawTransaction {
            id: tx.id,
            date: tx.date,
            kind: tx.kind,
            status: tx.status,
            seq: tx.seq,
            project: tx
                .project_id
                .and_then(|pid| self.symbols.project_name(pid).map(str::to_owned)),
            tags: tx
                .tag_ids
                .iter()
                .filter_map(|&tid| self.symbols.tag_name(tid).map(str::to_owned))
                .collect(),
            memo: tx.memo.clone(),
            postings: tx
                .postings
                .iter()
                .map(|p| RawPosting {
                    account: self
                        .symbols
                        .account_name(p.account_id)
                        .unwrap_or_default()
                        .to_owned(),
                    amount: p.amount.clone(),
                    currency: self
                        .symbols
                        .currency_code(p.currency_id)
                        .unwrap_or_default()
                        .to_owned(),
                    payee: p
                        .payee_id
                        .and_then(|pid| self.symbols.payee_name(pid).map(str::to_owned)),
                    tags: p
                        .tag_ids
                        .iter()
                        .filter_map(|&tid| self.symbols.tag_name(tid).map(str::to_owned))
                        .collect(),
                    links: p
                        .link_ids
                        .iter()
                        .filter_map(|&lid| self.symbols.link_name(lid).map(str::to_owned))
                        .collect(),
                    memo: p.memo.clone(),
                    auto_trading: p.auto_trading,
                })
                .collect(),
        }
    }

    /// Helper: format a `WireDecimal` balance summary for a specific account at `date`.
    pub fn resolved_wire_balances_at(
        &self,
        account_id: AccountId,
        date: NaiveDate,
    ) -> Result<BTreeMap<String, WireDecimal>, DecimalError> {
        let bal = self.balance_at(account_id, date)?;
        let mut out = BTreeMap::new();
        for (ccy_id, amt) in bal.iter() {
            if let Some(code) = self.symbols.currency_code(ccy_id) {
                out.insert(code.to_owned(), amt.to_wire());
            }
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Internal pure validation, balance replay, & compilation helpers
// ---------------------------------------------------------------------------

struct CheckpointPatch {
    /// `Some(cp)` = insert/replace checkpoint for `YearMonth`; `None` = drop now-empty month.
    changes: BTreeMap<YearMonth, Option<MonthCheckpoint>>,
}

/// Group posting amounts by `(AccountId, CurrencyId)` for exact single-tx checkpoint delta updates.
fn aggregate_tx_postings(
    tx: &Transaction,
) -> Result<BTreeMap<(AccountId, CurrencyId), ExactDecimal>, DecimalError> {
    let mut totals: BTreeMap<(AccountId, CurrencyId), ExactDecimal> = BTreeMap::new();
    for p in &tx.postings {
        let entry = totals
            .entry((p.account_id, p.currency_id))
            .or_insert(ExactDecimal::ZERO);
        *entry = entry.checked_add(p.amount.sum())?;
    }
    totals.retain(|_, v| !v.is_zero());
    Ok(totals)
}

/// Compute an atomic, non-mutating `O(months_after × postings)` checkpoint delta patch for
/// removing `remove` and/or adding `add`.
fn plan_checkpoint_delta(
    checkpoints: &BTreeMap<YearMonth, MonthCheckpoint>,
    indexes: &InvertedIndexes,
    remove: Option<(TxIdx, &Transaction)>,
    add: Option<&Transaction>,
) -> Result<CheckpointPatch, DecimalError> {
    let mut changes: BTreeMap<YearMonth, Option<MonthCheckpoint>> = BTreeMap::new();
    if remove.is_none() && add.is_none() {
        return Ok(CheckpointPatch { changes });
    }

    let rem_ym = remove.map(|(_, tx)| YearMonth::from_date(tx.date));
    let add_ym = add.map(|tx| YearMonth::from_date(tx.date));

    let rem_totals = match remove {
        Some((_, tx)) => aggregate_tx_postings(tx)?,
        None => BTreeMap::new(),
    };
    let add_totals = match add {
        Some(tx) => aggregate_tx_postings(tx)?,
        None => BTreeMap::new(),
    };

    let drop_rem_ym = match (remove, rem_ym) {
        (Some((rem_idx, _)), Some(rym)) => {
            if add_ym == Some(rym) {
                false
            } else {
                !indexes
                    .order_range_dates(Some(rym.start_date()), Some(rym.end_date()))
                    .any(|idx| idx != rem_idx)
            }
        }
        _ => false,
    };

    let create_add_ym = add_ym.is_some_and(|aym| !checkpoints.contains_key(&aym));

    if drop_rem_ym {
        if let Some(rym) = rem_ym {
            changes.insert(rym, None);
        }
    }

    let dirty_ym = match (rem_ym, add_ym) {
        (Some(r), Some(a)) => r.min(a),
        (Some(r), None) => r,
        (None, Some(a)) => a,
        (None, None) => unreachable!(),
    };

    // Collect every surviving month >= dirty_ym in ascending YearMonth order.
    let mut target_months: Vec<YearMonth> = checkpoints
        .range(dirty_ym..)
        .map(|(&ym, _)| ym)
        .filter(|&ym| !(drop_rem_ym && rem_ym == Some(ym)))
        .collect();
    if create_add_ym {
        if let Some(aym) = add_ym {
            let pos = target_months.partition_point(|&m| m < aym);
            target_months.insert(pos, aym);
        }
    }

    // Collect affected accounts for each combination of (apply_rem, apply_add).
    let rem_accounts: HashSet<AccountId> = rem_totals.keys().map(|&(a, _)| a).collect();
    let add_accounts: HashSet<AccountId> = add_totals.keys().map(|&(a, _)| a).collect();
    let both_accounts: HashSet<AccountId> = rem_accounts.union(&add_accounts).copied().collect();

    for ym in target_months {
        let apply_rem = rem_ym.is_some_and(|rym| rym <= ym);
        let apply_add = add_ym.is_some_and(|aym| aym <= ym);
        let is_new_month = create_add_ym && add_ym == Some(ym);

        let base_map_opt: Option<&BalanceMap> = if let Some(cp) = checkpoints.get(&ym) {
            Some(cp.balances.as_ref())
        } else {
            // Newly created month: inherit cumulative balance from the latest checkpoint strictly before `ym`.
            checkpoints
                .range(..ym)
                .next_back()
                .map(|(_, cp)| cp.balances.as_ref())
        };

        let touched_accounts = match (apply_rem, apply_add) {
            (true, true) => &both_accounts,
            (true, false) => &rem_accounts,
            (false, true) => &add_accounts,
            (false, false) => continue,
        };

        let mut updated_accounts: Vec<(AccountId, AccountBalance)> =
            Vec::with_capacity(touched_accounts.len());
        let mut any_changed = is_new_month;

        for &acc_id in touched_accounts {
            let orig_bal = base_map_opt
                .and_then(|m| m.get(&acc_id))
                .map(|arc| (**arc).clone())
                .unwrap_or_default();
            let mut next_bal = orig_bal.clone();

            match (apply_rem, apply_add) {
                (true, false) => {
                    for (&(a, ccy), &amt) in &rem_totals {
                        if a == acc_id {
                            next_bal.sub_amount(ccy, amt)?;
                        }
                    }
                }
                (false, true) => {
                    for (&(a, ccy), &amt) in &add_totals {
                        if a == acc_id {
                            next_bal.add_amount(ccy, amt)?;
                        }
                    }
                }
                (true, true) => {
                    let mut ccys: HashSet<CurrencyId> = HashSet::new();
                    for &(a, ccy) in rem_totals.keys().chain(add_totals.keys()) {
                        if a == acc_id {
                            ccys.insert(ccy);
                        }
                    }
                    for ccy in ccys {
                        let r = rem_totals
                            .get(&(acc_id, ccy))
                            .copied()
                            .unwrap_or(ExactDecimal::ZERO);
                        let a = add_totals
                            .get(&(acc_id, ccy))
                            .copied()
                            .unwrap_or(ExactDecimal::ZERO);
                        if let Ok(net) = a.checked_sub(r) {
                            if !net.is_zero() {
                                next_bal.add_amount(ccy, net)?;
                            }
                        } else {
                            // Opposite-sign extreme i128 values where `a - r` overflows: apply sequentially.
                            next_bal.sub_amount(ccy, r)?;
                            next_bal.add_amount(ccy, a)?;
                        }
                    }
                }
                (false, false) => {}
            }

            if next_bal != orig_bal {
                any_changed = true;
                updated_accounts.push((acc_id, next_bal));
            }
        }

        if any_changed {
            let mut next_map = base_map_opt.cloned().unwrap_or_default();
            for (acc_id, bal) in updated_accounts {
                if bal.is_empty() {
                    next_map.remove(&acc_id);
                } else {
                    next_map.insert(acc_id, Arc::new(bal));
                }
            }
            changes.insert(
                ym,
                Some(MonthCheckpoint {
                    year_month: ym,
                    end_date: ym.end_date(),
                    balances: Arc::new(next_map),
                }),
            );
        }
    }

    Ok(CheckpointPatch { changes })
}

fn commit_checkpoint_patch(
    checkpoints: &mut BTreeMap<YearMonth, MonthCheckpoint>,
    patch: CheckpointPatch,
) {
    for (ym, entry) in patch.changes {
        match entry {
            Some(cp) => {
                checkpoints.insert(ym, cp);
            }
            None => {
                checkpoints.remove(&ym);
            }
        }
    }
}

fn checkpoint_on_or_before(
    checkpoints: &BTreeMap<YearMonth, MonthCheckpoint>,
    date: NaiveDate,
) -> Option<&MonthCheckpoint> {
    let ym = YearMonth::from_date(date);
    if let Some(cp) = checkpoints.get(&ym) {
        if cp.end_date <= date {
            return Some(cp);
        }
    }
    checkpoints.range(..ym).next_back().map(|(_, cp)| cp)
}

fn checkpoint_on_or_before_overlay<'a>(
    checkpoints: &'a BTreeMap<YearMonth, MonthCheckpoint>,
    patch: Option<&'a CheckpointPatch>,
    date: NaiveDate,
) -> Option<&'a MonthCheckpoint> {
    let Some(patch) = patch else {
        return checkpoint_on_or_before(checkpoints, date);
    };

    let ym = YearMonth::from_date(date);
    if ym.end_date() <= date {
        match patch.changes.get(&ym) {
            Some(Some(cp)) => return Some(cp),
            Some(None) => {} // Deleted in overlay; fall through to earlier months.
            None => {
                if let Some(cp) = checkpoints.get(&ym) {
                    return Some(cp);
                }
            }
        }
    }

    // Latest surviving base checkpoint strictly before `ym` (with overlay replacement if patched).
    let base_best: Option<(YearMonth, &'a MonthCheckpoint)> = checkpoints
        .range(..ym)
        .rev()
        .find_map(|(&k, cp)| match patch.changes.get(&k) {
            Some(None) => None,
            Some(Some(patched_cp)) => Some((k, patched_cp)),
            None => Some((k, cp)),
        });

    // Latest newly-inserted or patched checkpoint strictly before `ym`.
    let patch_best: Option<(YearMonth, &'a MonthCheckpoint)> = patch
        .changes
        .range(..ym)
        .rev()
        .find_map(|(&k, opt)| opt.as_ref().map(|cp| (k, cp)));

    match (base_best, patch_best) {
        (Some((bk, bcp)), Some((pk, pcp))) => {
            if pk >= bk {
                Some(pcp)
            } else {
                Some(bcp)
            }
        }
        (Some((_, bcp)), None) => Some(bcp),
        (None, Some((_, pcp))) => Some(pcp),
        (None, None) => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn balance_at_with_overlay(
    transactions: &[Transaction],
    indexes: &InvertedIndexes,
    checkpoints: &BTreeMap<YearMonth, MonthCheckpoint>,
    cp_patch: Option<&CheckpointPatch>,
    overlay: TransactionOverlay<'_>,
    account_id: AccountId,
    date: NaiveDate,
) -> Result<AccountBalance, DecimalError> {
    let (mut bal, replay_after) = match checkpoint_on_or_before_overlay(checkpoints, cp_patch, date)
    {
        Some(cp) => (
            cp.balances
                .get(&account_id)
                .map(|arc| (**arc).clone())
                .unwrap_or_default(),
            Some(cp.end_date),
        ),
        None => (AccountBalance::empty(), None),
    };

    if replay_after.is_some_and(|after_date| after_date >= date) {
        return Ok(bal);
    }

    for tx in overlay.transactions_in_range(transactions, indexes, replay_after, date) {
        for p in &tx.postings {
            if p.account_id == account_id {
                bal.add_amount(p.currency_id, p.amount.sum())?;
            }
        }
    }

    Ok(bal)
}

/// Pure, non-mutating End-of-Day balance assertion evaluator used before committing any delta.
///
/// Preserves existing results strictly before `dirty_date` (when `existing_results` is aligned),
/// and recomputes every assertion on `date >= dirty_date`.
#[allow(clippy::too_many_arguments)]
fn evaluate_assertions_with_overlay(
    transactions: &[Transaction],
    indexes: &InvertedIndexes,
    checkpoints: &BTreeMap<YearMonth, MonthCheckpoint>,
    cp_patch: Option<&CheckpointPatch>,
    overlay: TransactionOverlay<'_>,
    symbols: &SymbolTable,
    balance_assertions: &[BalanceAssertion],
    existing_results: &[BalanceAssertionResult],
    dirty_date: NaiveDate,
) -> Result<(Vec<BalanceAssertionResult>, usize), Vec<Diagnostic>> {
    let start = balance_assertions.partition_point(|ba| ba.date < dirty_date);
    let keep_len = start.min(existing_results.len());

    let mut out = Vec::with_capacity(balance_assertions.len());
    out.extend_from_slice(&existing_results[..keep_len]);

    let mut recomputed = 0usize;
    for ba in &balance_assertions[keep_len..] {
        let bal = balance_at_with_overlay(
            transactions,
            indexes,
            checkpoints,
            cp_patch,
            overlay,
            ba.account_id,
            ba.date,
        )
        .map_err(|e| {
            vec![Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow computing balance for assertion {}: {e}", ba.id),
            )
            .with_entity(ba.id)
            .with_date(ba.date)]
        })?;
        let actual = bal.get(ba.currency_id);
        let difference = actual.checked_sub(ba.amount).map_err(|e| {
            vec![Diagnostic::error(
                DiagnosticCode::ArithmeticOverflow,
                format!("overflow computing difference for assertion {}: {e}", ba.id),
            )
            .with_entity(ba.id)
            .with_date(ba.date)]
        })?;
        let passed = difference.is_zero();
        out.push(BalanceAssertionResult {
            id: ba.id,
            date: ba.date,
            account_id: ba.account_id,
            account_name: symbols
                .account_name(ba.account_id)
                .unwrap_or("<unknown>")
                .to_owned(),
            currency_id: ba.currency_id,
            currency_code: symbols
                .currency_code(ba.currency_id)
                .unwrap_or("<unknown>")
                .to_owned(),
            expected: ba.amount,
            actual,
            difference,
            passed,
        });
        recomputed += 1;
    }

    Ok((out, recomputed))
}

struct TradingAccountPlan {
    dec: HashMap<AccountId, usize>,
    inc: HashMap<AccountId, usize>,
    to_remove: HashSet<AccountId>,
    to_restore: Vec<AccountId>,
}

/// Plan O(postings + assertions) implicit `Equity:Trading:<CCY>` lifecycle updates using `trading_refcounts`.
///
/// Rejects if pruning a trading account would leave any `BalanceAssertion` dangling.
fn plan_trading_account_changes<'a>(
    removed: impl IntoIterator<Item = &'a Transaction>,
    added: impl IntoIterator<Item = &'a Transaction>,
    trading_refcounts: &HashMap<AccountId, usize>,
    assertions: &[BalanceAssertion],
    accounts: &[Account],
    account_by_id: &HashMap<AccountId, usize>,
) -> Result<Option<Box<TradingAccountPlan>>, Vec<Diagnostic>> {
    let mut dec: HashMap<AccountId, usize> = HashMap::new();
    for tx in removed {
        for p in &tx.postings {
            if p.auto_trading {
                *dec.entry(p.account_id).or_insert(0) += 1;
            }
        }
    }

    let mut to_restore = Vec::new();
    let mut inc: HashMap<AccountId, usize> = HashMap::new();
    for tx in added {
        for p in &tx.postings {
            if p.auto_trading {
                let count = inc.entry(p.account_id).or_default();
                if *count == 0 && !account_by_id.contains_key(&p.account_id) {
                    to_restore.push(p.account_id);
                }
                *count += 1;
            }
        }
    }

    if dec.is_empty() && inc.is_empty() {
        return Ok(None);
    }

    let mut to_remove: HashSet<AccountId> = HashSet::new();
    for (&acc_id, &d) in &dec {
        let cur = trading_refcounts.get(&acc_id).copied().unwrap_or(0);
        let a = inc.get(&acc_id).copied().unwrap_or(0);
        if cur > 0 && cur.saturating_sub(d) + a == 0 {
            if let Some(&idx) = account_by_id.get(&acc_id) {
                if accounts[idx].is_system_trading {
                    to_remove.insert(acc_id);
                }
            }
        }
    }

    if !to_remove.is_empty() {
        for ba in assertions {
            if to_remove.contains(&ba.account_id) {
                let acc_name = account_by_id
                    .get(&ba.account_id)
                    .map(|&i| accounts[i].name.as_str())
                    .unwrap_or("<unknown>");
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::UnknownAccount,
                    format!(
                        "cannot remove last exchange referencing implicit trading account '{acc_name}' while balance assertion {} depends on it",
                        ba.id
                    ),
                )
                .with_entity(ba.id)
                .with_account(acc_name)
                .with_date(ba.date)]);
            }
        }
    }

    Ok(Some(Box::new(TradingAccountPlan {
        dec,
        inc,
        to_remove,
        to_restore,
    })))
}

fn commit_trading_account_changes(
    plan: &TradingAccountPlan,
    symbols: &SymbolTable,
    trading_refcounts: &mut HashMap<AccountId, usize>,
    accounts: &mut Vec<Account>,
    account_by_id: &mut HashMap<AccountId, usize>,
) -> bool {
    for (&acc_id, &d) in &plan.dec {
        if let Some(cnt) = trading_refcounts.get_mut(&acc_id) {
            *cnt = cnt.saturating_sub(d);
            if *cnt == 0 {
                trading_refcounts.remove(&acc_id);
            }
        }
    }
    for (&acc_id, &a) in &plan.inc {
        *trading_refcounts.entry(acc_id).or_insert(0) += a;
    }

    let mut accounts_changed = false;
    if !plan.to_remove.is_empty() {
        accounts.retain(|acc| !plan.to_remove.contains(&acc.id));
        account_by_id.clear();
        for (idx, acc) in accounts.iter().enumerate() {
            account_by_id.insert(acc.id, idx);
        }
        accounts_changed = true;
    }

    for &acc_id in &plan.to_restore {
        if let std::collections::hash_map::Entry::Vacant(e) = account_by_id.entry(acc_id) {
            if let Some(name) = symbols.account_name(acc_id) {
                let idx = accounts.len();
                accounts.push(system_trading_account(acc_id, name));
                e.insert(idx);
                accounts_changed = true;
            }
        }
    }

    accounts_changed
}

fn compile_fx_rates(
    raw_rates: &[RawFxRate],
    symbols: &mut SymbolTable,
) -> Result<Vec<FxRate>, Vec<Diagnostic>> {
    let mut errors = Vec::new();
    let mut seen: HashMap<(NaiveDate, CurrencyId, CurrencyId), ExactDecimal> = HashMap::new();

    for raw_fx in raw_rates {
        let mut valid_ccys = true;
        if let Err(d) = validate_currency_code(&raw_fx.base) {
            errors.push(d.with_date(raw_fx.date));
            valid_ccys = false;
        }
        if let Err(d) = validate_currency_code(&raw_fx.quote) {
            errors.push(d.with_date(raw_fx.date));
            valid_ccys = false;
        }
        if !valid_ccys {
            continue;
        }
        if raw_fx.base == raw_fx.quote {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidFxRate,
                    format!(
                        "FX rate base and quote must differ (both '{}')",
                        raw_fx.base
                    ),
                )
                .with_date(raw_fx.date),
            );
            continue;
        }
        if !raw_fx.rate.is_positive() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidFxRate,
                    format!(
                        "FX rate {}/{} must be strictly positive, got {}",
                        raw_fx.base, raw_fx.quote, raw_fx.rate
                    ),
                )
                .with_date(raw_fx.date),
            );
            continue;
        }

        let base_currency = symbols.intern_currency(&raw_fx.base);
        let quote_currency = symbols.intern_currency(&raw_fx.quote);
        let key = (raw_fx.date, base_currency, quote_currency);

        if let Some(&existing) = seen.get(&key) {
            if existing != raw_fx.rate {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::ConflictingFxRate,
                        format!(
                            "conflicting FX quotes on {} for {}/{}: {} vs {}",
                            raw_fx.date, raw_fx.base, raw_fx.quote, existing, raw_fx.rate
                        ),
                    )
                    .with_date(raw_fx.date),
                );
            }
            // Identical duplicate is deduplicated deterministically.
        } else {
            seen.insert(key, raw_fx.rate);
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    let mut fx_rates: Vec<FxRate> = seen
        .into_iter()
        .map(|((date, base_currency, quote_currency), rate)| FxRate {
            date,
            base_currency,
            quote_currency,
            rate,
        })
        .collect();
    fx_rates.sort_by_key(|fx| (fx.date, fx.base_currency, fx.quote_currency));
    Ok(fx_rates)
}

fn intersect_bitmap(acc: &mut Option<RoaringBitmap>, rhs: &RoaringBitmap) {
    match acc {
        None => {
            *acc = Some(rhs.clone());
        }
        Some(existing) => {
            *existing &= rhs;
        }
    }
}

fn validate_project_dates(raw: &RawProject) -> Result<(), Vec<Diagnostic>> {
    let mut errs = Vec::new();
    if let Some(sd) = raw.start_date {
        if !crate::budget::is_valid_persisted_date(sd) {
            errs.push(Diagnostic::error(
                DiagnosticCode::InvalidProjectDates,
                format!(
                    "project '{}' start_date ({sd}) must have year in 0001..=9999",
                    raw.name
                ),
            ));
        }
    }
    if let Some(ed) = raw.end_date {
        if !crate::budget::is_valid_persisted_date(ed) {
            errs.push(Diagnostic::error(
                DiagnosticCode::InvalidProjectDates,
                format!(
                    "project '{}' end_date ({ed}) must have year in 0001..=9999",
                    raw.name
                ),
            ));
        }
    }
    if let (Some(sd), Some(ed)) = (raw.start_date, raw.end_date) {
        if ed < sd {
            errs.push(Diagnostic::error(
                DiagnosticCode::InvalidProjectDates,
                format!(
                    "project '{}' end_date ({ed}) must not be before start_date ({sd})",
                    raw.name
                ),
            ));
        }
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs)
    }
}

/// Validate a user-declared `RawAccount`. Returns `true` iff valid and accepted.
fn validate_raw_account(
    raw: &RawAccount,
    seen: &mut HashSet<String>,
    errors: &mut Vec<Diagnostic>,
) -> bool {
    if raw.name.is_empty() || raw.name.split(':').any(|seg| seg.trim().is_empty()) {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::InvalidAccountName,
                format!("invalid account name '{}'", raw.name),
            )
            .with_account(&raw.name),
        );
        return false;
    }

    // Reject explicit user declarations in the reserved Equity:Trading:* system namespace!
    if is_reserved_trading_account_name(&raw.name) {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::ReservedTradingAccount,
                format!(
                    "account '{}' is in the reserved Equity:Trading:* namespace and cannot be declared manually",
                    raw.name
                ),
            )
            .with_account(&raw.name),
        );
        return false;
    }

    match AccountType::from_account_name(&raw.name) {
        Some(inferred) if inferred == raw.root_type => {}
        Some(inferred) => {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::AccountRootMismatch,
                    format!(
                        "account '{}' has root prefix '{}' which does not match declared type '{}'",
                        raw.name, inferred, raw.root_type
                    ),
                )
                .with_account(&raw.name),
            );
            return false;
        }
        None => {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidAccountName,
                    format!(
                        "account '{}' must start with one of Assets/Liabilities/Equity/Income/Expenses",
                        raw.name
                    ),
                )
                .with_account(&raw.name),
            );
            return false;
        }
    }

    if raw.on_budget
        && !matches!(raw.root_type, AccountType::Assets | AccountType::Liabilities)
    {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::InvalidOnBudgetAccount,
                format!(
                    "account '{}' ({}) cannot set on_budget=true; only Assets and Liabilities may be on-budget",
                    raw.name, raw.root_type
                ),
            )
            .with_account(&raw.name),
        );
        return false;
    }

    if let Some(close) = raw.close_date {
        if close < raw.open_date {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidAccountDates,
                    format!(
                        "account '{}' close_date ({close}) is earlier than open_date ({})",
                        raw.name, raw.open_date
                    ),
                )
                .with_account(&raw.name)
                .with_date(close),
            );
            return false;
        }
    }

    if let Some(ref allowed) = raw.allowed_currencies {
        let mut ccy_ok = true;
        for ccy in allowed {
            if let Err(d) = validate_currency_code(ccy) {
                errors.push(d.with_account(&raw.name));
                ccy_ok = false;
            }
        }
        if !ccy_ok {
            return false;
        }
    }

    if !seen.insert(raw.name.clone()) {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::DuplicateAccount,
                format!("duplicate account definition '{}'", raw.name),
            )
            .with_account(&raw.name),
        );
        return false;
    }

    true
}

fn system_trading_account(id: AccountId, name: &str) -> Account {
    Account {
        id,
        name: name.to_owned(),
        root_type: AccountType::Equity,
        open_date: NaiveDate::from_ymd_opt(1, 1, 1).expect("valid min trading open date"),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        is_system_trading: true,
    }
}

fn validate_posting_account_and_currency(
    tx_id: EntityId,
    tx_date: NaiveDate,
    raw_p: &RawPosting,
    symbols: &mut SymbolTable,
    accounts: &[Account],
    account_by_id: &HashMap<AccountId, usize>,
    errors: &mut Vec<Diagnostic>,
) -> Option<(AccountId, CurrencyId)> {
    if let Err(d) = validate_currency_code(&raw_p.currency) {
        errors.push(
            d.with_entity(tx_id)
                .with_account(&raw_p.account)
                .with_date(tx_date),
        );
        return None;
    }

    let Some(acc_id) = symbols.get_account(&raw_p.account) else {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::UnknownAccount,
                format!(
                    "transaction {tx_id} references undefined account '{}'",
                    raw_p.account
                ),
            )
            .with_entity(tx_id)
            .with_account(&raw_p.account)
            .with_date(tx_date),
        );
        return None;
    };
    let Some(&acc_idx) = account_by_id.get(&acc_id) else {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::UnknownAccount,
                format!(
                    "transaction {tx_id} references undefined account '{}'",
                    raw_p.account
                ),
            )
            .with_entity(tx_id)
            .with_account(&raw_p.account)
            .with_date(tx_date),
        );
        return None;
    };
    let acc = &accounts[acc_idx];

    if tx_date < acc.open_date {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::AccountNotOpen,
                format!(
                    "transaction {tx_id} on {tx_date} precedes account '{}' open_date ({})",
                    acc.name, acc.open_date
                ),
            )
            .with_entity(tx_id)
            .with_account(&acc.name)
            .with_date(tx_date),
        );
        return None;
    }
    if let Some(close) = acc.close_date {
        if tx_date > close {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::AccountClosed,
                    format!(
                        "transaction {tx_id} on {tx_date} is after account '{}' close_date ({close})",
                        acc.name
                    ),
                )
                .with_entity(tx_id)
                .with_account(&acc.name)
                .with_date(tx_date),
            );
            return None;
        }
    }

    let ccy_id = symbols.intern_currency(&raw_p.currency);
    // Explicitly empty whitelist (`Some([])`) rejects all currencies; `None` is unrestricted!
    if let Some(ref allowed) = acc.allowed_currencies {
        if !allowed.contains(&ccy_id) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::CurrencyNotAllowed,
                    format!(
                        "currency '{}' is not in allowed_currencies for account '{}'",
                        raw_p.currency, acc.name
                    ),
                )
                .with_entity(tx_id)
                .with_account(&acc.name)
                .with_date(tx_date),
            );
            return None;
        }
    }

    Some((acc_id, ccy_id))
}

fn compile_transaction(
    raw_tx: &RawTransaction,
    symbols: &mut SymbolTable,
    accounts: &[Account],
    account_by_id: &HashMap<AccountId, usize>,
    project_by_id: &HashMap<ProjectId, usize>,
) -> Result<Transaction, Vec<Diagnostic>> {
    let mut errors = Vec::new();

    // Validate transaction-level project FK against registered projects!
    // Explicit `Some("")` or whitespace-only name is rejected (only `None` means no project).
    let project_id = match raw_tx.project.as_deref() {
        None => None,
        Some(name) => {
            if name.trim().is_empty() {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::UnknownProject,
                        format!(
                            "transaction {} has an empty project name (use None for no project)",
                            raw_tx.id
                        ),
                    )
                    .with_entity(raw_tx.id)
                    .with_date(raw_tx.date),
                );
                None
            } else {
                match symbols
                    .get_project(name)
                    .filter(|id| project_by_id.contains_key(id))
                {
                    Some(pid) => Some(pid),
                    None => {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::UnknownProject,
                                format!(
                                    "transaction {} references unregistered project name '{}'",
                                    raw_tx.id, name
                                ),
                            )
                            .with_entity(raw_tx.id)
                            .with_date(raw_tx.date),
                        );
                        None
                    }
                }
            }
        }
    };

    if raw_tx.postings.len() < 2 {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::TooFewPostings,
                format!(
                    "transaction {} must have at least 2 postings (got {})",
                    raw_tx.id,
                    raw_tx.postings.len()
                ),
            )
            .with_entity(raw_tx.id)
            .with_date(raw_tx.date),
        );
        return Err(errors);
    }
    if raw_tx.postings.len() > MAX_POSTINGS_PER_TX {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::TooManyPostings,
                format!(
                    "transaction {} exceeds maximum of {MAX_POSTINGS_PER_TX} postings (got {})",
                    raw_tx.id,
                    raw_tx.postings.len()
                ),
            )
            .with_entity(raw_tx.id)
            .with_date(raw_tx.date),
        );
        return Err(errors);
    }

    let (standard_postings, exchange_postings, generated_postings) = match raw_tx.kind {
        TransactionKind::Standard => {
            for p in &raw_tx.postings {
                if p.auto_trading {
                    errors.push(
                        Diagnostic::error(
                            DiagnosticCode::InvalidAutoTradingPosting,
                            format!(
                                "standard transaction {} cannot contain auto_trading postings",
                                raw_tx.id
                            ),
                        )
                        .with_entity(raw_tx.id)
                        .with_account(&p.account)
                        .with_date(raw_tx.date),
                    );
                }
                if is_reserved_trading_account_name(&p.account) {
                    errors.push(
                        Diagnostic::error(
                            DiagnosticCode::ReservedTradingAccount,
                            format!(
                                "standard transaction {} cannot post to reserved trading account '{}'",
                                raw_tx.id, p.account
                            ),
                        )
                        .with_entity(raw_tx.id)
                        .with_account(&p.account)
                        .with_date(raw_tx.date),
                    );
                }
            }
            if !errors.is_empty() {
                return Err(errors);
            }
            (raw_tx.postings.as_slice(), Vec::new(), Vec::new())
        }
        TransactionKind::Exchange => {
            let mut business = Vec::new();
            let mut auto_legs = Vec::new();
            for p in &raw_tx.postings {
                if p.auto_trading {
                    // Strictly validate system-owned auto_trading posting fields & metadata!
                    if let Err(d) = validate_currency_code(&p.currency) {
                        errors.push(
                            d.with_entity(raw_tx.id)
                                .with_account(&p.account)
                                .with_date(raw_tx.date),
                        );
                        continue;
                    }
                    if p.payee.is_some() || !p.tags.is_empty() || !p.links.is_empty() || p.memo.is_some() {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidAutoTradingPosting,
                                format!(
                                    "auto_trading posting '{}' in tx {} must not carry payee, tags, links, or memo",
                                    p.account, raw_tx.id
                                ),
                            )
                            .with_entity(raw_tx.id)
                            .with_account(&p.account)
                            .with_date(raw_tx.date),
                        );
                        continue;
                    }
                    match trading_account_currency(&p.account) {
                        Some(ccy) if ccy == p.currency => {
                            auto_legs.push(p);
                        }
                        _ => {
                            errors.push(
                                Diagnostic::error(
                                    DiagnosticCode::InvalidAutoTradingPosting,
                                    format!(
                                        "auto_trading posting in tx {} must target 'Equity:Trading:{}', got '{}'",
                                        raw_tx.id, p.currency, p.account
                                    ),
                                )
                                .with_entity(raw_tx.id)
                                .with_account(&p.account)
                                .with_date(raw_tx.date),
                            );
                        }
                    }
                } else if is_reserved_trading_account_name(&p.account) {
                    errors.push(
                        Diagnostic::error(
                            DiagnosticCode::ReservedTradingAccount,
                            format!(
                                "non-auto posting in exchange tx {} cannot target reserved '{}'",
                                raw_tx.id, p.account
                            ),
                        )
                        .with_entity(raw_tx.id)
                        .with_account(&p.account)
                        .with_date(raw_tx.date),
                    );
                } else {
                    business.push(p);
                }
            }

            if !errors.is_empty() {
                return Err(errors);
            }

            if business.len() < 2 {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::TooFewPostings,
                        format!(
                            "exchange transaction {} must have at least 2 business postings",
                            raw_tx.id
                        ),
                    )
                    .with_entity(raw_tx.id)
                    .with_date(raw_tx.date),
                );
                return Err(errors);
            }

            // Always compute exact canonical trading legs from business postings!
            let expected_trading = match exchange_trading_postings(business.iter().copied()) {
                Ok(legs) => legs,
                Err(d) => {
                    return Err(vec![d.with_entity(raw_tx.id).with_date(raw_tx.date)]);
                }
            };

            if auto_legs.is_empty() {
                // Form-submitted exchange tx without persisted trading legs -> auto-generate them!
                (&[][..], business, expected_trading)
            } else {
                // Persisted TOML exchange tx: strictly verify supplied auto_trading legs match
                // canonical generated legs 1-to-1 (exact currency set, multiplicity=1, exact amounts)!
                let expected_map: HashMap<&str, ExactDecimal> = expected_trading
                    .iter()
                    .map(|l| (l.currency.as_str(), l.amount.sum()))
                    .collect();
                let mut seen_auto_ccys: HashSet<&str> = HashSet::new();

                for leg in &auto_legs {
                    if !seen_auto_ccys.insert(leg.currency.as_str()) {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidAutoTradingPosting,
                                format!(
                                    "exchange tx {} has duplicate auto_trading leg for currency '{}'",
                                    raw_tx.id, leg.currency
                                ),
                            )
                            .with_entity(raw_tx.id)
                            .with_account(&leg.account)
                            .with_date(raw_tx.date),
                        );
                        continue;
                    }
                    if leg.amount.is_multi() {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidAutoTradingPosting,
                                format!(
                                    "exchange tx {} auto_trading leg for {} must be a single exact amount, got '{}'",
                                    raw_tx.id, leg.currency, leg.amount
                                ),
                            )
                            .with_entity(raw_tx.id)
                            .with_account(&leg.account)
                            .with_date(raw_tx.date),
                        );
                        continue;
                    }
                    match expected_map.get(leg.currency.as_str()) {
                        None => {
                            errors.push(
                                Diagnostic::error(
                                    DiagnosticCode::InvalidAutoTradingPosting,
                                    format!(
                                        "exchange tx {} has unexpected auto_trading leg for currency '{}'",
                                        raw_tx.id, leg.currency
                                    ),
                                )
                                .with_entity(raw_tx.id)
                                .with_account(&leg.account)
                                .with_date(raw_tx.date),
                            );
                        }
                        Some(&expected_amt) => {
                            if leg.amount.sum() != expected_amt {
                                errors.push(
                                    Diagnostic::error(
                                        DiagnosticCode::UnbalancedTransaction,
                                        format!(
                                            "exchange tx {} auto_trading leg for {} has amount {}, expected {}",
                                            raw_tx.id, leg.currency, leg.amount, expected_amt
                                        ),
                                    )
                                    .with_entity(raw_tx.id)
                                    .with_account(&leg.account)
                                    .with_date(raw_tx.date),
                                );
                            }
                        }
                    }
                }

                for exp in &expected_trading {
                    if !seen_auto_ccys.contains(exp.currency.as_str()) {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidAutoTradingPosting,
                                format!(
                                    "exchange tx {} is missing auto_trading leg for currency '{}'",
                                    raw_tx.id, exp.currency
                                ),
                            )
                            .with_entity(raw_tx.id)
                            .with_date(raw_tx.date),
                        );
                    }
                }

                if !errors.is_empty() {
                    return Err(errors);
                }

                business.extend(auto_legs);
                (&[][..], business, Vec::new())
            }
        }
    };

    let posting_count =
        standard_postings.len() + exchange_postings.len() + generated_postings.len();
    if posting_count > MAX_POSTINGS_PER_TX {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::TooManyPostings,
                format!(
                    "transaction {} exceeds maximum of {MAX_POSTINGS_PER_TX} postings including auto-trading legs (got {})",
                    raw_tx.id,
                    posting_count
                ),
            )
            .with_entity(raw_tx.id)
            .with_date(raw_tx.date),
        );
        return Err(errors);
    }

    // Intern & validate every posting + verify strict per-currency zero-sum
    let mut compiled_postings = Vec::with_capacity(posting_count);
    let mut sums_by_ccy: BTreeMap<CurrencyId, ExactDecimal> = BTreeMap::new();

    for raw_p in standard_postings
        .iter()
        .chain(exchange_postings)
        .chain(&generated_postings)
    {
        let (account_id, currency_id) = if raw_p.auto_trading {
            let ccy_id = symbols.intern_currency(&raw_p.currency);
            let acc_id = symbols.intern_account(&trading_account_name(&raw_p.currency));
            (acc_id, ccy_id)
        } else {
            match validate_posting_account_and_currency(
                raw_tx.id,
                raw_tx.date,
                raw_p,
                symbols,
                accounts,
                account_by_id,
                &mut errors,
            ) {
                Some(pair) => pair,
                None => continue,
            }
        };

        let entry = sums_by_ccy.entry(currency_id).or_insert(ExactDecimal::ZERO);
        match entry.checked_add(raw_p.amount.sum()) {
            Ok(sum) => *entry = sum,
            Err(e) => {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::ArithmeticOverflow,
                        format!(
                            "overflow summing currency '{}' in transaction {}: {e}",
                            raw_p.currency, raw_tx.id
                        ),
                    )
                    .with_entity(raw_tx.id)
                    .with_date(raw_tx.date),
                );
            }
        }

        let payee_id = raw_p
            .payee
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|p| symbols.intern_payee(p));
        let tag_ids = raw_p
            .tags
            .iter()
            .filter(|s| !s.is_empty())
            .map(|t| symbols.intern_tag(t))
            .collect();
        let mut link_ids = Vec::with_capacity(raw_p.links.len());
        for raw_link in &raw_p.links {
            let trimmed = raw_link.trim().trim_start_matches('^');
            if !trimmed.is_empty() {
                let lid = symbols.intern_link(trimmed);
                if !link_ids.contains(&lid) {
                    link_ids.push(lid);
                }
            }
        }

        compiled_postings.push(Posting {
            account_id,
            amount: raw_p.amount.clone(),
            currency_id,
            payee_id,
            tag_ids,
            link_ids,
            memo: raw_p.memo.clone(),
            auto_trading: raw_p.auto_trading,
        });
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    // Strict per-currency zero-sum invariant: sum_c === 0 for every currency!
    for (ccy_id, sum) in sums_by_ccy {
        if !sum.is_zero() {
            let code = symbols.currency_code(ccy_id).unwrap_or("?");
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::UnbalancedTransaction,
                    format!(
                        "transaction {} is unbalanced in currency {}: residual {}",
                        raw_tx.id, code, sum
                    ),
                )
                .with_entity(raw_tx.id)
                .with_date(raw_tx.date),
            );
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    let tag_ids = raw_tx
        .tags
        .iter()
        .filter(|s| !s.is_empty())
        .map(|t| symbols.intern_tag(t))
        .collect();

    Ok(Transaction {
        id: raw_tx.id,
        date: raw_tx.date,
        kind: raw_tx.kind,
        status: raw_tx.status,
        seq: raw_tx.seq,
        project_id,
        tag_ids,
        memo: raw_tx.memo.clone(),
        postings: compiled_postings,
    })
}

fn compile_balance_assertion(
    raw_ba: &RawBalanceAssertion,
    symbols: &mut SymbolTable,
    accounts: &[Account],
    account_by_id: &HashMap<AccountId, usize>,
) -> Result<BalanceAssertion, Vec<Diagnostic>> {
    let mut errors = Vec::new();
    if let Err(d) = validate_currency_code(&raw_ba.currency) {
        errors.push(
            d.with_entity(raw_ba.id)
                .with_account(&raw_ba.account)
                .with_date(raw_ba.date),
        );
        return Err(errors);
    }

    let Some(acc_id) = symbols.get_account(&raw_ba.account) else {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::UnknownAccount,
                format!(
                    "balance assertion {} references undefined account '{}'",
                    raw_ba.id, raw_ba.account
                ),
            )
            .with_entity(raw_ba.id)
            .with_account(&raw_ba.account)
            .with_date(raw_ba.date),
        );
        return Err(errors);
    };
    let Some(&acc_idx) = account_by_id.get(&acc_id) else {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::UnknownAccount,
                format!(
                    "balance assertion {} references undefined account '{}'",
                    raw_ba.id, raw_ba.account
                ),
            )
            .with_entity(raw_ba.id)
            .with_account(&raw_ba.account)
            .with_date(raw_ba.date),
        );
        return Err(errors);
    };
    let acc = &accounts[acc_idx];

    if raw_ba.date < acc.open_date {
        errors.push(
            Diagnostic::error(
                DiagnosticCode::AccountNotOpen,
                format!(
                    "balance assertion {} on {} precedes account '{}' open_date ({})",
                    raw_ba.id, raw_ba.date, acc.name, acc.open_date
                ),
            )
            .with_entity(raw_ba.id)
            .with_account(&acc.name)
            .with_date(raw_ba.date),
        );
    }
    if let Some(close) = acc.close_date {
        if raw_ba.date > close {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::AccountClosed,
                    format!(
                        "balance assertion {} on {} is after account '{}' close_date ({close})",
                        raw_ba.id, raw_ba.date, acc.name
                    ),
                )
                .with_entity(raw_ba.id)
                .with_account(&acc.name)
                .with_date(raw_ba.date),
            );
        }
    }

    let currency_id = symbols.intern_currency(&raw_ba.currency);
    // Explicitly empty whitelist (`Some([])`) rejects all currencies!
    if let Some(ref allowed) = acc.allowed_currencies {
        if !allowed.contains(&currency_id) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::CurrencyNotAllowed,
                    format!(
                        "currency '{}' is not allowed for account '{}' in balance assertion {}",
                        raw_ba.currency, acc.name, raw_ba.id
                    ),
                )
                .with_entity(raw_ba.id)
                .with_account(&acc.name)
                .with_date(raw_ba.date),
            );
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(BalanceAssertion {
        id: raw_ba.id,
        date: raw_ba.date,
        account_id: acc_id,
        amount: raw_ba.amount,
        currency_id,
    })
}

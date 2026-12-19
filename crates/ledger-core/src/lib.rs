//! Pure-Rust double-entry accounting kernel (`ledger-core`).
//!
//! Zero IO, zero UI, zero silent rounding.
//!
//! Modules:
//! - [`decimal`]: `ExactDecimal` (`i128` + `scale <= 18`, ONLY `+`/`-`/neg/zero/numeric `Eq`&`Ord`) and `WireDecimal(String)`.
//! - [`id`]: Immutable `EntityId(u64) <= 2^53 - 1`, creation-timestamp `IdGenerator`, and dense 4-byte `TxIdx(u32)` / interned IDs.
//! - [`model`]: `Account`, `Project`, `Transaction`, `Posting` (with posting-level `Payee` & `Tag`), `BalanceAssertion`, `FxRate`, `StringInterner`, `AccountBalance`.
//! - [`ledger`]: Canonical `(date, kind_order, id)` sorting, strict double-entry & `Exchange` (`Equity:Trading:<CCY>`) validation, End-of-Day `BalanceAssertion` checks, incremental recompute.
//! - [`index`]: Euler-tour `AccountTree`, multi-dimensional inverted indexes (`RoaringBitmap`), monthly `Arc` checkpoints, `nucleo-matcher` fuzzy search.
//! - [`display`]: Raw-to-display sign conversion (`NetWorth = Assets_raw + Liabilities_raw`), read-only display-currency FX valuation (`Complete | Stale | Partial | Unvalued`).

#![deny(clippy::disallowed_methods, clippy::disallowed_types)]

pub mod budget;
pub mod decimal;
pub mod display;
pub mod id;
pub mod index;
pub mod ledger;
pub mod model;

pub use budget::{
    cadence_period_at, evaluate_budgets, evaluate_budgets_with_overrides,
    evaluate_project_close_sweep_snapshot, is_valid_persisted_date, periodic_index_and_bounds,
    resolve_total_cadence_bounds, AutoAllocateRule, AutoAllocation, BudgetCadence, BudgetSnapshot,
    CurrencyBudgetPool, EnvelopeEvaluation, ProjectBudgetCurrencySummary, ProjectBudgetEvaluation,
    RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap, UnbudgetedOutflowItem,
    MAX_CADENCE_DAYS, MAX_CADENCE_MONTHS, MAX_CADENCE_WEEKS, MAX_CADENCE_YEARS, MAX_PERSISTED_YEAR,
    MIN_PERSISTED_YEAR,
};
pub use decimal::{DecimalError, ExactDecimal, PostingAmount, WireDecimal, MAX_SCALE};
pub use display::{
    balance_to_display_sign, compute_net_worth, compute_overview, reconcile_difference_valuation,
    to_display_sign, AccountTreeViewNode, ConvertedLeg, CurrencyAmount, EffectiveFxQuote, FxBook,
    FxValuation, OverviewSummary, ValuationConfig, ValuationStatus, ValuedAmount,
};
pub use id::{
    AccountId, BalanceId, BalanceIdx, CurrencyId, EntityId, IdError, IdGenerator, LinkId, PayeeId,
    PostingIdx, ProjectId, TagId, TxId, TxIdx, MAX_SAFE_JS_INT,
};
pub use index::{
    fuzzy_score, fuzzy_search, month_end_date, AccountTree, AccountTreeNode, BalanceMap,
    FuzzyMatch, FuzzyMatcher, FuzzyTargetKind, InvertedIndexes, MonthCheckpoint, RegisterFilter,
    TagFilterScope, YearMonth,
};
pub use ledger::{
    auto_balance_draft, auto_balance_single_currency, generate_exchange_trading_postings,
    AccountBalances, AutoBalanceOutcome, AutoBalancePostingInput, AutoBalanceRequest,
    BalanceAssertionResult, Diagnostic, DiagnosticCode, DiagnosticSeverity, FilteredPostingSummary,
    KindOrder, Ledger, LedgerDelta, PreparedChange, RecomputeStats, SortKey,
};
pub use model::{
    is_reserved_trading_account_name, is_valid_currency_code, trading_account_currency,
    trading_account_name, Account, AccountBalance, AccountType, BalanceAssertion, FxRate,
    LedgerData, Posting, PostingLoc, Project, ProjectStatus, RawAccount, RawBalanceAssertion,
    RawFxRate, RawPosting, RawProject, RawTagMeta, RawTransaction, StringInterner, SymbolTable,
    TagMeta, Transaction, TransactionKind, TransactionStatus, MAX_CURRENCY_CODE_LEN,
    MAX_POSTINGS_PER_TX, TRADING_ACCOUNT_PREFIX, TRADING_ACCOUNT_ROOT,
};

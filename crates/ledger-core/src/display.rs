//! Presentation-layer accounting sign conversion and read-only display-currency FX valuation (§6.2).
//!
//! Architectural invariants:
//! - Accounting core keeps raw double-entry signs (`Assets > 0`, `Expenses > 0`,
//!   `Liabilities < 0`, `Equity < 0`, `Income < 0`).
//! - Display layer negates `Liabilities`, `Equity`, and `Income`, and defines:
//!   `NetWorth = Assets_raw + Liabilities_raw = Assets_disp - Liabilities_disp`.
//! - Display-currency FX valuation is strictly read-only, NEVER writes back to the ledger,
//!   strictly enforces `fx.date <= query_date` (zero look-ahead bias), accumulates converted
//!   `f64` leg values before applying Banker's Rounding (`f64::round_ties_even`) ONCE at the
//!   portfolio total, and NEVER treats missing FX rates as `0` (explicitly returning
//!   `Complete | Stale | Partial | Unvalued`).

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::decimal::{DecimalError, ExactDecimal, WireDecimal, MAX_SCALE};
use crate::id::CurrencyId;
use crate::ledger::{BalanceAssertionResult, Diagnostic, DiagnosticCode, Ledger};
use crate::model::{is_valid_currency_code, AccountBalance, AccountType, FxRate, SymbolTable};

/// Currency-tagged wire decimal amount for display/API output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CurrencyAmount {
    pub currency: String,
    pub amount: WireDecimal,
}

/// Hierarchical account tree node with direct, rollup, and display-sign balances as of a date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AccountTreeViewNode {
    pub name: String,
    pub segment: String,
    pub root_type: AccountType,
    pub is_virtual: bool,
    pub is_closed: bool,
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub open_date: Option<NaiveDate>,
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub close_date: Option<NaiveDate>,
    pub allowed_currencies: Vec<String>,
    #[serde(default)]
    pub on_budget: bool,
    pub direct_balances: Vec<CurrencyAmount>,
    pub rollup_balances: Vec<CurrencyAmount>,
    pub display_rollup_balances: Vec<CurrencyAmount>,
    pub latest_assertion: Option<BalanceAssertionResult>,
    pub children: Vec<AccountTreeViewNode>,
}

/// Resolve non-zero currency entries of an `AccountBalance` into sorted `CurrencyAmount` items.
pub(crate) fn balance_to_currency_amounts(
    symbols: &SymbolTable,
    bal: &AccountBalance,
) -> Vec<CurrencyAmount> {
    balance_to_display_currency_amounts_impl(symbols, bal, Ok)
        .expect("identity sign conversion cannot fail")
}

pub(crate) fn balance_to_display_currency_amounts(
    symbols: &SymbolTable,
    root: AccountType,
    bal: &AccountBalance,
) -> Result<Vec<CurrencyAmount>, DecimalError> {
    balance_to_display_currency_amounts_impl(symbols, bal, |amount| to_display_sign(root, amount))
}

fn balance_to_display_currency_amounts_impl(
    symbols: &SymbolTable,
    bal: &AccountBalance,
    sign: impl Fn(ExactDecimal) -> Result<ExactDecimal, DecimalError>,
) -> Result<Vec<CurrencyAmount>, DecimalError> {
    let mut amounts = Vec::with_capacity(bal.len());
    for (id, amount) in bal.iter() {
        if let Some(code) = symbols.currency_code(id).filter(|_| !amount.is_zero()) {
            amounts.push(CurrencyAmount {
                currency: code.to_owned(),
                amount: sign(amount)?.to_wire(),
            });
        }
    }
    amounts.sort_unstable_by(|a, b| a.currency.cmp(&b.currency));
    Ok(amounts)
}

/// Convert a single raw accounting amount to presentation display sign (§6.2).
///
/// - `Assets | Expenses` -> unchanged
/// - `Liabilities | Equity | Income` -> negated (`-raw`)
#[inline]
pub fn to_display_sign(
    root_type: AccountType,
    raw: ExactDecimal,
) -> Result<ExactDecimal, DecimalError> {
    match root_type {
        AccountType::Assets | AccountType::Expenses => Ok(raw),
        AccountType::Liabilities | AccountType::Equity | AccountType::Income => raw.checked_neg(),
    }
}

/// Convert a multi-currency raw `AccountBalance` to presentation display sign.
pub fn balance_to_display_sign(
    root_type: AccountType,
    raw: &AccountBalance,
) -> Result<AccountBalance, DecimalError> {
    match root_type {
        AccountType::Assets | AccountType::Expenses => Ok(raw.clone()),
        AccountType::Liabilities | AccountType::Equity | AccountType::Income => raw.negate(),
    }
}

/// Compute exact multi-currency Net Worth from raw Assets and raw Liabilities balances:
///
/// `NetWorth = Assets_raw + Liabilities_raw = Assets_disp - Liabilities_disp`.
pub fn compute_net_worth(
    assets_raw: &AccountBalance,
    liabilities_raw: &AccountBalance,
) -> Result<AccountBalance, DecimalError> {
    let mut nw = assets_raw.clone();
    nw.merge(liabilities_raw)?;
    Ok(nw)
}

/// Configuration for read-only display-currency FX valuation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValuationConfig {
    /// Target presentation currency code (e.g. `"CNY"`, `"USD"`).
    pub target_currency: String,
    /// Decimal places for display formatting (e.g. `2` for CNY/USD, `0` for JPY; max `18`).
    pub display_scale: u8,
    /// Quotes older than `stale_after_days` relative to `query_date` are marked `Stale`.
    pub stale_after_days: u32,
    /// Ordered deterministic pivot currencies for 2-hop conversion when no direct/inverse quote exists.
    pub pivot_currencies: Vec<String>,
}

impl ValuationConfig {
    pub fn new(target_currency: impl Into<String>, display_scale: u8) -> Self {
        Self {
            target_currency: target_currency.into(),
            display_scale: display_scale.min(MAX_SCALE),
            stale_after_days: 7,
            pivot_currencies: vec!["USD".to_owned()],
        }
    }
}

/// Explicit valuation coverage and staleness state (§6.2, Appendix B).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ValuationStatus {
    /// All non-zero currencies valued with fresh quotes (or already in target currency).
    Complete {
        oldest_quote_date: Option<NaiveDate>,
    },
    /// All non-zero currencies valued, but at least one quote exceeded `stale_after_days`.
    Stale {
        oldest_quote_date: NaiveDate,
        stale_currencies: Vec<String>,
    },
    /// Subset of currencies valued; unvalued currencies are explicitly listed (never counted as 0).
    Partial {
        missing_currencies: Vec<String>,
        stale_currencies: Vec<String>,
        oldest_quote_date: Option<NaiveDate>,
    },
    /// No non-zero currency could be converted into the target currency (`amount` is `None`).
    Unvalued {
        missing_currencies: Vec<String>,
    },
}

/// Per-currency valuation audit item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvertedLeg {
    pub source_currency: String,
    pub source_amount: WireDecimal,
    pub valued_amount: WireDecimal,
    pub quote_date: Option<NaiveDate>,
    pub is_stale: bool,
}

/// Result of read-only display-currency FX valuation of a multi-currency balance.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValuedAmount {
    pub target_currency: String,
    /// `Some(formatted_amount)` for `Complete | Stale | Partial`; `None` for `Unvalued`.
    /// Never fakes `0` when all non-zero currencies lack FX quotes!
    pub amount: Option<WireDecimal>,
    pub status: ValuationStatus,
    pub converted_legs: Vec<ConvertedLeg>,
    /// Unvalued currencies and their original exact amounts (non-empty for `Partial` and `Unvalued`).
    pub missing_amounts: BTreeMap<String, WireDecimal>,
}

/// Effective resolved display FX quote for `1 source_currency = rate target_currency`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectiveFxQuote {
    pub rate: WireDecimal,
    pub quote_date: NaiveDate,
    pub is_stale: bool,
}

/// Read-only FX quote lookup & display valuation engine.
///
/// Internally holds validated, sorted, conflict-free positive quotes so lookup never panics
/// on zero inverse quotes, never depends on input row order, and never looks ahead past `query_date`.
#[derive(Debug)]
pub struct FxBook<'a> {
    symbols: &'a SymbolTable,
    rates: Cow<'a, [FxRate]>,
}

/// FX valuation for one request and display configuration. Reuses resolved paths
/// and misses across balances on the same valuation date.
pub struct FxValuation<'a> {
    book: FxBook<'a>,
    config: &'a ValuationConfig,
    paths: RefCell<HashMap<(CurrencyId, NaiveDate), Option<ResolvedPath>>>,
}

impl<'a> FxValuation<'a> {
    pub fn from_ledger(ledger: &'a Ledger, config: &'a ValuationConfig) -> Self {
        Self {
            book: FxBook::from_ledger(ledger),
            config,
            paths: RefCell::new(HashMap::new()),
        }
    }

    fn path(&self, from: CurrencyId, to: CurrencyId, date: NaiveDate) -> Option<ResolvedPath> {
        *self
            .paths
            .borrow_mut()
            .entry((from, date))
            .or_insert_with(|| {
                self.book
                    .resolve_path(from, to, date, &self.config.pivot_currencies)
            })
    }

    pub fn value_balance(
        &self,
        balance: &AccountBalance,
        date: NaiveDate,
    ) -> Result<ValuedAmount, DecimalError> {
        self.book
            .value_balance_with(balance, date, self.config, |from, to| {
                self.path(from, to, date)
            })
    }

    /// Compute the same rounded total as a detailed valuation without allocating leg records.
    pub fn rank_amount(
        &self,
        balance: &AccountBalance,
        date: NaiveDate,
    ) -> Result<Option<ExactDecimal>, DecimalError> {
        self.book.value_balance_total(
            balance,
            self.config,
            |from, to| self.path(from, to, date),
            |_, _, _| {},
        )
    }

    pub fn effective_quote(&self, from: &str, date: NaiveDate) -> Option<EffectiveFxQuote> {
        self.book
            .effective_quote_with(from, date, self.config, |from, to| {
                self.path(from, to, date)
            })
    }
}

#[derive(Clone, Copy, Debug)]
enum QuoteStep {
    Direct { rate: ExactDecimal, date: NaiveDate },
    Inverse { rate: ExactDecimal, date: NaiveDate },
}

impl QuoteStep {
    fn date(self) -> NaiveDate {
        match self {
            QuoteStep::Direct { date, .. } | QuoteStep::Inverse { date, .. } => date,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum ResolvedPath {
    Identity,
    OneHop(QuoteStep),
    TwoHop(QuoteStep, QuoteStep),
}

impl ResolvedPath {
    fn oldest_date(self) -> Option<NaiveDate> {
        match self {
            ResolvedPath::Identity => None,
            ResolvedPath::OneHop(s) => Some(s.date()),
            ResolvedPath::TwoHop(a, b) => Some(a.date().min(b.date())),
        }
    }
}

fn validate_fx_currency_id(
    symbols: &SymbolTable,
    id: CurrencyId,
    role: &str,
    date: NaiveDate,
) -> Result<(), Diagnostic> {
    let Some(code) = symbols.currency_code(id) else {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidCurrencyCode,
            format!("unknown FX {role} currency id {}", id.0),
        )
        .with_date(date));
    };
    if !is_valid_currency_code(code) {
        return Err(Diagnostic::error(
            if code.is_empty() {
                DiagnosticCode::EmptyCurrency
            } else {
                DiagnosticCode::InvalidCurrencyCode
            },
            format!("invalid FX {role} currency code '{code}'"),
        )
        .with_date(date));
    }
    Ok(())
}

impl<'a> FxBook<'a> {
    /// Strict constructor: validates strict currency code grammar on `base`/`quote`, positive rates,
    /// distinct `base != quote`, and rejects conflicting same-day `(date, base, quote)` quotes.
    pub fn try_new(symbols: &'a SymbolTable, rates: &[FxRate]) -> Result<Self, Diagnostic> {
        let mut by_key: HashMap<(NaiveDate, CurrencyId, CurrencyId), ExactDecimal> = HashMap::new();
        for &fx in rates {
            validate_fx_currency_id(symbols, fx.base_currency, "base", fx.date)?;
            validate_fx_currency_id(symbols, fx.quote_currency, "quote", fx.date)?;
            if fx.base_currency == fx.quote_currency {
                return Err(Diagnostic::error(
                    DiagnosticCode::InvalidFxRate,
                    "FX rate base and quote currencies must differ",
                )
                .with_date(fx.date));
            }
            if !fx.rate.is_positive() {
                return Err(Diagnostic::error(
                    DiagnosticCode::InvalidFxRate,
                    format!("FX rate must be strictly positive, got {}", fx.rate),
                )
                .with_date(fx.date));
            }
            let key = (fx.date, fx.base_currency, fx.quote_currency);
            if let Some(&existing) = by_key.get(&key) {
                if existing != fx.rate {
                    return Err(Diagnostic::error(
                        DiagnosticCode::ConflictingFxRate,
                        format!(
                            "conflicting FX quotes on {} for same pair ({existing} vs {})",
                            fx.date, fx.rate
                        ),
                    )
                    .with_date(fx.date));
                }
            } else {
                by_key.insert(key, fx.rate);
            }
        }

        let mut clean: Vec<FxRate> = by_key
            .into_iter()
            .map(|((date, base_currency, quote_currency), rate)| FxRate {
                date,
                base_currency,
                quote_currency,
                rate,
            })
            .collect();
        clean.sort_by_key(|fx| (fx.date, fx.base_currency, fx.quote_currency));
        Ok(Self {
            symbols,
            rates: Cow::Owned(clean),
        })
    }

    /// Zero-copy constructor from a validated `Ledger` (whose FX quotes are already validated,
    /// deduplicated, and canonically sorted).
    pub fn from_ledger(ledger: &'a Ledger) -> Self {
        Self {
            symbols: &ledger.symbols,
            rates: Cow::Borrowed(ledger.fx_rates()),
        }
    }

    /// Find the latest single-hop direct or inverse quote with `fx.date <= query_date` (no look-ahead!).
    fn find_single_hop(
        &self,
        from: CurrencyId,
        to: CurrencyId,
        query_date: NaiveDate,
    ) -> Option<QuoteStep> {
        let mut best_direct: Option<(NaiveDate, ExactDecimal)> = None;
        let mut best_inverse: Option<(NaiveDate, ExactDecimal)> = None;

        for fx in self.rates.as_ref() {
            if fx.date > query_date {
                // Rates are sorted by date; strictly forbid look-ahead!
                break;
            }
            if fx.base_currency == from && fx.quote_currency == to {
                match best_direct {
                    Some((d, _)) if fx.date < d => {}
                    _ => best_direct = Some((fx.date, fx.rate)),
                }
            } else if fx.base_currency == to && fx.quote_currency == from {
                match best_inverse {
                    Some((d, _)) if fx.date < d => {}
                    _ => best_inverse = Some((fx.date, fx.rate)),
                }
            }
        }

        match (best_direct, best_inverse) {
            (Some((dd, dr)), Some((id, ir))) => {
                // Prefer fresher quote; direct breaks ties deterministically.
                if dd >= id {
                    Some(QuoteStep::Direct { rate: dr, date: dd })
                } else {
                    Some(QuoteStep::Inverse { rate: ir, date: id })
                }
            }
            (Some((dd, dr)), None) => Some(QuoteStep::Direct { rate: dr, date: dd }),
            (None, Some((id, ir))) => Some(QuoteStep::Inverse { rate: ir, date: id }),
            (None, None) => None,
        }
    }

    /// Resolve a deterministic conversion path `(from -> to)` using only quotes with `date <= query_date`.
    fn resolve_path(
        &self,
        from: CurrencyId,
        to: CurrencyId,
        query_date: NaiveDate,
        pivot_currencies: &[String],
    ) -> Option<ResolvedPath> {
        if from == to {
            return Some(ResolvedPath::Identity);
        }
        if let Some(step) = self.find_single_hop(from, to, query_date) {
            return Some(ResolvedPath::OneHop(step));
        }
        // Deterministic 2-hop via configured valid pivot currencies in priority order.
        for pivot_code in pivot_currencies {
            if !is_valid_currency_code(pivot_code) {
                continue;
            }
            let Some(pivot_id) = self.symbols.get_currency(pivot_code) else {
                continue;
            };
            if pivot_id == from || pivot_id == to {
                continue;
            }
            if let (Some(leg1), Some(leg2)) = (
                self.find_single_hop(from, pivot_id, query_date),
                self.find_single_hop(pivot_id, to, query_date),
            ) {
                return Some(ResolvedPath::TwoHop(leg1, leg2));
            }
        }
        None
    }

    /// Resolve the effective `1 from = rate config.target_currency` quote as of `query_date`.
    ///
    /// Returns `None` if `from == config.target_currency` or no quote path exists on or before
    /// `query_date` (strictly enforcing zero look-ahead). Direct 1-hop quotes preserve their exact
    /// decimal string; inverse and 2-hop quotes format the derived positive rate cleanly.
    pub fn effective_quote(
        &self,
        from_currency: &str,
        query_date: NaiveDate,
        config: &ValuationConfig,
    ) -> Option<EffectiveFxQuote> {
        self.effective_quote_with(from_currency, query_date, config, |from, to| {
            self.resolve_path(from, to, query_date, &config.pivot_currencies)
        })
    }

    fn effective_quote_with(
        &self,
        from_currency: &str,
        query_date: NaiveDate,
        config: &ValuationConfig,
        resolve: impl Fn(CurrencyId, CurrencyId) -> Option<ResolvedPath>,
    ) -> Option<EffectiveFxQuote> {
        if !is_valid_currency_code(from_currency)
            || !is_valid_currency_code(&config.target_currency)
            || from_currency == config.target_currency
        {
            return None;
        }
        let from_id = self.symbols.get_currency(from_currency)?;
        let to_id = self.symbols.get_currency(&config.target_currency)?;
        let resolved = resolve(from_id, to_id)?;
        let quote_date = resolved.oldest_date()?;
        let is_stale = (query_date - quote_date).num_days() > i64::from(config.stale_after_days);

        let rate = match resolved {
            ResolvedPath::Identity => return None,
            ResolvedPath::OneHop(QuoteStep::Direct { rate, .. }) => rate.to_wire(),
            other => {
                let unit = ExactDecimal::new(1, 0).expect("1 is valid");
                let computed = apply_path_f64(unit, other);
                WireDecimal(format_derived_fx_rate(computed)?)
            }
        };

        Some(EffectiveFxQuote {
            rate,
            quote_date,
            is_stale,
        })
    }

    /// Value a multi-currency `AccountBalance` into `config.target_currency` at `query_date`.
    ///
    /// Strictly read-only, validates `config.target_currency` grammar, enforces no look-ahead
    /// (`fx.date <= query_date`), accumulates converted `f64` leg values before rounding ONCE at
    /// the portfolio total via Banker's Rounding (`f64::round_ties_even`), and never treats
    /// missing FX rates as `0`.
    pub fn value_balance(
        &self,
        balance: &AccountBalance,
        query_date: NaiveDate,
        config: &ValuationConfig,
    ) -> Result<ValuedAmount, DecimalError> {
        self.value_balance_with(balance, query_date, config, |from, to| {
            self.resolve_path(from, to, query_date, &config.pivot_currencies)
        })
    }

    fn value_balance_with(
        &self,
        balance: &AccountBalance,
        query_date: NaiveDate,
        config: &ValuationConfig,
        resolve: impl Fn(CurrencyId, CurrencyId) -> Option<ResolvedPath>,
    ) -> Result<ValuedAmount, DecimalError> {
        let mut converted_legs = Vec::new();
        let mut missing_amounts = BTreeMap::new();
        let mut stale_currencies = Vec::new();
        let mut oldest_quote_date: Option<NaiveDate> = None;
        let display_scale = config.display_scale.min(MAX_SCALE);
        let total =
            self.value_balance_total(balance, config, resolve, |code, amt, converted| {
                let Some((path, rounded)) = converted else {
                    missing_amounts.insert(code.to_owned(), amt.to_wire());
                    return;
                };
                let quote_date = path.oldest_date();
                let is_stale = quote_date.is_some_and(|date| {
                    oldest_quote_date =
                        Some(oldest_quote_date.map_or(date, |oldest| oldest.min(date)));
                    (query_date - date).num_days() > i64::from(config.stale_after_days)
                });
                if is_stale {
                    stale_currencies.push(code.to_owned());
                }
                converted_legs.push(ConvertedLeg {
                    source_currency: code.to_owned(),
                    source_amount: amt.to_wire(),
                    valued_amount: WireDecimal(format_scaled_i128(rounded, display_scale)),
                    quote_date,
                    is_stale,
                });
            })?;

        stale_currencies.sort();
        let missing_currencies: Vec<String> = missing_amounts.keys().cloned().collect();
        let status = if total.is_none() {
            ValuationStatus::Unvalued { missing_currencies }
        } else if !missing_currencies.is_empty() {
            ValuationStatus::Partial {
                missing_currencies,
                stale_currencies,
                oldest_quote_date,
            }
        } else if !stale_currencies.is_empty() {
            ValuationStatus::Stale {
                oldest_quote_date: oldest_quote_date
                    .expect("stale currencies imply an oldest_quote_date"),
                stale_currencies,
            }
        } else {
            ValuationStatus::Complete { oldest_quote_date }
        };
        Ok(ValuedAmount {
            target_currency: config.target_currency.clone(),
            amount: total.map(ExactDecimal::to_wire),
            status,
            converted_legs,
            missing_amounts,
        })
    }

    fn value_balance_total(
        &self,
        balance: &AccountBalance,
        config: &ValuationConfig,
        resolve: impl Fn(CurrencyId, CurrencyId) -> Option<ResolvedPath>,
        mut visit_leg: impl FnMut(&str, ExactDecimal, Option<(ResolvedPath, i128)>),
    ) -> Result<Option<ExactDecimal>, DecimalError> {
        if !is_valid_currency_code(&config.target_currency) {
            return Err(DecimalError::InvalidFormat(format!(
                "invalid target currency code '{}'",
                config.target_currency
            )));
        }

        let display_scale = config.display_scale.min(MAX_SCALE);

        let target_id_opt = self.symbols.get_currency(&config.target_currency);

        let mut portfolio_total = 0.0_f64;
        let mut any_converted = false;
        let mut any_missing = false;

        for (ccy_id, amt) in balance.iter() {
            if amt.is_zero() {
                continue;
            }
            let code_opt = self.symbols.currency_code(ccy_id);
            let code = code_opt.unwrap_or("<unknown>");

            // Malformed or unknown source currency codes are never treated as valid/identity.
            let path = if !code_opt.is_some_and(is_valid_currency_code) {
                None
            } else if code == config.target_currency {
                Some(ResolvedPath::Identity)
            } else if let Some(target_id) = target_id_opt {
                resolve(ccy_id, target_id)
            } else {
                None
            };

            let Some(resolved) = path else {
                any_missing = true;
                visit_leg(code, amt, None);
                continue;
            };

            let leg_val = apply_path_f64(amt, resolved);
            let leg_rounded = round_bankers_to_i128(leg_val, display_scale)?;
            any_converted = true;
            portfolio_total += leg_val;
            visit_leg(code, amt, Some((resolved, leg_rounded)));
        }

        if !any_converted && any_missing {
            return Ok(None);
        }

        let total_mantissa = round_bankers_to_i128(portfolio_total, display_scale)?;
        Ok(Some(ExactDecimal::new(total_mantissa, display_scale)?))
    }
}

/// Overview header summary combining display-sign multi-currency balances and optional FX valuation (§6.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverviewSummary {
    pub as_of: NaiveDate,
    pub period_from: NaiveDate,
    pub period_to: NaiveDate,
    pub assets_display: BTreeMap<String, WireDecimal>,
    pub liabilities_display: BTreeMap<String, WireDecimal>,
    pub net_worth_display: BTreeMap<String, WireDecimal>,
    pub period_income_display: BTreeMap<String, WireDecimal>,
    pub period_expenses_display: BTreeMap<String, WireDecimal>,
    pub period_net_savings_display: BTreeMap<String, WireDecimal>,
    pub assets_valued: ValuedAmount,
    pub liabilities_valued: ValuedAmount,
    pub net_worth_valued: ValuedAmount,
    pub period_income_valued: ValuedAmount,
    pub period_expenses_valued: ValuedAmount,
    pub period_net_savings_valued: ValuedAmount,
}

/// Compute the complete Overview Header snapshot (Assets, Liabilities, Net Worth, Period Income/Expenses).
///
/// Uses deterministic `AccountId` iteration order and reconciles displayed `Net Worth` with
/// `displayed Assets - displayed Liabilities` (and `displayed Net Savings = displayed Income - displayed Expenses`).
pub fn compute_overview(
    ledger: &Ledger,
    as_of: NaiveDate,
    period_from: NaiveDate,
    period_to: NaiveDate,
    config: &ValuationConfig,
) -> Result<OverviewSummary, DecimalError> {
    let all_bals = ledger.all_balances_at(as_of)?;
    let tree = ledger.account_tree();

    let assets_raw = tree.rollup_balance("Assets", &all_bals)?;
    let liabilities_raw = tree.rollup_balance("Liabilities", &all_bals)?;
    let net_worth_raw = compute_net_worth(&assets_raw, &liabilities_raw)?;

    let assets_disp = balance_to_display_sign(AccountType::Assets, &assets_raw)?;
    let liabilities_disp = balance_to_display_sign(AccountType::Liabilities, &liabilities_raw)?;

    // Deterministic `BTreeMap` order over `AccountId` guarantees repeatable overflow/aggregation behavior.
    let activity = ledger.period_activity(period_from, period_to)?;
    let mut income_raw = AccountBalance::empty();
    let mut expenses_raw = AccountBalance::empty();
    for (acc_id, bal) in &activity {
        if let Some(acc) = ledger.account(*acc_id) {
            match acc.root_type {
                AccountType::Income => income_raw.merge(bal)?,
                AccountType::Expenses => expenses_raw.merge(bal)?,
                _ => {}
            }
        }
    }
    let income_disp = balance_to_display_sign(AccountType::Income, &income_raw)?;
    let expenses_disp = balance_to_display_sign(AccountType::Expenses, &expenses_raw)?;

    // Net savings = Income_disp - Expenses_disp = -(Income_raw + Expenses_raw)
    let mut savings_disp = income_disp.clone();
    for (ccy, amt) in expenses_disp.iter() {
        savings_disp.sub_amount(ccy, amt)?;
    }

    let fx = FxBook::from_ledger(ledger);
    let assets_valued = fx.value_balance(&assets_disp, as_of, config)?;
    let liabilities_valued = fx.value_balance(&liabilities_disp, as_of, config)?;
    let mut net_worth_valued = fx.value_balance(&net_worth_raw, as_of, config)?;

    // Reconcile displayed Net Worth = displayed Assets - displayed Liabilities and propagate
    // quote staleness/date provenance from both sides so stale inputs never report `Complete`.
    reconcile_difference_valuation(&assets_valued, &liabilities_valued, &mut net_worth_valued)?;

    let period_income_valued = fx.value_balance(&income_disp, as_of, config)?;
    let period_expenses_valued = fx.value_balance(&expenses_disp, as_of, config)?;
    let mut period_net_savings_valued = fx.value_balance(&savings_disp, as_of, config)?;

    reconcile_difference_valuation(
        &period_income_valued,
        &period_expenses_valued,
        &mut period_net_savings_valued,
    )?;

    Ok(OverviewSummary {
        as_of,
        period_from,
        period_to,
        assets_display: resolve_wire_map(&ledger.symbols, &assets_disp),
        liabilities_display: resolve_wire_map(&ledger.symbols, &liabilities_disp),
        net_worth_display: resolve_wire_map(&ledger.symbols, &net_worth_raw),
        period_income_display: resolve_wire_map(&ledger.symbols, &income_disp),
        period_expenses_display: resolve_wire_map(&ledger.symbols, &expenses_disp),
        period_net_savings_display: resolve_wire_map(&ledger.symbols, &savings_disp),
        assets_valued,
        liabilities_valued,
        net_worth_valued,
        period_income_valued,
        period_expenses_valued,
        period_net_savings_valued,
    })
}

fn extract_status_provenance(status: &ValuationStatus) -> (Option<NaiveDate>, Vec<String>) {
    match status {
        ValuationStatus::Complete { oldest_quote_date } => (*oldest_quote_date, Vec::new()),
        ValuationStatus::Stale {
            oldest_quote_date,
            stale_currencies,
        } => (Some(*oldest_quote_date), stale_currencies.clone()),
        ValuationStatus::Partial {
            stale_currencies,
            oldest_quote_date,
            ..
        } => (*oldest_quote_date, stale_currencies.clone()),
        ValuationStatus::Unvalued { .. } => (None, Vec::new()),
    }
}

/// Reconcile a difference valuation (`direct_diff = lhs - rhs`) both numerically AND in FX quote
/// provenance (`oldest_quote_date` and `Stale` status), so a reconciled total that depends on a
/// stale quote used by `lhs` or `rhs` never falsely reports `Complete { oldest_quote_date: None }`.
pub fn reconcile_difference_valuation(
    lhs: &ValuedAmount,
    rhs: &ValuedAmount,
    direct_diff: &mut ValuedAmount,
) -> Result<(), DecimalError> {
    if let (Some(ref l_wire), Some(ref r_wire), Some(_)) =
        (&lhs.amount, &rhs.amount, &direct_diff.amount)
    {
        let l_dec = l_wire.to_exact()?;
        let r_dec = r_wire.to_exact()?;
        let reconciled = l_dec.checked_sub(r_dec)?;
        direct_diff.amount = Some(reconciled.to_wire());

        let (d_l, s_l) = extract_status_provenance(&lhs.status);
        let (d_r, s_r) = extract_status_provenance(&rhs.status);
        let (d_d, s_d) = extract_status_provenance(&direct_diff.status);

        let merged_oldest = [d_l, d_r, d_d].into_iter().flatten().min();
        let mut stale_set: BTreeSet<String> = BTreeSet::new();
        stale_set.extend(s_l);
        stale_set.extend(s_r);
        stale_set.extend(s_d);
        let merged_stale: Vec<String> = stale_set.into_iter().collect();

        let missing_currencies: Vec<String> = direct_diff.missing_amounts.keys().cloned().collect();
        direct_diff.status = if !missing_currencies.is_empty() {
            ValuationStatus::Partial {
                missing_currencies,
                stale_currencies: merged_stale,
                oldest_quote_date: merged_oldest,
            }
        } else if !merged_stale.is_empty() {
            ValuationStatus::Stale {
                oldest_quote_date: merged_oldest
                    .expect("stale currencies imply an oldest_quote_date"),
                stale_currencies: merged_stale,
            }
        } else {
            ValuationStatus::Complete {
                oldest_quote_date: merged_oldest,
            }
        };
    }
    Ok(())
}

fn resolve_wire_map(symbols: &SymbolTable, bal: &AccountBalance) -> BTreeMap<String, WireDecimal> {
    let mut out = BTreeMap::new();
    for (ccy_id, amt) in bal.iter() {
        if let Some(code) = symbols.currency_code(ccy_id) {
            out.insert(code.to_owned(), amt.to_wire());
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Display-only `f64` conversion + Banker's Rounding (`f64::round_ties_even`)
// (Strictly private to `display.rs`; never exposed on `ExactDecimal`!)
// ---------------------------------------------------------------------------

#[inline]
fn exact_to_f64(d: ExactDecimal) -> f64 {
    let norm = d.normalize();
    (norm.mantissa() as f64) / 10_f64.powi(i32::from(norm.scale()))
}

#[inline]
fn apply_step_f64(val: f64, step: QuoteStep) -> f64 {
    match step {
        QuoteStep::Direct { rate, .. } => val * exact_to_f64(rate),
        QuoteStep::Inverse { rate, .. } => val / exact_to_f64(rate),
    }
}

fn apply_path_f64(amount: ExactDecimal, path: ResolvedPath) -> f64 {
    let base = exact_to_f64(amount);
    match path {
        ResolvedPath::Identity => base,
        ResolvedPath::OneHop(s) => apply_step_f64(base, s),
        ResolvedPath::TwoHop(s1, s2) => apply_step_f64(apply_step_f64(base, s1), s2),
    }
}

/// Apply Banker's Rounding (round half to even) at `display_scale` decimal places.
fn round_bankers_to_i128(value: f64, display_scale: u8) -> Result<i128, DecimalError> {
    if !value.is_finite() {
        return Err(DecimalError::ArithmeticOverflow);
    }
    let scaled = value * 10_f64.powi(i32::from(display_scale));
    if !scaled.is_finite() {
        return Err(DecimalError::ArithmeticOverflow);
    }
    let rounded = scaled.round_ties_even();
    if rounded == 0.0 {
        return Ok(0);
    }
    // 2^127 is exactly representable in f64; i128 covers [-2^127, 2^127 - 1].
    const POW2_127: f64 = 170_141_183_460_469_231_731_687_303_715_884_105_728.0;
    if rounded < -POW2_127 || rounded >= POW2_127 {
        return Err(DecimalError::ArithmeticOverflow);
    }
    Ok(rounded as i128)
}

fn format_scaled_i128(mantissa: i128, scale: u8) -> String {
    ExactDecimal::new(mantissa, scale)
        .expect("display scale <= MAX_SCALE")
        .to_string()
}

fn format_derived_fx_rate(value: f64) -> Option<String> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let precision = if value >= 0.01 {
        6
    } else if value >= 0.0001 {
        8
    } else {
        12
    };
    let formatted = format!("{value:.precision$}");
    let trimmed = if formatted.contains('.') {
        formatted
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    } else {
        formatted
    };
    let parsed = ExactDecimal::parse(&trimmed).ok()?;
    if parsed.is_positive() {
        Some(parsed.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decimal::PostingAmount;
    use crate::id::EntityId;
    use crate::model::{LedgerData, RawAccount, RawFxRate, RawPosting, RawTransaction};

    #[test]
    fn sign_conversion_and_net_worth_identity() {
        let usd = CurrencyId(0);
        let assets_raw = AccountBalance::from_single(usd, ExactDecimal::parse("1000.00").unwrap());
        let liab_raw = AccountBalance::from_single(usd, ExactDecimal::parse("-300.00").unwrap());

        let assets_disp = balance_to_display_sign(AccountType::Assets, &assets_raw).unwrap();
        let liab_disp = balance_to_display_sign(AccountType::Liabilities, &liab_raw).unwrap();
        assert_eq!(assets_disp.get(usd), ExactDecimal::parse("1000.00").unwrap());
        assert_eq!(liab_disp.get(usd), ExactDecimal::parse("300.00").unwrap());

        // NetWorth = Assets_raw + Liabilities_raw = Assets_disp - Liabilities_disp = 700.00
        let nw = compute_net_worth(&assets_raw, &liab_raw).unwrap();
        assert_eq!(nw.get(usd), ExactDecimal::parse("700.00").unwrap());
        assert_eq!(
            assets_disp.get(usd).checked_sub(liab_disp.get(usd)).unwrap(),
            nw.get(usd)
        );
    }

    #[test]
    fn fx_valuation_no_lookahead_staleness_and_missing_states() {
        let d_open = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
        let d_tx = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();

        let data = LedgerData {
            accounts: vec![
                RawAccount {
                    name: "Assets:USD".into(),
                    root_type: AccountType::Assets,
                    open_date: d_open,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                },
                RawAccount {
                    name: "Assets:EUR".into(),
                    root_type: AccountType::Assets,
                    open_date: d_open,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                },
                RawAccount {
                    name: "Equity:Opening".into(),
                    root_type: AccountType::Equity,
                    open_date: d_open,
                    close_date: None,
                    allowed_currencies: None,
                    on_budget: false,
                },
            ],
            transactions: vec![
                RawTransaction {
                    id: EntityId::new(1).unwrap(),
                    date: d_tx,
                    kind: crate::model::TransactionKind::Standard,
                    status: crate::model::TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "open usd".into(),
                    postings: vec![
                        RawPosting {
                            account: "Assets:USD".into(),
                            amount: PostingAmount::parse("100.00").unwrap(),
                            currency: "USD".into(),
                            payee: None,
                            tags: vec![],
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Equity:Opening".into(),
                            amount: PostingAmount::parse("-100.00").unwrap(),
                            currency: "USD".into(),
                            payee: None,
                            tags: vec![],
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                },
                RawTransaction {
                    id: EntityId::new(2).unwrap(),
                    date: d_tx,
                    kind: crate::model::TransactionKind::Standard,
                    status: crate::model::TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "open eur".into(),
                    postings: vec![
                        RawPosting {
                            account: "Assets:EUR".into(),
                            amount: PostingAmount::parse("50.00").unwrap(),
                            currency: "EUR".into(),
                            payee: None,
                            tags: vec![],
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Equity:Opening".into(),
                            amount: PostingAmount::parse("-50.00").unwrap(),
                            currency: "EUR".into(),
                            payee: None,
                            tags: vec![],
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                },
            ],
            fx_rates: vec![
                RawFxRate {
                    date: NaiveDate::from_ymd_opt(2026, 5, 1).unwrap(),
                    base: "USD".into(),
                    quote: "CNY".into(),
                    rate: ExactDecimal::parse("7.20").unwrap(),
                    source: None,
                },
                // Future rate after 2026-05-10 -> MUST NOT be used on 2026-05-10 (no look-ahead!)
                RawFxRate {
                    date: NaiveDate::from_ymd_opt(2026, 5, 20).unwrap(),
                    base: "USD".into(),
                    quote: "CNY".into(),
                    rate: ExactDecimal::parse("9.99").unwrap(),
                    source: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();
        let fx = FxBook::from_ledger(&ledger);
        let cfg = ValuationConfig {
            target_currency: "CNY".into(),
            display_scale: 2,
            stale_after_days: 7,
            pivot_currencies: vec!["USD".into()],
        };

        // 1. Before any FX rate exists (2026-04-30): USD & EUR both missing -> Unvalued (None, NOT 0!)
        let usd_bal = ledger
            .balance_at(ledger.symbols.get_account("Assets:USD").unwrap(), d_tx)
            .unwrap();
        let unvalued = fx
            .value_balance(&usd_bal, NaiveDate::from_ymd_opt(2026, 4, 30).unwrap(), &cfg)
            .unwrap();
        assert_eq!(unvalued.amount, None);
        assert!(matches!(unvalued.status, ValuationStatus::Unvalued { .. }));

        // 2. On 2026-05-05: USD->CNY quote from 2026-05-01 (age 4 <= 7) -> Complete, 720.00 (ignores 5/20 9.99!)
        let complete = fx
            .value_balance(&usd_bal, NaiveDate::from_ymd_opt(2026, 5, 5).unwrap(), &cfg)
            .unwrap();
        assert_eq!(complete.amount, Some(WireDecimal("720.00".into())));
        assert_eq!(
            complete.status,
            ValuationStatus::Complete {
                oldest_quote_date: Some(NaiveDate::from_ymd_opt(2026, 5, 1).unwrap()),
            }
        );

        // 3. On 2026-05-10: USD->CNY quote from 2026-05-01 (age 9 > 7) -> Stale!
        let stale = fx.value_balance(&usd_bal, d_tx, &cfg).unwrap();
        assert_eq!(stale.amount, Some(WireDecimal("720.00".into())));
        assert!(matches!(stale.status, ValuationStatus::Stale { .. }));

        // 4. Assets rollup has BOTH USD (valued) and EUR (no quote) -> Partial (EUR explicitly listed!)
        let assets_bal = ledger.subtree_balance_at("Assets", d_tx).unwrap();
        let partial = fx.value_balance(&assets_bal, d_tx, &cfg).unwrap();
        assert_eq!(partial.amount, Some(WireDecimal("720.00".into())));
        assert!(matches!(partial.status, ValuationStatus::Partial { .. }));
        assert_eq!(
            partial.missing_amounts.get("EUR"),
            Some(&WireDecimal("50.00".into()))
        );

        let ranker = FxValuation::from_ledger(&ledger, &cfg);
        for (balance, date, expected) in [
            (
                &usd_bal,
                NaiveDate::from_ymd_opt(2026, 4, 30).unwrap(),
                unvalued,
            ),
            (&usd_bal, d_tx, stale),
            (&assets_bal, d_tx, partial),
        ] {
            assert_eq!(
                ranker.rank_amount(balance, date).unwrap(),
                expected.amount.map(|amount| amount.to_exact().unwrap())
            );
        }
    }

    #[test]
    fn bankers_rounding_half_to_even() {
        for (s, expected) in [("0.005", 0), ("0.015", 2), ("0.025", 2), ("0.035", 4)] {
            let val = apply_path_f64(ExactDecimal::parse(s).unwrap(), ResolvedPath::Identity);
            assert_eq!(round_bankers_to_i128(val, 2).unwrap(), expected);
        }
    }

    #[test]
    fn portfolio_accumulates_before_rounding() {
        let mut syms = SymbolTable::new();
        let usd = syms.intern_currency("USD");
        let gbp = syms.intern_currency("GBP");
        let eur = syms.intern_currency("EUR");
        let dt = NaiveDate::from_ymd_opt(2026, 5, 1).unwrap();

        let rates = vec![
            FxRate {
                date: dt,
                base_currency: usd,
                quote_currency: eur,
                rate: ExactDecimal::parse("0.005").unwrap(),
            },
            FxRate {
                date: dt,
                base_currency: gbp,
                quote_currency: eur,
                rate: ExactDecimal::parse("0.005").unwrap(),
            },
        ];
        let fx = FxBook::try_new(&syms, &rates).unwrap();
        let mut bal = AccountBalance::empty();
        bal.add_amount(usd, ExactDecimal::parse("1").unwrap()).unwrap();
        bal.add_amount(gbp, ExactDecimal::parse("1").unwrap()).unwrap();

        let cfg = ValuationConfig::new("EUR", 2);
        let valued = fx.value_balance(&bal, dt, &cfg).unwrap();
        // 0.005 + 0.005 = 0.010 -> MUST round ONCE to 0.01 EUR, not 0.00 + 0.00 = 0.00!
        assert_eq!(valued.amount, Some(WireDecimal("0.01".into())));
    }

    #[test]
    fn two_hop_unnormalized_trailing_zeros_never_spurious_overflow() {
        let mut syms = SymbolTable::new();
        let a = syms.intern_currency("AAA");
        let b = syms.intern_currency("USD");
        let c = syms.intern_currency("CCC");
        let dt = NaiveDate::from_ymd_opt(2026, 5, 1).unwrap();

        let rates = vec![
            FxRate {
                date: dt,
                base_currency: a,
                quote_currency: b,
                rate: ExactDecimal::parse("1000000.000000000000000000").unwrap(),
            },
            FxRate {
                date: dt,
                base_currency: b,
                quote_currency: c,
                rate: ExactDecimal::parse("1000000.000000000000000000").unwrap(),
            },
        ];
        let fx = FxBook::try_new(&syms, &rates).unwrap();
        let bal = AccountBalance::from_single(
            a,
            ExactDecimal::parse("1.000000000000000000").unwrap(),
        );
        let cfg = ValuationConfig::new("CCC", 2);
        let valued = fx.value_balance(&bal, dt, &cfg).unwrap();
        assert_eq!(
            valued.amount,
            Some(WireDecimal("1000000000000.00".into()))
        );
    }

    #[test]
    fn fx_book_handles_unsorted_zero_and_conflicting_rates_safely() {
        let mut syms = SymbolTable::new();
        let usd = syms.intern_currency("USD");
        let cny = syms.intern_currency("CNY");
        let d1 = NaiveDate::from_ymd_opt(2026, 5, 1).unwrap();
        let d2 = NaiveDate::from_ymd_opt(2026, 5, 2).unwrap();

        // Zero inverse quote must be rejected (no div-by-zero panic!)
        let bad_rates = vec![FxRate {
            date: d1,
            base_currency: cny,
            quote_currency: usd,
            rate: ExactDecimal::ZERO,
        }];
        assert!(FxBook::try_new(&syms, &bad_rates).is_err());

        // Unsorted input still resolves d2 over d1 accurately
        let unsorted = vec![
            FxRate {
                date: d2,
                base_currency: usd,
                quote_currency: cny,
                rate: ExactDecimal::parse("7.30").unwrap(),
            },
            FxRate {
                date: d1,
                base_currency: usd,
                quote_currency: cny,
                rate: ExactDecimal::parse("7.10").unwrap(),
            },
        ];
        let fx_sorted = FxBook::try_new(&syms, &unsorted).unwrap();
        let bal = AccountBalance::from_single(usd, ExactDecimal::parse("10").unwrap());
        assert_eq!(
            fx_sorted
                .value_balance(&bal, d1, &ValuationConfig::new("CNY", 2))
                .unwrap()
                .amount,
            Some(WireDecimal("71.00".into()))
        );
        assert_eq!(
            fx_sorted
                .value_balance(&bal, d2, &ValuationConfig::new("CNY", 2))
                .unwrap()
                .amount,
            Some(WireDecimal("73.00".into()))
        );

        // Conflicting same-day quotes are rejected regardless of input order
        let conflict_a = vec![
            FxRate {
                date: d1,
                base_currency: usd,
                quote_currency: cny,
                rate: ExactDecimal::parse("7.10").unwrap(),
            },
            FxRate {
                date: d1,
                base_currency: usd,
                quote_currency: cny,
                rate: ExactDecimal::parse("7.90").unwrap(),
            },
        ];
        let mut conflict_b = conflict_a.clone();
        conflict_b.reverse();
        assert!(FxBook::try_new(&syms, &conflict_a).is_err());
        assert!(FxBook::try_new(&syms, &conflict_b).is_err());
    }
}

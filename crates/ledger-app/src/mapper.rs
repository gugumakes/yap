//! Pure mapping functions between `ledger_core::Ledger` domain models and ledger application DTOs.

use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{Datelike, NaiveDate};
use ledger_core::ledger::{PostingSliceMatcher, RegisterAccountBalances};
use ledger_core::{
    balance_to_display_sign, compute_net_worth, evaluate_project_close_sweep_snapshot,
    is_reserved_trading_account_name, is_valid_currency_code, month_end_date,
    reconcile_difference_valuation, to_display_sign, AccountBalance, AccountBalances, AccountId,
    AccountType, BalanceMap, EntityId, EnvelopeEvaluation, ExactDecimal, FilteredPostingSummary,
    FxValuation, KindOrder, Ledger, RawBudgetEnvelope, Transaction, TransactionStatus,
    ValuationConfig, ValuationStatus, ValuedAmount, YearMonth,
};

use crate::dto::{
    validate_safe_int, ActivityAnalyticsDto, ActivityDimensionDto, AutocompleteAccountItemDto,
    AutocompleteCatalogDto, AutocompletePayeeItemDto, AutocompleteProjectItemDto,
    AutocompleteTagItemDto, BudgetAllocationDto, BudgetAllocationFilterDto,
    BudgetEnvelopeEvaluationDto, BudgetOverviewDto, CashflowAnalyticsDto, CashflowMonthPointDto,
    CurrencyAmountDto, CurrencyBudgetPoolDto, CurrencyExposureItemDto, DailyActivityCellDto,
    DashboardCategoryItemDto, DashboardMonthPointDto, DimensionBreakdownItemDto, FxHistoryDto,
    FxHistoryPointDto, FxQuoteDisplayDto, HierarchyBreakdownDto, HierarchyBreakdownNodeDto,
    IsoDate, NetWorthAnalyticsDto, NetWorthGroupByDto, NetWorthSeriesPointDto, OverviewDto,
    ProjectBudgetCurrencySummaryDto, ProjectBudgetSummaryDto, ProjectDayPointDto,
    ProjectDetailSeriesDto, RegisterAccountStatsDto, RegisterArchiveIndexDto,
    RegisterArchiveIndexRequestDto, RegisterCurrencyStatsDto, RegisterDayDto, RegisterFilter,
    RegisterFilterOptionsDto, RegisterMonthBucketDto, RegisterMonthNetDto, RegisterPageRequestDto,
    RegisterPageResponseDto, RegisterPayeeDto, RegisterRowDto, RegisterRowKindDto, SankeyColumnDto,
    SankeyLinkDto, SankeyNodeDto, SeriesKeyDto, SeriesSliceDto, SortDirectionDto, TagFilterScope,
    UnbudgetedOutflowItemDto, UpcomingCommitmentMonthDto, UpcomingExpenseItemDto,
    UpcomingExpenseKindDto, ValuationStatusDto, ValuedTotalDto, WireDecimal,
};
use crate::fx_sync::collect_workspace_fx_currencies;

pub fn parse_iso_date(s: &str, field: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d")
        .map_err(|e| format!("invalid {field} date '{s}': {e}"))
}

/// Native request dates must round-trip byte for byte (no trimming or padding).
pub fn parse_strict_date(raw: &str, field: &str) -> Result<NaiveDate, String> {
    let date = parse_iso_date(raw, field)?;
    if raw.len() != 10 || format_iso_date(date) != raw {
        return Err(format!("invalid {field} date '{raw}': expected YYYY-MM-DD"));
    }
    Ok(date)
}

pub fn format_iso_date(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

pub fn parse_year_month(month: &str) -> Result<(NaiveDate, NaiveDate), String> {
    let parts: Vec<&str> = month.trim().split('-').collect();
    if parts.len() != 2 {
        return Err(format!("invalid month '{month}': expected YYYY-MM"));
    }
    let year: i32 = parts[0]
        .parse()
        .map_err(|e| format!("invalid year in month '{month}': {e}"))?;
    let m: u8 = parts[1]
        .parse()
        .map_err(|e| format!("invalid month number in '{month}': {e}"))?;
    if !(1..=12).contains(&m) {
        return Err(format!("month out of range in '{month}'"));
    }
    let from = NaiveDate::from_ymd_opt(year, m as u32, 1)
        .ok_or_else(|| format!("invalid calendar month '{month}'"))?;
    let to = month_end_date(year, m);
    Ok((from, to))
}

fn map_valued_total(valued: ValuedAmount) -> ValuedTotalDto {
    let (status, oldest_quote_date, missing_currencies, stale_currencies) = match valued.status {
        ValuationStatus::Complete { oldest_quote_date } => (
            ValuationStatusDto::Complete,
            oldest_quote_date.map(format_iso_date),
            Vec::new(),
            Vec::new(),
        ),
        ValuationStatus::Stale {
            oldest_quote_date,
            stale_currencies,
        } => (
            ValuationStatusDto::Stale,
            Some(format_iso_date(oldest_quote_date)),
            Vec::new(),
            stale_currencies,
        ),
        ValuationStatus::Partial {
            missing_currencies,
            stale_currencies,
            oldest_quote_date,
        } => (
            ValuationStatusDto::Partial,
            oldest_quote_date.map(format_iso_date),
            missing_currencies,
            stale_currencies,
        ),
        ValuationStatus::Unvalued { missing_currencies } => (
            ValuationStatusDto::Unvalued,
            None,
            missing_currencies,
            Vec::new(),
        ),
    };
    let mut native_breakdown: Vec<_> = valued
        .converted_legs
        .into_iter()
        .map(|leg| CurrencyAmountDto {
            currency: leg.source_currency,
            amount: leg.source_amount,
        })
        .chain(
            valued
                .missing_amounts
                .into_iter()
                .map(|(currency, amount)| CurrencyAmountDto { currency, amount }),
        )
        .collect();
    native_breakdown.sort_unstable_by(|a, b| a.currency.cmp(&b.currency));
    ValuedTotalDto {
        display_currency: valued.target_currency,
        amount: valued.amount,
        status,
        oldest_quote_date,
        missing_currencies,
        stale_currencies,
        native_breakdown,
    }
}

fn step_year_month(ym: YearMonth, delta_months: i32) -> YearMonth {
    let total = ym.year * 12 + (ym.month as i32 - 1) + delta_months;
    let year = total.div_euclid(12);
    let month = (total.rem_euclid(12) + 1) as u8;
    YearMonth::new(year, month)
}

pub(crate) fn dashboard_month_window_with_range(
    ledger: &Ledger,
    end_date: NaiveDate,
    date_from: Option<NaiveDate>,
    range_months: Option<u32>,
) -> Vec<YearMonth> {
    let end = YearMonth::from_date(end_date);
    let count = if let Some(from) = date_from.filter(|date| *date <= end_date) {
        let start = YearMonth::from_date(from);
        ((end.year - start.year) * 12 + i32::from(end.month) - i32::from(start.month) + 1).min(12)
    } else if let Some(requested) = range_months {
        let clamped = requested.clamp(1, 60);
        if clamped >= 60 {
            if let Some(first_tx) = ledger
                .live_transactions_in_date_range(NaiveDate::MIN, end_date)
                .next()
            {
                let start = YearMonth::from_date(first_tx.date);
                ((end.year - start.year) * 12 + i32::from(end.month) - i32::from(start.month) + 1)
                    .clamp(1, 60)
            } else {
                6
            }
        } else {
            clamped as i32
        }
    } else {
        6
    };
    let earliest = YearMonth::from_date(NaiveDate::MIN);
    let available =
        (end.year - earliest.year) * 12 + i32::from(end.month) - i32::from(earliest.month) + 1;
    let count = count.min(available);
    (0..count)
        .rev()
        .map(|offset| step_year_month(end, -offset))
        .collect()
}

fn dashboard_month_ranges(
    months: &[YearMonth],
    as_of: NaiveDate,
    date_from: Option<NaiveDate>,
) -> Vec<(NaiveDate, NaiveDate)> {
    months
        .iter()
        .map(|month| {
            (
                month.start_date().max(date_from.unwrap_or(NaiveDate::MIN)),
                month.end_date().min(as_of),
            )
        })
        .collect()
}

fn compute_dashboard_slice(
    ledger: &Ledger,
    filter: &RegisterFilter,
    as_of: NaiveDate,
    range_months: Option<u32>,
) -> Result<FilteredPostingSummary, String> {
    let months = dashboard_month_window_with_range(ledger, as_of, filter.date_from, range_months);
    ledger
        .filtered_posting_summary(filter, &months, as_of)
        .map_err(|e| format!("failed to compute filtered balances: {e}"))
}

pub(crate) enum DashboardAggregation {
    Filtered(FilteredPostingSummary),
    Period(DashboardActivity),
}

pub(crate) fn compute_dashboard_aggregation(
    ledger: &Ledger,
    filter: &RegisterFilter,
    as_of: NaiveDate,
    range_months: Option<u32>,
) -> Result<DashboardAggregation, String> {
    if filter.has_slice_predicates() {
        return compute_dashboard_slice(ledger, filter, as_of, range_months)
            .map(DashboardAggregation::Filtered);
    }
    let (Some(from), Some(to)) = (filter.date_from, filter.date_to) else {
        unreachable!("shared date-only aggregation requires an explicit range");
    };
    let months = dashboard_month_window_with_range(ledger, to, Some(from), range_months);
    let ranges = dashboard_month_ranges(&months, to, Some(from));
    dashboard_activity(ledger, (from, to), &ranges)
        .map(DashboardAggregation::Period)
        .map_err(|e| format!("failed to build dashboard balances: {e}"))
}

fn strip_root_prefix(account: &str) -> String {
    account
        .split_once(':')
        .map(|(_, rest)| rest.to_owned())
        .unwrap_or_else(|| account.to_owned())
}

fn build_category_breakdown<'a>(
    ledger: &Ledger,
    balances: impl Iterator<Item = (AccountId, &'a AccountBalance)>,
    target_root: AccountType,
    fx: &FxValuation<'_>,
    as_of: NaiveDate,
) -> Result<Vec<DashboardCategoryItemDto>, ledger_core::DecimalError> {
    const LIMIT: usize = 8;
    // The two dashboard categories already use display signs in raw accounting balances.
    debug_assert!(matches!(
        target_root,
        AccountType::Assets | AccountType::Expenses
    ));
    let mut ranked: Vec<(Option<ExactDecimal>, &str, &AccountBalance)> = Vec::new();
    for (id, balance) in balances {
        let Some(account) = ledger.account(id).filter(|a| a.root_type == target_root) else {
            continue;
        };
        if balance.is_empty() {
            continue;
        }
        let amount = fx.rank_amount(balance, as_of)?;
        if !amount.is_some_and(|amount| !amount.is_positive()) {
            ranked.push((amount, &account.name, balance));
        }
    }
    let order = |a: &(Option<ExactDecimal>, &str, &AccountBalance),
                 b: &(Option<ExactDecimal>, &str, &AccountBalance)| {
        b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1))
    };
    if ranked.len() > LIMIT {
        ranked.select_nth_unstable_by(LIMIT, order);
        ranked.truncate(LIMIT);
    }
    ranked.sort_unstable_by(order);
    ranked
        .into_iter()
        .map(|(_, account, balance)| {
            Ok(DashboardCategoryItemDto {
                account: account.to_owned(),
                label: strip_root_prefix(account),
                total: map_valued_total(fx.value_balance(balance, as_of)?),
            })
        })
        .collect()
}

#[derive(Default)]
struct DashboardBalances {
    assets: AccountBalance,
    liabilities: AccountBalance,
    income: AccountBalance,
    expenses: AccountBalance,
}

impl DashboardBalances {
    fn from_accounts(
        ledger: &Ledger,
        activity: &AccountBalances,
        stock: Option<&BalanceMap>,
    ) -> Result<Self, ledger_core::DecimalError> {
        let mut totals = Self::default();
        if let Some(stock) = stock {
            let tree = ledger.account_tree();
            totals.assets = tree.rollup_balance("Assets", stock)?;
            totals.liabilities = tree.rollup_balance("Liabilities", stock)?;
        }
        for (&id, balance) in activity {
            let Some(account) = ledger.account(id) else {
                continue;
            };
            match account.root_type {
                AccountType::Income => totals.income.merge(balance)?,
                AccountType::Expenses => totals.expenses.merge(balance)?,
                AccountType::Assets if stock.is_none() => totals.assets.merge(balance)?,
                AccountType::Liabilities if stock.is_none() => totals.liabilities.merge(balance)?,
                _ => {}
            }
        }
        Ok(totals)
    }

    fn value(
        self,
        fx: &FxValuation<'_>,
        date: NaiveDate,
    ) -> Result<DashboardValues, ledger_core::DecimalError> {
        let net_worth = compute_net_worth(&self.assets, &self.liabilities)?;
        let liabilities = self.liabilities.negate()?;
        let income = self.income.negate()?;
        let mut savings = income.clone();
        for (currency, amount) in self.expenses.iter() {
            savings.sub_amount(currency, amount)?;
        }
        let assets = fx.value_balance(&self.assets, date)?;
        let liabilities = fx.value_balance(&liabilities, date)?;
        let mut net_worth = fx.value_balance(&net_worth, date)?;
        reconcile_difference_valuation(&assets, &liabilities, &mut net_worth)?;
        let income = fx.value_balance(&income, date)?;
        let expenses = fx.value_balance(&self.expenses, date)?;
        let mut savings = fx.value_balance(&savings, date)?;
        reconcile_difference_valuation(&income, &expenses, &mut savings)?;
        Ok(DashboardValues {
            assets,
            liabilities,
            net_worth,
            income,
            expenses,
            savings,
        })
    }
}

struct DashboardValues {
    assets: ValuedAmount,
    liabilities: ValuedAmount,
    net_worth: ValuedAmount,
    income: ValuedAmount,
    expenses: ValuedAmount,
    savings: ValuedAmount,
}

/// One date-only query shares the opening and closing stocks across the period
/// and all chart months. Retain the final stock for the overview, if computed.
pub(crate) struct DashboardActivity {
    pub(crate) period: AccountBalances,
    end_stock: Option<Arc<BalanceMap>>,
    // Keep chart errors separate so callers reading only the period can still use it.
    months: Vec<Option<Result<AccountBalances, ledger_core::DecimalError>>>,
}

fn dashboard_activity(
    ledger: &Ledger,
    period: (NaiveDate, NaiveDate),
    months: &[(NaiveDate, NaiveDate)],
) -> Result<DashboardActivity, ledger_core::DecimalError> {
    let mut query = ledger.activity_query();
    let activity = query.period_activity(period.0, period.1)?;
    let chart = months
        .iter()
        .map(|&(from, to)| ((from, to) != period).then(|| query.period_activity(from, to)))
        .collect();
    Ok(DashboardActivity {
        period: activity,
        end_stock: months.last().and_then(|&(_, to)| query.cached_balances_at(to)),
        months: chart,
    })
}

pub fn build_overview(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    month_str: Option<String>,
    filter: Option<&RegisterFilter>,
    display_currency: &str,
    display_scale: u8,
    stale_after_days: u32,
) -> Result<OverviewDto, String> {
    let mut cfg = ValuationConfig::new(display_currency, display_scale);
    cfg.stale_after_days = stale_after_days;
    build_overview_with_aggregation(
        ledger, as_of_date, month_str, filter, None, &cfg, None, None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_overview_with_aggregation(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    month_str: Option<String>,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    cfg: &ValuationConfig,
    shared: Option<&DashboardAggregation>,
    fx_currencies: Option<&[String]>,
) -> Result<OverviewDto, String> {
    let has_slice = filter.is_some_and(RegisterFilter::has_slice_predicates);
    let filter_date_from = filter.and_then(|f| f.date_from);
    let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(as_of_date);

    let (month_label, period_from, period_to, period_from_iso) = if let Some(df) = filter_date_from
    {
        (
            format!(
                "{:04}-{:02}",
                effective_as_of.year(),
                effective_as_of.month()
            ),
            df,
            effective_as_of,
            Some(format_iso_date(df)),
        )
    } else if has_slice {
        (
            format!(
                "{:04}-{:02}",
                effective_as_of.year(),
                effective_as_of.month()
            ),
            NaiveDate::MIN,
            effective_as_of,
            None,
        )
    } else {
        let (m_label, p_from, raw_p_to) = match month_str.as_deref().map(str::trim) {
            Some(m) if !m.is_empty() => {
                let (from, to) = parse_year_month(m)?;
                (m.to_owned(), from, to)
            }
            _ => {
                let from =
                    NaiveDate::from_ymd_opt(effective_as_of.year(), effective_as_of.month(), 1)
                        .ok_or_else(|| "failed to compute start of month".to_string())?;
                let to = month_end_date(effective_as_of.year(), effective_as_of.month() as u8);
                (
                    format!(
                        "{:04}-{:02}",
                        effective_as_of.year(),
                        effective_as_of.month()
                    ),
                    from,
                    to,
                )
            }
        };
        // Strictly prevent future-activity leakage on historical asOfDate queries:
        // clamp end of month to effective_as_of (when effective_as_of < p_from, zero activity).
        let p_to = raw_p_to.min(effective_as_of);
        (m_label, p_from, p_to, Some(format_iso_date(p_from)))
    };

    let fx = FxValuation::from_ledger(ledger, cfg);
    let months =
        dashboard_month_window_with_range(ledger, effective_as_of, filter_date_from, range_months);
    let month_ranges = dashboard_month_ranges(&months, effective_as_of, filter_date_from);
    let valuation_error = |e| format!("failed to build dashboard balances: {e}");
    let owned_slice;
    let slice = if let Some(filter) = filter.filter(|_| has_slice) {
        Some(
            if let Some(DashboardAggregation::Filtered(slice)) = shared {
                slice
            } else {
                owned_slice =
                    compute_dashboard_slice(ledger, filter, effective_as_of, range_months)?;
                &owned_slice
            },
        )
    } else {
        None
    };

    let owned_activity;
    let unfiltered = if slice.is_none() {
        let activity = if let Some(DashboardAggregation::Period(activity)) = shared {
            activity
        } else {
            owned_activity = dashboard_activity(ledger, (period_from, period_to), &month_ranges)
                .map_err(valuation_error)?;
            &owned_activity
        };
        let stock = match &activity.end_stock {
            Some(stock) => Arc::clone(stock),
            None => ledger.all_balances_at(effective_as_of).map_err(valuation_error)?,
        };
        Some((stock, activity))
    } else {
        None
    };
    let (totals, top_expenses, asset_allocation, matched_tx_count, pending_tx_count) =
        if let Some(slice) = slice {
            let accounts = || slice.balances.iter().map(|(&id, balance)| (id, balance));
            (
                DashboardBalances::from_accounts(ledger, &slice.balances, None)
                    .map_err(valuation_error)?,
                build_category_breakdown(
                    ledger,
                    accounts(),
                    AccountType::Expenses,
                    &fx,
                    effective_as_of,
                )
                .map_err(valuation_error)?,
                build_category_breakdown(
                    ledger,
                    accounts(),
                    AccountType::Assets,
                    &fx,
                    effective_as_of,
                )
                .map_err(valuation_error)?,
                slice.matched,
                slice.pending,
            )
        } else {
            let (stock, activity) = unfiltered.as_ref().expect("unfiltered dashboard balances");
            let activity = &activity.period;
            let (matched, pending) =
                ledger.count_transactions_in_range(filter_date_from, effective_as_of);
            (
                DashboardBalances::from_accounts(ledger, activity, Some(stock))
                    .map_err(valuation_error)?,
                build_category_breakdown(
                    ledger,
                    activity.iter().map(|(&id, b)| (id, b)),
                    AccountType::Expenses,
                    &fx,
                    effective_as_of,
                )
                .map_err(valuation_error)?,
                build_category_breakdown(
                    ledger,
                    stock.iter().map(|(&id, b)| (id, b.as_ref())),
                    AccountType::Assets,
                    &fx,
                    effective_as_of,
                )
                .map_err(valuation_error)?,
                matched,
                pending,
            )
        };
    let DashboardValues {
        assets,
        liabilities,
        net_worth,
        income,
        expenses,
        savings,
    } = totals
        .value(&fx, effective_as_of)
        .map_err(valuation_error)?;
    let (assets, liabilities, net_worth) = (
        map_valued_total(assets),
        map_valued_total(liabilities),
        map_valued_total(net_worth),
    );
    let (monthly_income, monthly_expenses, monthly_net_savings) = (
        map_valued_total(income),
        map_valued_total(expenses),
        map_valued_total(savings),
    );

    let mut monthly_series = Vec::with_capacity(months.len());
    for (index, (month, &(from, to))) in months.iter().zip(&month_ranges).enumerate() {
        let raw = if from > to {
            DashboardBalances::default()
        } else if let Some(slice) = slice {
            let month = slice.monthly[index]
                .as_ref()
                .map_err(|e| format!("failed to compute filtered monthly series: {e}"))?;
            DashboardBalances::from_accounts(ledger, month, None).map_err(valuation_error)?
        } else {
            let (stock, activity) = unfiltered.as_ref().expect("unfiltered dashboard balances");
            let month = match &activity.months[index] {
                Some(month) => month
                    .as_ref()
                    .map_err(|e| format!("failed to build dashboard balances: {e}"))?,
                None => &activity.period,
            };
            let previous;
            let at_end = if to == effective_as_of {
                stock
            } else {
                previous = ledger.all_balances_at(to).map_err(valuation_error)?;
                &previous
            };
            DashboardBalances::from_accounts(ledger, month, Some(at_end))
                .map_err(valuation_error)?
        };
        let values = raw.value(&fx, to).map_err(valuation_error)?;
        let income = map_valued_total(values.income);
        let net_savings = map_valued_total(values.savings);
        monthly_series.push(DashboardMonthPointDto {
            savings_rate_pct_exact: compute_savings_rate_pct(&income, &net_savings),
            month: format!("{:04}-{:02}", month.year, month.month),
            income,
            expenses: map_valued_total(values.expenses),
            net_savings,
            net_worth: map_valued_total(values.net_worth),
        });
    }

    let assertion_filter = RegisterFilter {
        date_from: None,
        date_to: Some(effective_as_of),
        ..filter.cloned().unwrap_or_default()
    };
    let failed_assertions: Vec<_> = ledger
        .query_balance_assertions(&assertion_filter)
        .into_iter()
        .filter(|a| !a.passed)
        .cloned()
        .collect();

    let all_totals = [
        &assets,
        &liabilities,
        &net_worth,
        &monthly_income,
        &monthly_expenses,
        &monthly_net_savings,
    ];

    let mut missing_fx = BTreeSet::new();
    let mut stale_fx = BTreeSet::new();
    let mut oldest_fx: Option<String> = None;
    let mut any_unvalued = false;
    let mut any_partial = false;
    let mut any_valued_nonzero = false;

    for t in &all_totals {
        if !t.native_breakdown.is_empty() && t.amount.is_some() {
            any_valued_nonzero = true;
        }
        for c in &t.missing_currencies {
            missing_fx.insert(c.clone());
        }
        for c in &t.stale_currencies {
            stale_fx.insert(c.clone());
        }
        if let Some(ref qd) = t.oldest_quote_date {
            oldest_fx = Some(match oldest_fx {
                Some(prev) => prev.min(qd.clone()),
                None => qd.clone(),
            });
        }
        match t.status {
            ValuationStatusDto::Unvalued => any_unvalued = true,
            ValuationStatusDto::Partial => any_partial = true,
            _ => {}
        }
    }

    let fx_coverage_status = if any_unvalued && !any_valued_nonzero {
        ValuationStatusDto::Unvalued
    } else if any_partial || !missing_fx.is_empty() {
        ValuationStatusDto::Partial
    } else if !stale_fx.is_empty() {
        ValuationStatusDto::Stale
    } else {
        ValuationStatusDto::Complete
    };

    let quote = |currency: String| {
        let eff = fx.effective_quote(&currency, effective_as_of);
        FxQuoteDisplayDto {
            currency,
            quote_date: eff.as_ref().map(|q| format_iso_date(q.quote_date)),
            is_stale: eff.as_ref().is_some_and(|q| q.is_stale),
            rate: eff.map(|q| q.rate),
        }
    };
    let fx_quotes = match fx_currencies {
        Some(currencies) => currencies.iter().cloned().map(quote).collect(),
        None => collect_workspace_fx_currencies(ledger, &cfg.target_currency)
            .into_iter()
            .map(quote)
            .collect(),
    };

    const UPCOMING_HORIZON_MONTHS: u32 = 6;
    const UPCOMING_EXPENSES_LIMIT: usize = 12;

    struct UpcomingPreviewCandidate {
        key: (NaiveDate, i64, u64),
        label: String,
        account: String,
        kind: UpcomingExpenseKindDto,
        expenses: AccountBalance,
    }

    impl PartialEq for UpcomingPreviewCandidate {
        fn eq(&self, other: &Self) -> bool {
            self.key == other.key
        }
    }
    impl Eq for UpcomingPreviewCandidate {}
    impl PartialOrd for UpcomingPreviewCandidate {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }
    impl Ord for UpcomingPreviewCandidate {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            self.key.cmp(&other.key)
        }
    }

    let mut upcoming_total_balance = AccountBalance::empty();
    let mut upcoming_expenses_count: u32 = 0;
    let mut nearest_upcoming: BinaryHeap<UpcomingPreviewCandidate> =
        BinaryHeap::with_capacity(UPCOMING_EXPENSES_LIMIT + 1);

    visit_future_expenses(
        ledger,
        effective_as_of,
        UPCOMING_HORIZON_MONTHS,
        filter,
        |entry| {
            upcoming_expenses_count += 1;
            upcoming_total_balance.merge(&entry.expenses)?;

            let key = (
                entry.tx.date,
                entry.tx.seq.unwrap_or(0),
                entry.tx.id.raw(),
            );
            let should_keep = nearest_upcoming.len() < UPCOMING_EXPENSES_LIMIT
                || nearest_upcoming.peek().is_some_and(|worst| key < worst.key);
            if should_keep {
                let account = entry.primary_account.unwrap_or("Expenses").to_owned();
                let memo_trimmed = entry.tx.memo.trim();
                let label = if !memo_trimmed.is_empty() {
                    memo_trimmed.to_owned()
                } else if let Some(payee) = entry.primary_payee {
                    payee.to_owned()
                } else {
                    strip_root_prefix(&account)
                };
                nearest_upcoming.push(UpcomingPreviewCandidate {
                    key,
                    label,
                    account,
                    kind: entry.kind,
                    expenses: entry.expenses,
                });
                if nearest_upcoming.len() > UPCOMING_EXPENSES_LIMIT {
                    nearest_upcoming.pop();
                }
            }
            Ok(())
        },
    )
    .map_err(valuation_error)?;

    let mut upcoming_expenses = Vec::with_capacity(nearest_upcoming.len());
    for item in nearest_upcoming.into_sorted_vec() {
        upcoming_expenses.push(UpcomingExpenseItemDto {
            id: item.key.2,
            date: format_iso_date(item.key.0),
            label: item.label,
            account: item.account,
            kind: item.kind,
            total: map_valued_total(
                fx.value_balance(&item.expenses, effective_as_of)
                    .map_err(valuation_error)?,
            ),
        });
    }
    let upcoming_expenses_total = map_valued_total(
        fx.value_balance(&upcoming_total_balance, effective_as_of)
            .map_err(valuation_error)?,
    );

    Ok(OverviewDto {
        savings_rate_pct_exact: compute_savings_rate_pct(&monthly_income, &monthly_net_savings),
        as_of_date: format_iso_date(effective_as_of),
        month: month_label,
        display_currency: cfg.target_currency.clone(),
        assets,
        liabilities,
        net_worth,
        monthly_income,
        monthly_expenses,
        monthly_net_savings,
        fx_coverage_status,
        oldest_fx_date: oldest_fx,
        missing_fx_currencies: missing_fx.into_iter().collect(),
        stale_fx_currencies: stale_fx.into_iter().collect(),
        fx_quotes,
        is_filtered: has_slice,
        matched_tx_count,
        period_from: period_from_iso,
        period_to: format_iso_date(period_to),
        monthly_series,
        top_expenses,
        asset_allocation,
        pending_tx_count,
        failed_assertions,
        upcoming_expenses,
        upcoming_expenses_total,
        upcoming_expenses_count,
    })
}

/// Average over all active months. Extend the quotient while representable,
/// rounding only the derived display value (ties to even), never the totals.
fn monthly_average(net: ExactDecimal, months: usize) -> Result<WireDecimal, String> {
    if months == 0 {
        return Ok(ExactDecimal::ZERO.to_wire());
    }
    let divisor = months as i128;
    let mut scale = net.scale();
    let mut quotient = net.mantissa() / divisor;
    let mut remainder = net.mantissa() % divisor;
    while remainder != 0 && scale < ledger_core::MAX_SCALE {
        let shifted = remainder * 10;
        let Some(next) = quotient
            .checked_mul(10)
            .and_then(|v| v.checked_add(shifted / divisor))
        else {
            break;
        };
        quotient = next;
        remainder = shifted % divisor;
        scale += 1;
    }
    let twice = remainder.abs() * 2;
    if twice > divisor || (twice == divisor && quotient % 2 != 0) {
        quotient = quotient
            .checked_add(remainder.signum())
            .ok_or("monthly average overflow")?;
    }
    ExactDecimal::new(quotient, scale)
        .map(|v| v.normalize().to_wire())
        .map_err(|e| e.to_string())
}

fn register_stats(balances: RegisterAccountBalances) -> Result<RegisterAccountStatsDto, String> {
    let mut currencies = Vec::with_capacity(balances.currencies.len());
    for (currency, stats) in balances.currencies {
        let monthly_average = monthly_average(stats.net, stats.months.len())?;
        let months = stats
            .months
            .into_iter()
            .map(|(key, net)| RegisterMonthNetDto {
                month: format!("{:04}-{:02}", key.year, key.month),
                net: net.to_wire(),
            })
            .collect();
        let eod = stats
            .eod
            .into_iter()
            .map(|(date, day)| RegisterDayDto {
                date: format_iso_date(date),
                balance: day.balance.to_wire(),
                assertion_passed: day.assertion_passed,
                assertion_only: day.assertion_only,
            })
            .collect();
        // All payees in the ranking have positive natural amounts. The raw
        // amounts for credit-normal accounts sort in the opposite direction.
        let mut payees: Vec<_> = stats.payees.into_iter().collect();
        payees
            .sort_by(|(_, (a, _)), (_, (b, _))| if a.is_negative() { a.cmp(b) } else { b.cmp(a) });
        let top_payees = payees
            .into_iter()
            .take(3)
            .map(|(payee, (amount, count))| RegisterPayeeDto {
                payee,
                amount: amount.to_wire(),
                count,
            })
            .collect();
        currencies.push(RegisterCurrencyStatsDto {
            currency,
            posting_count: stats.posting_count,
            net: stats.net.to_wire(),
            inflow: stats.inflow.to_wire(),
            outflow: stats.outflow.to_wire(),
            refund: stats.refund.to_wire(),
            months,
            monthly_average,
            eod,
            top_payees,
        });
    }
    Ok(RegisterAccountStatsDto {
        tx_count: balances.tx_count,
        posting_count: balances.posting_count,
        currencies,
    })
}

mod window;
use crate::dto::RegisterWindowSelection;
pub use window::read_register_window;

#[derive(Clone, Copy)]
enum RowRef<'a> {
    Tx(&'a ledger_core::Transaction),
    Balance(&'a ledger_core::BalanceAssertionResult),
}

impl<'a> RowRef<'a> {
    fn date(self) -> NaiveDate {
        match self {
            Self::Tx(tx) => tx.date,
            Self::Balance(b) => b.date,
        }
    }

    fn id(self) -> EntityId {
        match self {
            Self::Tx(tx) => tx.id,
            Self::Balance(b) => b.id,
        }
    }

    fn transaction(self) -> Option<&'a ledger_core::Transaction> {
        match self {
            Self::Tx(tx) => Some(tx),
            Self::Balance(_) => None,
        }
    }
}

fn matching_rows<'a>(
    ledger: &'a Ledger,
    filter: &RegisterFilter,
) -> impl Iterator<Item = RowRef<'a>> {
    ledger
        .query_transactions(filter)
        .into_iter()
        .filter_map(|id| ledger.transaction(id))
        .map(RowRef::Tx)
        .chain(
            ledger
                .query_balance_assertions(filter)
                .into_iter()
                .map(RowRef::Balance),
        )
}

fn ordered_rows<'a>(ledger: &'a Ledger, filter: &RegisterFilter) -> Vec<RowRef<'a>> {
    let mut rows: Vec<_> = matching_rows(ledger, filter).collect();
    rows.sort_unstable_by_key(|row| match row {
        RowRef::Tx(tx) => (tx.date, KindOrder::Transaction, tx.seq.unwrap_or(0), tx.id),
        RowRef::Balance(b) => (b.date, KindOrder::BalanceAssertion, 0, b.id),
    });
    rows
}

pub fn query_register_page(
    ledger: &Ledger,
    snapshot_version: u64,
    req: &RegisterPageRequestDto,
) -> Result<RegisterPageResponseDto, String> {
    let rows = ordered_rows(ledger, &req.filter);
    RegisterView {
        ledger,
        snapshot_version,
        filter: &req.filter,
        direction: req.sort_direction,
    }
    .page(&rows, req.offset, req.limit, None, true)
    .map(|(page, _)| page)
}

struct RegisterView<'a> {
    ledger: &'a Ledger,
    snapshot_version: u64,
    filter: &'a RegisterFilter,
    direction: SortDirectionDto,
}

impl RegisterView<'_> {
    fn page(
        &self,
        rows: &[RowRef<'_>],
        requested_offset: u32,
        limit: u32,
        selected_id: Option<u64>,
        include_stats: bool,
    ) -> Result<(RegisterPageResponseDto, Option<RegisterWindowSelection>), String> {
        let ledger = self.ledger;
        let total_count = rows.len() as u32;
        let offset = (requested_offset as usize).min(rows.len());
        let limit = (limit as usize).min(rows.len() - offset);
        // Keep the full result chronological for accumulation, including earlier pages.
        let start = match self.direction {
            SortDirectionDto::Asc => offset,
            SortDirectionDto::Desc => rows.len() - offset - limit,
        };
        let page = &rows[start..start + limit];
        let selected = selected_id.and_then(|id| rows.iter().position(|row| row.id().raw() == id));
        let retained = page.iter().chain(selected.map(|i| &rows[i]));
        let mut balances = ledger
            .register_account_balances_with_stats(
                self.filter,
                rows.iter().filter_map(|row| row.transaction()),
                retained.filter_map(|row| row.transaction().map(|tx| tx.id)),
                include_stats,
            )
            .map_err(|e| format!("failed to compute register balance: {e}"))?;
        if let Some(activity) = balances.as_mut().filter(|_| include_stats) {
            for row in rows {
                if let RowRef::Balance(assertion) = row {
                    activity.record_assertion(assertion);
                }
            }
        }
        let matcher = PostingSliceMatcher::new(ledger, Some(self.filter));
        let mut render = |row_ref: RowRef<'_>| -> Result<RegisterRowDto, String> {
            Ok(match row_ref {
                RowRef::Tx(tx) => {
                    let matched = match &mut balances {
                        Some(b) => b.matches.remove(&tx.id).ok_or("missing register match")?,
                        None => matcher.row_match(tx).map_err(|e| e.to_string())?,
                    };
                    RegisterRowDto {
                        kind: RegisterRowKindDto::Transaction,
                        transaction: Some(ledger.transaction_to_raw(tx)),
                        balance_assertion: None,
                        running_balance: balances
                            .as_mut()
                            .and_then(|b| b.by_transaction.remove(&tx.id)),
                        matched_posting_indices: matched.indices,
                        matched_net: matched.net,
                    }
                }
                RowRef::Balance(res) => RegisterRowDto {
                    kind: RegisterRowKindDto::Balance,
                    transaction: None,
                    balance_assertion: Some(res.clone()),
                    running_balance: None,
                    matched_posting_indices: Vec::new(),
                    matched_net: Vec::new(),
                },
            })
        };
        let mut page_rows = page
            .iter()
            .copied()
            .map(&mut render)
            .collect::<Result<Vec<_>, _>>()?;
        // Resolve selection against the full query, preserving its global running balance.
        let selected = if let Some(i) = selected {
            let row = if (start..start + limit).contains(&i) {
                page_rows[i - start].clone()
            } else {
                render(rows[i])?
            };
            let index = match self.direction {
                SortDirectionDto::Asc => i,
                SortDirectionDto::Desc => rows.len() - 1 - i,
            };
            Some(RegisterWindowSelection {
                index: index as u32,
                row,
            })
        } else {
            None
        };
        if self.direction == SortDirectionDto::Desc {
            page_rows.reverse();
        }

        Ok((
            RegisterPageResponseDto {
                snapshot_version: self.snapshot_version,
                total_count,
                offset: requested_offset,
                rows: page_rows,
                final_balance: balances
                    .as_mut()
                    .map(|b| std::mem::take(&mut b.final_balance)),
                account_stats: balances
                    .filter(|_| include_stats)
                    .map(register_stats)
                    .transpose()?,
            },
            selected,
        ))
    }
}

pub fn query_register_archive_index(
    ledger: &Ledger,
    snapshot_version: u64,
    req: &RegisterArchiveIndexRequestDto,
) -> RegisterArchiveIndexDto {
    archive_index(
        snapshot_version,
        req.sort_direction,
        matching_rows(ledger, &req.filter),
    )
}

fn archive_index<'a>(
    snapshot_version: u64,
    direction: SortDirectionDto,
    rows: impl Iterator<Item = RowRef<'a>>,
) -> RegisterArchiveIndexDto {
    #[derive(Default)]
    struct MonthAccumulator {
        tx_count: u32,
        balance_count: u32,
        pending_count: u32,
        failed_assertion_count: u32,
        days: BTreeSet<NaiveDate>,
    }

    let mut buckets: BTreeMap<(i32, u8), MonthAccumulator> = BTreeMap::new();
    let mut year_set: BTreeSet<i32> = BTreeSet::new();
    let mut total_count: u32 = 0;

    for row in rows {
        let date = row.date();
        let key = (date.year(), date.month() as u8);
        year_set.insert(key.0);
        let acc = buckets.entry(key).or_default();
        acc.days.insert(date);
        match row {
            RowRef::Tx(tx) => {
                acc.tx_count += 1;
                acc.pending_count += u32::from(tx.status == TransactionStatus::Pending);
            }
            RowRef::Balance(assertion) => {
                acc.balance_count += 1;
                acc.failed_assertion_count += u32::from(!assertion.passed);
            }
        }
        total_count += 1;
    }

    let mut years: Vec<i32> = year_set.into_iter().collect();
    let mut months: Vec<RegisterMonthBucketDto> = buckets
        .into_iter()
        .map(|((year, month), acc)| RegisterMonthBucketDto {
            year,
            month,
            year_month: format!("{year:04}-{month:02}"),
            tx_count: acc.tx_count,
            balance_count: acc.balance_count,
            day_count: acc.days.len() as u32,
            pending_count: acc.pending_count,
            failed_assertion_count: acc.failed_assertion_count,
        })
        .collect();

    if direction == SortDirectionDto::Desc {
        years.reverse();
        months.reverse();
    }

    RegisterArchiveIndexDto {
        snapshot_version,
        total_count,
        years,
        months,
    }
}

pub fn register_filter_options(
    ledger: &Ledger,
    filter: &RegisterFilter,
    cutoff: Option<NaiveDate>,
) -> RegisterFilterOptionsDto {
    let symbols = &ledger.symbols;
    let indexes = ledger.indexes();
    let mut projects = BTreeSet::new();
    let mut accounts = BTreeSet::new();
    if let Some(end) = cutoff {
        for &id in indexes.tx_by_project.keys() {
            if indexes
                .first_project_date(id)
                .is_some_and(|date| date <= end)
            {
                projects.extend(symbols.project_name(id));
            }
        }
        for &id in indexes.postings_by_account.keys() {
            if indexes
                .first_account_date(id)
                .is_some_and(|date| date <= end)
            {
                accounts.extend(symbols.account_name(id));
            }
        }
        for assertion in ledger.balance_assertion_results() {
            if assertion.date <= end {
                accounts.insert(&assertion.account_name);
            }
        }
    }

    // Each facet ignores only its own selection. Keep the other predicate in the
    // indexed query, and collect values from the same matching posting leg.
    let mut tags = HashSet::new();
    let mut payees = HashSet::new();
    let mut collect = |query: &RegisterFilter, want_tags: bool, want_payees: bool| {
        if !query.has_slice_predicates()
            && query.date_from.is_none()
            && (!want_tags || query.tag_scope == TagFilterScope::Effective)
        {
            // First occurrence answers a cutoff-only query exactly for payees and
            // effective tags. Posting-only and transaction-only tags can differ.
            if want_payees {
                payees.extend(indexes.postings_by_payee.keys().copied().filter(|&id| {
                    indexes
                        .payee_usage(id)
                        .is_some_and(|s| query.date_to.is_none_or(|d| s.first <= d))
                }));
            }
            if want_tags {
                tags.extend(indexes.postings_by_tag.keys().copied().filter(|&id| {
                    indexes
                        .tag_usage(id)
                        .is_some_and(|s| query.date_to.is_none_or(|d| s.first <= d))
                }));
            }
            return;
        }

        let matcher = PostingSliceMatcher::new(ledger, Some(query));
        for idx in ledger.query_transactions(query) {
            let tx = ledger.transaction(idx).expect("live query result");
            for posting in &tx.postings {
                if !matcher.matches(tx, posting) {
                    continue;
                }
                if want_tags {
                    if query.tag_scope != TagFilterScope::Posting {
                        tags.extend(tx.tag_ids.iter().copied());
                    }
                    if query.tag_scope != TagFilterScope::Transaction {
                        tags.extend(posting.tag_ids.iter().copied());
                    }
                }
                if want_payees {
                    payees.extend(posting.payee_id);
                }
            }
        }
    };
    let mut query = filter.clone();
    query.date_to = filter.date_to.into_iter().chain(cutoff).min();
    if filter.tag.is_none() && filter.payee.is_none() {
        collect(&query, true, true);
    } else {
        query.tag = None;
        collect(&query, true, false);
        query.tag.clone_from(&filter.tag);
        query.payee = None;
        collect(&query, false, true);
    }

    let names = |set: BTreeSet<&str>| set.into_iter().map(str::to_owned).collect();
    RegisterFilterOptionsDto {
        projects: names(projects),
        accounts: names(accounts),
        tags: names(
            tags.into_iter()
                .filter_map(|id| symbols.tag_name(id))
                .collect(),
        ),
        payees: names(
            payees
                .into_iter()
                .filter_map(|id| symbols.payee_name(id))
                .collect(),
        ),
    }
}

pub fn build_autocomplete_catalog(
    ledger: &Ledger,
    display_currency: &str,
) -> AutocompleteCatalogDto {
    let indexes = ledger.indexes();
    let mut accounts: Vec<AutocompleteAccountItemDto> = ledger
        .accounts()
        .iter()
        .filter(|a| !a.is_system_trading)
        .map(|a| {
            let autofill_currency = match a.allowed_currencies.as_ref() {
                Some(ids) if ids.is_empty() => None,
                Some(ids) if ids.len() == 1 => {
                    ledger.symbols.currency_code(ids[0]).map(str::to_owned)
                }
                allowed => indexes
                    .account_currency_ranks(a.id)
                    .filter(|(cid, _)| allowed.is_none_or(|ids| ids.contains(cid)))
                    .filter_map(|(cid, rank)| {
                        ledger
                            .symbols
                            .currency_code(cid)
                            .map(|code| (rank, std::cmp::Reverse(code)))
                    })
                    .max()
                    .map(|(_, code)| code.0.to_owned()),
            };

            let usage = indexes.account_usage(a.id);
            AutocompleteAccountItemDto {
                name: a.name.clone(),
                root_type: a.root_type,
                allowed_currencies: a
                    .allowed_currencies
                    .as_ref()
                    .map(|ids| {
                        ids.iter()
                            .filter_map(|&cid| ledger.symbols.currency_code(cid).map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default(),
                autofill_currency,
                on_budget: a.on_budget,
                usage_count: usage.map_or(0, |s| s.count),
                last_used_date: usage.map(|s| format_iso_date(s.last)),
            }
        })
        .collect();
    accounts.sort_by(|a, b| {
        b.last_used_date
            .cmp(&a.last_used_date)
            .then_with(|| b.usage_count.cmp(&a.usage_count))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut payees: Vec<AutocompletePayeeItemDto> = indexes
        .postings_by_payee
        .keys()
        .filter_map(|&pid| {
            let usage = indexes.payee_usage(pid)?;
            ledger
                .symbols
                .payee_name(pid)
                .map(|name| AutocompletePayeeItemDto {
                    name: name.to_owned(),
                    usage_count: usage.count,
                    last_used_date: Some(format_iso_date(usage.last)),
                })
        })
        .collect();
    payees.sort_by(|a, b| {
        b.last_used_date
            .cmp(&a.last_used_date)
            .then_with(|| b.usage_count.cmp(&a.usage_count))
            .then_with(|| a.name.cmp(&b.name))
    });

    let tag_color_map: HashMap<&str, Option<String>> = ledger
        .tag_metas()
        .iter()
        .map(|tm| (tm.name.as_str(), tm.color.clone()))
        .collect();
    let mut tag_names: BTreeSet<String> = tag_color_map.keys().map(|s| (*s).to_owned()).collect();
    for &tid in indexes.postings_by_tag.keys() {
        if indexes.tag_usage(tid).is_some() {
            if let Some(name) = ledger.symbols.tag_name(tid) {
                tag_names.insert(name.to_owned());
            }
        }
    }
    let mut tags: Vec<AutocompleteTagItemDto> = tag_names
        .into_iter()
        .map(|name| {
            let usage = ledger
                .symbols
                .get_tag(&name)
                .and_then(|tid| indexes.tag_usage(tid));
            let usage_count = usage.map_or(0, |s| s.count);
            let last_used_date = usage.map(|s| format_iso_date(s.last));
            let color = tag_color_map.get(name.as_str()).cloned().flatten();
            AutocompleteTagItemDto {
                name,
                color,
                usage_count,
                last_used_date,
            }
        })
        .collect();
    tags.sort_by(|a, b| {
        b.last_used_date
            .cmp(&a.last_used_date)
            .then_with(|| b.usage_count.cmp(&a.usage_count))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut projects: Vec<AutocompleteProjectItemDto> = ledger
        .projects()
        .iter()
        .map(|p| {
            let usage = indexes.project_usage(p.id);
            AutocompleteProjectItemDto {
                name: p.name.clone(),
                status: p.status,
                usage_count: usage.map_or(0, |s| s.count),
                last_used_date: usage.map(|s| format_iso_date(s.last)),
            }
        })
        .collect();
    projects.sort_by(|a, b| {
        b.last_used_date
            .cmp(&a.last_used_date)
            .then_with(|| b.usage_count.cmp(&a.usage_count))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut currencies: Vec<String> = ledger
        .symbols
        .currencies
        .iter()
        .map(|(_, code)| code.to_owned())
        .collect();
    let display_ccy = display_currency.trim();
    if !display_ccy.is_empty() {
        currencies.push(display_ccy.to_owned());
    }
    currencies.sort();
    currencies.dedup();

    AutocompleteCatalogDto {
        accounts,
        payees,
        tags,
        projects,
        currencies,
    }
}

// ---------------------------------------------------------------------------
// Analytics & Visualization Aggregations
// ---------------------------------------------------------------------------

fn analytics_month_window(
    ledger: &Ledger,
    end_date: NaiveDate,
    date_from: Option<NaiveDate>,
    range_months: Option<u32>,
    default_months: u32,
    min_months: u32,
) -> Vec<YearMonth> {
    let end = YearMonth::from_date(end_date);
    let min_m = min_months.max(1) as i32;
    let count = if let Some(from) = date_from.filter(|date| *date <= end_date) {
        let start = YearMonth::from_date(from);
        ((end.year - start.year) * 12 + i32::from(end.month) - i32::from(start.month) + 1)
            .clamp(min_m, 60)
    } else {
        match range_months {
            None => (default_months.clamp(min_months, 60)) as i32,
            Some(0) | Some(60..) => {
                if let Some(first_tx) = ledger
                    .live_transactions_in_date_range(NaiveDate::MIN, end_date)
                    .next()
                {
                    let start = YearMonth::from_date(first_tx.date);
                    ((end.year - start.year) * 12 + i32::from(end.month) - i32::from(start.month)
                        + 1)
                    .clamp(min_m, 60)
                } else {
                    min_m
                }
            }
            Some(n) => (n.clamp(min_months, 60)) as i32,
        }
    };
    let earliest = YearMonth::from_date(NaiveDate::MIN);
    let available =
        (end.year - earliest.year) * 12 + i32::from(end.month) - i32::from(earliest.month) + 1;
    let count = count.min(available);
    (0..count)
        .rev()
        .map(|offset| step_year_month(end, -offset))
        .collect()
}

#[inline]
fn exact_to_f64_val(d: ExactDecimal) -> f64 {
    let norm = d.normalize();
    (norm.mantissa() as f64) / 10_f64.powi(i32::from(norm.scale()))
}

#[inline]
fn valued_positive_exact(v: &ValuedTotalDto) -> Option<ExactDecimal> {
    if v.status == ValuationStatusDto::Unvalued {
        return None;
    }
    v.amount
        .as_ref()
        .and_then(|w| w.to_exact().ok())
        .filter(|d| d.is_positive())
}

#[inline]
fn valued_signed_exact(v: &ValuedTotalDto) -> Option<ExactDecimal> {
    if v.status == ValuationStatusDto::Unvalued {
        return None;
    }
    v.amount.as_ref().and_then(|w| w.to_exact().ok())
}

fn compute_savings_rate_pct(
    income: &ValuedTotalDto,
    net_savings: &ValuedTotalDto,
) -> Option<String> {
    savings_percentage(
        valued_signed_exact(net_savings)?,
        valued_positive_exact(income)?,
    )
}

// Round the chart value before converting it to a floating-point number.
fn chart_percentage(exact: Option<&str>) -> Option<f64> {
    exact?.parse().ok()
}

/// Round net / income in tenths of a percent. Long division avoids multiplying
/// a full-width mantissa by powers of ten, even when the result exceeds i128.
pub(crate) fn savings_percentage(net: ExactDecimal, income: ExactDecimal) -> Option<String> {
    if !income.is_positive() {
        return None;
    }
    let n = net.mantissa().unsigned_abs();
    let d = income.mantissa() as u128;
    let shift = i32::from(income.scale()) + 3 - i32::from(net.scale());
    let (quotient, mut remainder) = (n / d, n % d);
    let mut digits = quotient.to_string().into_bytes();
    // Each remainder is less than d <= i128::MAX, so a pair fits in u128.
    for _ in 0..shift {
        let mut digit = 0;
        let mut next = 0;
        for _ in 0..10 {
            next += remainder;
            if next >= d {
                next -= d;
                digit += 1;
            }
        }
        digits.push(b'0' + digit);
        remainder = next;
    }
    let midpoint = if shift < 0 {
        let divisor = 10_u128.pow(shift.unsigned_abs());
        digits = (quotient / divisor).to_string().into_bytes();
        (quotient % divisor * 2)
            .cmp(&divisor)
            .then(remainder.cmp(&0))
    } else {
        (remainder * 2).cmp(&d)
    };
    if midpoint.is_gt() || (midpoint.is_eq() && digits.last()? % 2 == 1) {
        let mut carry = true;
        for digit in digits.iter_mut().rev() {
            if *digit != b'9' {
                *digit += 1;
                carry = false;
                break;
            }
            *digit = b'0';
        }
        if carry {
            digits.insert(0, b'1');
        }
    }
    let tenth = digits.pop()?;
    let integer = std::str::from_utf8(&digits).ok()?.trim_start_matches('0');
    let sign = if net.is_negative() && (!integer.is_empty() || tenth != b'0') {
        "-"
    } else {
        ""
    };
    let whole = if integer.is_empty() { "0" } else { integer };
    Some(format!("{sign}{whole}.{}", char::from(tenth)))
}

fn scale_exact_to_display(val: ExactDecimal, display_scale: u8) -> Result<ExactDecimal, String> {
    let zero_scaled = ExactDecimal::new(0, display_scale).map_err(|e| e.to_string())?;
    val.checked_add(zero_scaled).map_err(|e| e.to_string())
}

struct FutureExpenseEntry<'a> {
    tx: &'a Transaction,
    kind: UpcomingExpenseKindDto,
    expenses: AccountBalance,
    primary_account: Option<&'a str>,
    primary_payee: Option<&'a str>,
}

fn visit_future_expenses<'a, F>(
    ledger: &'a Ledger,
    effective_as_of: NaiveDate,
    horizon_months: u32,
    filter: Option<&RegisterFilter>,
    mut on_entry: F,
) -> Result<(), ledger_core::DecimalError>
where
    F: FnMut(FutureExpenseEntry<'a>) -> Result<(), ledger_core::DecimalError>,
{
    let future_end = effective_as_of
        .checked_add_months(chrono::Months::new(horizon_months))
        .map(|d| YearMonth::from_date(d).end_date())
        .unwrap_or(NaiveDate::MAX);
    let Some(future_start) = effective_as_of.succ_opt().filter(|&s| s <= future_end) else {
        return Ok(());
    };
    let future_filter = RegisterFilter {
        date_from: Some(future_start),
        date_to: Some(future_end),
        ..filter.cloned().unwrap_or_default()
    };
    let future_matcher = PostingSliceMatcher::new(ledger, Some(&future_filter));

    for tx_idx in ledger.query_transactions(&future_filter) {
        let Some(tx) = ledger.transaction(tx_idx) else {
            continue;
        };
        let mut tx_exp = AccountBalance::empty();
        let mut has_inst = false;
        let mut has_rep = false;
        let mut primary_account: Option<&'a str> = None;
        let mut primary_payee: Option<&'a str> = None;

        for p in &tx.postings {
            if !p.auto_trading {
                for &lid in &p.link_ids {
                    if let Some(lname) = ledger.symbols.link_name(lid) {
                        let norm = lname.trim().trim_start_matches('^');
                        if norm.starts_with("inst-") {
                            has_inst = true;
                        } else if norm.starts_with("rep-") {
                            has_rep = true;
                        }
                    }
                }
            }
            if !future_matcher.matches(tx, p) {
                continue;
            }
            if let Some(account) = ledger
                .account(p.account_id)
                .filter(|a| a.root_type == AccountType::Expenses)
            {
                let sum = p.amount.sum();
                if !sum.is_positive() {
                    continue;
                }
                tx_exp.add_amount(p.currency_id, sum)?;
                if primary_account.is_none() {
                    primary_account = Some(&account.name);
                    primary_payee = p
                        .payee_id
                        .and_then(|pid| ledger.symbols.payee_name(pid))
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                }
            }
        }

        if tx_exp.is_empty() {
            continue;
        }

        let kind = if has_inst {
            UpcomingExpenseKindDto::Installment
        } else if has_rep {
            UpcomingExpenseKindDto::Recurring
        } else {
            UpcomingExpenseKindDto::Scheduled
        };

        on_entry(FutureExpenseEntry {
            tx,
            kind,
            expenses: tx_exp,
            primary_account,
            primary_payee,
        })?;
    }
    Ok(())
}

#[derive(Clone)]
struct SankeyExpenseBucket {
    segs: Vec<String>,
    bal: AccountBalance,
    pos_amt: ExactDecimal,
}

#[allow(clippy::too_many_arguments)]
fn build_sankey_expense_layer(
    items: Vec<SankeyExpenseBucket>,
    level: usize,
    max_depth: usize,
    parent_node_id: &str,
    parent_prefix: &str,
    fx: &FxValuation<'_>,
    as_of: NaiveDate,
    display_scale: u8,
    nodes_out: &mut Vec<SankeyNodeDto>,
    links_out: &mut Vec<SankeyLinkDto>,
) -> Result<ExactDecimal, String> {
    const MAX_SIBLINGS: usize = 8;

    #[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
    enum GroupKind {
        Named(String),
        Direct,
    }

    struct CandidateGroup {
        kind: GroupKind,
        sum: ExactDecimal,
        bal: AccountBalance,
        items: Vec<SankeyExpenseBucket>,
    }

    let mut grouped: BTreeMap<GroupKind, (ExactDecimal, AccountBalance, Vec<SankeyExpenseBucket>)> =
        BTreeMap::new();
    for item in items {
        let kind = if let Some(seg) = item.segs.get(level - 1) {
            GroupKind::Named(seg.clone())
        } else {
            GroupKind::Direct
        };
        let entry = grouped
            .entry(kind)
            .or_insert_with(|| (ExactDecimal::ZERO, AccountBalance::empty(), Vec::new()));
        entry.0 = entry
            .0
            .checked_add(item.pos_amt)
            .map_err(|e| e.to_string())?;
        entry.1.merge(&item.bal).map_err(|e| e.to_string())?;
        entry.2.push(item);
    }

    let mut groups: Vec<CandidateGroup> = grouped
        .into_iter()
        .filter(|(_, (sum, _, _))| sum.is_positive())
        .map(|(kind, (sum, bal, items))| CandidateGroup {
            kind,
            sum,
            bal,
            items,
        })
        .collect();

    groups.sort_by(|a, b| b.sum.cmp(&a.sum).then_with(|| a.kind.cmp(&b.kind)));

    let mut kept = groups;
    let mut collapsed_other: Option<(ExactDecimal, AccountBalance)> = None;
    if kept.len() > MAX_SIBLINGS {
        let tail = kept.split_off(MAX_SIBLINGS);
        let mut other_sum = ExactDecimal::ZERO;
        let mut other_bal = AccountBalance::empty();
        for g in tail {
            other_sum = other_sum.checked_add(g.sum).map_err(|e| e.to_string())?;
            other_bal.merge(&g.bal).map_err(|e| e.to_string())?;
        }
        if other_sum.is_positive() {
            collapsed_other = Some((other_sum, other_bal));
        }
    }

    let mut layer_total = ExactDecimal::ZERO;

    for group in kept {
        let sum_scaled = scale_exact_to_display(group.sum, display_scale)?;
        layer_total = layer_total
            .checked_add(sum_scaled)
            .map_err(|e| e.to_string())?;

        let (node_id, label, account_prefix, can_expand) = match &group.kind {
            GroupKind::Named(seg) => {
                let full_prefix = format!("{parent_prefix}:{seg}");
                let has_deeper = group.items.iter().any(|it| it.segs.len() > level);
                (
                    format!("expense:{level}:{full_prefix}"),
                    seg.clone(),
                    Some(full_prefix),
                    level < max_depth && has_deeper,
                )
            }
            GroupKind::Direct => (
                format!("expense-direct:{level}:{parent_prefix}"),
                format!("{} (Direct)", strip_root_prefix(parent_prefix)),
                Some(parent_prefix.to_owned()),
                false,
            ),
        };

        let mut total = map_valued_total(
            fx.value_balance(&group.bal, as_of)
                .map_err(|e| e.to_string())?,
        );
        total.amount = Some(sum_scaled.to_wire());

        nodes_out.push(SankeyNodeDto {
            id: node_id.clone(),
            label,
            account_prefix: account_prefix.clone(),
            column: SankeyColumnDto::Expense,
            depth: level as u32,
            total: total.clone(),
        });
        links_out.push(SankeyLinkDto {
            source: parent_node_id.to_owned(),
            target: node_id.clone(),
            value: sum_scaled.to_wire(),
            total,
        });

        if can_expand {
            if let Some(ref prefix) = account_prefix {
                build_sankey_expense_layer(
                    group.items,
                    level + 1,
                    max_depth,
                    &node_id,
                    prefix,
                    fx,
                    as_of,
                    display_scale,
                    nodes_out,
                    links_out,
                )?;
            }
        }
    }

    if let Some((other_sum, other_bal)) = collapsed_other {
        let sum_scaled = scale_exact_to_display(other_sum, display_scale)?;
        layer_total = layer_total
            .checked_add(sum_scaled)
            .map_err(|e| e.to_string())?;
        let node_id = format!("expense-other:{level}:{parent_prefix}");
        let label = if level == 1 {
            "Other Expenses".to_owned()
        } else {
            "Other".to_owned()
        };
        let mut total = map_valued_total(
            fx.value_balance(&other_bal, as_of)
                .map_err(|e| e.to_string())?,
        );
        total.amount = Some(sum_scaled.to_wire());

        nodes_out.push(SankeyNodeDto {
            id: node_id.clone(),
            label,
            account_prefix: None,
            column: SankeyColumnDto::Expense,
            depth: level as u32,
            total: total.clone(),
        });
        links_out.push(SankeyLinkDto {
            source: parent_node_id.to_owned(),
            target: node_id,
            value: sum_scaled.to_wire(),
            total,
        });
    }

    Ok(layer_total)
}

pub fn build_cashflow_analytics(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    sankey_depth: Option<u8>,
    cfg: &ValuationConfig,
) -> Result<CashflowAnalyticsDto, String> {
    let has_slice = filter.is_some_and(RegisterFilter::has_slice_predicates);
    let filter_date_from = filter.and_then(|f| f.date_from);
    let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(as_of_date);
    let depth_limit = sankey_depth.unwrap_or(2).clamp(1, 3) as usize;

    let months = analytics_month_window(
        ledger,
        effective_as_of,
        filter_date_from,
        range_months,
        12,
        1,
    );
    let month_ranges = dashboard_month_ranges(&months, effective_as_of, filter_date_from);

    let (period_from, period_to, period_from_iso) = if let Some(df) = filter_date_from {
        (df, effective_as_of, Some(format_iso_date(df)))
    } else if has_slice {
        (NaiveDate::MIN, effective_as_of, None)
    } else {
        let first_start = months
            .first()
            .map(|m| m.start_date())
            .unwrap_or(effective_as_of);
        (
            first_start,
            effective_as_of,
            Some(format_iso_date(first_start)),
        )
    };

    let fx = FxValuation::from_ledger(ledger, cfg);
    let valuation_error = |e| format!("failed to build cashflow analytics: {e}");

    let (period_balances, monthly_series, matched_tx_count) = if let Some(raw_filter) =
        filter.filter(|_| has_slice)
    {
        let bounded_filter = RegisterFilter {
            date_from: filter_date_from,
            date_to: Some(effective_as_of),
            ..raw_filter.clone()
        };
        let slice = ledger
            .filtered_posting_summary(&bounded_filter, &months, effective_as_of)
            .map_err(|e| format!("failed to compute filtered cashflow analytics: {e}"))?;

        let mut series = Vec::with_capacity(months.len());
        for (idx, (month, &(from, to))) in months.iter().zip(&month_ranges).enumerate() {
            let raw = if from > to {
                DashboardBalances::default()
            } else {
                let m_bal = slice.monthly[idx]
                    .as_ref()
                    .map_err(|e| format!("failed to compute filtered monthly series: {e}"))?;
                DashboardBalances::from_accounts(ledger, m_bal, None).map_err(valuation_error)?
            };
            let values = raw.value(&fx, to).map_err(valuation_error)?;
            let income = map_valued_total(values.income);
            let expenses = map_valued_total(values.expenses);
            let net_savings = map_valued_total(values.savings);
            let savings_rate_pct_exact = compute_savings_rate_pct(&income, &net_savings);
            series.push(CashflowMonthPointDto {
                month: format!("{:04}-{:02}", month.year, month.month),
                income,
                expenses,
                net_savings,
                savings_rate_pct: chart_percentage(savings_rate_pct_exact.as_deref()),
                savings_rate_pct_exact,
            });
        }
        (slice.balances, series, slice.matched)
    } else {
        let activity = dashboard_activity(ledger, (period_from, period_to), &month_ranges)
            .map_err(valuation_error)?;
        let (matched, _) = ledger.count_transactions_in_range(Some(period_from), period_to);
        let mut series = Vec::with_capacity(months.len());
        for (idx, (month, &(from, to))) in months.iter().zip(&month_ranges).enumerate() {
            let raw = if from > to {
                DashboardBalances::default()
            } else {
                let m_bal = match &activity.months[idx] {
                    Some(m) => m
                        .as_ref()
                        .map_err(|e| format!("failed to build cashflow analytics: {e}"))?,
                    None => &activity.period,
                };
                DashboardBalances::from_accounts(ledger, m_bal, None).map_err(valuation_error)?
            };
            let values = raw.value(&fx, to).map_err(valuation_error)?;
            let income = map_valued_total(values.income);
            let expenses = map_valued_total(values.expenses);
            let net_savings = map_valued_total(values.savings);
            let savings_rate_pct_exact = compute_savings_rate_pct(&income, &net_savings);
            series.push(CashflowMonthPointDto {
                month: format!("{:04}-{:02}", month.year, month.month),
                income,
                expenses,
                net_savings,
                savings_rate_pct: chart_percentage(savings_rate_pct_exact.as_deref()),
                savings_rate_pct_exact,
            });
        }
        (activity.period, series, matched)
    };

    let totals_raw = DashboardBalances::from_accounts(ledger, &period_balances, None)
        .map_err(valuation_error)?;
    let totals_val = totals_raw
        .value(&fx, effective_as_of)
        .map_err(valuation_error)?;
    let total_income = map_valued_total(totals_val.income);
    let total_expenses = map_valued_total(totals_val.expenses);
    let net_savings = map_valued_total(totals_val.savings);
    let savings_rate_pct_exact = compute_savings_rate_pct(&total_income, &net_savings);

    // Build Sankey DAG (Income -> Hub -> Expense Tree + Net Savings / Savings Drawdown)
    let mut income_rolled: BTreeMap<String, AccountBalance> = BTreeMap::new();
    let mut expense_rolled: BTreeMap<String, AccountBalance> = BTreeMap::new();

    for (&acc_id, raw_bal) in &period_balances {
        if raw_bal.is_empty() {
            continue;
        }
        let Some(acc) = ledger.account(acc_id) else {
            continue;
        };
        let parts: Vec<&str> = acc.name.split(':').collect();
        if parts.len() < 2 {
            continue;
        }
        let sub_len = (parts.len() - 1).min(depth_limit);
        let prefix = parts[..=sub_len].join(":");
        match acc.root_type {
            AccountType::Income => {
                let disp = balance_to_display_sign(AccountType::Income, raw_bal)
                    .map_err(valuation_error)?;
                income_rolled
                    .entry(prefix)
                    .or_default()
                    .merge(&disp)
                    .map_err(valuation_error)?;
            }
            AccountType::Expenses => {
                let disp = balance_to_display_sign(AccountType::Expenses, raw_bal)
                    .map_err(valuation_error)?;
                expense_rolled
                    .entry(prefix)
                    .or_default()
                    .merge(&disp)
                    .map_err(valuation_error)?;
            }
            _ => {}
        }
    }

    let mut income_items: Vec<(String, ExactDecimal, AccountBalance, ValuedTotalDto)> = Vec::new();
    for (prefix, bal) in income_rolled {
        if bal.is_empty() {
            continue;
        }
        let valued = map_valued_total(
            fx.value_balance(&bal, effective_as_of)
                .map_err(valuation_error)?,
        );
        if let Some(pos) = valued_positive_exact(&valued) {
            income_items.push((prefix, pos, bal, valued));
        }
    }
    income_items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut sankey_nodes = Vec::new();
    let mut sankey_links = Vec::new();
    let hub_id = "hub:total-inflow";

    const MAX_INCOME_NODES: usize = 8;
    let mut kept_income = income_items;
    let mut other_income_bal: Option<AccountBalance> = None;
    if kept_income.len() > MAX_INCOME_NODES {
        let tail = kept_income.split_off(MAX_INCOME_NODES);
        let mut merged = AccountBalance::empty();
        for (_, _, bal, _) in tail {
            merged.merge(&bal).map_err(valuation_error)?;
        }
        if !merged.is_empty() {
            other_income_bal = Some(merged);
        }
    }

    let mut sum_in = ExactDecimal::ZERO;
    for (prefix, pos, _, mut valued) in kept_income {
        let pos_scaled = scale_exact_to_display(pos, cfg.display_scale)?;
        valued.amount = Some(pos_scaled.to_wire());
        sum_in = sum_in.checked_add(pos_scaled).map_err(|e| e.to_string())?;
        let segs_count = prefix.split(':').count().saturating_sub(1).max(1) as u32;
        let node_id = format!("income:{prefix}");
        sankey_nodes.push(SankeyNodeDto {
            id: node_id.clone(),
            label: strip_root_prefix(&prefix),
            account_prefix: Some(prefix),
            column: SankeyColumnDto::Income,
            depth: segs_count,
            total: valued.clone(),
        });
        sankey_links.push(SankeyLinkDto {
            source: node_id,
            target: hub_id.to_owned(),
            value: pos_scaled.to_wire(),
            total: valued,
        });
    }

    if let Some(other_bal) = other_income_bal {
        let mut valued = map_valued_total(
            fx.value_balance(&other_bal, effective_as_of)
                .map_err(valuation_error)?,
        );
        if let Some(pos) = valued_positive_exact(&valued) {
            let pos_scaled = scale_exact_to_display(pos, cfg.display_scale)?;
            valued.amount = Some(pos_scaled.to_wire());
            sum_in = sum_in.checked_add(pos_scaled).map_err(|e| e.to_string())?;
            let node_id = "income:other".to_owned();
            sankey_nodes.push(SankeyNodeDto {
                id: node_id.clone(),
                label: "Other Income".to_owned(),
                account_prefix: None,
                column: SankeyColumnDto::Income,
                depth: 1,
                total: valued.clone(),
            });
            sankey_links.push(SankeyLinkDto {
                source: node_id,
                target: hub_id.to_owned(),
                value: pos_scaled.to_wire(),
                total: valued,
            });
        }
    }

    let mut exp_leaf_buckets = Vec::new();
    for (prefix, bal) in expense_rolled {
        if bal.is_empty() {
            continue;
        }
        let valued = map_valued_total(
            fx.value_balance(&bal, effective_as_of)
                .map_err(valuation_error)?,
        );
        if let Some(pos) = valued_positive_exact(&valued) {
            let pos_scaled = scale_exact_to_display(pos, cfg.display_scale)?;
            let segs: Vec<String> = prefix.split(':').skip(1).map(str::to_owned).collect();
            exp_leaf_buckets.push(SankeyExpenseBucket {
                segs,
                bal,
                pos_amt: pos_scaled,
            });
        }
    }

    let mut expense_nodes = Vec::new();
    let mut expense_links = Vec::new();
    let mut sum_out_exp = build_sankey_expense_layer(
        exp_leaf_buckets,
        1,
        depth_limit,
        hub_id,
        "Expenses",
        &fx,
        effective_as_of,
        cfg.display_scale,
        &mut expense_nodes,
        &mut expense_links,
    )?;

    // Reconcile positive-width ribbons with signed category totals and portfolio rounding.
    let audited_net = valued_signed_exact(&net_savings);
    if let Some(net) = audited_net {
        let plotted = sum_in.checked_sub(sum_out_exp).map_err(valuation_error)?;
        let adjustment = net.checked_sub(plotted).map_err(valuation_error)?;
        if !adjustment.is_zero() {
            let inflow = adjustment.is_positive();
            let value = adjustment.checked_abs().map_err(valuation_error)?;
            let id = "adjustment:cashflow";
            let mut total = net_savings.clone();
            total.amount = Some(value.to_wire());
            total.native_breakdown.clear();
            sankey_nodes.push(SankeyNodeDto {
                id: id.into(),
                label: if inflow {
                    "Refunds / adjustments"
                } else {
                    "Reversals / adjustments"
                }
                .into(),
                account_prefix: None,
                column: if inflow {
                    SankeyColumnDto::Income
                } else {
                    SankeyColumnDto::Expense
                },
                depth: 1,
                total: total.clone(),
            });
            sankey_links.push(SankeyLinkDto {
                source: if inflow { id } else { hub_id }.into(),
                target: if inflow { hub_id } else { id }.into(),
                value: value.to_wire(),
                total,
            });
            if inflow {
                sum_in = sum_in.checked_add(value).map_err(valuation_error)?;
            } else {
                sum_out_exp = sum_out_exp.checked_add(value).map_err(valuation_error)?;
            }
        }
    }
    if sum_in.is_positive() || sum_out_exp.is_positive() {
        let hub_amount = if sum_in >= sum_out_exp {
            sum_in
        } else {
            sum_out_exp
        };
        let hub_scaled = scale_exact_to_display(hub_amount, cfg.display_scale)?;

        if sum_out_exp > sum_in && audited_net.is_some() {
            let drawdown = scale_exact_to_display(
                sum_out_exp.checked_sub(sum_in).map_err(|e| e.to_string())?,
                cfg.display_scale,
            )?;
            let mut drawdown_total = net_savings.clone();
            drawdown_total.amount = Some(drawdown.to_wire());
            for entry in &mut drawdown_total.native_breakdown {
                entry.amount = entry
                    .amount
                    .to_exact()
                    .and_then(ExactDecimal::checked_neg)
                    .map_err(valuation_error)?
                    .to_wire();
            }
            let drawdown_id = "income:drawdown".to_owned();
            sankey_nodes.push(SankeyNodeDto {
                id: drawdown_id.clone(),
                label: "Savings Drawdown".to_owned(),
                account_prefix: None,
                column: SankeyColumnDto::Income,
                depth: 1,
                total: drawdown_total.clone(),
            });
            sankey_links.push(SankeyLinkDto {
                source: drawdown_id,
                target: hub_id.to_owned(),
                value: drawdown.to_wire(),
                total: drawdown_total,
            });
        }

        let mut hub_total = if sum_in >= sum_out_exp {
            total_income.clone()
        } else {
            total_expenses.clone()
        };
        hub_total.amount = Some(hub_scaled.to_wire());
        if hub_total.status == ValuationStatusDto::Unvalued {
            hub_total.status = ValuationStatusDto::Partial;
        }

        sankey_nodes.push(SankeyNodeDto {
            id: hub_id.to_owned(),
            label: "Total Cashflow".to_owned(),
            account_prefix: None,
            column: SankeyColumnDto::Hub,
            depth: 0,
            total: hub_total,
        });

        sankey_nodes.extend(expense_nodes);
        sankey_links.extend(expense_links);

        if sum_in > sum_out_exp && audited_net.is_some() {
            let savings = scale_exact_to_display(
                sum_in.checked_sub(sum_out_exp).map_err(|e| e.to_string())?,
                cfg.display_scale,
            )?;
            let mut savings_total = net_savings.clone();
            savings_total.amount = Some(savings.to_wire());
            if savings_total.status == ValuationStatusDto::Unvalued {
                savings_total.status = ValuationStatusDto::Partial;
            }
            let savings_id = "savings:net".to_owned();
            sankey_nodes.push(SankeyNodeDto {
                id: savings_id.clone(),
                label: "Net Savings".to_owned(),
                account_prefix: None,
                column: SankeyColumnDto::Savings,
                depth: 1,
                total: savings_total.clone(),
            });
            sankey_links.push(SankeyLinkDto {
                source: hub_id.to_owned(),
                target: savings_id,
                value: savings.to_wire(),
                total: savings_total,
            });
        }
    } else {
        sankey_nodes.clear();
        sankey_links.clear();
    }

    Ok(CashflowAnalyticsDto {
        as_of_date: format_iso_date(effective_as_of),
        period_from: period_from_iso,
        period_to: format_iso_date(period_to),
        display_currency: cfg.target_currency.clone(),
        is_filtered: has_slice,
        matched_tx_count,
        total_income,
        total_expenses,
        net_savings,
        savings_rate_pct: chart_percentage(savings_rate_pct_exact.as_deref()),
        savings_rate_pct_exact,
        monthly_series,
        sankey_nodes,
        sankey_links,
    })
}

fn should_include_display_balance(
    disp_bal: &AccountBalance,
    valued: &ValuedTotalDto,
) -> Option<Option<ExactDecimal>> {
    if disp_bal.is_empty() {
        return None;
    }
    match valued.status {
        ValuationStatusDto::Unvalued => Some(None),
        _ => {
            let amt = valued.amount.as_ref().and_then(|w| w.to_exact().ok())?;
            if amt.is_positive() {
                Some(Some(amt))
            } else {
                None
            }
        }
    }
}

fn assign_hierarchy_shares(node: &mut HierarchyBreakdownNodeDto, root_val: Option<f64>) {
    if node.depth == 0 {
        node.share_pct = root_val.filter(|&v| v > 0.0).map(|_| 100.0);
    } else if let (Some(rv), Some(amt)) = (root_val, valued_positive_exact(&node.total)) {
        let v = exact_to_f64_val(amt);
        if rv > 0.0 && v.is_finite() && v >= 0.0 {
            node.share_pct = Some(((v / rv) * 1000.0).round().clamp(0.0, 1000.0) / 10.0);
        } else {
            node.share_pct = None;
        }
    } else {
        node.share_pct = None;
    }
    for child in &mut node.children {
        assign_hierarchy_shares(child, root_val);
    }
}

pub fn build_hierarchy_breakdown(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    filter: Option<&RegisterFilter>,
    root_type: AccountType,
    cfg: &ValuationConfig,
) -> Result<HierarchyBreakdownDto, String> {
    let has_slice = filter.is_some_and(RegisterFilter::has_slice_predicates);
    let filter_date_from = filter.and_then(|f| f.date_from);
    let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(as_of_date);
    let fx = FxValuation::from_ledger(ledger, cfg);
    let valuation_error = |e| format!("failed to build hierarchy breakdown: {e}");

    let is_flow = root_type.is_pnl();
    let mut stock_map: Option<Arc<BalanceMap>> = None;
    let mut activity_map: Option<AccountBalances> = None;
    let period_from_iso: Option<IsoDate>;

    if !is_flow {
        if !has_slice && filter_date_from.is_none() {
            stock_map = Some(
                ledger
                    .all_balances_at(effective_as_of)
                    .map_err(valuation_error)?,
            );
            period_from_iso = None;
        } else if let Some(raw_filter) = filter.filter(|_| has_slice) {
            let bounded = RegisterFilter {
                date_from: filter_date_from,
                date_to: Some(effective_as_of),
                ..raw_filter.clone()
            };
            let slice = ledger
                .filtered_posting_summary(&bounded, &[], effective_as_of)
                .map_err(|e| format!("failed to compute filtered breakdown: {e}"))?;
            activity_map = Some(slice.balances);
            period_from_iso = filter_date_from.map(format_iso_date);
        } else {
            let df = filter_date_from.expect("checked above");
            activity_map = Some(
                ledger
                    .period_activity(df, effective_as_of)
                    .map_err(valuation_error)?,
            );
            period_from_iso = Some(format_iso_date(df));
        }
    } else if let Some(df) = filter_date_from {
        if let Some(raw_filter) = filter.filter(|_| has_slice) {
            let bounded = RegisterFilter {
                date_from: Some(df),
                date_to: Some(effective_as_of),
                ..raw_filter.clone()
            };
            let slice = ledger
                .filtered_posting_summary(&bounded, &[], effective_as_of)
                .map_err(|e| format!("failed to compute filtered breakdown: {e}"))?;
            activity_map = Some(slice.balances);
        } else {
            activity_map = Some(
                ledger
                    .period_activity(df, effective_as_of)
                    .map_err(valuation_error)?,
            );
        }
        period_from_iso = Some(format_iso_date(df));
    } else if let Some(raw_filter) = filter.filter(|_| has_slice) {
        let bounded = RegisterFilter {
            date_from: None,
            date_to: Some(effective_as_of),
            ..raw_filter.clone()
        };
        let slice = ledger
            .filtered_posting_summary(&bounded, &[], effective_as_of)
            .map_err(|e| format!("failed to compute filtered breakdown: {e}"))?;
        activity_map = Some(slice.balances);
        period_from_iso = None;
    } else {
        let ytd_start = NaiveDate::from_ymd_opt(effective_as_of.year(), 1, 1)
            .ok_or_else(|| "invalid YTD start date".to_string())?;
        let ytd = ledger
            .period_activity(ytd_start, effective_as_of)
            .map_err(valuation_error)?;
        let has_ytd_activity = ledger
            .live_transactions_in_date_range(ytd_start, effective_as_of)
            .any(|tx| {
                tx.postings.iter().any(|p| {
                    ledger
                        .account(p.account_id)
                        .is_some_and(|a| a.root_type == root_type)
                })
            });
        if has_ytd_activity {
            activity_map = Some(ytd);
            period_from_iso = Some(format_iso_date(ytd_start));
        } else {
            activity_map = Some(
                ledger
                    .period_activity(NaiveDate::MIN, effective_as_of)
                    .map_err(valuation_error)?,
            );
            period_from_iso = None;
        }
    }

    let lookup_raw = |acc_id: AccountId| -> Option<&AccountBalance> {
        if let Some(ref stock) = stock_map {
            stock.get(&acc_id).map(|arc| arc.as_ref())
        } else if let Some(ref act) = activity_map {
            act.get(&acc_id)
        } else {
            None
        }
    };

    let tree = ledger.account_tree();
    let root_prefix = root_type.root_prefix();
    let root_tree_node = tree
        .node_by_name(root_prefix)
        .ok_or_else(|| format!("missing account tree root '{root_prefix}'"))?;

    #[allow(clippy::too_many_arguments)]
    fn build_node<'b>(
        tree: &ledger_core::AccountTree,
        node_idx: usize,
        root_type: AccountType,
        lookup_raw: &'b dyn Fn(AccountId) -> Option<&'b AccountBalance>,
        fx: &FxValuation<'_>,
        as_of: NaiveDate,
    ) -> Result<
        Option<(
            HierarchyBreakdownNodeDto,
            AccountBalance,
            Option<ExactDecimal>,
        )>,
        String,
    > {
        let node = &tree.nodes()[node_idx];
        let direct_disp = match node.account_id.and_then(lookup_raw) {
            Some(raw) if !raw.is_empty() => {
                balance_to_display_sign(root_type, raw).map_err(|e| e.to_string())?
            }
            _ => AccountBalance::empty(),
        };
        let direct_valued = if !direct_disp.is_empty() {
            Some(map_valued_total(
                fx.value_balance(&direct_disp, as_of)
                    .map_err(|e| e.to_string())?,
            ))
        } else {
            None
        };
        let direct_rank = direct_valued
            .as_ref()
            .and_then(|v| should_include_display_balance(&direct_disp, v));

        let mut built_children: Vec<(
            HierarchyBreakdownNodeDto,
            AccountBalance,
            Option<ExactDecimal>,
        )> = Vec::new();
        for &child_idx in &node.children {
            if let Some(child_tuple) =
                build_node(tree, child_idx, root_type, lookup_raw, fx, as_of)?
            {
                built_children.push(child_tuple);
            }
        }

        if node.depth > 0 && built_children.is_empty() && direct_rank.is_none() {
            return Ok(None);
        }

        if !built_children.is_empty() {
            if let (Some(rank), Some(d_val)) = (direct_rank, direct_valued.clone()) {
                built_children.push((
                    HierarchyBreakdownNodeDto {
                        account: node.name.clone(),
                        segment: "(Direct)".to_owned(),
                        label: "(Direct)".to_owned(),
                        depth: node.depth + 1,
                        is_leaf: true,
                        total: d_val,
                        share_pct: None,
                        children: Vec::new(),
                    },
                    direct_disp.clone(),
                    rank,
                ));
            }
        }

        built_children.sort_by(|a, b| match (&a.2, &b.2) {
            (Some(av), Some(bv)) => bv.cmp(av).then_with(|| a.0.segment.cmp(&b.0.segment)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.0.segment.cmp(&b.0.segment),
        });

        let (rollup_disp, total_dto, rank_val, children_dtos) = if built_children.is_empty() {
            let total = match direct_valued {
                Some(v) => v,
                None => map_valued_total(
                    fx.value_balance(&AccountBalance::empty(), as_of)
                        .map_err(|e| e.to_string())?,
                ),
            };
            let rank = direct_rank.flatten();
            (direct_disp, total, rank, Vec::new())
        } else {
            let mut merged = AccountBalance::empty();
            let mut dtos = Vec::with_capacity(built_children.len());
            for (dto, bal, _) in built_children {
                merged.merge(&bal).map_err(|e| e.to_string())?;
                dtos.push(dto);
            }
            let total = map_valued_total(
                fx.value_balance(&merged, as_of)
                    .map_err(|e| e.to_string())?,
            );
            let rank = valued_positive_exact(&total);
            (merged, total, rank, dtos)
        };

        let label = if node.depth == 0 {
            node.name.clone()
        } else {
            strip_root_prefix(&node.name)
        };
        let is_leaf = children_dtos.is_empty();

        Ok(Some((
            HierarchyBreakdownNodeDto {
                account: node.name.clone(),
                segment: node.segment.clone(),
                label,
                depth: node.depth,
                is_leaf,
                total: total_dto,
                share_pct: None,
                children: children_dtos,
            },
            rollup_disp,
            rank_val,
        )))
    }

    let (mut root_dto, root_rollup_disp, root_rank) = build_node(
        tree,
        root_tree_node.index,
        root_type,
        &lookup_raw,
        &fx,
        effective_as_of,
    )?
    .expect("root node depth == 0 always returns Some");

    let root_val_f64 = root_rank.map(exact_to_f64_val).filter(|&v| v > 0.0);
    assign_hierarchy_shares(&mut root_dto, root_val_f64);

    // Keep signed currency exposures in the audit table.
    let mut exposure_items: Vec<(Option<ExactDecimal>, CurrencyExposureItemDto)> = Vec::new();
    for (ccy_id, amt) in root_rollup_disp.iter() {
        if amt.is_zero() {
            continue;
        }
        let Some(code) = ledger.symbols.currency_code(ccy_id) else {
            continue;
        };
        let single_bal = AccountBalance::from_single(ccy_id, amt);
        let valued = map_valued_total(
            fx.value_balance(&single_bal, effective_as_of)
                .map_err(valuation_error)?,
        );
        let pos_opt = valued_positive_exact(&valued);
        let share_pct = match (root_val_f64, pos_opt) {
            (Some(rv), Some(pv)) if rv > 0.0 => Some(
                ((exact_to_f64_val(pv) / rv) * 1000.0)
                    .round()
                    .clamp(0.0, 1000.0)
                    / 10.0,
            ),
            _ => None,
        };
        let native_amount = valued
            .native_breakdown
            .first()
            .map(|c| c.amount.clone())
            .unwrap_or_else(|| amt.to_wire());
        exposure_items.push((
            pos_opt,
            CurrencyExposureItemDto {
                currency: code.to_owned(),
                native_amount,
                valued_total: valued,
                share_pct,
            },
        ));
    }
    exposure_items.sort_by(|a, b| match (&a.0, &b.0) {
        (Some(av), Some(bv)) => bv.cmp(av).then_with(|| a.1.currency.cmp(&b.1.currency)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.1.currency.cmp(&b.1.currency),
    });

    Ok(HierarchyBreakdownDto {
        as_of_date: format_iso_date(effective_as_of),
        period_from: period_from_iso,
        period_to: format_iso_date(effective_as_of),
        display_currency: cfg.target_currency.clone(),
        root_type,
        is_filtered: has_slice,
        root: root_dto,
        currency_exposure: exposure_items.into_iter().map(|(_, dto)| dto).collect(),
    })
}

fn detect_known_owners_rust(
    ledger: &Ledger,
    owner_emojis: &BTreeMap<String, String>,
) -> HashSet<String> {
    let mut owners = HashSet::new();
    for key in owner_emojis.keys() {
        let trimmed = key.trim();
        if !trimmed.is_empty() && trimmed != "Trading" {
            owners.insert(trimmed.to_owned());
        }
    }
    let mut roots_by_seg: HashMap<&str, HashSet<AccountType>> = HashMap::new();
    for acc in ledger.accounts() {
        if acc.is_system_trading || is_reserved_trading_account_name(&acc.name) {
            continue;
        }
        let parts: Vec<&str> = acc.name.split(':').collect();
        if parts.len() < 3 {
            continue;
        }
        let seg = parts[1];
        if seg.is_empty() || seg == "Trading" {
            continue;
        }
        roots_by_seg.entry(seg).or_default().insert(acc.root_type);
    }
    for (seg, roots) in roots_by_seg {
        if roots.len() >= 2 {
            owners.insert(seg.to_owned());
        }
    }
    owners
}

#[allow(clippy::too_many_arguments)]
pub fn build_net_worth_analytics(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    filter: Option<&RegisterFilter>,
    range_months: Option<u32>,
    group_by: NetWorthGroupByDto,
    owner_mode: bool,
    owner_emojis: &BTreeMap<String, String>,
    cfg: &ValuationConfig,
) -> Result<NetWorthAnalyticsDto, String> {
    let has_slice = filter.is_some_and(RegisterFilter::has_slice_predicates);
    let filter_date_from = filter.and_then(|f| f.date_from);
    let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(as_of_date);
    let effective_group_by = if group_by == NetWorthGroupByDto::Owner && !owner_mode {
        NetWorthGroupByDto::Category
    } else {
        group_by
    };
    let known_owners = if effective_group_by == NetWorthGroupByDto::Owner {
        detect_known_owners_rust(ledger, owner_emojis)
    } else {
        HashSet::new()
    };

    let months = analytics_month_window(
        ledger,
        effective_as_of,
        filter_date_from,
        range_months,
        12,
        2,
    );
    let end_dates: Vec<NaiveDate> = months
        .iter()
        .map(|m| m.end_date().min(effective_as_of))
        .collect();

    let fx = FxValuation::from_ledger(ledger, cfg);
    let valuation_error = |e| format!("failed to build net worth analytics: {e}");

    let classify_key = |acc_name: &str, root: AccountType| -> (String, String, Option<String>) {
        let parts: Vec<&str> = acc_name.split(':').collect();
        let root_str = root.root_prefix();
        match effective_group_by {
            NetWorthGroupByDto::Category => {
                let seg = parts.get(1).copied().unwrap_or(root_str);
                (
                    seg.to_owned(),
                    seg.to_owned(),
                    Some(format!("{root_str}:{seg}")),
                )
            }
            NetWorthGroupByDto::Owner => {
                if parts.len() >= 3 && known_owners.contains(parts[1]) {
                    let owner = parts[1];
                    (
                        owner.to_owned(),
                        owner.to_owned(),
                        Some(format!("{root_str}:{owner}")),
                    )
                } else {
                    ("Shared".to_owned(), "Shared".to_owned(), None)
                }
            }
            NetWorthGroupByDto::Currency => unreachable!("currency handled per balance entry"),
        }
    };

    // Per month, build candidate keyed display-signed AccountBalances for Assets and Liabilities
    let mut month_asset_buckets: Vec<BTreeMap<String, AccountBalance>> =
        Vec::with_capacity(months.len());
    let mut month_liab_buckets: Vec<BTreeMap<String, AccountBalance>> =
        Vec::with_capacity(months.len());
    let mut asset_key_meta: BTreeMap<String, (String, Option<String>)> = BTreeMap::new();
    let mut liab_key_meta: BTreeMap<String, (String, Option<String>)> = BTreeMap::new();

    let mut month_totals = Vec::with_capacity(months.len());
    let mut collect_month =
        |accounts: &mut dyn Iterator<Item = (AccountId, &AccountBalance)>| -> Result<(), String> {
            let mut assets_raw = AccountBalance::empty();
            let mut liabilities_raw = AccountBalance::empty();
            let mut a_buckets: BTreeMap<String, AccountBalance> = BTreeMap::new();
            let mut l_buckets: BTreeMap<String, AccountBalance> = BTreeMap::new();
            for (acc_id, raw_bal) in accounts {
                let Some(acc) = ledger.account(acc_id) else {
                    continue;
                };
                match acc.root_type {
                    AccountType::Assets => assets_raw.merge(raw_bal),
                    AccountType::Liabilities => liabilities_raw.merge(raw_bal),
                    _ => continue,
                }
                .map_err(valuation_error)?;
                let disp_bal =
                    balance_to_display_sign(acc.root_type, raw_bal).map_err(valuation_error)?;
                if effective_group_by == NetWorthGroupByDto::Currency {
                    for (ccy_id, amt) in disp_bal.iter() {
                        if amt.is_zero() {
                            continue;
                        }
                        let Some(code) = ledger.symbols.currency_code(ccy_id) else {
                            continue;
                        };
                        if acc.root_type == AccountType::Assets {
                            asset_key_meta
                                .entry(code.to_owned())
                                .or_insert_with(|| (code.to_owned(), None));
                            a_buckets
                                .entry(code.to_owned())
                                .or_default()
                                .add_amount(ccy_id, amt)
                                .map_err(valuation_error)?;
                        } else {
                            liab_key_meta
                                .entry(code.to_owned())
                                .or_insert_with(|| (code.to_owned(), None));
                            l_buckets
                                .entry(code.to_owned())
                                .or_default()
                                .add_amount(ccy_id, amt)
                                .map_err(valuation_error)?;
                        }
                    }
                } else {
                    let (key, label, prefix) = classify_key(&acc.name, acc.root_type);
                    if acc.root_type == AccountType::Assets {
                        asset_key_meta.entry(key.clone()).or_insert((label, prefix));
                        a_buckets
                            .entry(key)
                            .or_default()
                            .merge(&disp_bal)
                            .map_err(valuation_error)?;
                    } else {
                        liab_key_meta.entry(key.clone()).or_insert((label, prefix));
                        l_buckets
                            .entry(key)
                            .or_default()
                            .merge(&disp_bal)
                            .map_err(valuation_error)?;
                    }
                }
            }
            month_asset_buckets.push(a_buckets);
            month_liab_buckets.push(l_buckets);
            month_totals.push((assets_raw, liabilities_raw));
            Ok(())
        };

    if let Some(raw_filter) = filter.filter(|_| has_slice) {
        let bounded = RegisterFilter {
            date_from: filter_date_from,
            date_to: Some(effective_as_of),
            ..raw_filter.clone()
        };
        let matcher = PostingSliceMatcher::new(ledger, Some(&bounded));
        let tx_indices = ledger.query_transactions(&bounded);
        let mut running = AccountBalances::new();
        let mut cursor = 0usize;
        for &to in &end_dates {
            while let Some(&tx_idx) = tx_indices.get(cursor) {
                let Some(tx) = ledger.transaction(tx_idx) else {
                    cursor += 1;
                    continue;
                };
                if tx.date > to {
                    break;
                }
                for p in &tx.postings {
                    if matcher.matches(tx, p) {
                        running
                            .entry(p.account_id)
                            .or_default()
                            .add_amount(p.currency_id, p.amount.sum())
                            .map_err(valuation_error)?;
                    }
                }
                cursor += 1;
            }
            running.retain(|_, b| !b.is_empty());
            collect_month(&mut running.iter().map(|(&id, bal)| (id, bal)))?;
        }
    } else {
        for &to in &end_dates {
            let stock = ledger.all_balances_at(to).map_err(valuation_error)?;
            collect_month(&mut stock.iter().map(|(&id, bal)| (id, bal.as_ref())))?;
        }
    }

    let select_top_keys = |meta: &BTreeMap<String, (String, Option<String>)>,
                           buckets_by_month: &[BTreeMap<String, AccountBalance>]|
     -> Result<(Vec<SeriesKeyDto>, HashSet<String>, bool), String> {
        const TOP_LIMIT: usize = 5;
        let last_idx = buckets_by_month.len().saturating_sub(1);
        let mut ranked: Vec<(ExactDecimal, ExactDecimal, String)> = Vec::new();

        for key in meta.keys() {
            let mut latest_pos = ExactDecimal::ZERO;
            let mut max_pos = ExactDecimal::ZERO;
            let mut any_nonempty = false;
            for (m_idx, m_map) in buckets_by_month.iter().enumerate() {
                if let Some(bal) = m_map.get(key) {
                    if !bal.is_empty() {
                        any_nonempty = true;
                        let amt = fx
                            .rank_amount(bal, end_dates[m_idx])
                            .map_err(valuation_error)?
                            .unwrap_or(ExactDecimal::ZERO);
                        let abs_amt = amt.checked_abs().map_err(valuation_error)?;
                        if abs_amt > max_pos {
                            max_pos = abs_amt;
                        }
                        if m_idx == last_idx {
                            latest_pos = abs_amt;
                        }
                    }
                }
            }
            if any_nonempty && (latest_pos.is_positive() || max_pos.is_positive()) {
                ranked.push((latest_pos, max_pos, key.clone()));
            } else if any_nonempty {
                // Unvalued non-empty bucket still gets included
                ranked.push((ExactDecimal::ZERO, ExactDecimal::ZERO, key.clone()));
            }
        }

        ranked.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.2.cmp(&b.2))
        });

        let has_other = ranked.len() > TOP_LIMIT;
        let top_slice = if has_other {
            &ranked[..TOP_LIMIT]
        } else {
            &ranked[..]
        };

        let mut keys_out = Vec::with_capacity(top_slice.len() + usize::from(has_other));
        let mut kept_set = HashSet::with_capacity(top_slice.len());
        for (_, _, key) in top_slice {
            kept_set.insert(key.clone());
            let (label, account_prefix) = meta
                .get(key)
                .cloned()
                .unwrap_or_else(|| (key.clone(), None));
            keys_out.push(SeriesKeyDto {
                key: key.clone(),
                label,
                account_prefix,
            });
        }
        if has_other {
            let mut key = "Other".to_owned();
            while kept_set.contains(&key) {
                key.push_str(" (remaining)");
            }
            keys_out.push(SeriesKeyDto {
                label: key.clone(),
                key,
                account_prefix: None,
            });
        }
        Ok((keys_out, kept_set, has_other))
    };

    let (asset_series_keys, kept_asset_keys, asset_has_other) =
        select_top_keys(&asset_key_meta, &month_asset_buckets)?;
    let (liability_series_keys, kept_liab_keys, liab_has_other) =
        select_top_keys(&liab_key_meta, &month_liab_buckets)?;

    let mut points = Vec::with_capacity(months.len());
    for (idx, month) in months.iter().enumerate() {
        let to = end_dates[idx];
        let (assets_raw, liabilities_raw) = &month_totals[idx];
        let net_worth_raw =
            compute_net_worth(assets_raw, liabilities_raw).map_err(valuation_error)?;
        let liabilities_disp = liabilities_raw.negate().map_err(valuation_error)?;

        let assets_val = fx.value_balance(assets_raw, to).map_err(valuation_error)?;
        let liab_val = fx
            .value_balance(&liabilities_disp, to)
            .map_err(valuation_error)?;
        let mut nw_val = fx
            .value_balance(&net_worth_raw, to)
            .map_err(valuation_error)?;
        reconcile_difference_valuation(&assets_val, &liab_val, &mut nw_val)
            .map_err(valuation_error)?;

        let build_slices = |series_keys: &[SeriesKeyDto],
                            kept: &HashSet<String>,
                            has_other: bool,
                            m_buckets: &BTreeMap<String, AccountBalance>|
         -> Result<Vec<SeriesSliceDto>, String> {
            let mut other_bal = AccountBalance::empty();
            if has_other {
                for (k, bal) in m_buckets {
                    if !kept.contains(k) {
                        other_bal.merge(bal).map_err(valuation_error)?;
                    }
                }
            }
            let empty_bal = AccountBalance::empty();
            let mut slices = Vec::with_capacity(series_keys.len());
            for sk in series_keys {
                let bal = if !kept.contains(&sk.key) {
                    &other_bal
                } else {
                    m_buckets.get(&sk.key).unwrap_or(&empty_bal)
                };
                let valued = map_valued_total(fx.value_balance(bal, to).map_err(valuation_error)?);
                slices.push(SeriesSliceDto {
                    key: sk.key.clone(),
                    total: valued,
                });
            }
            Ok(slices)
        };

        let asset_slices = build_slices(
            &asset_series_keys,
            &kept_asset_keys,
            asset_has_other,
            &month_asset_buckets[idx],
        )?;
        let liability_slices = build_slices(
            &liability_series_keys,
            &kept_liab_keys,
            liab_has_other,
            &month_liab_buckets[idx],
        )?;

        points.push(NetWorthSeriesPointDto {
            month: format!("{:04}-{:02}", month.year, month.month),
            date: format_iso_date(to),
            assets_total: map_valued_total(assets_val),
            liabilities_total: map_valued_total(liab_val),
            net_worth: map_valued_total(nw_val),
            asset_slices,
            liability_slices,
        });
    }

    Ok(NetWorthAnalyticsDto {
        as_of_date: format_iso_date(effective_as_of),
        display_currency: cfg.target_currency.clone(),
        group_by: effective_group_by,
        owner_mode_enabled: owner_mode,
        is_filtered: has_slice,
        asset_series_keys,
        liability_series_keys,
        points,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn build_activity_analytics(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    filter: Option<&RegisterFilter>,
    year: Option<i32>,
    dimension: ActivityDimensionDto,
    selected_project: Option<&str>,
    upcoming_months: Option<u32>,
    cfg: &ValuationConfig,
) -> Result<ActivityAnalyticsDto, String> {
    let filter_date_from = filter.and_then(|f| f.date_from);
    let effective_as_of = filter.and_then(|f| f.date_to).unwrap_or(as_of_date);
    let fx = FxValuation::from_ledger(ledger, cfg);
    let valuation_error = |e| format!("failed to build activity analytics: {e}");

    // 1. Available years (always includes effective_as_of.year(), sorted descending)
    let mut year_set = BTreeSet::new();
    year_set.insert(effective_as_of.year());
    // The cutoff year is always available, even when its only transactions are future.
    for month in ledger
        .indexes()
        .live_months()
        .take_while(|m| m.year < effective_as_of.year())
    {
        year_set.insert(month.year);
    }
    let available_years: Vec<i32> = year_set.into_iter().rev().collect();
    let target_year = year.unwrap_or_else(|| effective_as_of.year());

    // 2. Daily calendar for target_year (clamped to <= effective_as_of)
    let year_start = NaiveDate::from_ymd_opt(target_year, 1, 1)
        .ok_or_else(|| format!("invalid calendar year {target_year}"))?;
    let year_end = NaiveDate::from_ymd_opt(target_year, 12, 31)
        .ok_or_else(|| format!("invalid calendar year {target_year}"))?;
    let cal_from = year_start.max(filter_date_from.unwrap_or(NaiveDate::MIN));
    let cal_to = year_end.min(effective_as_of);

    let matcher = PostingSliceMatcher::new(ledger, filter);

    let mut daily_calendar = Vec::new();
    if cal_from <= cal_to {
        let cal_filter = RegisterFilter {
            date_from: Some(cal_from),
            date_to: Some(cal_to),
            ..filter.cloned().unwrap_or_default()
        };
        let mut by_day: BTreeMap<NaiveDate, (u32, AccountBalance, AccountBalance)> =
            BTreeMap::new();
        for tx_idx in ledger.query_transactions(&cal_filter) {
            let Some(tx) = ledger.transaction(tx_idx) else {
                continue;
            };
            let entry = by_day
                .entry(tx.date)
                .or_insert_with(|| (0, AccountBalance::empty(), AccountBalance::empty()));
            entry.0 += 1;
            for p in &tx.postings {
                if !matcher.matches(tx, p) {
                    continue;
                }
                let Some(acc) = ledger.account(p.account_id) else {
                    continue;
                };
                let amt = p.amount.sum();
                match acc.root_type {
                    AccountType::Expenses => {
                        entry
                            .1
                            .add_amount(p.currency_id, amt)
                            .map_err(valuation_error)?;
                    }
                    AccountType::Income => {
                        let disp =
                            to_display_sign(AccountType::Income, amt).map_err(valuation_error)?;
                        entry
                            .2
                            .add_amount(p.currency_id, disp)
                            .map_err(valuation_error)?;
                    }
                    _ => {}
                }
            }
        }

        for (day, (tx_count, exp_disp, inc_disp)) in by_day {
            let mut net_disp = inc_disp.clone();
            for (ccy, amt) in exp_disp.iter() {
                net_disp.sub_amount(ccy, amt).map_err(valuation_error)?;
            }
            let exp_val = fx.value_balance(&exp_disp, day).map_err(valuation_error)?;
            let inc_val = fx.value_balance(&inc_disp, day).map_err(valuation_error)?;
            let mut net_val = fx.value_balance(&net_disp, day).map_err(valuation_error)?;
            reconcile_difference_valuation(&inc_val, &exp_val, &mut net_val)
                .map_err(valuation_error)?;
            daily_calendar.push(DailyActivityCellDto {
                date: format_iso_date(day),
                tx_count,
                expenses: map_valued_total(exp_val),
                income: map_valued_total(inc_val),
                net: map_valued_total(net_val),
            });
        }
    }

    // 3. Dimension breakdown (Project / Tag / Payee) & optional ProjectDetail
    #[derive(Default)]
    struct DimAccum {
        tx_count: u32,
        gross_exp: AccountBalance,
        net_exp: AccountBalance,
        income: AccountBalance,
    }

    let dim_filter = RegisterFilter {
        date_from: filter_date_from,
        date_to: Some(effective_as_of),
        ..filter.cloned().unwrap_or_default()
    };
    let matching_tx_indices = ledger.query_transactions(&dim_filter);
    let mut dim_map: HashMap<String, DimAccum> = HashMap::new();

    let project_meta_by_name: HashMap<&str, &ledger_core::Project> = ledger
        .projects()
        .iter()
        .map(|p| (p.name.as_str(), p))
        .collect();

    let selected_proj_trimmed = selected_project.map(str::trim).filter(|s| !s.is_empty());
    let mut proj_detail_tx_count: u32 = 0;
    let mut proj_detail_gross = AccountBalance::empty();
    let mut proj_detail_net = AccountBalance::empty();
    let mut proj_detail_by_day: BTreeMap<NaiveDate, AccountBalance> = BTreeMap::new();
    let mut proj_detail_by_acc: AccountBalances = AccountBalances::new();

    for tx_idx in matching_tx_indices {
        let Some(tx) = ledger.transaction(tx_idx) else {
            continue;
        };
        let tx_proj_name = tx
            .project_id
            .and_then(|pid| ledger.symbols.project_name(pid));

        // Project detail tracking (regardless of current `dimension` toggle so UI can inspect project)
        if let (Some(sel), Some(p_name)) = (selected_proj_trimmed, tx_proj_name) {
            if sel == p_name {
                proj_detail_tx_count += 1;
                for p in &tx.postings {
                    if !matcher.matches(tx, p) {
                        continue;
                    }
                    let Some(acc) = ledger.account(p.account_id) else {
                        continue;
                    };
                    if acc.root_type == AccountType::Expenses {
                        let amt = p.amount.sum();
                        if amt.is_positive() {
                            proj_detail_gross
                                .add_amount(p.currency_id, amt)
                                .map_err(valuation_error)?;
                        }
                        proj_detail_net
                            .add_amount(p.currency_id, amt)
                            .map_err(valuation_error)?;
                        proj_detail_by_day
                            .entry(tx.date)
                            .or_default()
                            .add_amount(p.currency_id, amt)
                            .map_err(valuation_error)?;
                        proj_detail_by_acc
                            .entry(p.account_id)
                            .or_default()
                            .add_amount(p.currency_id, amt)
                            .map_err(valuation_error)?;
                    }
                }
            }
        }

        match dimension {
            ActivityDimensionDto::Project => {
                let Some(p_name) = tx_proj_name else {
                    continue;
                };
                let acc_entry = dim_map.entry(p_name.to_owned()).or_default();
                acc_entry.tx_count += 1;
                for p in &tx.postings {
                    if !matcher.matches(tx, p) {
                        continue;
                    }
                    let Some(acc) = ledger.account(p.account_id) else {
                        continue;
                    };
                    let amt = p.amount.sum();
                    match acc.root_type {
                        AccountType::Expenses => {
                            if amt.is_positive() {
                                acc_entry
                                    .gross_exp
                                    .add_amount(p.currency_id, amt)
                                    .map_err(valuation_error)?;
                            }
                            acc_entry
                                .net_exp
                                .add_amount(p.currency_id, amt)
                                .map_err(valuation_error)?;
                        }
                        AccountType::Income => {
                            let disp = to_display_sign(AccountType::Income, amt)
                                .map_err(valuation_error)?;
                            acc_entry
                                .income
                                .add_amount(p.currency_id, disp)
                                .map_err(valuation_error)?;
                        }
                        _ => {}
                    }
                }
            }
            ActivityDimensionDto::Tag => {
                let mut seen_tags_in_tx: HashSet<ledger_core::TagId> = HashSet::new();
                for p in &tx.postings {
                    if !matcher.matches(tx, p) {
                        continue;
                    }
                    let Some(acc) = ledger.account(p.account_id) else {
                        continue;
                    };
                    let mut posting_tags: BTreeSet<ledger_core::TagId> =
                        tx.tag_ids.iter().copied().collect();
                    posting_tags.extend(p.tag_ids.iter().copied());
                    if posting_tags.is_empty() {
                        continue;
                    }
                    let amt = p.amount.sum();
                    for tid in posting_tags {
                        let Some(t_name) = ledger.symbols.tag_name(tid) else {
                            continue;
                        };
                        let acc_entry = dim_map.entry(t_name.to_owned()).or_default();
                        if seen_tags_in_tx.insert(tid) {
                            acc_entry.tx_count += 1;
                        }
                        match acc.root_type {
                            AccountType::Expenses => {
                                if amt.is_positive() {
                                    acc_entry
                                        .gross_exp
                                        .add_amount(p.currency_id, amt)
                                        .map_err(valuation_error)?;
                                }
                                acc_entry
                                    .net_exp
                                    .add_amount(p.currency_id, amt)
                                    .map_err(valuation_error)?;
                            }
                            AccountType::Income => {
                                let disp = to_display_sign(AccountType::Income, amt)
                                    .map_err(valuation_error)?;
                                acc_entry
                                    .income
                                    .add_amount(p.currency_id, disp)
                                    .map_err(valuation_error)?;
                            }
                            _ => {}
                        }
                    }
                }
            }
            ActivityDimensionDto::Payee => {
                let mut seen_payees_in_tx: HashSet<ledger_core::PayeeId> = HashSet::new();
                for p in &tx.postings {
                    if !matcher.matches(tx, p) {
                        continue;
                    }
                    let Some(payee_id) = p.payee_id else {
                        continue;
                    };
                    let Some(payee_name) = ledger
                        .symbols
                        .payee_name(payee_id)
                        .filter(|s| !s.trim().is_empty())
                    else {
                        continue;
                    };
                    let Some(acc) = ledger.account(p.account_id) else {
                        continue;
                    };
                    let acc_entry = dim_map.entry(payee_name.to_owned()).or_default();
                    if seen_payees_in_tx.insert(payee_id) {
                        acc_entry.tx_count += 1;
                    }
                    let amt = p.amount.sum();
                    match acc.root_type {
                        AccountType::Expenses => {
                            if amt.is_positive() {
                                acc_entry
                                    .gross_exp
                                    .add_amount(p.currency_id, amt)
                                    .map_err(valuation_error)?;
                            }
                            acc_entry
                                .net_exp
                                .add_amount(p.currency_id, amt)
                                .map_err(valuation_error)?;
                        }
                        AccountType::Income => {
                            let disp = to_display_sign(AccountType::Income, amt)
                                .map_err(valuation_error)?;
                            acc_entry
                                .income
                                .add_amount(p.currency_id, disp)
                                .map_err(valuation_error)?;
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let mut ranked_dims: Vec<(
        Option<ExactDecimal>,
        Option<ExactDecimal>,
        Option<ExactDecimal>,
        DimensionBreakdownItemDto,
    )> = Vec::with_capacity(dim_map.len());

    for (key, accum) in dim_map {
        if accum.tx_count == 0 {
            continue;
        }
        let gross_val = map_valued_total(
            fx.value_balance(&accum.gross_exp, effective_as_of)
                .map_err(valuation_error)?,
        );
        let net_val = map_valued_total(
            fx.value_balance(&accum.net_exp, effective_as_of)
                .map_err(valuation_error)?,
        );
        let inc_val = map_valued_total(
            fx.value_balance(&accum.income, effective_as_of)
                .map_err(valuation_error)?,
        );
        let net_rank = valued_signed_exact(&net_val);
        let gross_rank = valued_signed_exact(&gross_val);
        let inc_rank = valued_signed_exact(&inc_val);

        let (status, start_date, end_date) = if dimension == ActivityDimensionDto::Project {
            if let Some(meta) = project_meta_by_name.get(key.as_str()) {
                (
                    Some(meta.status),
                    meta.start_date.map(format_iso_date),
                    meta.end_date.map(format_iso_date),
                )
            } else {
                (None, None, None)
            }
        } else {
            (None, None, None)
        };

        ranked_dims.push((
            net_rank,
            gross_rank,
            inc_rank,
            DimensionBreakdownItemDto {
                label: key.clone(),
                key,
                tx_count: accum.tx_count,
                gross_expenses: gross_val,
                net_expenses: net_val,
                income: inc_val,
                status,
                start_date,
                end_date,
            },
        ));
    }

    ranked_dims.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.tx_count.cmp(&a.3.tx_count))
            .then_with(|| a.3.key.cmp(&b.3.key))
    });
    ranked_dims.truncate(16);
    let dimension_items: Vec<DimensionBreakdownItemDto> =
        ranked_dims.into_iter().map(|(_, _, _, dto)| dto).collect();

    let project_detail = if let Some(sel_name) = selected_proj_trimmed {
        let meta = project_meta_by_name.get(sel_name);
        let gross_expenses = map_valued_total(
            fx.value_balance(&proj_detail_gross, effective_as_of)
                .map_err(valuation_error)?,
        );
        let net_expenses = map_valued_total(
            fx.value_balance(&proj_detail_net, effective_as_of)
                .map_err(valuation_error)?,
        );
        let mut cumulative_bal = AccountBalance::empty();
        let mut cumulative_series = Vec::with_capacity(proj_detail_by_day.len());
        for (day, day_bal) in proj_detail_by_day {
            cumulative_bal.merge(&day_bal).map_err(valuation_error)?;
            let daily_expenses =
                map_valued_total(fx.value_balance(&day_bal, day).map_err(valuation_error)?);
            let cumulative_expenses = map_valued_total(
                fx.value_balance(&cumulative_bal, day)
                    .map_err(valuation_error)?,
            );
            cumulative_series.push(ProjectDayPointDto {
                date: format_iso_date(day),
                daily_expenses,
                cumulative_expenses,
            });
        }
        let category_breakdown = build_category_breakdown(
            ledger,
            proj_detail_by_acc.iter().map(|(&id, b)| (id, b)),
            AccountType::Expenses,
            &fx,
            effective_as_of,
        )
        .map_err(valuation_error)?;

        Some(ProjectDetailSeriesDto {
            project: sel_name.to_owned(),
            status: meta.map(|m| m.status),
            start_date: meta.and_then(|m| m.start_date.map(format_iso_date)),
            end_date: meta.and_then(|m| m.end_date.map(format_iso_date)),
            tx_count: proj_detail_tx_count,
            gross_expenses,
            net_expenses,
            cumulative_series,
            category_breakdown,
        })
    } else {
        None
    };

    // 4. Upcoming commitments beyond effective_as_of (ignoring dateFrom/dateTo, honoring slice predicates)
    let horizon = upcoming_months.unwrap_or(6).clamp(1, 24);
    #[derive(Default)]
    struct FutureMonthBucket {
        installment: AccountBalance,
        recurring: AccountBalance,
        other: AccountBalance,
        total: AccountBalance,
        tx_count: u32,
    }

    let mut future_by_month: BTreeMap<YearMonth, FutureMonthBucket> = BTreeMap::new();
    visit_future_expenses(ledger, effective_as_of, horizon, filter, |entry| {
        let ym = YearMonth::from_date(entry.tx.date);
        let bucket = future_by_month.entry(ym).or_default();
        bucket.tx_count += 1;
        bucket.total.merge(&entry.expenses)?;
        match entry.kind {
            UpcomingExpenseKindDto::Installment => bucket.installment.merge(&entry.expenses)?,
            UpcomingExpenseKindDto::Recurring => bucket.recurring.merge(&entry.expenses)?,
            UpcomingExpenseKindDto::Scheduled => bucket.other.merge(&entry.expenses)?,
        }
        Ok(())
    })
    .map_err(valuation_error)?;

    let mut upcoming_commitments = Vec::with_capacity(future_by_month.len());
    for (ym, bucket) in future_by_month {
        upcoming_commitments.push(UpcomingCommitmentMonthDto {
            month: format!("{:04}-{:02}", ym.year, ym.month),
            installment: map_valued_total(
                fx.value_balance(&bucket.installment, effective_as_of)
                    .map_err(valuation_error)?,
            ),
            recurring: map_valued_total(
                fx.value_balance(&bucket.recurring, effective_as_of)
                    .map_err(valuation_error)?,
            ),
            other: map_valued_total(
                fx.value_balance(&bucket.other, effective_as_of)
                    .map_err(valuation_error)?,
            ),
            total: map_valued_total(
                fx.value_balance(&bucket.total, effective_as_of)
                    .map_err(valuation_error)?,
            ),
            tx_count: bucket.tx_count,
        });
    }

    Ok(ActivityAnalyticsDto {
        as_of_date: format_iso_date(effective_as_of),
        display_currency: cfg.target_currency.clone(),
        year: target_year,
        available_years,
        dimension,
        daily_calendar,
        dimension_items,
        project_detail,
        upcoming_commitments,
    })
}

fn div_round_half_to_even_u128(num: u128, den: u128) -> u128 {
    let q = num / den;
    let r = num % den;
    let cmp = match r.checked_mul(2) {
        Some(twice_r) => twice_r.cmp(&den),
        None => std::cmp::Ordering::Greater,
    };
    match cmp {
        std::cmp::Ordering::Greater => q + 1,
        std::cmp::Ordering::Equal if q % 2 != 0 => q + 1,
        _ => q,
    }
}

fn invert_fx_rate_6dec(rate: ExactDecimal) -> Result<ExactDecimal, String> {
    if !rate.is_positive() {
        return Err("FX rate must be positive to invert".to_owned());
    }
    let den = rate.mantissa().unsigned_abs();
    let exp = u32::from(rate.scale()) + 6;
    let num = 10_u128
        .checked_pow(exp)
        .ok_or_else(|| "overflow computing inverse FX rate".to_owned())?;
    let q = div_round_half_to_even_u128(num, den);
    let mantissa =
        i128::try_from(q).map_err(|_| "overflow converting inverse FX rate".to_owned())?;
    ExactDecimal::new(mantissa, 6).map_err(|e| e.to_string())
}

pub fn build_fx_history(
    ledger: &Ledger,
    currency: &str,
    as_of_date: NaiveDate,
    range_months: Option<u32>,
    cfg: &ValuationConfig,
) -> Result<FxHistoryDto, String> {
    let base_ccy = currency.trim().to_ascii_uppercase();
    if !is_valid_currency_code(&base_ccy) {
        return Err(format!("invalid currency code '{currency}'"));
    }
    let display_ccy = cfg.target_currency.clone();
    let months_back = range_months.unwrap_or(12).clamp(1, 60) as i32;
    let window_start = as_of_date
        .checked_sub_months(chrono::Months::new(months_back as u32))
        .unwrap_or(NaiveDate::MIN);

    if base_ccy == display_ccy {
        return Ok(FxHistoryDto {
            base_currency: base_ccy,
            display_currency: display_ccy,
            as_of_date: format_iso_date(as_of_date),
            points: Vec::new(),
            latest_rate: None,
            latest_date: None,
            min_rate: None,
            max_rate: None,
            change_pct: None,
        });
    }

    let base_id = ledger.symbols.get_currency(&base_ccy);
    let disp_id = ledger.symbols.get_currency(&display_ccy);

    // Map date -> (is_direct, ExactDecimal, WireDecimal)
    let mut by_date: BTreeMap<NaiveDate, (bool, ExactDecimal, WireDecimal)> = BTreeMap::new();

    if let (Some(b_id), Some(d_id)) = (base_id, disp_id) {
        for fx in ledger.fx_rates() {
            if fx.date > as_of_date {
                break;
            }
            if fx.base_currency == b_id && fx.quote_currency == d_id {
                by_date.insert(fx.date, (true, fx.rate, fx.rate.to_wire()));
            } else if fx.base_currency == d_id && fx.quote_currency == b_id && fx.rate.is_positive()
            {
                // Prefer direct quote on the same day; otherwise record latest inverse quote.
                let already_direct = by_date.get(&fx.date).is_some_and(|(is_dir, _, _)| *is_dir);
                if !already_direct {
                    let inv = invert_fx_rate_6dec(fx.rate)?;
                    by_date.insert(fx.date, (false, inv, inv.to_wire()));
                }
            }
        }
    }

    let mut selected: Vec<(NaiveDate, ExactDecimal, WireDecimal)> = Vec::new();
    let mut anchor: Option<(NaiveDate, ExactDecimal, WireDecimal)> = None;
    for (date, (_, dec, wire)) in by_date {
        if date < window_start {
            anchor = Some((date, dec, wire));
        } else {
            selected.push((date, dec, wire));
        }
    }
    if let Some(anc) = anchor {
        selected.insert(0, anc);
    }

    let total_pts = selected.len();
    let mut min_entry: Option<(ExactDecimal, WireDecimal)> = None;
    let mut max_entry: Option<(ExactDecimal, WireDecimal)> = None;
    let mut points = Vec::with_capacity(total_pts);

    for (idx, (date, dec, wire)) in selected.iter().enumerate() {
        if min_entry.as_ref().is_none_or(|(m, _)| dec < m) {
            min_entry = Some((*dec, wire.clone()));
        }
        if max_entry.as_ref().is_none_or(|(m, _)| dec > m) {
            max_entry = Some((*dec, wire.clone()));
        }
        let is_last = idx + 1 == total_pts;
        let is_stale = is_last && (as_of_date - *date).num_days() > i64::from(cfg.stale_after_days);
        points.push(FxHistoryPointDto {
            date: format_iso_date(*date),
            rate: wire.clone(),
            is_stale,
        });
    }

    let latest_rate = points.last().map(|p| p.rate.clone());
    let latest_date = points.last().map(|p| p.date.clone());
    let min_rate = min_entry.map(|(_, w)| w);
    let max_rate = max_entry.map(|(_, w)| w);
    let change_pct = if selected.len() >= 2 && selected[0].1.is_positive() {
        let first_f = exact_to_f64_val(selected[0].1);
        let last_f = exact_to_f64_val(selected[selected.len() - 1].1);
        if first_f.is_finite() && first_f > 0.0 && last_f.is_finite() {
            Some((((last_f - first_f) / first_f) * 10000.0).round() / 100.0)
        } else {
            None
        }
    } else {
        None
    };

    Ok(FxHistoryDto {
        base_currency: base_ccy,
        display_currency: display_ccy,
        as_of_date: format_iso_date(as_of_date),
        points,
        latest_rate,
        latest_date,
        min_rate,
        max_rate,
        change_pct,
    })
}

// ---------------------------------------------------------------------------
// Multi-Currency Zero-Based Budgets & Project Lifecycle Mapping
// ---------------------------------------------------------------------------

fn map_envelope_evaluation(eval: EnvelopeEvaluation) -> Result<BudgetEnvelopeEvaluationDto, String> {
    let id = validate_safe_int(eval.envelope.id.raw(), "envelope.id")?;
    let mut period_activity_tx_ids = Vec::with_capacity(eval.period_activity_tx_ids.len());
    for tid in eval.period_activity_tx_ids {
        period_activity_tx_ids.push(validate_safe_int(tid.raw(), "envelope.periodActivityTxId")?);
    }
    Ok(BudgetEnvelopeEvaluationDto {
        auto_allocate_rules: eval.envelope.auto_allocate_rules,
        auto_allocations: eval.auto_allocations,
        auto_allocation_shortfall: eval.auto_allocation_shortfall.to_wire(),
        reserved: eval.reserved.to_wire(),
        true_balances: eval.true_balances,
        confirmed_spent: eval.period_activity.to_wire(),
        show_assigned: eval.show_assigned.to_wire(),
        is_complete: eval.is_complete,
        pending_counts: eval.pending_counts,
        sweepable: eval.sweepable.to_wire(),
        id,
        name: eval.envelope.name,
        project: eval.envelope.project,
        currency: eval.envelope.currency,
        categories: eval.envelope.categories,
        match_all_outflows: eval.envelope.match_all_outflows,
        cadence: eval.envelope.cadence,
        target: eval.envelope.target.to_wire(),
        archived: eval.envelope.archived,
        archived_at: eval.envelope.archived_at.map(format_iso_date),
        period_start: eval.period_start.map(format_iso_date),
        period_end: eval.period_end.map(format_iso_date),
        carryover_in: eval.carryover_in.to_wire(),
        period_assigned: eval.period_assigned.to_wire(),
        period_activity: (!eval.unknown).then(|| eval.period_activity.to_wire()),
        period_activity_tx_ids,
        cumulative_assigned: eval.cumulative_assigned.to_wire(),
        cumulative_activity: (!eval.unknown).then(|| eval.cumulative_activity.to_wire()),
        scheduled_in_period: eval.scheduled_in_period.to_wire(),
        available: (!eval.unknown).then(|| eval.available.to_wire()),
        underfunded: eval.underfunded.to_wire(),
    })
}

pub fn build_close_project_preview(
    ledger: &Ledger,
    project_name: &str,
    close_date: NaiveDate,
    end_date: Option<NaiveDate>,
) -> Result<Vec<BudgetEnvelopeEvaluationDto>, String> {
    let trimmed = project_name.trim();
    let (_, _, snap) =
        evaluate_project_close_sweep_snapshot(ledger, trimmed, close_date, end_date)?;
    let mut out = Vec::new();
    for eval in snap.envelopes {
        if eval.envelope.project.as_deref() == Some(trimmed) {
            out.push(map_envelope_evaluation(eval)?);
        }
    }
    Ok(out)
}

pub fn build_budget_overview(
    ledger: &Ledger,
    snapshot_version: u64,
    as_of_date: NaiveDate,
    display_currency: &str,
) -> Result<BudgetOverviewDto, String> {
    validate_safe_int(snapshot_version, "snapshotVersion")?;
    let snap = ledger_core::budget::evaluate_budget_overview(ledger, as_of_date, NaiveDate::MAX)
        .map_err(|e| format!("failed to evaluate budgets at {as_of_date}: {e}"))?;

    map_budget_snapshot(ledger, snapshot_version, display_currency, snap)
}
pub fn map_budget_snapshot(
    ledger: &Ledger,
    snapshot_version: u64,
    display_currency: &str,
    snap: ledger_core::budget::BudgetSnapshot,
) -> Result<BudgetOverviewDto, String> {
    let as_of_date = snap.as_of_date;
    let mut pending_counts = std::collections::BTreeMap::new();
    for item in &snap.items {
        for status in ["needsSplit", "needsValue", "needsReview"] {
            let count = item
                .statuses
                .iter()
                .filter(|s| s.as_str() == status)
                .count() as u32;
            if count > 0 {
                *pending_counts.entry(status.to_string()).or_default() +=
                    if status == "needsSplit" { 1 } else { count }
            }
        }
    }
    let mut pools: Vec<CurrencyBudgetPoolDto> = Vec::with_capacity(snap.pools.len());
    for pool in snap.pools.into_values() {
        let mut unbudgeted_items = Vec::with_capacity(pool.unbudgeted_items.len());
        for item in pool.unbudgeted_items {
            let mut tx_ids = Vec::with_capacity(item.tx_ids.len());
            for tid in item.tx_ids {
                tx_ids.push(validate_safe_int(tid.raw(), "unbudgetedItem.txId")?);
            }
            unbudgeted_items.push(UnbudgetedOutflowItemDto {
                project: item.project,
                account: item.account,
                amount: item.amount.to_wire(),
                tx_count: item.tx_count,
                tx_ids,
            });
        }
        pools.push(CurrencyBudgetPoolDto {
            currency: pool.currency,
            cash_pool: pool.cash_pool.to_wire(),
            reserved_total: pool.reserved_total.to_wire(),
            ready_to_assign: pool.ready_to_assign.to_wire(),
            is_complete: pool.is_complete,
            unbudgeted_outflow_total: pool.unbudgeted_outflow_total.to_wire(),
            unbudgeted_items,
        });
    }

    let projects: Vec<ProjectBudgetSummaryDto> = snap
        .projects
        .into_iter()
        .map(|proj| ProjectBudgetSummaryDto {
            name: proj.name,
            status: proj.status,
            start_date: proj.start_date.map(format_iso_date),
            end_date: proj.end_date.map(format_iso_date),
            description: proj.description,
            currencies: proj
                .currencies
                .into_iter()
                .map(|c| ProjectBudgetCurrencySummaryDto {
                    reserved_total: c.reserved_total.to_wire(),
                    is_complete: c.is_complete,
                    currency: c.currency,
                    cap_target: c.cap_target.map(ExactDecimal::to_wire),
                    envelopes_target_total: c.envelopes_target_total.to_wire(),
                    assigned_total: c.assigned_total.to_wire(),
                    activity_total: (!c.unknown).then(|| c.activity_total.to_wire()),
                    scheduled_total: c.scheduled_total.to_wire(),
                    available_total: (!c.unknown).then(|| c.available_total.to_wire()),
                    unbudgeted_outflow_total: c.unbudgeted_outflow_total.to_wire(),
                })
                .collect(),
        })
        .collect();

    let mut envelopes: Vec<BudgetEnvelopeEvaluationDto> = Vec::with_capacity(snap.envelopes.len());
    for eval in snap.envelopes {
        envelopes.push(map_envelope_evaluation(eval)?);
    }

    Ok(BudgetOverviewDto {
        pending_counts,
        snapshot_version,
        as_of_date: format_iso_date(as_of_date),
        budget_start_date: snap.budget_start_date.map(format_iso_date),
        display_currency: display_currency.to_owned(),
        on_budget_accounts: snap.on_budget_accounts,
        pools,
        projects,
        project_caps: ledger.raw_budget_project_caps(),
        envelopes,
    })
}

pub fn query_budget_allocations(
    ledger: &Ledger,
    filter: Option<&BudgetAllocationFilterDto>,
) -> Result<Vec<BudgetAllocationDto>, String> {
    let date_from = filter
        .and_then(|f| f.date_from.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "dateFrom"))
        .transpose()?;
    let date_to = filter
        .and_then(|f| f.date_to.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| parse_iso_date(s, "dateTo"))
        .transpose()?;
    let envelope_id = filter.and_then(|f| f.envelope_id);
    if let Some(eid) = envelope_id {
        validate_safe_int(eid, "envelopeId")?;
    }
    let project_filter = filter
        .and_then(|f| f.project.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let general_only = filter.is_some_and(|f| f.general_only) && project_filter.is_none();
    let currency_filter = filter
        .and_then(|f| f.currency.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let env_map: HashMap<EntityId, &RawBudgetEnvelope> = ledger
        .budget_envelopes()
        .iter()
        .map(|e| (e.id, e))
        .collect();

    let mut matched = Vec::new();
    for alloc in ledger.budget_allocations() {
        if date_from.is_some_and(|from| alloc.date < from)
            || date_to.is_some_and(|to| alloc.date > to)
        {
            continue;
        }
        if let Some(ccy) = currency_filter {
            if !alloc.currency.eq_ignore_ascii_case(ccy) {
                continue;
            }
        }
        if let Some(eid) = envelope_id {
            let matches_from = alloc.from_envelope.map(EntityId::raw) == Some(eid);
            let matches_to = alloc.to_envelope.map(EntityId::raw) == Some(eid);
            if !matches_from && !matches_to {
                continue;
            }
        }
        if let Some(proj) = project_filter {
            let from_proj = alloc
                .from_envelope
                .and_then(|id| env_map.get(&id))
                .and_then(|e| e.project.as_deref());
            let to_proj = alloc
                .to_envelope
                .and_then(|id| env_map.get(&id))
                .and_then(|e| e.project.as_deref());
            if from_proj != Some(proj) && to_proj != Some(proj) {
                continue;
            }
        } else if general_only {
            let from_is_general = alloc
                .from_envelope
                .and_then(|id| env_map.get(&id))
                .is_some_and(|e| e.project.is_none());
            let to_is_general = alloc
                .to_envelope
                .and_then(|id| env_map.get(&id))
                .is_some_and(|e| e.project.is_none());
            if !from_is_general && !to_is_general {
                continue;
            }
        }
        matched.push(alloc);
    }

    // Sort descending by (date, id)
    matched.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.id.cmp(&a.id)));

    let mut out = Vec::with_capacity(matched.len());
    for alloc in matched {
        let id = validate_safe_int(alloc.id.raw(), "allocation.id")?;
        let from_envelope = alloc
            .from_envelope
            .map(|e| validate_safe_int(e.raw(), "fromEnvelope"))
            .transpose()?;
        let to_envelope = alloc
            .to_envelope
            .map(|e| validate_safe_int(e.raw(), "toEnvelope"))
            .transpose()?;
        let from_envelope_name = alloc
            .from_envelope
            .and_then(|id| env_map.get(&id).map(|e| e.name.clone()));
        let to_envelope_name = alloc
            .to_envelope
            .and_then(|id| env_map.get(&id).map(|e| e.name.clone()));

        out.push(BudgetAllocationDto {
            id,
            date: format_iso_date(alloc.date),
            currency: alloc.currency.clone(),
            from_envelope,
            from_envelope_name,
            to_envelope,
            to_envelope_name,
            amount: alloc.amount.to_wire(),
            memo: alloc.memo.clone(),
        });
    }

    Ok(out)
}

/// Catalog options depend on the filter and cutoff. Completion candidates
/// always describe the entire ledger, including entries outside that slice.
pub fn read_catalog(
    ledger: &Ledger,
    snapshot_version: u64,
    display_currency: &str,
    req: &crate::dto::CatalogReadRequest,
) -> Result<crate::dto::CatalogReadResponse, String> {
    validate_safe_int(snapshot_version, "snapshotVersion")?;
    let filter_options = if req.include_filter_options {
        let cutoff = req
            .as_of_date
            .as_deref()
            .map(|s| parse_iso_date(s, "asOfDate"))
            .transpose()?;
        Some(register_filter_options(ledger, &req.filter, cutoff))
    } else {
        None
    };
    Ok(crate::dto::CatalogReadResponse {
        snapshot_version,
        filter_options,
        autocomplete_catalog: req
            .include_autocomplete_catalog
            .then(|| build_autocomplete_catalog(ledger, display_currency)),
    })
}

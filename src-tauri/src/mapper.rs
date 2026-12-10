//! Pure mapping functions between `ledger_core::Ledger` domain models and Tauri IPC DTOs.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::{Datelike, NaiveDate};
use ledger_core::{
    compute_net_worth, month_end_date, reconcile_difference_valuation, AccountBalance,
    AccountBalances, AccountId, AccountType, BalanceMap, ExactDecimal, FilteredPostingSummary,
    FxValuation, Ledger, TransactionStatus, ValuationConfig, ValuationStatus, ValuedAmount,
    YearMonth,
};

use crate::dto::{
    AutocompleteAccountItemDto, AutocompleteCatalogDto, AutocompletePayeeItemDto,
    AutocompleteProjectItemDto, AutocompleteTagItemDto, CurrencyAmountDto,
    DashboardCategoryItemDto, DashboardMonthPointDto, FxQuoteDisplayDto, OverviewDto,
    RegisterArchiveIndexDto, RegisterArchiveIndexRequestDto, RegisterFilter,
    RegisterFilterOptionsDto, RegisterMonthBucketDto, RegisterPageRequestDto,
    RegisterPageResponseDto, RegisterRowDto, RegisterRowKindDto, SortDirectionDto, TagFilterScope,
    ValuationStatusDto, ValuedTotalDto,
};
use crate::fx_sync::collect_workspace_fx_currencies;

pub fn parse_iso_date(s: &str, field: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d")
        .map_err(|e| format!("invalid {field} date '{s}': {e}"))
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

pub(crate) fn dashboard_month_window(
    end_date: NaiveDate,
    date_from: Option<NaiveDate>,
) -> Vec<YearMonth> {
    let end = YearMonth::from_date(end_date);
    let count = if let Some(from) = date_from.filter(|date| *date <= end_date) {
        let start = YearMonth::from_date(from);
        ((end.year - start.year) * 12 + i32::from(end.month) - i32::from(start.month) + 1).min(12)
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
) -> Result<FilteredPostingSummary, String> {
    let months = dashboard_month_window(as_of, filter.date_from);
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
) -> Result<DashboardAggregation, String> {
    if filter.has_slice_predicates() {
        return compute_dashboard_slice(ledger, filter, as_of).map(DashboardAggregation::Filtered);
    }
    let (Some(from), Some(to)) = (filter.date_from, filter.date_to) else {
        unreachable!("shared date-only aggregation requires an explicit range");
    };
    let months = dashboard_month_window(to, Some(from));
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

/// Replays only the union of the requested activity period and chart months.
/// A chart month identical to the period shares the period balance map.
pub(crate) struct DashboardActivity {
    pub(crate) period: AccountBalances,
    // Keep chart errors separate so callers reading only the period can still use it.
    months: Vec<Option<Result<AccountBalances, ledger_core::DecimalError>>>,
}

fn dashboard_activity(
    ledger: &Ledger,
    period: (NaiveDate, NaiveDate),
    months: &[(NaiveDate, NaiveDate)],
) -> Result<DashboardActivity, ledger_core::DecimalError> {
    let mut activity = AccountBalances::new();
    let mut chart: Vec<_> = months
        .iter()
        .map(|&range| (range != period).then(|| Ok(AccountBalances::new())))
        .collect();
    let valid = |&&(from, to): &&(NaiveDate, NaiveDate)| from <= to;
    let chart_span = months
        .iter()
        .filter(valid)
        .copied()
        .reduce(|(start, _), (_, end)| (start, end));
    let separate_period = chart_span.is_none_or(|(start, end)| period.1 < start || period.0 > end);
    if separate_period {
        activity = ledger.period_activity(period.0, period.1)?;
    }
    let mut windows = (!separate_period)
        .then_some(&period)
        .into_iter()
        .chain(months)
        .filter(valid);
    let Some(&(first_from, first_to)) = windows.next() else {
        return Ok(DashboardActivity {
            period: activity,
            months: chart,
        });
    };
    let (from, to) = windows.fold((first_from, first_to), |(start, end), &(from, to)| {
        (start.min(from), end.max(to))
    });
    let mut month_index = 0;
    for tx in ledger.live_transactions_in_date_range(from, to) {
        let in_period = !separate_period && (period.0..=period.1).contains(&tx.date);
        while months
            .get(month_index)
            .is_some_and(|&(_, end)| end < tx.date)
        {
            month_index += 1;
        }
        let month = months
            .get(month_index)
            .filter(|&&(start, end)| (start..=end).contains(&tx.date))
            .and_then(|_| chart[month_index].as_mut());
        if !in_period && month.is_none() {
            continue;
        }
        let mut month = month;
        for posting in &tx.postings {
            let amount = posting.amount.sum();
            if in_period {
                activity
                    .entry(posting.account_id)
                    .or_default()
                    .add_amount(posting.currency_id, amount)?;
            }
            if let Some(result) = month.as_deref_mut() {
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
    Ok(DashboardActivity {
        period: activity,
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
    build_overview_with_aggregation(ledger, as_of_date, month_str, filter, &cfg, None, None)
}

pub(crate) fn build_overview_with_aggregation(
    ledger: &Ledger,
    as_of_date: NaiveDate,
    month_str: Option<String>,
    filter: Option<&RegisterFilter>,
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
    let months = dashboard_month_window(effective_as_of, filter_date_from);
    let month_ranges = dashboard_month_ranges(&months, effective_as_of, filter_date_from);
    let valuation_error = |e| format!("failed to build dashboard balances: {e}");
    let owned_slice;
    let slice = if let Some(filter) = filter.filter(|_| has_slice) {
        Some(
            if let Some(DashboardAggregation::Filtered(slice)) = shared {
                slice
            } else {
                owned_slice = compute_dashboard_slice(ledger, filter, effective_as_of)?;
                &owned_slice
            },
        )
    } else {
        None
    };

    let owned_activity;
    let unfiltered = if slice.is_none() {
        let stock = ledger
            .all_balances_at(effective_as_of)
            .map_err(valuation_error)?;
        let activity = if let Some(DashboardAggregation::Period(activity)) = shared {
            activity
        } else {
            owned_activity = dashboard_activity(ledger, (period_from, period_to), &month_ranges)
                .map_err(valuation_error)?;
            &owned_activity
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
        monthly_series.push(DashboardMonthPointDto {
            month: format!("{:04}-{:02}", month.year, month.month),
            income: map_valued_total(values.income),
            expenses: map_valued_total(values.expenses),
            net_savings: map_valued_total(values.savings),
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

    Ok(OverviewDto {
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
    })
}

pub fn query_register_page(
    ledger: &Ledger,
    snapshot_version: u64,
    req: &RegisterPageRequestDto,
) -> Result<RegisterPageResponseDto, String> {
    let tx_indices = ledger.query_transactions(&req.filter);
    let assertions = ledger.query_balance_assertions(&req.filter);

    #[derive(Clone, Copy)]
    enum RowRef<'a> {
        Tx(&'a ledger_core::Transaction),
        Balance(&'a ledger_core::BalanceAssertionResult),
    }

    impl<'a> RowRef<'a> {
        fn transaction(self) -> Option<&'a ledger_core::Transaction> {
            match self {
                Self::Tx(tx) => Some(tx),
                Self::Balance(_) => None,
            }
        }
    }

    // Collect lightweight row references first (zero DTO string allocations until after pagination!).
    // Sort key: (date, kind_order, seq.unwrap_or(0), id) matching canonical TOML order.
    let mut rows: Vec<(NaiveDate, u8, i64, u64, RowRef)> =
        Vec::with_capacity(tx_indices.len() + assertions.len());
    for tx_idx in tx_indices {
        if let Some(tx) = ledger.transaction(tx_idx) {
            rows.push((
                tx.date,
                1, // Transaction KindOrder
                tx.seq.unwrap_or(0),
                tx.id.raw(),
                RowRef::Tx(tx),
            ));
        }
    }

    for result in assertions {
        rows.push((
            result.date,
            2, // End-of-day assertions follow same-day transactions in ascending order.
            0,
            result.id.raw(),
            RowRef::Balance(result),
        ));
    }

    rows.sort_unstable_by_key(|&(d, k, seq, id, _)| (d, k, seq, id));
    let total_count = rows.len() as u32;
    let offset = (req.offset as usize).min(rows.len());
    let limit = (req.limit as usize).min(rows.len() - offset);
    // Keep the full result chronological for accumulation, including earlier pages.
    let start = match req.sort_direction {
        SortDirectionDto::Asc => offset,
        SortDirectionDto::Desc => rows.len() - offset - limit,
    };
    let page = &rows[start..start + limit];
    let mut balances = ledger
        .register_account_balances(
            &req.filter,
            rows.iter().filter_map(|row| row.4.transaction()),
            page.iter()
                .filter_map(|row| row.4.transaction().map(|tx| tx.id)),
        )
        .map_err(|e| format!("failed to compute register balance: {e}"))?;
    let mut page_rows: Vec<_> = page
        .iter()
        .map(|&(_, _, _, _, row_ref)| match row_ref {
            RowRef::Tx(tx) => RegisterRowDto {
                kind: RegisterRowKindDto::Transaction,
                transaction: Some(ledger.transaction_to_raw(tx)),
                balance_assertion: None,
                running_balance: balances
                    .as_mut()
                    .and_then(|b| b.by_transaction.remove(&tx.id)),
            },
            RowRef::Balance(res) => RegisterRowDto {
                kind: RegisterRowKindDto::Balance,
                transaction: None,
                balance_assertion: Some(res.clone()),
                running_balance: None,
            },
        })
        .collect();

    if req.sort_direction == SortDirectionDto::Desc {
        page_rows.reverse();
    }

    Ok(RegisterPageResponseDto {
        snapshot_version,
        total_count,
        offset: req.offset,
        rows: page_rows,
        final_balance: balances.map(|b| b.final_balance),
    })
}

pub fn query_register_archive_index(
    ledger: &Ledger,
    snapshot_version: u64,
    req: &RegisterArchiveIndexRequestDto,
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

    for tx_idx in ledger.query_transactions(&req.filter) {
        if let Some(tx) = ledger.transaction(tx_idx) {
            let key = (tx.date.year(), tx.date.month() as u8);
            year_set.insert(key.0);
            let acc = buckets.entry(key).or_default();
            acc.days.insert(tx.date);
            acc.tx_count += 1;
            if tx.status == TransactionStatus::Pending {
                acc.pending_count += 1;
            }
            total_count += 1;
        }
    }

    for assertion in ledger.query_balance_assertions(&req.filter) {
        let key = (assertion.date.year(), assertion.date.month() as u8);
        year_set.insert(key.0);
        let acc = buckets.entry(key).or_default();
        acc.days.insert(assertion.date);
        acc.balance_count += 1;
        if !assertion.passed {
            acc.failed_assertion_count += 1;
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

    if req.sort_direction == SortDirectionDto::Desc {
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
    let mut projects = BTreeSet::new();
    let mut accounts = BTreeSet::new();
    if let Some(end) = cutoff {
        for tx in ledger.live_transactions_in_date_range(NaiveDate::MIN, end) {
            projects.extend(tx.project_id.and_then(|id| symbols.project_name(id)));
            accounts.extend(
                tx.postings
                    .iter()
                    .filter_map(|p| symbols.account_name(p.account_id)),
            );
        }
        for assertion in ledger.balance_assertion_results() {
            if assertion.date <= end {
                accounts.insert(&assertion.account_name);
            }
        }
    }

    // Query common transaction predicates once, then evaluate both facets on the same leg.
    let common = RegisterFilter {
        payee: None,
        tag: None,
        date_to: filter.date_to.into_iter().chain(cutoff).min(),
        ..filter.clone()
    };
    let subtree = filter.account_prefix.as_ref().map(|prefix| {
        ledger
            .account_tree()
            .subtree_account_ids(prefix)
            .into_iter()
            .collect::<HashSet<_>>()
    });
    let mut tags = BTreeSet::new();
    let mut payees = BTreeSet::new();
    let tag_id = filter.tag.as_deref().and_then(|name| symbols.get_tag(name));
    let link_id = filter
        .link
        .as_deref()
        .map(|name| name.trim().trim_start_matches('^'))
        .and_then(|name| symbols.get_link(name));
    for idx in ledger.query_transactions(&common) {
        let tx = ledger.transaction(idx).expect("live query result");
        let tx_tag_matches = tag_id.is_some_and(|id| tx.tag_ids.contains(&id));
        for posting in &tx.postings {
            if subtree
                .as_ref()
                .is_some_and(|ids| !ids.contains(&posting.account_id))
            {
                continue;
            }
            if link_id.is_some_and(|id| !posting.link_ids.contains(&id)) {
                continue;
            }
            let payee = posting.payee_id.and_then(|id| symbols.payee_name(id));
            if filter.payee.is_none() || payee == filter.payee.as_deref() {
                if filter.tag_scope != TagFilterScope::Posting {
                    tags.extend(tx.tag_ids.iter().filter_map(|&id| symbols.tag_name(id)));
                }
                if filter.tag_scope != TagFilterScope::Transaction {
                    tags.extend(
                        posting
                            .tag_ids
                            .iter()
                            .filter_map(|&id| symbols.tag_name(id)),
                    );
                }
            }
            let posting_tag_matches = tag_id.is_some_and(|id| posting.tag_ids.contains(&id));
            if filter.tag.is_none()
                || match filter.tag_scope {
                    TagFilterScope::Effective => tx_tag_matches || posting_tag_matches,
                    TagFilterScope::Transaction => tx_tag_matches,
                    TagFilterScope::Posting => posting_tag_matches,
                }
            {
                payees.extend(payee);
            }
        }
    }
    let names = |set: BTreeSet<&str>| set.into_iter().map(str::to_owned).collect();
    RegisterFilterOptionsDto {
        projects: names(projects),
        accounts: names(accounts),
        tags: names(tags),
        payees: names(payees),
    }
}

pub fn build_autocomplete_catalog(
    ledger: &Ledger,
    display_currency: &str,
) -> AutocompleteCatalogDto {
    #[derive(Clone, Copy)]
    struct AccountCurrencyStats {
        latest_date: NaiveDate,
        count: u32,
        latest_seq: i64,
        latest_tx_id: u64,
    }

    let indexes = ledger.indexes();
    let mut acc_usage: HashMap<AccountId, u32> = HashMap::new();
    let mut acc_last: HashMap<AccountId, NaiveDate> = HashMap::new();
    let mut acc_ccy_stats: HashMap<AccountId, HashMap<ledger_core::CurrencyId, AccountCurrencyStats>> =
        HashMap::new();
    let mut payee_last: HashMap<ledger_core::PayeeId, NaiveDate> = HashMap::new();
    let mut tag_last: HashMap<ledger_core::TagId, NaiveDate> = HashMap::new();
    let mut proj_last: HashMap<ledger_core::ProjectId, NaiveDate> = HashMap::new();

    for (&acc_id, bm) in &indexes.postings_by_account {
        let live_cnt = indexes.live_posting_count(bm) as u32;
        if live_cnt > 0 {
            acc_usage.insert(acc_id, live_cnt);
        }
    }
    for tx in ledger.live_transactions() {
        let tx_seq = tx.seq.unwrap_or(0);
        let tx_id_raw = tx.id.raw();
        if let Some(pid) = tx.project_id {
            proj_last
                .entry(pid)
                .and_modify(|d| {
                    if tx.date > *d {
                        *d = tx.date;
                    }
                })
                .or_insert(tx.date);
        }
        for &tid in &tx.tag_ids {
            tag_last
                .entry(tid)
                .and_modify(|d| {
                    if tx.date > *d {
                        *d = tx.date;
                    }
                })
                .or_insert(tx.date);
        }
        for p in &tx.postings {
            acc_last
                .entry(p.account_id)
                .and_modify(|d| {
                    if tx.date > *d {
                        *d = tx.date;
                    }
                })
                .or_insert(tx.date);
            if !p.auto_trading {
                acc_ccy_stats
                    .entry(p.account_id)
                    .or_default()
                    .entry(p.currency_id)
                    .and_modify(|stats| {
                        stats.count = stats.count.saturating_add(1);
                        if (tx.date, tx_seq, tx_id_raw)
                            > (stats.latest_date, stats.latest_seq, stats.latest_tx_id)
                        {
                            stats.latest_date = tx.date;
                            stats.latest_seq = tx_seq;
                            stats.latest_tx_id = tx_id_raw;
                        }
                    })
                    .or_insert(AccountCurrencyStats {
                        latest_date: tx.date,
                        count: 1,
                        latest_seq: tx_seq,
                        latest_tx_id: tx_id_raw,
                    });
            }
            if let Some(payee_id) = p.payee_id {
                payee_last
                    .entry(payee_id)
                    .and_modify(|d| {
                        if tx.date > *d {
                            *d = tx.date;
                        }
                    })
                    .or_insert(tx.date);
            }
            for &tid in &p.tag_ids {
                tag_last
                    .entry(tid)
                    .and_modify(|d| {
                        if tx.date > *d {
                            *d = tx.date;
                        }
                    })
                    .or_insert(tx.date);
            }
        }
    }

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
                allowed_opt => acc_ccy_stats.get(&a.id).and_then(|stats_by_ccy| {
                    stats_by_ccy
                        .iter()
                        .filter(|(&cid, _)| {
                            allowed_opt.is_none_or(|allowed| allowed.contains(&cid))
                        })
                        .filter_map(|(&cid, stats)| {
                            ledger
                                .symbols
                                .currency_code(cid)
                                .map(|code| (code, *stats))
                        })
                        .min_by(|(a_code, a_stats), (b_code, b_stats)| {
                            b_stats
                                .latest_date
                                .cmp(&a_stats.latest_date)
                                .then_with(|| b_stats.count.cmp(&a_stats.count))
                                .then_with(|| b_stats.latest_seq.cmp(&a_stats.latest_seq))
                                .then_with(|| b_stats.latest_tx_id.cmp(&a_stats.latest_tx_id))
                                .then_with(|| a_code.cmp(b_code))
                        })
                        .map(|(code, _)| code.to_owned())
                }),
            };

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
                usage_count: acc_usage.get(&a.id).copied().unwrap_or(0),
                last_used_date: acc_last.get(&a.id).copied().map(format_iso_date),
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
        .iter()
        .filter_map(|(&pid, bm)| {
            let live_cnt = indexes.live_posting_count(bm) as u32;
            if live_cnt == 0 {
                return None;
            }
            ledger
                .symbols
                .payee_name(pid)
                .map(|name| AutocompletePayeeItemDto {
                    name: name.to_owned(),
                    usage_count: live_cnt,
                    last_used_date: payee_last.get(&pid).copied().map(format_iso_date),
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
    let registered_tags: BTreeSet<&str> = ledger
        .tag_metas()
        .iter()
        .map(|tm| tm.name.as_str())
        .collect();
    let mut tag_names: BTreeSet<String> = registered_tags
        .iter()
        .map(|&s| s.to_owned())
        .collect();
    for (&tid, bm) in &indexes.postings_by_tag {
        if indexes.has_live_postings(bm) {
            if let Some(name) = ledger.symbols.tag_name(tid) {
                tag_names.insert(name.to_owned());
            }
        }
    }
    for (&tid, bm) in &indexes.tx_by_tag {
        if indexes.has_live_txs(bm) {
            if let Some(name) = ledger.symbols.tag_name(tid) {
                tag_names.insert(name.to_owned());
            }
        }
    }
    let mut tags: Vec<AutocompleteTagItemDto> = tag_names
        .into_iter()
        .map(|name| {
            let tid_opt = ledger.symbols.get_tag(&name);
            let usage_count = tid_opt
                .and_then(|tid| indexes.postings_by_tag.get(&tid))
                .map(|bm| indexes.live_posting_count(bm) as u32)
                .unwrap_or(0);
            let last_used_date = tid_opt
                .and_then(|tid| tag_last.get(&tid).copied())
                .map(format_iso_date);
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
            let usage_count = indexes
                .tx_by_project
                .get(&p.id)
                .map(|bm| indexes.live_tx_count_in(bm) as u32)
                .unwrap_or(0);
            AutocompleteProjectItemDto {
                name: p.name.clone(),
                status: p.status,
                usage_count,
                last_used_date: proj_last.get(&p.id).copied().map(format_iso_date),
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

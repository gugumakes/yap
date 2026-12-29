//! Budget cash flow. Keep only daily totals alongside the overview. Drill-down
//! reads live transactions on demand and creates DTOs only for the requested page.
use std::collections::{BTreeMap, HashMap};

use chrono::{Days, NaiveDate};
use ledger_core::{
    AccountBalance, BudgetSnapshot, DecimalError, ExactDecimal, Ledger, RawBudgetAllocation,
    Transaction,
};

use crate::dto::{BudgetCashMovementDto, BudgetCashPointDto, BudgetCashSeriesDto, BudgetEnvelopeEvaluationDto};

pub(crate) const MAX_HORIZON: u32 = 180;
const INFLOW: usize = 0;
const RESERVED: usize = 1;
const OUTFLOW: usize = 2;

pub(crate) fn validate_horizon(horizon: u32) -> Result<(), String> {
    match horizon {
        30 | 90 | MAX_HORIZON => Ok(()),
        _ => Err("cash flow horizon must be 30, 90 or 180 days".into()),
    }
}

fn range(
    as_of: NaiveDate,
    start: Option<NaiveDate>,
    horizon: u32,
) -> Result<(NaiveDate, NaiveDate), String> {
    validate_horizon(horizon)?;
    // Same bounds as nudgeIsoDate.
    let days = Days::new(horizon.into());
    let min = NaiveDate::from_ymd_opt(1000, 1, 1).unwrap();
    let max = NaiveDate::from_ymd_opt(9999, 12, 31).unwrap();
    if as_of > max {
        return Err("cash flow date exceeds year 9999".into());
    }
    let from = as_of.checked_sub_days(days).unwrap_or(min).max(min);
    let to = as_of.checked_add_days(days).unwrap_or(max).min(max);
    Ok((from.max(start.unwrap_or(from)), to))
}

fn net(ledger: &Ledger, tx: &Transaction) -> Result<AccountBalance, DecimalError> {
    let mut amounts = AccountBalance::empty();
    for p in &tx.postings {
        if !p.auto_trading
            && ledger
                .account(p.account_id)
                .is_some_and(|a| a.on_budget && !a.is_system_trading)
        {
            // AccountBalance prunes zero sums, including internal transfers.
            amounts.add_amount(p.currency_id, p.amount.sum())?;
        }
    }
    Ok(amounts)
}

fn cash_delta(value: ExactDecimal) -> Result<(usize, ExactDecimal), DecimalError> {
    if value.is_negative() {
        Ok((OUTFLOW, value.checked_neg()?))
    } else {
        Ok((INFLOW, value))
    }
}

#[derive(Debug)]
struct Pool {
    cash: ExactDecimal,
    reserved: ExactDecimal,
    days: BTreeMap<NaiveDate, [ExactDecimal; 3]>,
}

impl Pool {
    fn add(
        &mut self,
        date: NaiveDate,
        series: usize,
        amount: ExactDecimal,
    ) -> Result<(), DecimalError> {
        let delta = &mut self.days.entry(date).or_default()[series];
        *delta = delta.checked_add(amount)?;
        Ok(())
    }

    fn series(
        &self,
        currency: &str,
        from: NaiveDate,
        as_of: NaiveDate,
        to: NaiveDate,
    ) -> Result<BudgetCashSeriesDto, DecimalError> {
        let mut opening = self.cash;
        let mut reserved = self.reserved;
        for (_, delta) in self.days.range(from..=as_of) {
            opening = opening
                .checked_sub(delta[INFLOW])?
                .checked_add(delta[OUTFLOW])?;
            reserved = reserved.checked_sub(delta[RESERVED])?;
        }

        let mut values = [opening, reserved, ExactDecimal::ZERO];
        let mut points = Vec::new();
        let mut events = self.days.range(from..=to).peekable();
        // Include endpoints and today even when there are no movements.
        for boundary in [from, as_of, to] {
            while let Some((&date, delta)) = events.next_if(|(d, _)| **d <= boundary) {
                for (value, amount) in values.iter_mut().zip(delta) {
                    *value = value.checked_add(*amount)?;
                }
                points.push(BudgetCashPointDto {
                    date: date.to_string(),
                    values: values.map(|v| v.to_string()),
                });
            }
            let date = boundary.to_string();
            if points.last().is_none_or(|p| p.date != date) {
                points.push(BudgetCashPointDto {
                    date,
                    values: values.map(|v| v.to_string()),
                });
            }
        }
        Ok(BudgetCashSeriesDto {
            currency: currency.into(),
            opening: opening.to_string(),
            points,
        })
    }
}

#[derive(Debug)]
pub(crate) struct CashFlowIndex {
    as_of: NaiveDate,
    start: Option<NaiveDate>,
    pools: BTreeMap<String, Pool>,
}

impl CashFlowIndex {
    pub(crate) fn build(ledger: &Ledger, snap: &BudgetSnapshot) -> Result<Self, String> {
        let (from, to) = range(snap.as_of_date, snap.budget_start_date, MAX_HORIZON)?;
        let mut index = Self {
            as_of: snap.as_of_date,
            start: snap.budget_start_date,
            pools: snap
                .pools
                .iter()
                .map(|(code, p)| {
                    let pool = Pool {
                        cash: p.cash_pool,
                        reserved: p.reserved_total,
                        days: BTreeMap::new(),
                    };
                    (code.clone(), pool)
                })
                .collect(),
        };
        if from <= index.as_of && !index.pools.is_empty() {
            index
                .aggregate(ledger, snap, from, to)
                .map_err(|e| e.to_string())?;
        }
        Ok(index)
    }

    fn aggregate(
        &mut self,
        ledger: &Ledger,
        snap: &BudgetSnapshot,
        from: NaiveDate,
        to: NaiveDate,
    ) -> Result<(), DecimalError> {
        if !snap.on_budget_accounts.is_empty() {
            for tx in ledger.live_transactions_in_date_range(from, to) {
                for (id, value) in net(ledger, tx)?.iter() {
                    if let Some(pool) = ledger
                        .symbols
                        .currency_code(id)
                        .and_then(|c| self.pools.get_mut(c))
                    {
                        let (series, amount) = cash_delta(value)?;
                        pool.add(tx.date, series, amount)?;
                    }
                }
            }
        }

        // Undo historical changes separately for each envelope, starting at its
        // signed closing balance. Only its positive portion contributes to reserves.
        let mut balances = HashMap::new();
        for env in &snap.envelopes {
            let code = env.envelope.currency.as_str();
            if let Some(b) = env.true_balances.iter().find(|b| b.currency == code) {
                balances.insert(env.envelope.id, (code, b.available));
            }
        }
        if balances.is_empty() {
            return Ok(());
        }
        let mut undo = |date, id, delta| -> Result<(), DecimalError> {
            if let Some((code, balance)) = balances.get_mut(&id) {
                let before = balance.checked_sub(delta)?;
                let change = (*balance)
                    .max(ExactDecimal::ZERO)
                    .checked_sub(before.max(ExactDecimal::ZERO))?;
                if !change.is_zero() {
                    if let Some(pool) = self.pools.get_mut(*code) {
                        pool.add(date, RESERVED, change)?;
                    }
                }
                *balance = before;
            }
            Ok(())
        };

        // Snapshot items and the old allocations query both order by descending
        // (date, id). Reverse each day's events: payments first, allocations last.
        let mut allocations: Vec<_> = ledger
            .budget_allocations()
            .iter()
            .filter(|a| (from..=self.as_of).contains(&a.date))
            .collect();
        allocations.sort_unstable_by_key(|a| (std::cmp::Reverse(a.date), a.id));
        let mut allocations = allocations.into_iter().peekable();
        // Automatic grants are virtual. Undo them after manual allocations,
        // mirroring the reverse of the chart's same-day order.
        let mut grants = BTreeMap::new();
        for env in &snap.envelopes {
            for grant in &env.auto_allocations {
                if (from..=self.as_of).contains(&grant.date) {
                    grants.entry(grant.date).or_insert_with(Vec::new)
                        .push((env.envelope.id, grant.amount));
                }
            }
        }
        let mut items = snap
            .items
            .chunk_by(|a, b| a.date == b.date)
            .flat_map(|day| day.iter().rev())
            .filter(|i| !snap.on_budget_accounts.is_empty() && i.date <= self.as_of)
            .peekable();
        for n in 0..=(self.as_of - from).num_days() {
            let date = self.as_of - Days::new(n as u64);
            while let Some(item) = items.next_if(|i| i.date == date) {
                if item.conflict.is_some() {
                    continue;
                }
                for (part, status) in item.parts.iter().zip(&item.statuses).rev() {
                    if let (Some(id), Some(value)) = (part.envelope_id, part.target_amount) {
                        let delta = match status.as_str() {
                            "refund" => value,
                            "direct" | "settled" | "refunded" => value.checked_neg()?,
                            _ => continue,
                        };
                        undo(date, id, delta)?;
                    }
                }
            }
            while let Some(a) = allocations.next_if(|a| a.date == date) {
                if let Some(id) = a.to_envelope {
                    undo(date, id, a.amount)?;
                }
                if let Some(id) = a.from_envelope {
                    undo(date, id, a.amount.checked_neg()?)?;
                }
            }
            if let Some(entries) = grants.remove(&date) {
                for (id, amount) in entries {
                    undo(date, id, amount)?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn series(&self, horizon: u32) -> Result<Vec<BudgetCashSeriesDto>, String> {
        let (from, to) = range(self.as_of, self.start, horizon)?;
        if from > self.as_of {
            return Ok(Vec::new());
        }
        self.pools
            .iter()
            .map(|(code, pool)| {
                pool.series(code, from, self.as_of, to)
                    .map_err(|e| e.to_string())
            })
            .collect()
    }
}

fn name<'a>(ledger: &'a Ledger, tx: &'a Transaction) -> &'a str {
    if !tx.memo.is_empty() {
        return &tx.memo;
    }
    tx.postings
        .iter()
        .filter_map(|p| ledger.symbols.payee_name(p.payee_id?))
        .find(|name| !name.is_empty())
        .or_else(|| {
            tx.postings
                .iter()
                .filter(|p| !p.auto_trading)
                .filter_map(|p| ledger.account(p.account_id))
                .find(|a| !a.on_budget || a.is_system_trading)
                .map(|a| a.name.as_str())
        })
        .unwrap_or("Transfer")
}

#[derive(Default)]
struct ActivityDay<'a> {
    transactions: Vec<&'a Transaction>,
    allocations: Vec<&'a RawBudgetAllocation>,
    grants: Vec<(&'a str, ExactDecimal)>,
}

pub(crate) fn activity(
    ledger: &Ledger,
    envelopes: &[BudgetEnvelopeEvaluationDto],
    as_of: NaiveDate,
    horizon: u32,
    currency: &str,
    offset: u32,
    limit: u32,
) -> Result<(Vec<BudgetCashMovementDto>, u32), String> {
    let (from, to) = range(as_of, ledger.budget_start_date(), horizon)?;
    let Some(id) = ledger.symbols.get_currency(currency) else {
        return Ok((vec![], 0));
    };
    if from > as_of {
        return Ok((vec![], 0));
    }
    // Group references only. Skip sorting and creating strings for off-page days.
    let mut days = BTreeMap::<NaiveDate, ActivityDay>::new();
    for tx in ledger.live_transactions_in_date_range(from, to) {
        if !net(ledger, tx).map_err(|e| e.to_string())?.get(id).is_zero() {
            days.entry(tx.date).or_default().transactions.push(tx);
        }
    }
    for a in ledger.budget_allocations() {
        if a.currency == currency
            && (from..=as_of).contains(&a.date)
            && (a.from_envelope.is_some() != a.to_envelope.is_some())
        {
            days.entry(a.date).or_default().allocations.push(a);
        }
    }
    // Posted activity is displayed in reverse order, including same-day grants.
    for env in envelopes.iter().rev().filter(|env| env.currency == currency) {
        for grant in &env.auto_allocations {
            if (from..=as_of).contains(&grant.date) {
                days.entry(grant.date).or_default().grants.push((&env.name, grant.amount));
            }
        }
    }
    let mut total = 0usize;
    let mut rows = Vec::new();
    let mut future = days.split_off(&as_of.succ_opt().unwrap());
    for (date, day) in future.iter_mut().chain(days.iter_mut().rev()) {
        let skip = (offset as usize).saturating_sub(total);
        let len = day.transactions.len() + day.allocations.len() + day.grants.len();
        total += len;
        if skip >= len || rows.len() == limit as usize {
            continue;
        }
        day.transactions
            .sort_unstable_by_key(|tx| (tx.seq.unwrap_or(0), tx.id));
        if *date <= as_of {
            day.transactions.reverse();
        }
        for tx in day
            .transactions
            .iter()
            .skip(skip)
            .take(limit as usize - rows.len())
        {
            let amount = net(ledger, tx).map_err(|e| e.to_string())?.get(id);
            let (series, amount) = cash_delta(amount).map_err(|e| e.to_string())?;
            rows.push(BudgetCashMovementDto {
                date: date.to_string(),
                transaction_id: Some(tx.id.raw()),
                name: name(ledger, tx).into(),
                amount: amount.to_string(),
                series: series as u32,
            });
        }
        day.allocations.sort_unstable_by_key(|a| a.id);
        let skip = skip.saturating_sub(day.transactions.len());
        for a in day
            .allocations
            .iter()
            .skip(skip)
            .take(limit as usize - rows.len())
        {
            let envelope = a.to_envelope.or(a.from_envelope);
            let name = a
                .memo
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    ledger
                        .budget_envelopes()
                        .iter()
                        .find(|e| Some(e.id) == envelope)
                        .map(|e| e.name.as_str())
                })
                .unwrap_or("Allocation");
            let amount = if a.to_envelope.is_some() {
                a.amount
            } else {
                a.amount.checked_neg().map_err(|e| e.to_string())?
            };
            rows.push(BudgetCashMovementDto {
                date: date.to_string(),
                transaction_id: None,
                name: name.into(),
                amount: amount.to_string(),
                series: RESERVED as u32,
            });
        }
        let skip = skip.saturating_sub(day.allocations.len());
        for &(name, amount) in day.grants.iter().skip(skip).take(limit as usize - rows.len()) {
            rows.push(BudgetCashMovementDto {
                date: date.to_string(),
                transaction_id: None,
                name: format!("Autoallocate · {name}"),
                amount: amount.to_string(),
                series: RESERVED as u32,
            });
        }
    }
    Ok((rows, total.try_into().map_err(|_| "too many cash movements")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ledger_core::{evaluate_budgets, LedgerData};
    use serde_json::json;

    fn date(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    fn sample() -> Ledger {
        let data: LedgerData = serde_json::from_value(json!({
            "accounts": [
                {"name":"Assets:Bank","rootType":"assets","openDate":"2025-01-01","onBudget":true},
                {"name":"Assets:Cash","rootType":"assets","openDate":"2025-01-01","onBudget":true},
                {"name":"Income:Salary","rootType":"income","openDate":"2025-01-01"},
                {"name":"Expenses:Food","rootType":"expenses","openDate":"2025-01-01"},
                {"name":"Expenses:Rent","rootType":"expenses","openDate":"2025-01-01"}
            ],
            "transactions": [
                {"id":1,"date":"2026-01-01","postings":[
                    {"account":"Assets:Bank","amount":"300","currency":"USD"},
                    {"account":"Income:Salary","amount":"-300","currency":"USD"}
                ]},
                {"id":2,"date":"2026-01-03","postings":[
                    {"account":"Assets:Bank","amount":"-25","currency":"USD"},
                    {"account":"Assets:Cash","amount":"25","currency":"USD"}
                ]},
                {"id":3,"date":"2026-01-04","seq":2,"postings":[
                    {"account":"Assets:Cash","amount":"-150","currency":"USD"},
                    {"account":"Expenses:Food","amount":"150","currency":"USD","payee":"Shop"}
                ]},
                {"id":4,"date":"2026-01-04","seq":1,"postings":[
                    {"account":"Assets:Bank","amount":"50","currency":"USD"},
                    {"account":"Income:Salary","amount":"-50","currency":"USD"}
                ]},
                {"id":5,"date":"2026-02-01","seq":2,"memo":"Upcoming","status":"pending","postings":[
                    {"account":"Assets:Cash","amount":"-10","currency":"USD"},
                    {"account":"Expenses:Food","amount":"10","currency":"USD","payee":"Shop"}
                ]},
                {"id":6,"date":"2026-02-01","seq":1,"postings":[
                    {"account":"Assets:Bank","amount":"0.000000000000000001","currency":"USD"},
                    {"account":"Income:Salary","amount":"-0.000000000000000001","currency":"USD"}
                ]},
                {"id":7,"date":"2026-04-01","kind":"exchange","postings":[
                    {"account":"Assets:Bank","amount":"-5","currency":"USD"},
                    {"account":"Assets:Cash","amount":"30","currency":"CNY"}
                ]}
            ],
            "budget_start_date":"2026-01-02",
            "budget_envelopes": [
                {"id":10,"name":"Food","currency":"USD","target":"100",
                    "cadence":{"kind":"total"},"categories":["Expenses:Food"]},
                {"id":11,"name":"Rent","currency":"USD","target":"80",
                    "cadence":{"kind":"total"},"categories":["Expenses:Rent"]}
            ],
            "budget_allocations": [
                {"id":20,"date":"2026-01-02","currency":"USD","amount":"100","toEnvelope":10},
                {"id":21,"date":"2026-01-02","currency":"USD","amount":"80","toEnvelope":11},
                {"id":22,"date":"2026-01-04","currency":"USD","amount":"10","fromEnvelope":11,"memo":"Back"},
                {"id":23,"date":"2026-01-05","currency":"USD","amount":"20","fromEnvelope":11,"toEnvelope":10},
                {"id":24,"date":"2026-02-01","currency":"USD","amount":"50","toEnvelope":10}
            ],
            "budget_resolutions":[]
        })).unwrap();
        Ledger::build(data).unwrap()
    }

    #[test]
    fn daily_series_nets_transfers_and_reverses_each_signed_envelope() {
        let ledger = sample();
        let as_of = date("2026-01-31");
        let snap = evaluate_budgets(&ledger, as_of).unwrap();
        let index = CashFlowIndex::build(&ledger, &snap).unwrap();
        let short = index.series(30).unwrap();
        let usd = short.iter().find(|s| s.currency == "USD").unwrap();
        assert_eq!(usd.opening, "300");
        let expected = [
            ("2026-01-02", ["300", "180", "0"]),
            // A $150 expense releases only the $100 reserved in Food.
            ("2026-01-04", ["350", "70", "150"]),
            // Rent -> Food pays down a deficit, reducing the total reserve.
            ("2026-01-05", ["350", "50", "150"]),
            ("2026-01-31", ["350", "50", "150"]),
            ("2026-02-01", ["350.000000000000000001", "50", "160"]),
            ("2026-03-02", ["350.000000000000000001", "50", "160"]),
        ];
        assert_eq!(usd.points.len(), expected.len());
        for (point, (date, values)) in usd.points.iter().zip(expected) {
            assert_eq!(point.date, date);
            assert_eq!(point.values, values);
        }
        for horizon in [90, 180] {
            let longer = index.series(horizon).unwrap();
            let usd = longer.iter().find(|s| s.currency == "USD").unwrap();
            assert_eq!(usd.points.last().unwrap().values[OUTFLOW], "165");
        }
        assert!(index.series(365).is_err());
    }

    #[test]
    fn automatic_grants_use_opening_cash_and_paginate_after_manual_allocations() {
        let mut data = sample().to_raw_data();
        let opening = date("2026-01-03");
        data.budget_envelopes[0].cadence = ledger_core::BudgetCadence::Months {
            count: 1,
            anchor: opening,
        };
        data.budget_envelopes[0].auto_allocate_rules = vec![ledger_core::AutoAllocateRule {
            from: opening,
            target: Some("30".parse().unwrap()),
        }];
        data.budget_allocations[0].date = opening;
        let ledger = Ledger::build(data).unwrap();
        let snap = evaluate_budgets(&ledger, opening).unwrap();
        let series = CashFlowIndex::build(&ledger, &snap).unwrap().series(30).unwrap();
        let usd = series.iter().find(|s| s.currency == "USD").unwrap();
        assert_eq!(usd.points[0].values[RESERVED], "80");
        assert_eq!(usd.points[1].values[RESERVED], "210");
        let overview = crate::mapper::map_budget_snapshot(&ledger, 1, "USD", snap).unwrap();
        let page = |offset, limit| {
            activity(&ledger, &overview.envelopes, opening, 30, "USD", offset, limit).unwrap()
        };
        let (all, total) = page(0, 100);
        assert_eq!(all.len(), total as usize);
        let index = all.iter().position(|r| r.name == "Autoallocate · Food").unwrap();
        assert_eq!(all[index - 1].name, "Food");
        assert_eq!(all[index].amount, "30");
        assert_eq!(page(index as u32, 1).0, all[index..=index]);
    }

    #[test]
    fn activity_pages_follow_future_then_posted_order_and_exclude_internal_moves() {
        let ledger = sample();
        let as_of = date("2026-01-31");
        let (all, total) = activity(&ledger, &[], as_of, 30, "USD", 0, 100).unwrap();
        assert_eq!(total, 7);
        assert_eq!(
            all.iter().map(|r| r.transaction_id).collect::<Vec<_>>(),
            [Some(6), Some(5), Some(3), Some(4), None, None, None]
        );
        assert_eq!(
            all.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(),
            ["Income:Salary", "Upcoming", "Shop", "Income:Salary", "Back", "Food", "Rent"]
        );
        assert_eq!(all[4].amount, "-10");
        for offset in 0..=total {
            let (rows, count) = activity(&ledger, &[], as_of, 30, "USD", offset, 2).unwrap();
            assert_eq!(count, total);
            assert_eq!(rows, all[offset as usize..(offset + 2).min(total) as usize]);
        }
        let (cny, total) = activity(&ledger, &[], as_of, 90, "CNY", 0, 2).unwrap();
        assert_eq!(total, 1);
        assert_eq!(cny[0].amount, "30");
        assert_eq!(cny[0].name, "Transfer");
        assert_eq!(cny[0].series, 0);
    }

    #[test]
    fn reserves_use_snapshot_status_and_target_amount_even_for_foreign_payments() {
        use ledger_core::budget::ResolutionPart;
        use ledger_core::EntityId;

        let ledger = sample();
        let mut snap = evaluate_budgets(&ledger, date("2026-01-31")).unwrap();
        // Fully refunded expenses leave the snapshot closing balance unchanged.
        // Supply the resolved parts directly to isolate the chart's interpretation.
        let template = snap.items[0].clone();
        for (day, status, amount, conflict) in [
            (6, "settled", "5", false),
            (7, "refunded", "10", false),
            (8, "refund", "15", false),
            (9, "needsReview", "200", false),
            (10, "direct", "300", true),
        ] {
            let mut item = template.clone();
            item.date = NaiveDate::from_ymd_opt(2026, 1, day).unwrap();
            item.conflict = conflict.then(|| "conflict".to_string());
            item.statuses = vec![status.into()];
            item.parts = vec![ResolutionPart {
                envelope_id: Some(EntityId::new(11).unwrap()),
                paid_currency: Some("CNY".into()),
                paid_amount: Some(ExactDecimal::parse("100").unwrap()),
                target_amount: Some(ExactDecimal::parse(amount).unwrap()),
                ..Default::default()
            }];
            snap.items.insert(0, item);
        }
        let index = CashFlowIndex::build(&ledger, &snap).unwrap();
        let series = index.series(30).unwrap();
        let usd = series.iter().find(|s| s.currency == "USD").unwrap();
        let reserves: Vec<_> = usd
            .points
            .iter()
            .filter(|p| ("2026-01-06"..="2026-01-10").contains(&p.date.as_str()))
            .map(|p| p.values[RESERVED].as_str())
            .collect();
        assert_eq!(reserves, ["45", "35", "50"]);
    }

    #[test]
    fn invalid_ranges_are_rejected_before_index_lookup() {
        assert!(range(NaiveDate::MAX, None, 30).is_err());
        assert!(range(date("2026-01-10"), None, 181).is_err());
    }

    #[test]
    fn pre_start_snapshot_has_no_activity_or_series() {
        let ledger = sample();
        let as_of = date("2026-01-01");
        let snap = evaluate_budgets(&ledger, as_of).unwrap();
        let index = CashFlowIndex::build(&ledger, &snap).unwrap();
        assert!(index.series(30).unwrap().is_empty());
        assert_eq!(activity(&ledger, &[], as_of, 30, "USD", 0, 2).unwrap().1, 0);
    }
}

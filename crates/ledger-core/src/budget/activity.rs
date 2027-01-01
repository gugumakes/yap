//! Resolve sources once, before the cadence replay. No prices or inferred rates.
use super::*;
use crate::model::Transaction;
use ExactDecimal as Money;

// Each project indexes explicit account paths and one fallback bucket.
// A posting only visits complete prefixes of its own account.
type Scope<'a> = HashMap<&'a str, Vec<usize>>;

fn candidates(
    envs: &[RawBudgetEnvelope],
    scope: &Scope<'_>,
    account: &str,
    date: NaiveDate,
    currency: &str,
) -> Vec<EntityId> {
    let mut by_currency = BTreeMap::<&str, Vec<usize>>::new();
    let mut path = account;
    loop {
        if let Some(indices) = scope.get(path) {
            for &i in indices {
                by_currency.entry(&envs[i].currency).or_default().push(i);
            }
        }
        if path.is_empty() {
            break;
        }
        path = path.rsplit_once(':').map_or("", |(parent, _)| parent);
    }
    let mut matches = Vec::new();
    for indices in by_currency.values() {
        if let Some(i) = match_envelope_index(envs, indices, account, date) {
            let e = &envs[i];
            let len = e
                .categories
                .iter()
                .filter(|c| account_matches_prefix(account, c))
                .map(String::len)
                .max()
                .unwrap_or(0);
            matches.push(((e.archived, Reverse(len), e.currency != currency), e.id));
        }
    }
    matches.sort();
    matches
        .iter()
        .take_while(|m| m.0 == matches[0].0)
        .map(|m| m.1)
        .collect()
}

fn legs(
    ledger: &BudgetView<'_>,
    tx: &Transaction,
    envs: &[RawBudgetEnvelope],
    scope: &Scope<'_>,
) -> Result<(Vec<BudgetLeg>, Vec<BudgetLeg>, bool), DecimalError> {
    // Most transactions have one payment and one expense. These are large
    // structs, so avoid keeping four slots per leg in full-history queries.
    let mut payments = Vec::with_capacity(1);
    let mut expenses = Vec::with_capacity(1);
    let mut equity = HashMap::new();
    let mut income = HashSet::new();
    let mut traded = HashSet::new();
    for p in tx.postings.iter().filter(|p| p.auto_trading) {
        traded.insert(ledger.symbols.currency_code(p.currency_id).unwrap());
    }
    for (index, p) in tx.postings.iter().filter(|p| !p.auto_trading).enumerate() {
        let amount = p.amount.sum();
        if amount.is_zero() {
            continue;
        }
        let acc = ledger.account(p.account_id).unwrap();
        let currency = ledger.symbols.currency_code(p.currency_id).unwrap();
        match acc.root_type {
            AccountType::Equity => {
                let n = equity.entry(currency).or_insert(Money::ZERO);
                *n = n.checked_add(amount)?;
                continue;
            }
            AccountType::Income => {
                income.insert(currency);
                continue;
            }
            _ => {}
        }
        let leg = BudgetLeg {
            index,
            account: acc.name.clone(),
            currency: currency.into(),
            amount,
            candidates: if acc.on_budget {
                vec![]
            } else {
                candidates(envs, scope, &acc.name, tx.date, currency)
            },
            links: p
                .link_ids
                .iter()
                .filter_map(|&i| ledger.symbols.link_name(i).map(str::to_owned))
                .collect(),
        };
        if acc.on_budget {
            payments.push(leg)
        } else {
            expenses.push(leg)
        }
    }
    // Off-budget assets funded by equity and currency legs entirely outside
    // the pool are not expenses. Same-currency payroll withholding is direct.
    expenses.retain(|e| {
        let same = payments.iter().any(|p| p.currency == e.currency);
        if e.account.starts_with("Expenses:") && same && income.contains(e.currency.as_str()) {
            return true;
        }
        if !e.account.starts_with("Expenses:")
            && equity.get(e.currency.as_str()).is_some_and(|v| {
                v.is_negative() != e.amount.is_negative()
                    && !v.is_zero()
                    && v.checked_abs()
                        .is_ok_and(|a| e.amount.checked_abs().is_ok_and(|b| a >= b))
            })
        {
            return false;
        }
        payments.iter().any(|p| {
            p.amount.is_negative() != e.amount.is_negative()
                && (p.currency == e.currency
                    || traded.contains(p.currency.as_str()) && traded.contains(e.currency.as_str()))
        })
    });
    if !expenses.is_empty() && expenses.iter().all(|e| e.amount.is_positive()) {
        let has_transfer = payments.iter().any(|p| p.amount.is_positive());
        payments.retain(|p| p.amount.is_negative());
        if has_transfer
            && tx.kind == crate::model::TransactionKind::Exchange
            && !payments.is_empty()
            && expenses
                .iter()
                .any(|e| !payments.iter().any(|p| p.currency == e.currency))
        {
            // A purchase in a third currency beside an actual FX transfer
            // cannot consume the entire exchange principal.
            return Ok((payments, expenses, true));
        }
    }
    Ok((payments, expenses, false))
}

fn automatic(
    ambiguous: bool,
    payments: &[BudgetLeg],
    expenses: &[BudgetLeg],
    by_id: &HashMap<EntityId, usize>,
    envs: &[RawBudgetEnvelope],
) -> Result<Vec<ResolutionPart>, DecimalError> {
    let mut parts = Vec::with_capacity(expenses.len());
    let one_currency = payments.iter().all(|p| p.currency == payments[0].currency);
    let simple = one_currency
        && expenses
            .iter()
            .all(|e| payments.is_empty() || e.currency == payments[0].currency);
    let mut left: Vec<_> = payments
        .iter()
        .map(|p| p.amount.checked_abs())
        .collect::<Result<_, _>>()?;
    for e in expenses {
        let envelope_id = (e.candidates.len() == 1).then(|| e.candidates[0]);
        let target_currency = envelope_id.map(|id| envs[by_id[&id]].currency.clone());
        let mut part = ResolutionPart {
            envelope_id,
            target_currency,
            expense_index: Some(e.index),
            expense_currency: Some(e.currency.clone()),
            expense_amount: Some(e.amount.checked_abs()?),
            ..Default::default()
        };
        if e.candidates.is_empty() {
            part.kind = PartKind::Unbudgeted
        }
        if part.target_currency.as_ref() == Some(&e.currency) {
            part.target_amount = part.expense_amount;
            part.value_source = ValueSource::Expense;
        }
        if e.amount.is_negative() {
            part.kind = PartKind::Refund;
            if payments.len() == 1 && expenses.len() == 1 {
                part.payment_index = Some(payments[0].index);
                part.paid_currency = Some(payments[0].currency.clone());
                part.paid_amount = Some(payments[0].amount.checked_abs()?);
            }
            parts.push(part);
            continue;
        }
        if simple && payments.is_empty() {
            // Payroll withholding is paid directly out of income.
            part.paid_currency = Some(e.currency.clone());
            part.paid_amount = part.expense_amount;
            parts.push(part);
            continue;
        }
        if ambiguous
            || !simple && (expenses.len() != 1 || payments.len() != 1)
            || e.candidates.len() > 1
        {
            parts.push(part);
            continue;
        }
        let mut rest = e.amount;
        for (p, balance) in payments.iter().zip(&mut left) {
            if balance.is_zero() || rest.is_zero() {
                continue;
            }
            let paid = if simple { rest.min(*balance) } else { *balance };
            let expense = if simple { paid } else { rest };
            let mut slice = part.clone();
            slice.payment_index = Some(p.index);
            slice.paid_currency = Some(p.currency.clone());
            slice.paid_amount = Some(paid);
            slice.expense_amount = Some(expense);
            if slice.target_currency == slice.paid_currency {
                slice.target_amount = Some(paid);
                slice.value_source = ValueSource::Payment;
            } else if slice.value_source == ValueSource::Expense {
                slice.target_amount = Some(expense)
            }
            parts.push(slice);
            rest = rest.checked_sub(expense)?;
            *balance = balance.checked_sub(paid)?;
        }
        if rest.is_positive() {
            part.expense_amount = Some(rest);
            if part.target_amount.is_some() {
                part.target_amount = Some(rest)
            }
            parts.push(part)
        }
    }
    // A residual on a same-currency transfer is explicitly preserved when
    // the user confirms the expense. Never assign principal as a fee.
    if simple
        && expenses.iter().all(|e| e.amount.is_positive())
        && parts.iter().all(|p| p.payment_index.is_some())
    {
        for (p, amount) in payments.iter().zip(left) {
            if amount.is_positive() {
                parts.push(ResolutionPart {
                    kind: PartKind::Excluded,
                    payment_index: Some(p.index),
                    paid_amount: Some(amount),
                    paid_currency: Some(p.currency.clone()),
                    ..Default::default()
                })
            }
        }
    }
    for part in &mut parts {
        part.settled = part.kind == PartKind::Expense
            && part.target_amount.is_some()
            && part.paid_currency.is_some()
            && part.paid_currency != part.target_currency;
    }
    Ok(parts)
}

fn check_parts(
    item: &ResolutionItem,
    envs: &[RawBudgetEnvelope],
    by_id: &HashMap<EntityId, usize>,
) -> Result<(), String> {
    for (payment, legs) in [(true, &item.payments), (false, &item.expenses)] {
        let mut used = HashMap::new();
        for part in &item.parts {
            let (idx, currency, amount) = if payment {
                (part.payment_index, &part.paid_currency, part.paid_amount)
            } else {
                (
                    part.expense_index,
                    &part.expense_currency,
                    part.expense_amount,
                )
            };
            let Some(idx) = idx else { continue };
            let leg = legs
                .iter()
                .find(|l| l.index == idx && Some(&l.currency) == currency.as_ref())
                .ok_or("INVALID_SPLIT posting or currency mismatch")?;
            if part.kind != PartKind::Excluded
                && leg.amount.is_negative()
                    != (payment ^ matches!(part.kind, PartKind::Refund | PartKind::Inflow))
            {
                return Err("INVALID_SPLIT wrong direction".into());
            }
            let sum = used.entry(idx).or_insert(Money::ZERO);
            *sum = sum
                .checked_add(amount.unwrap())
                .map_err(|e| e.to_string())?;
            if !payment && part.kind == PartKind::Expense {
                let id = part.envelope_id.unwrap();
                if !leg.candidates.contains(&id)
                    || by_id
                        .get(&id)
                        .is_none_or(|&i| Some(&envs[i].currency) != part.target_currency.as_ref())
                {
                    return Err("SOURCE_CHANGED envelope no longer eligible".into());
                }
                let source = if part.paid_currency == part.target_currency {
                    ValueSource::Payment
                } else if part.expense_currency == part.target_currency {
                    ValueSource::Expense
                } else if part.target_amount.is_some() {
                    ValueSource::Manual
                } else {
                    ValueSource::Pending
                };
                if source != part.value_source
                    || part.paid_currency == part.target_currency
                        && part.target_amount != part.paid_amount
                    || part.expense_currency == part.target_currency
                        && part.target_amount != part.expense_amount
                    || part.expense_currency == part.paid_currency
                        && part.expense_amount != part.paid_amount
                {
                    return Err("INVALID_SPLIT transaction consideration is locked".into());
                }
            }
        }
        for leg in legs {
            if used.get(&leg.index).copied()
                != Some(leg.amount.checked_abs().map_err(|e| e.to_string())?)
            {
                return Err(format!(
                    "INVALID_SPLIT posting {} does not balance",
                    leg.index
                ));
            }
        }
    }
    Ok(())
}

type Key = (EntityId, EntityId);
#[derive(Clone)]
struct Original {
    part: ResolutionPart,
    date: NaiveDate,
    paid: Money,
    expense: Money,
    value: Money,
}

fn refund(
    p: &ResolutionPart,
    date: NaiveDate,
    originals: &HashMap<Key, Original>,
    updates: &mut HashMap<Key, Original>,
) -> Result<(), String> {
    let key = (
        p.original_transaction_id.unwrap(),
        p.original_part_id.unwrap(),
    );
    let original = originals
        .get(&key)
        .ok_or("SOURCE_CHANGED original payment missing")?;
    let o = updates.entry(key).or_insert_with(|| original.clone());
    let src = &o.part;
    if date < o.date
        || p.envelope_id != src.envelope_id
        || p.target_currency != src.target_currency
        || p.expense_currency != src.expense_currency
        || p.target_amount.is_some() != src.target_amount.is_some()
    {
        return Err("SOURCE_CHANGED refund does not match original".into());
    }
    let subtract = |a: Money, b: Money| a.checked_sub(b).map_err(|e| e.to_string());
    o.paid = subtract(o.paid, p.reversed_paid_amount.unwrap())?;
    o.expense = subtract(o.expense, p.expense_amount.unwrap())?;
    o.value = subtract(o.value, p.target_amount.unwrap_or_default())?;
    if o.paid.is_negative()
        || o.expense.is_negative()
        || o.value.is_negative()
        || o.paid.is_zero() != o.expense.is_zero()
        || src.target_amount.is_some() && o.paid.is_zero() != o.value.is_zero()
        || src.target_currency == src.paid_currency && o.value != o.paid
        || src.target_currency == src.expense_currency && o.value != o.expense
        || src.expense_currency == src.paid_currency && o.paid != o.expense
    {
        return Err("REFUND_EXCEEDS_REMAINDER invalid refund remainder".into());
    }
    Ok(())
}

fn record(
    ev: &mut EnvelopeDatedEvents,
    p: &ResolutionPart,
    date: NaiveDate,
    tx: EntityId,
    reverse: Option<&ResolutionPart>,
) -> Result<(), DecimalError> {
    let source = reverse.unwrap_or(p);
    let paid_currency = source.paid_currency.as_ref().unwrap();
    let signed = |v: Money| {
        if reverse.is_some() {
            v.checked_neg()
        } else {
            Ok(v)
        }
    };
    let amount = signed(p.target_amount.unwrap_or_default())?;
    ev.activities.push(Activity {
        date,
        amount,
        tx_id: tx,
        reduces_reserve: Some(paid_currency) == source.target_currency.as_ref() || source.settled,
    });
    if Some(paid_currency) == source.target_currency.as_ref() {
        ev.direct = ev.direct.checked_add(amount)?;
    } else {
        let entry = ev.foreign.entry(paid_currency.clone()).or_default();
        let paid = signed(p.reversed_paid_amount.or(p.paid_amount).unwrap())?;
        entry.spent = entry.spent.checked_add(paid)?;
        if source.settled {
            entry.assigned = entry.assigned.checked_add(paid)?;
            ev.settled = ev.settled.checked_add(amount)?;
        }
    }
    Ok(())
}

pub(super) fn collect(
    ledger: &BudgetView<'_>,
    as_of: NaiveDate,
    envs: &[RawBudgetEnvelope],
    records: &[RawBudgetResolution],
    by_id: &HashMap<EntityId, usize>,
    events: &mut [EnvelopeDatedEvents],
    periods: Option<&[(Option<NaiveDate>, Option<NaiveDate>)]>,
    currencies: &mut BTreeSet<String>,
    unbudgeted: &mut BTreeMap<(String, Option<String>, String), (Money, BTreeSet<EntityId>)>,
) -> Result<Vec<ResolutionItem>, DecimalError> {
    let mut scopes = HashMap::<_, Scope>::new();
    let empty = Scope::default();
    for (i, e) in envs.iter().enumerate() {
        let scope = scopes.entry(e.project.as_deref()).or_default();
        for path in &e.categories {
            scope.entry(path.as_str()).or_default().push(i);
        }
        if e.match_all_outflows {
            scope.entry("").or_default().push(i);
        }
    }
    let mut histories = HashMap::<_, Vec<_>>::new();
    for r in records.iter().filter(|r| r.date <= as_of) {
        histories
            .entry(r.transaction_id)
            .or_default()
            .push(r.clone())
    }
    let resolve = |tx: &Transaction, history: Vec<RawBudgetResolution>| {
        let project = tx.project_id.and_then(|id| ledger.symbols.project_name(id));
        let (payments, expenses, ambiguous) =
            legs(ledger, tx, envs, scopes.get(&project).unwrap_or(&empty))?;
        let parts = if expenses.is_empty() && history.is_empty() {
            Vec::new()
        } else {
            automatic(ambiguous, &payments, &expenses, by_id, envs)?
        };
        Ok::<_, DecimalError>(ResolutionItem {
            transaction_id: tx.id,
            date: tx.date,
            // Automatic entries need a hash only when returned to the caller.
            source_hash: String::new(),
            payments,
            expenses,
            parts,
            history,
            statuses: vec![],
            conflict: None,
            refunded: BTreeMap::new(),
        })
    };

    // Only persisted parts have IDs and can be referenced by refunds. Resolve
    // these first, including same-day originals with later transaction IDs.
    let mut saved = Vec::with_capacity(histories.len());
    let mut originals = HashMap::new();
    let mut items = Vec::new();
    let mut missing = HashSet::new();
    for (transaction_id, mut history) in histories {
        history.sort_by_key(|r| (r.date, r.id));
        let Some(tx) = ledger.transaction_by_id(transaction_id).filter(|tx| {
            tx.date <= as_of && ledger.start_date.is_none_or(|start| start <= tx.date)
        }) else {
            missing.insert(transaction_id);
            items.push(ResolutionItem {
                transaction_id,
                date: history[0].date,
                source_hash: String::new(),
                payments: vec![],
                expenses: vec![],
                parts: vec![],
                history,
                statuses: vec!["needsReview".into()],
                conflict: Some("SOURCE_CHANGED source missing or outside budget".into()),
                refunded: BTreeMap::new(),
            });
            continue;
        };
        let mut item = resolve(tx, history)?;
        item.source_hash = resolution::source_hash_in_view(ledger, tx);
        if let Some(r) = item.history.last() {
            if r.source_hash != item.source_hash || r.date < tx.date {
                item.conflict = Some("SOURCE_CHANGED transaction changed".into())
            } else {
                let automatic = std::mem::replace(&mut item.parts, r.parts.clone());
                if let Err(err) = check_parts(&item, envs, by_id) {
                    item.conflict = Some(err);
                    item.parts = automatic
                }
            }
        }
        if item.conflict.is_none() {
            for p in &item.parts {
                if let (PartKind::Expense, Some(id)) = (p.kind, p.id) {
                    originals.insert(
                        (tx.id, id),
                        Original {
                            part: p.clone(),
                            date: tx.date,
                            paid: p.paid_amount.unwrap(),
                            expense: p.expense_amount.unwrap(),
                            value: p.target_amount.unwrap_or_default(),
                        },
                    );
                }
            }
        }
        saved.push(item);
    }
    // Validate each refund transaction atomically against earlier refunds.
    saved.sort_unstable_by_key(|i| (i.date, i.transaction_id));
    for item in &mut saved {
        if item.conflict.is_some() {
            continue;
        }
        let mut updates = HashMap::new();
        for p in item.parts.iter().filter(|p| p.kind == PartKind::Refund) {
            if let Err(err) = refund(p, item.date, &originals, &mut updates) {
                item.conflict = Some(err);
                break;
            }
        }
        if item.conflict.is_none() {
            originals.extend(updates)
        }
    }
    for item in &items {
        mark_conflict(item, events, by_id);
    }

    // The overlay already yields canonical (date, id) order. Apply every
    // transaction before deciding whether to retain its settlement details.
    let mut saved = saved.into_iter().peekable();
    for source in ledger.activity_transactions() {
        let tx = source.id;
        let date = source.date;
        if date > as_of && (periods.is_none() || missing.contains(&tx)) {
            continue;
        }
        let mut item = match saved.next_if(|i| i.transaction_id == tx) {
            Some(item) => item,
            None => resolve(source, Vec::new())?,
        };
        if date > as_of {
            for p in item.parts {
                if let (Some(id), Some(value)) = (p.envelope_id, p.target_amount) {
                    let i = by_id[&id];
                    let (start, end) = periods.unwrap()[i];
                    if start.is_none_or(|s| s <= date) && end.is_none_or(|e| e >= date) {
                        events[i].scheduled_in_period =
                            events[i].scheduled_in_period.checked_add(value)?;
                    }
                }
            }
            continue;
        }
        currencies.extend(item.payments.iter().map(|p| p.currency.clone()));
        if item.expenses.is_empty() && item.history.is_empty() {
            continue;
        }
        if item.conflict.is_some() {
            item.statuses.push("needsReview".into());
            mark_conflict(&item, events, by_id);
            items.push(item);
            continue;
        }
        item.statuses.reserve_exact(item.parts.len());
        let mut marked = HashSet::new();
        for p in &item.parts {
            let expense = item
                .expenses
                .iter()
                .find(|e| Some(e.index) == p.expense_index);
            if matches!(p.kind, PartKind::Excluded | PartKind::Inflow) {
                item.statuses.push("direct".into());
                continue;
            }
            if p.kind == PartKind::Unbudgeted {
                if let Some(e) = expense {
                    let project = ledger
                        .transaction_by_id(tx)
                        .and_then(|t| t.project_id)
                        .and_then(|id| ledger.symbols.project_name(id))
                        .map(str::to_owned);
                    currencies.insert(e.currency.clone());
                    let entry = unbudgeted
                        .entry((e.currency.clone(), project, e.account.clone()))
                        .or_default();
                    entry.0 = entry.0.checked_add(p.expense_amount.unwrap())?;
                    entry.1.insert(tx);
                }
                item.statuses.push("unbudgeted".into());
                continue;
            }
            if p.paid_currency.is_none()
                || p.envelope_id.is_none()
                || p.kind == PartKind::Refund && p.original_part_id.is_none()
            {
                item.statuses.push("needsSplit".into());
                for id in expense.into_iter().flat_map(|e| &e.candidates) {
                    let ev = &mut events[by_id[id]];
                    if p.target_amount.is_none() || p.kind == PartKind::Refund {
                        ev.unknown = true
                    }
                    if marked.insert(id) {
                        ev.pending(
                            "needsSplit",
                            p.target_amount.is_none() || p.kind == PartKind::Refund,
                        )
                    }
                    if p.kind != PartKind::Refund {
                        if let Some(v) = p.target_amount {
                            ev.activities.push(Activity {
                                date,
                                amount: v,
                                tx_id: tx,
                                reduces_reserve: false,
                            })
                        }
                    }
                }
                continue;
            }
            let ev = &mut events[by_id[&p.envelope_id.unwrap()]];
            if p.kind == PartKind::Refund {
                let src = &originals[&(
                    p.original_transaction_id.unwrap(),
                    p.original_part_id.unwrap(),
                )]
                    .part;
                record(ev, p, date, tx, Some(src))?;
                item.statuses.push("refund".into());
                continue;
            }
            record(ev, p, date, tx, None)?;
            let mut refunded = false;
            if let Some(id) = p.id {
                let left = originals[&(tx, id)].paid;
                item.refunded
                    .insert(id, p.paid_amount.unwrap().checked_sub(left)?);
                refunded = left.is_zero();
            }
            let status = if refunded {
                "refunded"
            } else if p.target_amount.is_none() {
                "needsValue"
            } else if p.paid_currency == p.target_currency {
                "direct"
            } else {
                "settled"
            };
            if status == "needsValue" {
                ev.pending(status, true)
            }
            item.statuses.push(status.into());
        }
        if date >= ledger.details_from
            || item
                .statuses
                .iter()
                .any(|s| matches!(s.as_str(), "needsSplit" | "needsValue"))
        {
            if item.history.is_empty() {
                item.source_hash = resolution::source_hash_in_view(ledger, source);
            }
            items.push(item);
        }
    }
    debug_assert!(saved.next().is_none());
    if !missing.is_empty() {
        items.sort_unstable_by_key(|i| (i.date, i.transaction_id));
    }
    items.reverse();
    Ok(items)
}

fn mark_conflict(
    item: &ResolutionItem,
    events: &mut [EnvelopeDatedEvents],
    by_id: &HashMap<EntityId, usize>,
) {
    let affected: BTreeSet<_> = item
        .history
        .last()
        .into_iter()
        .flat_map(|r| &r.parts)
        .filter_map(|p| p.envelope_id)
        .chain(
            item.expenses
                .iter()
                .flat_map(|e| e.candidates.iter().copied()),
        )
        .collect();
    for id in affected {
        if let Some(&i) = by_id.get(&id) {
            events[i].pending("needsReview", true)
        }
    }
}

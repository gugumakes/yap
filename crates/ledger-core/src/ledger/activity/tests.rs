use super::*;

fn date(month: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(2024, month, day).unwrap()
}

fn transaction(id: u64, date: NaiveDate, amount: &str, currency: &str) -> RawTransaction {
    let posting = |name: &str, amount| RawPosting {
        account: name.into(),
        amount: PostingAmount::from(amount),
        currency: currency.into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    };
    let debit = ExactDecimal::parse(amount).unwrap();
    RawTransaction {
        id: EntityId::new(id).unwrap(),
        date,
        kind: TransactionKind::Standard,
        status: TransactionStatus::Pending,
        seq: None,
        project: None,
        tags: vec![],
        memo: String::new(),
        postings: vec![
            posting("Assets:Cash", debit),
            posting("Income:Work", debit.checked_neg().unwrap()),
        ],
    }
}

fn ledger(rows: &[(u32, u32, &str, &str)]) -> Ledger {
    let accounts = ["Assets:Cash", "Income:Work"]
        .into_iter()
        .map(|name| RawAccount {
            name: name.into(),
            root_type: AccountType::from_account_name(name).unwrap(),
            open_date: date(1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        })
        .collect();
    let transactions = rows
        .iter()
        .enumerate()
        .map(|(i, &(m, d, amount, currency))| {
            transaction(i as u64 + 1, date(m, d), amount, currency)
        })
        .collect();
    Ledger::build(LedgerData {
        accounts,
        transactions,
        ..Default::default()
    })
    .unwrap()
}

// ExactDecimal equality ignores trailing zeroes; check the actual wire values.
fn wire(balances: &AccountBalances) -> Vec<(AccountId, CurrencyId, String)> {
    balances
        .iter()
        .flat_map(|(&id, b)| b.iter().map(move |(c, a)| (id, c, a.to_string())))
        .collect()
}

fn check_ranges(ledger: &Ledger) {
    let mut days = vec![NaiveDate::MIN, NaiveDate::MAX];
    for tx in ledger.live_transactions() {
        days.extend([
            tx.date.pred_opt().unwrap(),
            tx.date,
            tx.date.succ_opt().unwrap(),
        ]);
    }
    for &from in &days {
        for &to in &days {
            if from <= to {
                let expected = ledger.scan_activity(from, to).unwrap();
                let actual = ledger.period_activity(from, to).unwrap();
                assert_eq!(wire(&actual), wire(&expected), "{from}..={to}");
            }
        }
    }
}

#[test]
fn reuses_cheapest_boundaries_and_scans_short_periods() {
    let ledger = ledger(&[
        (1, 1, "1", "USD"),
        (1, 2, "2", "USD"),
        (1, 3, "3", "USD"),
        (1, 15, "4", "USD"),
        (1, 31, "5", "USD"),
        (2, 29, "-15", "USD"),
        (3, 5, "6", "USD"),
        (3, 6, "7", "USD"),
        (3, 7, "8", "USD"),
    ]);
    let mut query = ledger.activity_query();
    let (from, to) = (date(1, 15), date(3, 5));
    assert_eq!(query.boundary_cost(date(1, 14), true), (2, true));
    assert_eq!(query.boundary_cost(to, true), (1, false));
    assert_eq!(
        query.period_activity(from, to),
        ledger.scan_activity(from, to)
    );
    let stock = query.cached_balances_at(to).unwrap();
    assert_eq!(stock, ledger.all_balances_at(to).unwrap());
    for (a, b) in [
        (from, date(1, 31)),
        (date(2, 1), date(2, 29)),
        (date(3, 1), to),
    ] {
        assert_eq!(query.period_activity(a, b), ledger.scan_activity(a, b));
    }
    assert!(Arc::ptr_eq(&stock, &query.cached_balances_at(to).unwrap()));
    let mut short = ledger.activity_query();
    assert_eq!(
        short.period_activity(from, from),
        ledger.scan_activity(from, from)
    );
    assert!(short.boundaries.is_empty());
    assert!(short.period_activity(to, from).unwrap().is_empty());
    check_ranges(&ledger);
}

#[test]
fn mixed_decimal_scales_zero_crossings_gaps_and_undo_match_forward_wire_values() {
    let mut ledger = ledger(&[
        (1, 31, "1", "USD"),
        (1, 31, "-1.00", "EUR"),
        (2, 1, "-1.00", "USD"),
        (2, 2, "2", "USD"),
        (2, 29, "1", "EUR"),
        (4, 1, "-1.00", "USD"),
        (4, 2, "1", "USD"),
        (4, 3, "1", "USD"),
        (4, 15, "1.200", "EUR"),
        (4, 15, "-0.20", "EUR"),
        (4, 30, "0.50", "USD"),
    ]);
    check_ranges(&ledger);
    let edit = transaction(11, date(2, 1), "-1.2000", "EUR");
    let change = ledger
        .apply_delta(LedgerDelta::UpdateTransaction(edit))
        .unwrap();
    check_ranges(&ledger);
    ledger
        .toggle_tx_change(change.added_tx_idx, change.removed_tx_idx)
        .unwrap();
    check_ranges(&ledger);
}

#[test]
fn checkpoint_does_not_mask_intermediate_period_overflow() {
    let max = i128::MAX.to_string();
    let mut ledger = ledger(&[
        (1, 31, "-1", "USD"),
        (2, 1, &max, "USD"),
        (2, 2, "1", "USD"),
        (2, 3, "-1", "USD"),
    ]);
    let period = |ledger: &Ledger| ledger.period_activity(date(2, 1), date(2, 29));
    assert_eq!(period(&ledger), Err(DecimalError::ArithmeticOverflow));
    let change = ledger
        .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(2).unwrap()))
        .unwrap();
    assert_eq!(ledger.indexes.activity.large_postings, 0);
    assert!(period(&ledger).unwrap().is_empty());
    ledger
        .toggle_tx_change(change.added_tx_idx, change.removed_tx_idx)
        .unwrap();
    assert_eq!(period(&ledger), Err(DecimalError::ArithmeticOverflow));
}

#[test]
fn scale_only_edit_and_undo_do_not_inherit_checkpoint_trailing_zeroes() {
    let mut ledger = ledger(&[(1, 1, "2.00", "USD")]);
    let edit = transaction(1, date(1, 1), "2", "USD");
    let change = ledger
        .apply_delta(LedgerDelta::UpdateTransaction(edit))
        .unwrap();
    check_ranges(&ledger);
    ledger
        .toggle_tx_change(change.added_tx_idx, change.removed_tx_idx)
        .unwrap();
    check_ranges(&ledger);
}

#[test]
fn mixed_scale_opening_is_never_exposed_as_canonical_stock() {
    let ledger = ledger(&[
        (1, 1, "1", "USD"),
        (1, 2, "2", "USD"),
        (1, 31, "1.00", "USD"),
    ]);
    let mut query = ledger.activity_query();
    query.period_activity(date(1, 15), date(2, 29)).unwrap();
    let day = date(1, 14);
    assert!(query.boundaries[&day].reversed);
    assert!(query.cached_balances_at(day).is_none());
    let period = query.period_activity(date(1, 1), day).unwrap();
    assert_eq!(
        wire(&period),
        wire(&ledger.scan_activity(date(1, 1), day).unwrap())
    );
    assert!(query.cached_balances_at(day).is_none());
}

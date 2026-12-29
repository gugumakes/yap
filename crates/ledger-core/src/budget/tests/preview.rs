use super::*;
use crate::model::RawBalanceAssertion;

fn purchase(id: u64, date: NaiveDate, amount: &str) -> RawTransaction {
    std_tx(
        id,
        date,
        None,
        vec![
            post("Assets:Cash", &format!("-{amount}"), "USD"),
            post("Expenses:Food", amount, "USD"),
        ],
    )
}

fn ledger_with_refund() -> Ledger {
    let mut ledger = Ledger::build(LedgerData {
        accounts: vec![
            acc("Assets:Cash", AccountType::Assets, true),
            acc("Assets:Other", AccountType::Assets, false),
            acc("Income:Work", AccountType::Income, false),
            acc("Expenses:Food", AccountType::Expenses, false),
        ],
        transactions: vec![
            std_tx(
                1,
                d(2025, 12, 1),
                None,
                vec![
                    post("Assets:Cash", "700", "USD"),
                    post("Income:Work", "-700", "USD"),
                ],
            ),
            purchase(2, d(2026, 1, 10), "110"),
            std_tx(
                3,
                d(2026, 2, 8),
                None,
                vec![
                    post("Assets:Cash", "10", "USD"),
                    post("Expenses:Food", "-10", "USD"),
                ],
            ),
            purchase(4, d(2026, 3, 20), "3.20"),
        ],
        balance_assertions: vec![RawBalanceAssertion {
            id: eid(5),
            account: "Assets:Cash".into(),
            amount: dec("600"),
            currency: "USD".into(),
            date: d(2026, 2, 28),
        }],
        budget_start_date: Some(d(2026, 1, 1)),
        budget_envelopes: vec![RawBudgetEnvelope {
            id: eid(100),
            name: "Food".into(),
            project: None,
            currency: "USD".into(),
            categories: vec!["Expenses:Food".into(), "Assets:Other".into()],
            match_all_outflows: false,
            cadence: BudgetCadence::Months {
                count: 1,
                anchor: d(2026, 1, 1),
            },
            target: dec("90"),
            auto_allocate_rules: vec![AutoAllocateRule {
                from: d(2026, 1, 1),
                target: Some(dec("90")),
            }],
            archived: false,
            archived_at: None,
        }],
        budget_allocations: vec![RawBudgetAllocation {
            id: eid(101),
            date: d(2026, 1, 5),
            currency: "USD".into(),
            from_envelope: None,
            to_envelope: Some(eid(100)),
            amount: dec("80"),
            memo: None,
        }],
        ..Default::default()
    })
    .unwrap();
    confirm_direct_refund(&mut ledger, eid(2), eid(3), d(2026, 2, 8));
    ledger
}

#[test]
fn overview_keeps_recent_and_unresolved_items_with_full_totals() {
    let mut data = ledger_with_refund().to_raw_data();
    let as_of = d(2026, 3, 25);
    let cutoff = d(2026, 3, 20);
    let mut pending = data
        .transactions
        .iter()
        .find(|tx| tx.id == eid(3))
        .unwrap()
        .clone();
    pending.id = eid(200);
    data.transactions.push(pending);
    data.transactions
        .push(purchase(201, d(2026, 3, 19), "4.50"));
    data.transactions
        .push(purchase(202, d(2026, 3, 30), "1.25"));

    // A retained refund still needs the original payment outside the window.
    let ledger = Ledger::build(data.clone()).unwrap();
    let mut full = evaluate_budgets(&ledger, as_of).unwrap();
    assert_eq!(full.items.len(), 5);
    let recent = evaluate_budget_overview(&ledger, as_of, d(2026, 2, 8)).unwrap();
    full.items.retain(|i| i.transaction_id != eid(2));
    assert_eq!(recent, full);
    let overview = evaluate_budget_overview(&ledger, as_of, cutoff).unwrap();
    full.items
        .retain(|i| matches!(i.transaction_id.raw(), 4 | 200));
    assert_eq!(overview, full);

    // Removing a source makes both historical items reviewable. They still
    // count even if no cash-flow detail is requested.
    data.transactions.retain(|tx| tx.id != eid(2));
    let ledger = Ledger::build(data).unwrap();
    let mut full = evaluate_budgets(&ledger, as_of).unwrap();
    full.items
        .retain(|i| matches!(i.transaction_id.raw(), 2 | 3 | 200));
    assert_eq!(full.items.len(), 3);
    assert_eq!(
        evaluate_budget_overview(&ledger, as_of, NaiveDate::MAX).unwrap(),
        full
    );
}

#[test]
fn refund_can_precede_its_same_day_source_in_canonical_order() {
    let day = d(2026, 2, 8);
    let mut data = ledger_with_refund().to_raw_data();
    data.budget_resolutions.clear();
    data.transactions.retain(|tx| tx.id != eid(2));
    data.transactions.push(purchase(200, day, "10"));
    let mut ledger = Ledger::build(data).unwrap();
    confirm_direct_refund(&mut ledger, eid(200), eid(3), day);

    let snapshot = evaluate_budget_overview(&ledger, day, day).unwrap();
    assert_eq!(snapshot.items.len(), 2);
    assert_eq!(snapshot.items[0].transaction_id, eid(200));
    assert_eq!(snapshot.items[0].statuses, ["refunded"]);
    assert_eq!(snapshot.items[1].transaction_id, eid(3));
    assert_eq!(snapshot.items[1].statuses, ["refund"]);
    assert_eq!(snapshot.envelopes[0].cumulative_activity, dec("0"));
}

// The original IPC path rebuilt an independent ledger from the live journal.
fn rebuilt(data: LedgerData, date: NaiveDate) -> Result<BudgetSnapshot, String> {
    let ledger = Ledger::build(data).map_err(|d| d[0].message.clone())?;
    evaluate_budgets(&ledger, date).map_err(|e| e.to_string())
}

#[test]
fn transaction_preview_matches_rebuild_across_checkpoints_and_refunds() {
    let mut ledger = ledger_with_refund();
    // Include a tombstoned slot and reuse the same ID in a subsequent preview.
    let update = purchase(4, d(2026, 3, 21), "5");
    let plan = ledger.prepare_transaction_batch(&[eid(4)], [&update]).unwrap();
    ledger.commit_prepared(plan).unwrap();
    let original = ledger.to_raw_data();
    let symbols = ledger.symbols.clone();
    let mut exchange = std_tx(
        4,
        d(2026, 1, 25),
        None,
        vec![
            post("Assets:Cash", "-30", "USD"),
            post("Assets:Cash", "210", "CNY"),
        ],
    );
    exchange.kind = TransactionKind::Exchange;
    let mut new = purchase(0, d(2026, 2, 22), "19");
    new.project = Some("Trip".into());
    new.tags.push("Holiday".into());
    new.postings[1].account = "Expenses:Train".into();
    new.postings[1].payee = Some("Rail".into());
    new.postings[1].links.push("inst-1".into());
    for (id, transaction) in [
        (0, Some(new)),
        (2, Some(purchase(2, d(2026, 2, 1), "200"))),
        (4, Some(exchange)),
        (1, None),
        (2, None),
        (3, None),
        (4, None),
        (999, None),
    ] {
        let mut data = original.clone();
        data.transactions.retain(|t| t.id.raw() != id);
        data.transactions.extend(transaction.clone());
        let mut catalog = LedgerData::default();
        if id == 0 {
            catalog.accounts.push(acc("Expenses:Train", AccountType::Expenses, false));
            catalog.projects.push(RawProject {
                name: "Trip".into(),
                status: ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            });
            data.accounts.extend(catalog.accounts.clone());
            data.projects.extend(catalog.projects.clone());
        }
        for date in [d(2026, 1, 15), d(2026, 2, 28), d(2026, 3, 2), d(2026, 4, 1)] {
            let actual = ledger.preview_budget_transaction(
                date,
                transaction.as_ref(),
                Some(id),
                &catalog.accounts,
                catalog.projects.clone(),
            );
            assert_eq!(actual.unwrap(), rebuilt(data.clone(), date).unwrap(), "{id} at {date}");
        }
    }
    let date = d(2026, 3, 31);
    let mut unbalanced = purchase(4, date, "10");
    unbalanced.postings[0] = post("Assets:Cash", "-11", "USD");
    for invalid in [unbalanced, purchase(5, date, "8"), purchase(4, d(2019, 1, 1), "2")] {
        let mut data = original.clone();
        data.transactions.retain(|t| t.id != invalid.id);
        data.transactions.push(invalid.clone());
        let actual = ledger.preview_budget_transaction(date, Some(&invalid), None, &[], vec![]);
        assert_eq!(actual.unwrap_err(), rebuilt(data, date).unwrap_err());
    }
    assert_eq!(ledger.to_raw_data(), original);
    assert_eq!(ledger.symbols, symbols);
    assert_eq!(evaluate_budgets(&ledger, date).unwrap(), rebuilt(original, date).unwrap());
}

#[test]
fn scope_preview_matches_rebuild_for_start_date_flags_and_validation() {
    let ledger = ledger_with_refund();
    let original = ledger.to_raw_data();
    for (start, updates) in [
        (None, vec![]),
        (Some(d(2026, 1, 10)), vec![]),
        (Some(d(2026, 1, 11)), vec![]),
        (Some(d(2026, 2, 8)), vec![("Assets:Cash", false)]),
        (None, vec![("Expenses:Food", true), ("Expenses:Food", false)]),
        (None, vec![("Assets:Missing", true)]),
        (None, vec![("Assets:Other", true)]),
        (None, vec![("Expenses:Food", true)]),
        (Some(d(10000, 1, 1)), vec![]),
    ] {
        let mut data = original.clone();
        data.budget_start_date = start;
        for &(name, flag) in &updates {
            if let Some(acc) = data.accounts.iter_mut().find(|acc| acc.name == name) {
                acc.on_budget = flag;
            }
        }
        for date in [d(2026, 1, 10), d(2026, 3, 2)] {
            let flags = updates.iter().map(|&(name, value)| (name.to_owned(), value));
            assert_eq!(
                ledger.preview_budget_scope(date, start, flags),
                rebuilt(data.clone(), date),
                "{updates:?}, start {start:?} at {date}"
            );
        }
    }
    assert_eq!(ledger.to_raw_data(), original);
}

#[test]
fn preview_rejects_intramonth_overflow_even_if_month_end_balance_fits() {
    let max = i128::MAX.to_string();
    let ledger = Ledger::build(LedgerData {
        accounts: vec![
            acc("Assets:Cash", AccountType::Assets, true),
            acc("Income:Work", AccountType::Income, false),
        ],
        transactions: vec![
            std_tx(
                1,
                d(2026, 1, 10),
                None,
                vec![
                    post("Assets:Cash", &max, "USD"),
                    post("Income:Work", &format!("-{max}"), "USD"),
                ],
            ),
            std_tx(
                2,
                d(2026, 1, 11),
                None,
                vec![
                    post("Assets:Cash", "-1", "USD"),
                    post("Income:Work", "1", "USD"),
                ],
            ),
        ],
        ..Default::default()
    })
    .unwrap();
    // The candidate raises the Jan 10 balance to MAX+1, then Jan 11 restores MAX.
    let extra = std_tx(
        3,
        d(2026, 1, 9),
        None,
        vec![post("Assets:Cash", "1", "USD"), post("Income:Work", "-1", "USD")],
    );
    let date = d(2026, 1, 31);
    let mut data = ledger.to_raw_data();
    data.transactions.push(extra.clone());
    let error = rebuilt(data, date).unwrap_err();
    assert!(error.contains("overflow building monthly balance checkpoints"));
    let actual = ledger.preview_budget_transaction(date, Some(&extra), None, &[], vec![]);
    assert_eq!(actual.unwrap_err(), error);
}

use super::*;

fn date(day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 1, day).unwrap()
}

fn transaction(day: u32) -> RawTransaction {
    let posting = |account: &str, amount: &str| RawPosting {
        account: account.into(),
        amount: PostingAmount::parse(amount).unwrap(),
        currency: "USD".into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    };
    let mut expense = posting("Expenses:Food", "10");
    expense.payee = Some("Cafe".into());
    expense.tags.push("lunch".into());
    expense.links.push("rf-1".into());
    RawTransaction {
        id: EntityId::new(day.into()).unwrap(),
        date: date(day),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Pending,
        seq: None,
        project: Some("Trip".into()),
        tags: vec!["lunch".into()],
        memo: "Sandwich".into(),
        postings: vec![posting("Assets:Cash", "-10"), expense],
    }
}

fn ledger(transactions: Vec<RawTransaction>) -> Ledger {
    let account = |name: &str, root_type| RawAccount {
        name: name.into(),
        root_type,
        open_date: date(1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    };
    Ledger::build(LedgerData {
        accounts: vec![
            account("Assets:Cash", AccountType::Assets),
            account("Expenses:Food", AccountType::Expenses),
        ],
        projects: vec![RawProject {
            name: "Trip".into(),
            status: Default::default(),
            start_date: None,
            end_date: None,
            description: None,
        }],
        transactions,
        ..Default::default()
    })
    .unwrap()
}

#[test]
fn indexed_candidates_intersect_before_dates_and_search() {
    let mut txs: Vec<_> = (1..=11).map(transaction).collect();
    txs[2].project = None;
    txs[3].postings[1].tags.clear(); // The transaction-level tag is insufficient.
    txs[4].status = TransactionStatus::Cleared;
    txs[5].kind = TransactionKind::Exchange;
    txs[5].postings[0].currency = "EUR".into();
    txs[6].postings[0].payee = Some("Cafe".into());
    txs[6].postings[1].payee = None; // Payee and tag on different legs.
    txs[7].postings[1].links.clear();
    txs[8].memo.clear();
    let ledger = ledger(txs);
    let filter = RegisterFilter {
        project: Some("Trip".into()),
        status: Some(TransactionStatus::Pending),
        kind: Some(TransactionKind::Standard),
        account_prefix: Some("Expenses".into()),
        payee: Some("Cafe".into()),
        link: Some("^rf-1".into()),
        tag: Some("lunch".into()),
        tag_scope: TagFilterScope::Posting,
        tx_ids: Some((1..=10).map(|id| EntityId::new(id).unwrap()).collect()),
        date_from: Some(date(2)),
        date_to: Some(date(9)),
        search: Some("sandwich".into()),
    };
    let candidates = ledger.indexed_candidates(&filter).unwrap();
    assert_eq!(
        candidates
            .slots_in(&ledger, 0..ledger.transactions.len())
            .collect::<Vec<_>>(),
        [TxIdx(0), TxIdx(1), TxIdx(8), TxIdx(9)]
    );
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(1)]);
}

#[test]
fn indexed_dates_include_backdated_edits_and_restored_slots_in_canonical_order() {
    let mut ledger = ledger(vec![transaction(4), transaction(2), transaction(3)]);
    let filter = RegisterFilter {
        status: Some(TransactionStatus::Pending),
        kind: Some(TransactionKind::Standard),
        date_from: Some(date(2)),
        date_to: Some(date(3)),
        ..Default::default()
    };
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(0), TxIdx(1)]);
    let mut edited = transaction(4);
    edited.date = date(2);
    let change = ledger
        .apply_delta(LedgerDelta::UpdateTransaction(edited))
        .unwrap();
    assert_eq!(
        ledger.query_transactions(&filter),
        [TxIdx(0), TxIdx(3), TxIdx(1)]
    );
    ledger
        .toggle_tx_change(change.added_tx_idx, change.removed_tx_idx)
        .unwrap();
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(0), TxIdx(1)]);

    let mut cleared = transaction(3);
    cleared.status = TransactionStatus::Cleared;
    let change = ledger
        .apply_delta(LedgerDelta::UpdateTransaction(cleared))
        .unwrap();
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(0)]);
    ledger
        .toggle_tx_change(change.added_tx_idx, change.removed_tx_idx)
        .unwrap();
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(0), TxIdx(1)]);
}

#[test]
fn selective_transaction_bitmap_probes_only_same_leg_postings() {
    let mut split = transaction(2);
    split.postings[0].payee = Some("Cafe".into());
    let mut inherited = transaction(3);
    inherited.postings[1].tags.clear();
    let ledger = ledger(vec![transaction(1), split, inherited, transaction(4)]);
    let mut filter = RegisterFilter {
        payee: Some("Cafe".into()),
        tag: Some("lunch".into()),
        tag_scope: TagFilterScope::Posting,
        tx_ids: Some(vec![EntityId::new(2).unwrap(), EntityId::new(3).unwrap()]),
        ..Default::default()
    };
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(1)]);
    filter.tag_scope = TagFilterScope::Effective;
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(1), TxIdx(2)]);
    filter.tx_ids = None;
    filter.date_from = Some(date(2));
    filter.date_to = Some(date(2));
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(1)]);
}

#[test]
fn account_date_window_clips_posting_slots_before_projection() {
    let mut ledger = ledger((2..=10).map(transaction).collect());
    let mut filter = RegisterFilter {
        account_prefix: Some("Assets".into()),
        date_from: Some(date(9)),
        date_to: Some(date(10)),
        ..Default::default()
    };
    let Some(IndexedCandidates::Postings(bitmap)) = ledger.indexed_candidates(&filter) else {
        panic!("account filtering must retain a posting bitmap until dates are applied");
    };
    assert_eq!(bitmap.len(), 9);
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(7), TxIdx(8)]);
    ledger
        .apply_delta(LedgerDelta::InsertTransaction(transaction(1)))
        .unwrap();
    filter.date_from = None;
    filter.date_to = Some(date(2));
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(9), TxIdx(0)]);
    filter.date_to = Some(date(1));
    assert_eq!(ledger.query_transactions(&filter), [TxIdx(9)]);
    filter.date_from = Some(date(11));
    filter.date_to = None;
    assert!(ledger.query_transactions(&filter).is_empty());
}

#[test]
fn register_matches_original_indices_and_applies_tag_scope_on_the_same_leg() {
    let mut tx = transaction(1);
    let mut other = tx.postings[1].clone();
    other.amount = PostingAmount::parse("20").unwrap();
    other.tags.clear();
    other.payee = Some("Other".into());
    tx.postings[0].amount = PostingAmount::parse("-30").unwrap();
    tx.postings.insert(1, other);
    let ledger = ledger(vec![tx]);
    let tx = ledger.transaction(TxIdx(0)).unwrap();
    let check = |scope, payee: Option<&str>, indices: &[u32], net: &str| {
        let filter = RegisterFilter {
            account_prefix: Some("Expenses".into()),
            tag: Some("lunch".into()),
            tag_scope: scope,
            link: Some("^rf-1".into()),
            payee: payee.map(str::to_owned),
            ..Default::default()
        };
        let totals = ledger
            .register_account_balances(&filter, [tx].into_iter(), [tx.id].into_iter())
            .unwrap()
            .unwrap();
        let matched = &totals.matches[&tx.id];
        assert_eq!(matched.indices, indices);
        assert_eq!(matched.net[0].amount.0, net);
        assert_eq!(totals.by_transaction[&tx.id], matched.net);
        assert_eq!(totals.final_balance, matched.net);
    };
    check(TagFilterScope::Effective, None, &[1, 2], "30");
    check(TagFilterScope::Transaction, None, &[1, 2], "30");
    check(TagFilterScope::Posting, None, &[2], "10");
    check(TagFilterScope::Effective, Some("Cafe"), &[2], "10");
}

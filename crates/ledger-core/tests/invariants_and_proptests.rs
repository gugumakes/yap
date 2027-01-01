use std::collections::{BTreeSet, HashMap};

use chrono::NaiveDate;
use proptest::prelude::*;

use ledger_core::{
    auto_balance_draft, auto_balance_single_currency, compute_overview,
    generate_exchange_trading_postings, is_reserved_trading_account_name, month_end_date,
    trading_account_currency, AccountBalance, AccountType, AutoBalanceOutcome,
    AutoBalancePostingInput, AutoBalanceRequest, BalanceAssertionResult, CurrencyId, DecimalError,
    DiagnosticCode, EntityId, ExactDecimal, FxBook, FxRate, IdGenerator, KindOrder, Ledger,
    LedgerData, LedgerDelta, PostingAmount, PostingIdx, PostingLoc, RawAccount,
    RawBalanceAssertion, RawFxRate, RawPosting, RawProject, RawTransaction, RegisterFilter,
    SortKey, SymbolTable, TagFilterScope, TransactionKind, TransactionStatus, ValuationConfig,
    ValuationStatus, WireDecimal, MAX_POSTINGS_PER_TX, MAX_SAFE_JS_INT, MAX_SCALE,
};

fn d(y: i32, m: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(y, m, day).unwrap()
}

fn base_accounts() -> Vec<RawAccount> {
    vec![
        RawAccount {
            name: "Assets:Bank:CNY".into(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: Some(vec!["CNY".into()]),
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Assets:Bank:USD".into(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: Some(vec!["USD".into()]),
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Assets:Cash".into(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Liabilities:Card:Chase".into(),
            root_type: AccountType::Liabilities,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: Some(vec!["USD".into()]),
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Equity:Opening".into(),
            root_type: AccountType::Equity,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Income:Salary".into(),
            root_type: AccountType::Income,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Expenses:Food:Groceries".into(),
            root_type: AccountType::Expenses,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Expenses:Home:Supplies".into(),
            root_type: AccountType::Expenses,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
    ]
}

fn posting(acc: &str, amt: &str, ccy: &str) -> RawPosting {
    RawPosting {
        account: acc.into(),
        amount: PostingAmount::parse(amt).unwrap(),
        currency: ccy.into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    }
}

// ---------------------------------------------------------------------------
// Core accounting & validation unit tests
// ---------------------------------------------------------------------------

#[test]
fn canonical_sort_key_order_is_open_tx_balance_close() {
    let dt = d(2026, 5, 31);
    let id1 = EntityId::new(10).unwrap();
    let id2 = EntityId::new(20).unwrap();

    let open = SortKey::new(dt, KindOrder::AccountOpen, id2);
    let tx1 = SortKey::new(dt, KindOrder::Transaction, id1);
    let tx2 = SortKey::new(dt, KindOrder::Transaction, id2);
    let bal = SortKey::new(dt, KindOrder::BalanceAssertion, id1);
    let close = SortKey::new(dt, KindOrder::AccountClose, id1);

    assert!(open < tx1);
    assert!(tx1 < tx2);
    assert!(tx2 < bal);
    assert!(bal < close);
}

#[test]
fn account_tree_keeps_preorder_overflow_at_decimal_limits() {
    let max = i128::MAX.to_string();
    let neg_max = format!("-{max}");
    let date = d(2026, 4, 10);
    let rows = [
        ("Assets:A", "Equity:A", max.as_str(), neg_max.as_str()),
        ("Assets:Group:B", "Equity:B", "1", "-1"),
        ("Assets:Group:C", "Equity:C", "-1", "1"),
    ];
    let accounts = rows
        .iter()
        .flat_map(|&(asset, equity, _, _)| [asset, equity])
        .map(|name| RawAccount {
            name: name.into(),
            root_type: AccountType::from_account_name(name).unwrap(),
            open_date: date,
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        })
        .collect();
    let transactions = rows
        .iter()
        .enumerate()
        .map(|(index, &(asset, equity, debit, credit))| RawTransaction {
            id: EntityId::new(index as u64 + 1).unwrap(),
            date,
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: String::new(),
            postings: vec![posting(asset, debit, "USD"), posting(equity, credit, "USD")],
        })
        .collect();
    let ledger = Ledger::build(LedgerData {
        accounts,
        transactions,
        ..Default::default()
    })
    .unwrap();

    // The two children of Assets:Group cancel. Preorder still evaluates MAX + 1 first.
    assert_eq!(
        ledger.build_account_tree(date),
        Err(DecimalError::ArithmeticOverflow)
    );
}

#[test]
fn prepared_batch_handles_an_overflowing_delta_between_representable_balances() {
    let id = EntityId::new(1).unwrap();
    let max = i128::MAX.to_string();
    let neg_max = format!("-{max}");
    let before = RawTransaction {
        id,
        date: d(2026, 4, 1),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: String::new(),
        postings: vec![
            posting("Assets:Bank:CNY", &max, "CNY"),
            posting("Equity:Opening", &neg_max, "CNY"),
        ],
    };
    let mut after = before.clone();
    after.date = d(2026, 6, 1);
    after.postings[0].amount = PostingAmount::parse(&neg_max).unwrap();
    after.postings[1].amount = PostingAmount::parse(&max).unwrap();
    let mut data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![before],
        ..Default::default()
    };
    let mut ledger = Ledger::build(data.clone()).unwrap();
    let initial = ledger.resolved_checkpoints();
    let change = ledger.prepare_transaction_batch(&[id], [&after]).unwrap();
    let slots = change.transaction_batch_slots().unwrap();
    ledger.commit_prepared(change).unwrap();
    data.transactions = vec![after];
    let rebuilt = Ledger::build(data).unwrap();
    assert_eq!(
        ledger.resolved_checkpoints(),
        rebuilt.resolved_checkpoints()
    );

    let revert = ledger
        .prepare_toggle_transaction_batch(&slots.added, &slots.removed)
        .unwrap();
    ledger.commit_prepared(revert).unwrap();
    assert_eq!(ledger.resolved_checkpoints(), initial);
    assert_eq!(ledger.raw_transactions().len(), 2);
}

#[test]
fn prepared_edits_require_the_original_snapshot_and_do_not_publish_symbols() {
    let data = LedgerData {
        accounts: base_accounts(),
        ..Default::default()
    };
    let mut ledger = Ledger::build(data.clone()).unwrap();
    let delta = LedgerDelta::InsertBalanceAssertion(RawBalanceAssertion {
        id: EntityId::new(50).unwrap(),
        date: d(2026, 1, 1),
        account: "Assets:Cash".into(),
        currency: "NZD".into(),
        amount: ExactDecimal::ZERO,
    });

    let change = ledger.prepare_delta(&delta).unwrap();
    let mut other = Ledger::build(data).unwrap();
    assert!(other.commit_prepared(change).is_err());
    assert!(other.balance_assertions().is_empty());
    assert!(other.symbols.get_currency("NZD").is_none());

    let change = ledger.prepare_delta(&delta).unwrap();
    ledger.symbols.intern_currency("EUR");
    assert!(ledger.commit_prepared(change).is_err());
    assert!(ledger.symbols.get_currency("NZD").is_none());

    let change = ledger.prepare_delta(&delta).unwrap();
    let stale = ledger.prepare_delta(&delta).unwrap();
    ledger.commit_prepared(change).unwrap();
    assert!(ledger.commit_prepared(stale).is_err());
    assert_eq!(ledger.balance_assertions().len(), 1);

    // A deletion has no new symbols. Another edit must still invalidate the plan.
    let delete = LedgerDelta::DeleteBalanceAssertion(EntityId::new(50).unwrap());
    let change = ledger.prepare_delta(&delete).unwrap();
    ledger.apply_delta(delete).unwrap();
    assert!(ledger.commit_prepared(change).is_err());
}

#[test]
fn standard_transaction_strict_zero_sum_and_auto_balance() {
    let draft = vec![
        posting("Liabilities:Card:Chase", "-120.50", "USD"),
        posting("Expenses:Home:Supplies", "40.00", "USD"),
    ];
    let (ccy, needed) = auto_balance_single_currency(&draft).unwrap();
    assert_eq!(ccy, "USD");
    assert_eq!(needed, ExactDecimal::parse("80.50").unwrap());

    // Unbalanced fails with UnbalancedTransaction
    let mut bad_data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(100).unwrap(),
            date: d(2026, 5, 14),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "off by 1e-18".into(),
            postings: vec![
                posting("Liabilities:Card:Chase", "-100.00", "USD"),
                posting("Expenses:Food:Groceries", "100.000000000000000001", "USD"),
            ],
        }],
        ..Default::default()
    };
    let errs = Ledger::build(bad_data.clone()).unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.code == DiagnosticCode::UnbalancedTransaction));

    // Exact match passes even with different trailing zero scales ("-100" vs "100.00")
    bad_data.transactions[0].postings[1].amount = PostingAmount::parse("100").unwrap();
    let ledger = Ledger::build(bad_data).unwrap();
    assert!(ledger.validate_strict().is_ok());
}

#[test]
fn exchange_transaction_auto_trading_and_validation() {
    // 1. Exchange without pre-filled auto legs -> auto-generates Equity:Trading:<CCY> without manual open!
    let data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(2026051536420105).unwrap(),
            date: d(2026, 5, 15),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "USD to CNY via Wise".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-100.00", "USD"),
                posting("Assets:Bank:CNY", "720.50", "CNY"),
            ],
        }],
        ..Default::default()
    };

    let ledger = Ledger::build(data).unwrap();
    let tx = ledger
        .transaction_by_id(EntityId::new(2026051536420105).unwrap())
        .unwrap();
    assert_eq!(tx.postings.len(), 4);
    assert_eq!(tx.postings.iter().filter(|p| p.auto_trading).count(), 2);

    // Check implicit Equity:Trading:USD and Equity:Trading:CNY balances
    let bals = ledger.resolved_balances_at(d(2026, 5, 15)).unwrap();
    assert_eq!(
        bals["Equity:Trading:USD"]["USD"],
        ExactDecimal::parse("100.00").unwrap()
    );
    assert_eq!(
        bals["Equity:Trading:CNY"]["CNY"],
        ExactDecimal::parse("-720.50").unwrap()
    );

    assert_global_currency_conservation(&ledger, d(2026, 5, 15));

    // Round-trip persisted raw data (which includes auto_trading=true postings) validates cleanly!
    let persisted = ledger.to_raw_data();
    let reloaded = Ledger::build(persisted.clone()).unwrap();
    assert_eq!(
        reloaded.resolved_balances_at(d(2026, 5, 15)).unwrap(),
        bals
    );

    // Tampering with persisted auto_trading leg must be caught!
    let mut tampered = persisted;
    tampered.transactions[0]
        .postings
        .iter_mut()
        .find(|p| p.auto_trading && p.currency == "CNY")
        .unwrap()
        .amount = PostingAmount::parse("-720.00").unwrap();
    let errs = Ledger::build(tampered).unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.code == DiagnosticCode::UnbalancedTransaction));

    // All-positive or all-negative business currencies must fail InvalidExchangeNetSigns
    let all_pos = vec![
        posting("Assets:Bank:USD", "100.00", "USD"),
        posting("Assets:Bank:CNY", "720.50", "CNY"),
    ];
    assert_eq!(
        generate_exchange_trading_postings(&all_pos)
            .unwrap_err()
            .code,
        DiagnosticCode::InvalidExchangeNetSigns
    );

    // Manual posting to Equity:Trading:USD in Standard tx must fail ReservedTradingAccount
    let reserved_data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(999).unwrap(),
            date: d(2026, 5, 15),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "illegal manual trading".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-10.00", "USD"),
                posting("Equity:Trading:USD", "10.00", "USD"),
            ],
        }],
        ..Default::default()
    };
    let errs = Ledger::build(reserved_data).unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.code == DiagnosticCode::ReservedTradingAccount));
}

#[test]
fn account_lifecycle_currency_whitelist_and_duplicate_id_checks() {
    let mut accs = base_accounts();
    accs.push(RawAccount {
        name: "Assets:Temp".into(),
        root_type: AccountType::Assets,
        open_date: d(2026, 3, 1),
        close_date: Some(d(2026, 3, 31)),
        allowed_currencies: Some(vec!["USD".into()]),
        on_budget: false,
        favourite: false,
    });

    // 1. Before open_date -> AccountNotOpen
    let early = LedgerData {
        accounts: accs.clone(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 2, 28),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "too early".into(),
            postings: vec![
                posting("Assets:Temp", "10.00", "USD"),
                posting("Equity:Opening", "-10.00", "USD"),
            ],
        }],
        ..Default::default()
    };
    assert_eq!(
        Ledger::build(early).unwrap_err()[0].code,
        DiagnosticCode::AccountNotOpen
    );

    // 2. After close_date -> AccountClosed
    let late = LedgerData {
        accounts: accs.clone(),
        transactions: vec![RawTransaction {
            id: EntityId::new(2).unwrap(),
            date: d(2026, 4, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "too late".into(),
            postings: vec![
                posting("Assets:Temp", "10.00", "USD"),
                posting("Equity:Opening", "-10.00", "USD"),
            ],
        }],
        ..Default::default()
    };
    assert_eq!(
        Ledger::build(late).unwrap_err()[0].code,
        DiagnosticCode::AccountClosed
    );

    // 3. Disallowed currency -> CurrencyNotAllowed
    let wrong_ccy = LedgerData {
        accounts: accs.clone(),
        transactions: vec![RawTransaction {
            id: EntityId::new(3).unwrap(),
            date: d(2026, 3, 15),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "wrong ccy".into(),
            postings: vec![
                posting("Assets:Temp", "10.00", "CNY"),
                posting("Equity:Opening", "-10.00", "CNY"),
            ],
        }],
        ..Default::default()
    };
    assert_eq!(
        Ledger::build(wrong_ccy).unwrap_err()[0].code,
        DiagnosticCode::CurrencyNotAllowed
    );

    // 4. Duplicate ID between Transaction and BalanceAssertion -> DuplicateId
    let dup_id = LedgerData {
        accounts: accs,
        transactions: vec![RawTransaction {
            id: EntityId::new(42).unwrap(),
            date: d(2026, 3, 15),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "ok".into(),
            postings: vec![
                posting("Assets:Temp", "10.00", "USD"),
                posting("Equity:Opening", "-10.00", "USD"),
            ],
        }],
        balance_assertions: vec![RawBalanceAssertion {
            id: EntityId::new(42).unwrap(),
            date: d(2026, 3, 31),
            account: "Assets:Temp".into(),
            amount: ExactDecimal::parse("10.00").unwrap(),
            currency: "USD".into(),
        }],
        ..Default::default()
    };
    assert!(Ledger::build(dup_id)
        .unwrap_err()
        .iter()
        .any(|e| e.code == DiagnosticCode::DuplicateId));
}

#[test]
fn end_of_day_balance_assertion_includes_same_day_transactions() {
    let data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![
            RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 31),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "same-day spend".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-120.50", "USD"),
                    posting("Expenses:Food:Groceries", "120.50", "USD"),
                ],
            },
            RawTransaction {
                id: EntityId::new(2).unwrap(),
                date: d(2026, 6, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "next-day spend".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-50.00", "USD"),
                    posting("Expenses:Food:Groceries", "50.00", "USD"),
                ],
            },
        ],
        balance_assertions: vec![
            RawBalanceAssertion {
                id: EntityId::new(10).unwrap(),
                date: d(2026, 5, 31),
                account: "Liabilities:Card:Chase".into(),
                amount: ExactDecimal::parse("-120.5").unwrap(),
                currency: "USD".into(),
            },
            RawBalanceAssertion {
                id: EntityId::new(11).unwrap(),
                date: d(2026, 6, 1),
                account: "Liabilities:Card:Chase".into(),
                amount: ExactDecimal::parse("-170.00").unwrap(),
                currency: "USD".into(),
            },
        ],
        ..Default::default()
    };

    let ledger = Ledger::build(data).unwrap();
    let res = ledger.balance_assertion_results();
    assert_eq!(res.len(), 2);
    assert!(res[0].passed);
    assert_eq!(res[0].difference, ExactDecimal::ZERO);

    assert!(!res[1].passed);
    assert_eq!(res[1].actual, ExactDecimal::parse("-170.50").unwrap());
    assert_eq!(res[1].difference, ExactDecimal::parse("-0.50").unwrap());
    assert!(ledger.validate_strict().is_err());
}

#[test]
fn query_balance_assertions_applies_register_filters() {
    let date = d(2026, 5, 31);
    let ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        balance_assertions: vec![RawBalanceAssertion {
            id: EntityId::new(10).unwrap(),
            date,
            account: "Assets:Cash".into(),
            currency: "USD".into(),
            amount: ExactDecimal::parse("12.5").unwrap(),
        }],
        ..Default::default()
    })
    .unwrap();

    let filter = RegisterFilter {
        date_from: Some(date),
        date_to: Some(date),
        account_prefix: Some("Assets".into()),
        ..Default::default()
    };
    for query in ["  aScSh  ", "uD", "125", "20260531", "   "] {
        let search_filter = RegisterFilter {
            search: Some(query.into()),
            ..filter.clone()
        };
        assert_eq!(
            ledger.query_balance_assertions(&search_filter),
            vec![&ledger.balance_assertion_results()[0]],
            "{query:?}"
        );
    }

    for excluded in [
        RegisterFilter {
            date_from: Some(d(2026, 6, 1)),
            ..filter.clone()
        },
        RegisterFilter {
            date_to: Some(d(2026, 5, 30)),
            ..filter.clone()
        },
        RegisterFilter {
            account_prefix: Some("Assets:Cas".into()),
            ..filter.clone()
        },
        RegisterFilter {
            search: Some("Cash USD".into()),
            ..filter.clone()
        },
        RegisterFilter {
            project: Some("home".into()),
            ..filter.clone()
        },
        RegisterFilter {
            tag: Some("work".into()),
            ..filter.clone()
        },
        RegisterFilter {
            payee: Some("shop".into()),
            ..filter.clone()
        },
        RegisterFilter {
            kind: Some(TransactionKind::Standard),
            ..filter.clone()
        },
        RegisterFilter {
            status: Some(TransactionStatus::Cleared),
            ..filter
        },
    ] {
        assert!(
            ledger.query_balance_assertions(&excluded).is_empty(),
            "{excluded:?}"
        );
    }
}

#[test]
fn orthogonal_metadata_payee_at_posting_tags_at_both_project_at_tx() {
    let data = LedgerData {
        accounts: base_accounts(),
        projects: vec![RawProject {
            name: "Home Renovation 2026".into(),
            status: ledger_core::ProjectStatus::Active,
            start_date: Some(d(2026, 1, 1)),
            end_date: None,
            description: None,
        }],
        transactions: vec![RawTransaction {
            id: EntityId::new(2026051451234829).unwrap(),
            date: d(2026, 5, 14),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: Some("Home Renovation 2026".into()),
            tags: vec!["shared/family".into()],
            memo: "采购装修耗材与日常食材".into(),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:Chase".into(),
                    amount: PostingAmount::parse("-120.50").unwrap(),
                    currency: "USD".into(),
                    payee: Some("ChaseBank".into()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Home:Supplies".into(),
                    amount: PostingAmount::parse("40.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("HomeDepot".into()),
                    tags: vec!["materials".into()],
                    links: vec![],
                    memo: Some("腻子粉与美纹纸".into()),
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Groceries".into(),
                    amount: PostingAmount::parse("80.50").unwrap(),
                    currency: "USD".into(),
                    payee: Some("Costco".into()),
                    tags: vec!["daily".into()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        }],
        ..Default::default()
    };

    let ledger = Ledger::build(data).unwrap();
    let usd = ledger.symbols.get_currency("USD").unwrap();

    let proj_id = ledger.symbols.get_project("Home Renovation 2026").unwrap();
    let pnl = ledger.project_pnl_summary(proj_id).unwrap();
    assert_eq!(pnl.get(usd), ExactDecimal::parse("120.50").unwrap());

    let hd_id = ledger.symbols.get_payee("HomeDepot").unwrap();
    let costco_id = ledger.symbols.get_payee("Costco").unwrap();
    assert_eq!(
        ledger.payee_posting_summary(hd_id, true).unwrap().get(usd),
        ExactDecimal::parse("40.00").unwrap()
    );
    assert_eq!(
        ledger
            .payee_posting_summary(costco_id, true)
            .unwrap()
            .get(usd),
        ExactDecimal::parse("80.50").unwrap()
    );

    assert!(ledger
        .query_transactions(&RegisterFilter {
            tag: Some("materials".into()),
            tag_scope: TagFilterScope::Transaction,
            ..Default::default()
        })
        .is_empty());
    assert_eq!(
        ledger
            .query_transactions(&RegisterFilter {
                tag: Some("materials".into()),
                tag_scope: TagFilterScope::Posting,
                ..Default::default()
            })
            .len(),
        1
    );
    assert_eq!(
        ledger
            .query_transactions(&RegisterFilter {
                tag: Some("materials".into()),
                tag_scope: TagFilterScope::Effective,
                ..Default::default()
            })
            .len(),
        1
    );

    assert_eq!(
        ledger
            .query_transactions(&RegisterFilter {
                tag: Some("shared/family".into()),
                tag_scope: TagFilterScope::Transaction,
                ..Default::default()
            })
            .len(),
        1
    );
    assert!(ledger
        .query_transactions(&RegisterFilter {
            tag: Some("shared/family".into()),
            tag_scope: TagFilterScope::Posting,
            ..Default::default()
        })
        .is_empty());

    let shared_tag_id = ledger.symbols.get_tag("shared/family").unwrap();
    assert_eq!(ledger.indexes().postings_by_tag[&shared_tag_id].len(), 3);

    let hits = ledger.fuzzy_search("装修", 5);
    assert!(!hits.is_empty());
    assert_eq!(hits[0].tx_id, Some(EntityId::new(2026051451234829).unwrap()));
}

#[test]
fn display_overview_and_two_hop_inverse_fx_valuation() {
    let data = LedgerData {
        accounts: base_accounts(),
        transactions: vec![
            RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "salary".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "1000.00", "USD"),
                    posting("Income:Salary", "-1000.00", "USD"),
                ],
            },
            RawTransaction {
                id: EntityId::new(2).unwrap(),
                date: d(2026, 5, 5),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "groceries".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-200.00", "USD"),
                    posting("Expenses:Food:Groceries", "200.00", "USD"),
                ],
            },
        ],
        fx_rates: vec![RawFxRate {
            date: d(2026, 5, 1),
            base: "CNY".into(),
            quote: "USD".into(),
            rate: ExactDecimal::parse("0.20").unwrap(),
            source: None,
        }],
        ..Default::default()
    };

    let ledger = Ledger::build(data).unwrap();
    let cfg = ValuationConfig::new("CNY", 2);
    let ov = compute_overview(&ledger, d(2026, 5, 5), d(2026, 5, 1), d(2026, 5, 31), &cfg).unwrap();

    assert_eq!(ov.assets_display["USD"], WireDecimal("1000.00".into()));
    assert_eq!(ov.liabilities_display["USD"], WireDecimal("200.00".into()));
    assert_eq!(ov.net_worth_display["USD"], WireDecimal("800.00".into()));
    assert_eq!(
        ov.net_worth_valued.amount,
        Some(WireDecimal("4000.00".into()))
    );
    assert!(matches!(
        ov.net_worth_valued.status,
        ValuationStatus::Complete { .. }
    ));

    // Also test 2-hop EUR -> USD -> CNY valuation
    let mut fx_data = ledger.to_raw_data();
    fx_data.fx_rates = vec![
        RawFxRate {
            date: d(2026, 5, 4),
            base: "EUR".into(),
            quote: "USD".into(),
            rate: ExactDecimal::parse("1.10").unwrap(),
            source: None,
        },
        RawFxRate {
            date: d(2026, 5, 3),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.00").unwrap(),
            source: None,
        },
    ];
    fx_data.transactions.push(RawTransaction {
        id: EntityId::new(3).unwrap(),
        date: d(2026, 5, 5),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "eur cash".into(),
        postings: vec![
            posting("Assets:Cash", "10.00", "EUR"),
            posting("Equity:Opening", "-10.00", "EUR"),
        ],
    });
    let l2 = Ledger::build(fx_data).unwrap();
    let cash_bal = l2
        .balance_at(l2.symbols.get_account("Assets:Cash").unwrap(), d(2026, 5, 5))
        .unwrap();
    let val = FxBook::from_ledger(&l2)
        .value_balance(&cash_bal, d(2026, 5, 5), &cfg)
        .unwrap();
    assert_eq!(val.amount, Some(WireDecimal("77.00".into())));
    assert_eq!(
        val.status,
        ValuationStatus::Complete {
            oldest_quote_date: Some(d(2026, 5, 3))
        }
    );
}

#[test]
fn exact_decimal_boundary_and_i128_extremes() {
    let near_max_scaled = ExactDecimal::parse("170000000000000000000").unwrap();
    let tiny = ExactDecimal::parse("0.000000000000000001").unwrap();
    let sum = near_max_scaled.checked_add(tiny).unwrap();
    assert_eq!(sum.to_string(), "170000000000000000000.000000000000000001");
    assert_eq!(sum.checked_sub(near_max_scaled).unwrap(), tiny);

    let past_max_scaled = ExactDecimal::parse("180000000000000000000").unwrap();
    assert_eq!(
        past_max_scaled.checked_add(tiny),
        Err(DecimalError::ArithmeticOverflow)
    );

    let min_str = i128::MIN.to_string();
    let max_str = i128::MAX.to_string();
    assert_eq!(ExactDecimal::parse(&min_str).unwrap().to_string(), min_str);
    assert_eq!(ExactDecimal::parse(&max_str).unwrap().to_string(), max_str);
}

#[test]
fn exchange_with_fee_leg_and_delta_error_atomicity() {
    let mut ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        ..Default::default()
    })
    .unwrap();

    let fx_tx = RawTransaction {
        id: EntityId::new(500).unwrap(),
        date: d(2026, 5, 15),
        kind: TransactionKind::Exchange,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "wire with fee".into(),
        postings: vec![
            posting("Assets:Bank:USD", "-105.00", "USD"),
            posting("Expenses:Home:Supplies", "5.00", "USD"),
            posting("Assets:Bank:CNY", "720.50", "CNY"),
        ],
    };
    ledger
        .apply_delta(LedgerDelta::InsertTransaction(fx_tx))
        .unwrap();
    let bals = ledger.resolved_balances_at(d(2026, 5, 15)).unwrap();
    assert_eq!(
        bals["Equity:Trading:USD"]["USD"],
        ExactDecimal::parse("100.00").unwrap()
    );
    assert_eq!(
        bals["Equity:Trading:CNY"]["CNY"],
        ExactDecimal::parse("-720.50").unwrap()
    );
    assert_global_currency_conservation(&ledger, d(2026, 5, 15));

    let before_checkpoints = ledger.resolved_checkpoints();
    let before_tx_count = ledger.live_tx_count();
    let bad = RawTransaction {
        id: EntityId::new(501).unwrap(),
        date: d(2026, 5, 16),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "broken".into(),
        postings: vec![
            posting("Assets:Bank:USD", "-10.00", "USD"),
            posting("Expenses:Food:Groceries", "9.99", "USD"),
        ],
    };
    assert!(ledger
        .apply_delta(LedgerDelta::InsertTransaction(bad))
        .is_err());
    assert_eq!(ledger.live_tx_count(), before_tx_count);
    assert_eq!(ledger.resolved_checkpoints(), before_checkpoints);
}

// ---------------------------------------------------------------------------
// Regression tests for EVERY P1 & P2 finding from Astra Review #16
// ---------------------------------------------------------------------------

/// P1-1: Rejected `apply_delta` (assertion expecting `i128::MIN` or tx causing assertion overflow)
/// MUST NOT mutate state or truncate existing diagnostics!
#[test]
fn regression_p1_1_rejected_delta_preserves_state_and_diagnostics() {
    let mut ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 5, 10),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "seed".into(),
            postings: vec![
                posting("Assets:Bank:USD", "10.00", "USD"),
                posting("Equity:Opening", "-10.00", "USD"),
            ],
        }],
        balance_assertions: vec![RawBalanceAssertion {
            id: EntityId::new(2).unwrap(),
            date: d(2026, 5, 20),
            account: "Assets:Bank:USD".into(),
            amount: ExactDecimal::parse("999.00").unwrap(), // intentionally failing assertion!
            currency: "USD".into(),
        }],
        ..Default::default()
    })
    .unwrap();

    // Verify existing failing assertion diagnostic is active
    assert!(ledger.validate_strict().is_err());
    let before_diags = ledger.diagnostics();
    let before_assertions = ledger.balance_assertions().len();
    let before_txs = ledger.live_tx_count();
    let before_cps = ledger.resolved_checkpoints();

    // 1) Inserting an assertion expecting i128::MIN causes `actual - i128::MIN` overflow -> Err!
    let overflow_ba = RawBalanceAssertion {
        id: EntityId::new(3).unwrap(),
        date: d(2026, 5, 15),
        account: "Assets:Bank:USD".into(),
        amount: ExactDecimal::new(i128::MIN, 0).unwrap(),
        currency: "USD".into(),
    };
    let err = ledger
        .apply_delta(LedgerDelta::InsertBalanceAssertion(overflow_ba))
        .unwrap_err();
    assert_eq!(err[0].code, DiagnosticCode::ArithmeticOverflow);

    // State & existing diagnostics MUST remain 100% intact!
    assert_eq!(ledger.balance_assertions().len(), before_assertions);
    assert_eq!(ledger.diagnostics(), before_diags);
    assert!(ledger.validate_strict().is_err());
    // Rejected ID 3 must NOT have leaked into entity_ids!
    assert!(ledger
        .apply_delta(LedgerDelta::InsertBalanceAssertion(RawBalanceAssertion {
            id: EntityId::new(3).unwrap(),
            date: d(2026, 5, 15),
            account: "Assets:Bank:USD".into(),
            amount: ExactDecimal::parse("10.00").unwrap(),
            currency: "USD".into(),
        }))
        .is_ok());

    // 2) Inserting a tx that overflows an assertion on a later date -> Err with zero mutation!
    let snap_txs = ledger.live_tx_count();
    let snap_diags = ledger.diagnostics();
    let snap_cps = ledger.resolved_checkpoints();
    let huge_tx = RawTransaction {
        id: EntityId::new(4).unwrap(),
        date: d(2026, 5, 12),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "huge".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Bank:USD".into(),
                amount: ExactDecimal::new(i128::MAX, 0).unwrap().into(),
                currency: "USD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Equity:Opening".into(),
                amount: ExactDecimal::new(-i128::MAX, 0).unwrap().into(),
                currency: "USD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    };
    let err2 = ledger
        .apply_delta(LedgerDelta::InsertTransaction(huge_tx))
        .unwrap_err();
    assert_eq!(err2[0].code, DiagnosticCode::ArithmeticOverflow);
    assert_eq!(ledger.live_tx_count(), snap_txs);
    assert_eq!(ledger.diagnostics(), snap_diags);
    assert_eq!(ledger.resolved_checkpoints(), snap_cps);
    assert_eq!(before_txs, 1);
    assert_eq!(before_cps.len(), 1);
}

/// P1-2: Deleting/updating the last exchange for a currency prunes implicit `Equity:Trading:<CCY>`
/// (keeping incremental state 100% reloadable) and rejects if an assertion still depends on it.
#[test]
fn regression_p1_2_last_exchange_implicit_trading_lifecycle_parity() {
    let mut ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(10).unwrap(),
            date: d(2026, 5, 10),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "fx".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-100.00", "USD"),
                posting("Assets:Bank:CNY", "720.00", "CNY"),
            ],
        }],
        ..Default::default()
    })
    .unwrap();

    // Add assertion on implicit Equity:Trading:USD
    ledger
        .apply_delta(LedgerDelta::InsertBalanceAssertion(RawBalanceAssertion {
            id: EntityId::new(11).unwrap(),
            date: d(2026, 5, 10),
            account: "Equity:Trading:USD".into(),
            amount: ExactDecimal::parse("100.00").unwrap(),
            currency: "USD".into(),
        }))
        .unwrap();

    // Deleting the last exchange while assertion depends on Equity:Trading:USD MUST be rejected!
    let err = ledger
        .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(10).unwrap()))
        .unwrap_err();
    assert_eq!(err[0].code, DiagnosticCode::UnknownAccount);
    assert!(ledger.account_by_name("Equity:Trading:USD").is_some());

    // After removing the assertion, deleting the last exchange prunes Equity:Trading:USD & CNY!
    ledger
        .apply_delta(LedgerDelta::DeleteBalanceAssertion(EntityId::new(11).unwrap()))
        .unwrap();
    ledger
        .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(10).unwrap()))
        .unwrap();
    assert!(ledger.account_by_name("Equity:Trading:USD").is_none());
    assert!(ledger.account_by_name("Equity:Trading:CNY").is_none());
    assert!(ledger
        .account_tree()
        .node_by_name("Equity:Trading:USD")
        .is_none());

    // Reload round-trip MUST succeed cleanly!
    let reloaded = Ledger::build(ledger.to_raw_data()).unwrap();
    assert_eq!(
        reloaded.account_tree().nodes().len(),
        ledger.account_tree().nodes().len()
    );
}

/// P1-3: Supplied `auto_trading` legs cannot inject unrelated currencies, duplicate legs, or payee/tag/memo metadata.
#[test]
fn regression_p1_3_supplied_auto_trading_strict_validation() {
    // 1) Extra cancelling JPY auto_trading legs with payee must be rejected!
    let injected = LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 5, 15),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "injected jpy".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-100.00", "USD"),
                posting("Assets:Bank:CNY", "720.00", "CNY"),
                RawPosting {
                    account: "Equity:Trading:USD".into(),
                    amount: PostingAmount::parse("100.00").unwrap(),
                    currency: "USD".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
                RawPosting {
                    account: "Equity:Trading:CNY".into(),
                    amount: PostingAmount::parse("-720.00").unwrap(),
                    currency: "CNY".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
                RawPosting {
                    account: "Equity:Trading:JPY".into(),
                    amount: PostingAmount::parse("900").unwrap(),
                    currency: "JPY".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
                RawPosting {
                    account: "Equity:Trading:JPY".into(),
                    amount: PostingAmount::parse("-900").unwrap(),
                    currency: "JPY".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
            ],
        }],
        ..Default::default()
    };
    let errs = Ledger::build(injected).unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.code == DiagnosticCode::InvalidAutoTradingPosting));

    // 2) Metadata (payee/tags/memo) on an auto_trading leg must be rejected!
    let with_meta = LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(2).unwrap(),
            date: d(2026, 5, 15),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "auto with payee".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-100.00", "USD"),
                posting("Assets:Bank:CNY", "720.00", "CNY"),
                RawPosting {
                    account: "Equity:Trading:USD".into(),
                    amount: PostingAmount::parse("100.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("EvilVendor".into()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
                RawPosting {
                    account: "Equity:Trading:CNY".into(),
                    amount: PostingAmount::parse("-720.00").unwrap(),
                    currency: "CNY".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: true,
                },
            ],
        }],
        ..Default::default()
    };
    let errs2 = Ledger::build(with_meta).unwrap_err();
    assert!(errs2
        .iter()
        .any(|e| e.code == DiagnosticCode::InvalidAutoTradingPosting));
}

/// P1-4: Explicit user `RawAccount` declaration in `Equity:Trading` or `Equity:Trading:*` must be rejected.
#[test]
fn regression_p1_4_reject_manual_trading_account_declaration() {
    for bad_name in ["Equity:Trading", "Equity:Trading:USD"] {
        let mut accs = base_accounts();
        accs.push(RawAccount {
            name: bad_name.into(),
            root_type: AccountType::Equity,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        });
        let errs = Ledger::build(LedgerData {
            accounts: accs,
            ..Default::default()
        })
        .unwrap_err();
        assert!(
            errs.iter()
                .any(|e| e.code == DiagnosticCode::ReservedTradingAccount),
            "expected ReservedTradingAccount for {bad_name}"
        );
    }
}

/// P1-5: Currency codes must consist strictly of ASCII uppercase letters `[A-Z]` only.
#[test]
fn regression_p1_5_strict_currency_grammar() {
    for bad_ccy in [
        "usd", "Usd", "USD1", "USD.ALT", "USD_HK", "USD-ALT", "USD:ALT", "USD CNY", " USD", ":USD",
        "",
    ] {
        let data = LedgerData {
            accounts: base_accounts(),
            transactions: vec![RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 15),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "bad ccy".into(),
                postings: vec![
                    posting("Assets:Cash", "10.00", bad_ccy),
                    posting("Equity:Opening", "-10.00", bad_ccy),
                ],
            }],
            ..Default::default()
        };
        let errs = Ledger::build(data).unwrap_err();
        assert!(
            errs.iter().any(|e| matches!(
                e.code,
                DiagnosticCode::InvalidCurrencyCode | DiagnosticCode::EmptyCurrency
            )),
            "expected invalid currency diagnostic for {bad_ccy:?}"
        );
    }
}

/// P1-6: Conflicting same-day FX quotes rejected deterministically in both `build` and `update_fx_rates`.
#[test]
fn regression_p1_6_conflicting_same_day_fx_rejected() {
    let conflicting = vec![
        RawFxRate {
            date: d(2026, 5, 1),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.10").unwrap(),
            source: None,
        },
        RawFxRate {
            date: d(2026, 5, 1),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.25").unwrap(),
            source: None,
        },
    ];
    let errs = Ledger::build(LedgerData {
        accounts: base_accounts(),
        fx_rates: conflicting.clone(),
        ..Default::default()
    })
    .unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.code == DiagnosticCode::ConflictingFxRate));

    let mut ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        ..Default::default()
    })
    .unwrap();
    let errs2 = ledger.update_fx_rates(&conflicting).unwrap_err();
    assert!(errs2
        .iter()
        .any(|e| e.code == DiagnosticCode::ConflictingFxRate));

    // Identical duplicate is deduplicated cleanly
    let dup_ok = vec![conflicting[0].clone(), conflicting[0].clone()];
    ledger.update_fx_rates(&dup_ok).unwrap();
    assert_eq!(ledger.fx_rates().len(), 1);
}

/// P2-2, P2-5, P2-6, P2-7, P2-9 regressions: overview Net Worth reconciliation, fuzzy search deletion,
/// empty `allowed_currencies = Some([])`, unregistered `tx.project`, `AccountBalance::sub_amount(MIN, MIN)`,
/// `month_end_date(NaiveDate::MAX)`, and `IdGenerator` 23:59:59 burst rollover!
#[test]
fn regression_p2_suite() {
    // P2-2: Displayed Net Worth reconciles with displayed Assets - displayed Liabilities even on 0.006/0.004 rounding
    let ov_ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![
            RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "asset".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "100.006", "USD"),
                    posting("Equity:Opening", "-100.006", "USD"),
                ],
            },
            RawTransaction {
                id: EntityId::new(2).unwrap(),
                date: d(2026, 5, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "liab".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-0.004", "USD"),
                    posting("Expenses:Food:Groceries", "0.004", "USD"),
                ],
            },
        ],
        ..Default::default()
    })
    .unwrap();
    let ov = compute_overview(
        &ov_ledger,
        d(2026, 5, 1),
        d(2026, 5, 1),
        d(2026, 5, 31),
        &ValuationConfig::new("USD", 2),
    )
    .unwrap();
    // Assets rounds to 100.01, Liabilities rounds to 0.00 -> Net Worth MUST reconcile to 100.01!
    assert_eq!(ov.assets_valued.amount, Some(WireDecimal("100.01".into())));
    assert_eq!(
        ov.liabilities_valued.amount,
        Some(WireDecimal("0.00".into()))
    );
    assert_eq!(
        ov.net_worth_valued.amount,
        Some(WireDecimal("100.01".into()))
    );

    // P2-5: Deleting the last transaction referencing OldVendor removes OldVendor from fuzzy search
    let mut fz_ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 5, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec!["temp-tag".into()],
            memo: "temp memo".into(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:USD".into(),
                    amount: PostingAmount::parse("-10.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("OldVendor".into()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                posting("Expenses:Food:Groceries", "10.00", "USD"),
            ],
        }],
        ..Default::default()
    })
    .unwrap();
    assert!(!fz_ledger.fuzzy_search("OldVendor", 10).is_empty());
    assert!(!fz_ledger.fuzzy_search("temp-tag", 10).is_empty());
    fz_ledger
        .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(1).unwrap()))
        .unwrap();
    assert!(fz_ledger.fuzzy_search("OldVendor", 10).is_empty());
    assert!(fz_ledger.fuzzy_search("temp-tag", 10).is_empty());

    // P2-6a: Empty `allowed_currencies = Some([])` rejects postings & assertions
    let mut accs = base_accounts();
    accs.push(RawAccount {
        name: "Assets:Locked".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec![]),
        on_budget: false,
        favourite: false,
    });
    let errs_empty_wl = Ledger::build(LedgerData {
        accounts: accs.clone(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 5, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "blocked".into(),
            postings: vec![
                posting("Assets:Locked", "10.00", "USD"),
                posting("Equity:Opening", "-10.00", "USD"),
            ],
        }],
        ..Default::default()
    })
    .unwrap_err();
    assert!(errs_empty_wl
        .iter()
        .any(|e| e.code == DiagnosticCode::CurrencyNotAllowed));

    // P2-6b: Unregistered `tx.project` name rejected with UnknownProject
    let errs_ghost = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(1).unwrap(),
            date: d(2026, 5, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: Some("GhostProject".into()),
            tags: vec![],
            memo: "ghost".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-10.00", "USD"),
                posting("Expenses:Food:Groceries", "10.00", "USD"),
            ],
        }],
        ..Default::default()
    })
    .unwrap_err();
    assert!(errs_ghost
        .iter()
        .any(|e| e.code == DiagnosticCode::UnknownProject));

    // P2-7a: AccountBalance::sub_amount(i128::MIN, i128::MIN) == 0 without overflow
    let mut bal = AccountBalance::from_single(CurrencyId(0), ExactDecimal::new(i128::MIN, 0).unwrap());
    bal.sub_amount(CurrencyId(0), ExactDecimal::new(i128::MIN, 0).unwrap())
        .unwrap();
    assert!(bal.is_empty());

    // P2-7b: month_end_date handles NaiveDate::MAX year cleanly without panic
    assert_eq!(month_end_date(NaiveDate::MAX.year(), 12), NaiveDate::MAX);

    // P2-9: IdGenerator 1005-ID burst at 2026-12-31 23:59:59 rolls cleanly into 2027-01-01 00:00:00
    let mut gen = IdGenerator::with_seed(42);
    let mut seen = BTreeSet::new();
    let mut prev = 0u64;
    for _ in 0..1005 {
        let id = gen.next_at(d(2026, 12, 31), 86_399).unwrap().raw();
        assert!(id <= MAX_SAFE_JS_INT);
        assert!(id > prev);
        assert!(seen.insert(id));
        // Validate embedded SSSSS field is always strictly in 0..=86399!
        let secs = (id / 1_000) % 100_000;
        assert!(secs < 86_400, "invalid day seconds {secs} in id {id}");
        prev = id;
    }
    // Last ID rolled cleanly to 2027-01-01!
    assert_eq!(prev / 100_000_000, 2027_0101);
}

/// Regressions for Round-2 review #23 (remaining P1-5 + 4 P2 items).
#[test]
fn regression_round2_p1_and_p2_suite() {
    // 1. P1-5: `trading_account_currency` strictly validates canonical leaf names,
    //    while `is_reserved_trading_account_name` guards the entire `Equity:Trading` namespace.
    assert_eq!(trading_account_currency("Equity:Trading:USD"), Some("USD"));
    for invalid_leaf in [
        "Equity:Trading:A:B",
        "Equity:Trading:USD:ALT",
        "Equity:Trading:",
        "Equity:Trading",
        "Equity:Trading:USD CNY",
        "Equity:Opening",
    ] {
        assert_eq!(
            trading_account_currency(invalid_leaf),
            None,
            "unexpected valid trading leaf for {invalid_leaf:?}"
        );
    }
    assert!(is_reserved_trading_account_name("Equity:Trading:A:B"));
    assert!(is_reserved_trading_account_name("Equity:Trading"));
    assert!(!is_reserved_trading_account_name("Equity:Opening"));

    // P1-5: `FxBook::try_new` / `value_balance` / `compute_overview` enforce currency grammar
    let mut syms = SymbolTable::new();
    let bad_ccy = syms.intern_currency("USD:ALT");
    let cny = syms.intern_currency("CNY");
    let dt = d(2026, 5, 1);
    let bad_rates = vec![FxRate {
        date: dt,
        base_currency: bad_ccy,
        quote_currency: cny,
        rate: ExactDecimal::parse("7.20").unwrap(),
    }];
    assert_eq!(
        FxBook::try_new(&syms, &bad_rates).unwrap_err().code,
        DiagnosticCode::InvalidCurrencyCode
    );
    // `value_balance` never matches malformed target/source currency codes
    let fx_empty = FxBook::try_new(&syms, &[]).unwrap();
    let bad_bal = AccountBalance::from_single(bad_ccy, ExactDecimal::parse("10").unwrap());
    let unvalued = fx_empty
        .value_balance(&bad_bal, dt, &ValuationConfig::new("CNY", 2))
        .unwrap();
    assert_eq!(unvalued.amount, None);
    assert!(matches!(unvalued.status, ValuationStatus::Unvalued { .. }));
    assert!(matches!(
        fx_empty.value_balance(&bad_bal, dt, &ValuationConfig::new("USD:ALT", 2)),
        Err(DecimalError::InvalidFormat(_))
    ));
    assert!(matches!(
        fx_empty.value_balance(&AccountBalance::empty(), dt, &ValuationConfig::new("", 2)),
        Err(DecimalError::InvalidFormat(_))
    ));

    // 2. P2-1: Reconciled Net Worth & Net Savings preserve stale FX provenance from Assets/Liabilities/Income/Expenses
    let stale_ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![
            RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "asset +100 USD".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "100.00", "USD"),
                    posting("Income:Salary", "-100.00", "USD"),
                ],
            },
            RawTransaction {
                id: EntityId::new(2).unwrap(),
                date: d(2026, 5, 20),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: None,
                tags: vec![],
                memo: "liab -100 USD (cancels raw USD net worth!)".into(),
                postings: vec![
                    posting("Liabilities:Card:Chase", "-100.00", "USD"),
                    posting("Expenses:Food:Groceries", "100.00", "USD"),
                ],
            },
        ],
        fx_rates: vec![RawFxRate {
            date: d(2026, 5, 1), // 19 days stale relative to 2026-05-20!
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.20").unwrap(),
            source: None,
        }],
        ..Default::default()
    })
    .unwrap();
    // Malformed target_currency rejected by compute_overview
    assert!(matches!(
        compute_overview(
            &stale_ledger,
            d(2026, 5, 20),
            d(2026, 5, 1),
            d(2026, 5, 31),
            &ValuationConfig::new("CNY:BAD", 2),
        ),
        Err(DecimalError::InvalidFormat(_))
    ));
    let ov = compute_overview(
        &stale_ledger,
        d(2026, 5, 20),
        d(2026, 5, 1),
        d(2026, 5, 31),
        &ValuationConfig::new("CNY", 2),
    )
    .unwrap();
    assert_eq!(ov.net_worth_valued.amount, Some(WireDecimal("0.00".into())));
    assert_eq!(
        ov.net_worth_valued.status,
        ValuationStatus::Stale {
            oldest_quote_date: d(2026, 5, 1),
            stale_currencies: vec!["USD".into()],
        }
    );
    assert_eq!(
        ov.period_net_savings_valued.status,
        ValuationStatus::Stale {
            oldest_quote_date: d(2026, 5, 1),
            stale_currencies: vec!["USD".into()],
        }
    );

    // 3. P2-2: Explicit `project: Some("")` or `Some("  ")` rejected with UnknownProject
    for empty_proj in ["", "   "] {
        let errs = Ledger::build(LedgerData {
            accounts: base_accounts(),
            transactions: vec![RawTransaction {
                id: EntityId::new(1).unwrap(),
                date: d(2026, 5, 1),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project: Some(empty_proj.into()),
                tags: vec![],
                memo: "empty project".into(),
                postings: vec![
                    posting("Assets:Bank:USD", "-10.00", "USD"),
                    posting("Expenses:Food:Groceries", "10.00", "USD"),
                ],
            }],
            ..Default::default()
        })
        .unwrap_err();
        assert!(
            errs.iter().any(|e| e.code == DiagnosticCode::UnknownProject),
            "expected UnknownProject for project={empty_proj:?}"
        );
    }

    // 4. P2-3: Mixed-scale multi-currency portfolio valuation stays exact with GCD/divisibility reduction
    let mut big_syms = SymbolTable::new();
    let eur = big_syms.intern_currency("EUR");
    let mut big_rates = Vec::new();
    let mut big_bal = AccountBalance::empty();
    // 200 distinct currencies with varying scales (1..=6), each worth 0.015 EUR -> exact total 3.00 EUR
    for i in 0..200u32 {
        let c1 = (b'A' + (i / 26) as u8) as char;
        let c2 = (b'A' + (i % 26) as u8) as char;
        let code = format!("C{c1}{c2}");
        let cid = big_syms.intern_currency(&code);
        let scale = (i % 6) + 1;
        let denom = 10_i128.pow(scale);
        let amt = ExactDecimal::new(denom, scale as u8).unwrap(); // exact 1.000... at varying scales
        big_bal.add_amount(cid, amt).unwrap();
        big_rates.push(FxRate {
            date: dt,
            base_currency: cid,
            quote_currency: eur,
            rate: ExactDecimal::parse("0.015").unwrap(),
        });
    }
    let big_fx = FxBook::try_new(&big_syms, &big_rates).unwrap();
    let big_val = big_fx
        .value_balance(&big_bal, dt, &ValuationConfig::new("EUR", 2))
        .unwrap();
    assert_eq!(big_val.amount, Some(WireDecimal("3.00".into())));

    // 5. P2-4: Tail-append updates fuzzy search incrementally and matches full rebuild 100%
    let mut tail_ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        projects: vec![RawProject {
            name: "Project 1".into(),
            status: ledger_core::ProjectStatus::Active,
            start_date: None,
            end_date: None,
            description: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let stats = tail_ledger
        .apply_delta(LedgerDelta::InsertTransaction(RawTransaction {
            id: EntityId::new(100).unwrap(),
            date: d(2026, 6, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: Some("Project 1".into()),
            tags: vec!["tx-tag-1".into()],
            memo: "TailAppendMemo".into(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:USD".into(),
                    amount: PostingAmount::parse("-25.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("FreshTailVendor".into()),
                    tags: vec!["post-tag-1".into()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                posting("Expenses:Food:Groceries", "25.00", "USD"),
            ],
        }))
        .unwrap();
    assert!(stats.used_tail_fast_path);
    let full_tail = Ledger::build(tail_ledger.to_raw_data()).unwrap();
    for q in ["FreshTailVendor", "tx-tag-1", "post-tag-1", "TailAppendMemo", "Project 1"] {
        assert_eq!(tail_ledger.fuzzy_search(q, 10), full_tail.fuzzy_search(q, 10));
        assert!(!tail_ledger.fuzzy_search(q, 10).is_empty());
    }
}

// ---------------------------------------------------------------------------
// Property Tests (Phase 0 Exit Gates §7.2 + Independent Reference Model P2-8)
// ---------------------------------------------------------------------------

use chrono::Datelike;

fn assert_global_currency_conservation(ledger: &Ledger, date: NaiveDate) {
    let bals = ledger.resolved_balances_at(date).unwrap();
    let mut sum_by_ccy: HashMap<String, ExactDecimal> = HashMap::new();
    for acc_map in bals.values() {
        for (ccy, amt) in acc_map {
            let entry = sum_by_ccy.entry(ccy.clone()).or_insert(ExactDecimal::ZERO);
            *entry = entry.checked_add(*amt).unwrap();
        }
    }
    for (ccy, total) in sum_by_ccy {
        assert!(
            total.is_zero(),
            "global conservation violated for currency {ccy} on {date}: sum = {total}"
        );
    }
}

type NormalizedAssertion = (
    EntityId,
    NaiveDate,
    String,
    String,
    ExactDecimal,
    ExactDecimal,
    ExactDecimal,
    bool,
);

fn normalized_assertions(results: &[BalanceAssertionResult]) -> Vec<NormalizedAssertion> {
    results
        .iter()
        .map(|r| {
            (
                r.id,
                r.date,
                r.account_name.clone(),
                r.currency_code.clone(),
                r.expected,
                r.actual,
                r.difference,
                r.passed,
            )
        })
        .collect()
}

/// Apply a `LedgerDelta` directly to an independent raw `LedgerData` model (NO reliance on `inc.to_raw_data()`).
fn apply_delta_to_reference_data(data: &mut LedgerData, delta: &LedgerDelta) {
    match delta {
        LedgerDelta::InsertTransaction(tx) => data.transactions.push(tx.clone()),
        LedgerDelta::UpdateTransaction(tx) => {
            data.transactions.retain(|t| t.id != tx.id);
            data.transactions.push(tx.clone());
        }
        LedgerDelta::DeleteTransaction(id) => {
            data.transactions.retain(|t| t.id != *id);
        }
        LedgerDelta::InsertBalanceAssertion(ba) => data.balance_assertions.push(ba.clone()),
        LedgerDelta::UpdateBalanceAssertion(ba) => {
            data.balance_assertions.retain(|b| b.id != ba.id);
            data.balance_assertions.push(ba.clone());
        }
        LedgerDelta::DeleteBalanceAssertion(id) => {
            data.balance_assertions.retain(|b| b.id != *id);
        }
    }
}

fn assert_ledgers_equivalent(inc: &Ledger, full: &Ledger, probe_dates: &[NaiveDate]) {
    // 1. Canonical transaction order matches
    let inc_txs: Vec<(EntityId, NaiveDate)> =
        inc.live_transactions().map(|t| (t.id, t.date)).collect();
    let full_txs: Vec<(EntityId, NaiveDate)> =
        full.live_transactions().map(|t| (t.id, t.date)).collect();
    assert_eq!(inc_txs, full_txs, "canonical transaction ordering diverged");

    // 2. Account-tree membership & Euler intervals match
    let inc_tree_nodes: Vec<(&str, u32, u32)> = inc
        .account_tree()
        .nodes()
        .iter()
        .map(|n| (n.name.as_str(), n.enter, n.exit))
        .collect();
    let full_tree_nodes: Vec<(&str, u32, u32)> = full
        .account_tree()
        .nodes()
        .iter()
        .map(|n| (n.name.as_str(), n.enter, n.exit))
        .collect();
    assert_eq!(
        inc_tree_nodes, full_tree_nodes,
        "account tree membership / Euler intervals diverged"
    );

    // 3. All monthly checkpoints match bit-for-bit
    assert_eq!(
        inc.resolved_checkpoints(),
        full.resolved_checkpoints(),
        "monthly checkpoints diverged between Incremental and Full recompute"
    );

    // 4. Point-in-time balances match across all probe dates + global currency conservation == 0
    for &dt in probe_dates {
        let expected = full.live_transactions().filter(|tx| tx.date <= dt).fold(
            (0, 0),
            |(total, pending), tx| {
                (total + 1, pending + u32::from(tx.status == TransactionStatus::Pending))
            },
        );
        assert_eq!(inc.count_transactions_in_range(None, dt), expected);
        assert_eq!(
            inc.resolved_balances_at(dt).unwrap(),
            full.resolved_balances_at(dt).unwrap(),
            "point-in-time balances diverged on {dt}"
        );
        assert_global_currency_conservation(inc, dt);
    }

    // 5. End-of-Day BalanceAssertion evaluations match
    assert_eq!(
        normalized_assertions(inc.balance_assertion_results()),
        normalized_assertions(full.balance_assertion_results()),
        "balance assertion results diverged"
    );

    // 6. Inverted index query results match
    for filter in [
        RegisterFilter {
            account_prefix: Some("Expenses".into()),
            ..Default::default()
        },
        RegisterFilter {
            payee: Some("Costco".into()),
            ..Default::default()
        },
        RegisterFilter {
            tag: Some("tag-a".into()),
            tag_scope: TagFilterScope::Effective,
            ..Default::default()
        },
        RegisterFilter {
            tag: Some("tag-b".into()),
            tag_scope: TagFilterScope::Posting,
            ..Default::default()
        },
        RegisterFilter {
            project: Some("Project 1".into()),
            ..Default::default()
        },
    ] {
        let inc_ids: Vec<EntityId> = inc
            .query_transactions(&filter)
            .into_iter()
            .map(|i| inc.transaction(i).unwrap().id)
            .collect();
        let full_ids: Vec<EntityId> = full
            .query_transactions(&filter)
            .into_iter()
            .map(|i| full.transaction(i).unwrap().id)
            .collect();
        assert_eq!(inc_ids, full_ids, "query results diverged for {filter:?}");
    }

    // 7. Fuzzy search results match (proves deleted payees/tags/trading accounts are pruned!)
    for q in ["Costco", "Wise", "tag-a", "tag-b", "Trading", "tx-", "updated"] {
        assert_eq!(
            inc.fuzzy_search(q, 20),
            full.fuzzy_search(q, 20),
            "fuzzy search diverged for query {q:?}"
        );
    }
}

#[derive(Clone, Debug)]
enum RandomOp {
    InsertStandard {
        day_offset: u16,
        cents: i64,
        ccy_usd: bool,
        payee_idx: u8,
        tag_idx: u8,
        with_project: bool,
    },
    InsertExchange {
        day_offset: u16,
        usd_cents: u32,
        cny_cents: u32,
    },
    UpdateExisting {
        target_slot: usize,
        new_day_offset: u16,
        new_cents: i64,
    },
    DeleteExisting {
        target_slot: usize,
    },
    InsertAssertion {
        day_offset: u16,
        cents: i64,
    },
    UpdateAssertion {
        target_slot: usize,
        new_day_offset: u16,
        new_cents: i64,
    },
    DeleteAssertion {
        target_slot: usize,
    },
}

fn arb_op() -> impl Strategy<Value = RandomOp> {
    prop_oneof![
        4 => (0u16..365, -50_000i64..=50_000, any::<bool>(), 0u8..3, 0u8..3, any::<bool>())
            .prop_filter("non-zero cents", |(_, c, ..)| *c != 0)
            .prop_map(|(day_offset, cents, ccy_usd, payee_idx, tag_idx, with_project)| {
                RandomOp::InsertStandard {
                    day_offset,
                    cents,
                    ccy_usd,
                    payee_idx,
                    tag_idx,
                    with_project,
                }
            }),
        2 => (0u16..365, 100u32..50_000, 500u32..350_000)
            .prop_map(|(day_offset, usd_cents, cny_cents)| RandomOp::InsertExchange {
                day_offset,
                usd_cents,
                cny_cents,
            }),
        3 => (0usize..32, 0u16..365, -50_000i64..=50_000)
            .prop_filter("non-zero cents", |(_, _, c)| *c != 0)
            .prop_map(|(target_slot, new_day_offset, new_cents)| RandomOp::UpdateExisting {
                target_slot,
                new_day_offset,
                new_cents,
            }),
        2 => (0usize..32).prop_map(|target_slot| RandomOp::DeleteExisting { target_slot }),
        2 => (0u16..365, -100_000i64..=100_000)
            .prop_map(|(day_offset, cents)| RandomOp::InsertAssertion { day_offset, cents }),
        2 => (0usize..16, 0u16..365, -100_000i64..=100_000)
            .prop_map(|(target_slot, new_day_offset, new_cents)| RandomOp::UpdateAssertion {
                target_slot,
                new_day_offset,
                new_cents,
            }),
        1 => (0usize..16).prop_map(|target_slot| RandomOp::DeleteAssertion { target_slot }),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// Phase 0 Exit Gate 1: ExactDecimal zero silent rounding, exact invertibility,
    /// numeric Eq/Ord invariance across trailing zeros, and explicit overflow error.
    #[test]
    fn prop_exact_decimal_zero_rounding_and_scale_invariance(
        m1 in -1_000_000_000_000i128..=1_000_000_000_000i128,
        s1 in 0u8..=MAX_SCALE,
        m2 in -1_000_000_000_000i128..=1_000_000_000_000i128,
        s2 in 0u8..=MAX_SCALE,
        extra_zeros in 0u8..=4,
    ) {
        let a = ExactDecimal::new(m1, s1).unwrap();
        let b = ExactDecimal::new(m2, s2).unwrap();

        let s = a.to_string();
        let reparsed = ExactDecimal::parse(&s).unwrap();
        prop_assert_eq!(reparsed, a);
        prop_assert_eq!(reparsed.scale(), a.scale());

        if let Ok(sum) = a.checked_add(b) {
            prop_assert_eq!(sum, b.checked_add(a).unwrap());
            prop_assert_eq!(sum.checked_sub(b).unwrap(), a);
            prop_assert_eq!(sum.checked_sub(a).unwrap(), b);
        }

        if s1 + extra_zeros <= MAX_SCALE {
            if let Some(scaled_m) = m1.checked_mul(10_i128.pow(extra_zeros as u32)) {
                let a_padded = ExactDecimal::new(scaled_m, s1 + extra_zeros).unwrap();
                prop_assert_eq!(a, a_padded);
                prop_assert_eq!(a.cmp(&b), a_padded.cmp(&b));
            }
        }
    }

    #[test]
    fn prop_exact_decimal_extreme_overflow_never_rounds(offset in 0i128..1_000_000) {
        let huge = ExactDecimal::new(i128::MAX - offset, 0).unwrap();
        let tiny = ExactDecimal::new(1, 18).unwrap();
        prop_assert_eq!(huge.checked_add(tiny), Err(DecimalError::ArithmeticOverflow));
        prop_assert_eq!(huge.checked_sub(tiny), Err(DecimalError::ArithmeticOverflow));
    }

    /// Phase 0 Exit Gate 2: Golden Invariant against an INDEPENDENT `LedgerData` reference model:
    /// `IncrementalRecompute(S, delta) == FullRecompute(Apply(ref_data, delta))`
    /// plus reload round-trip `Ledger::build(inc.to_raw_data()) == FullRecompute`!
    #[test]
    fn prop_incremental_equals_full_recompute(ops in prop::collection::vec(arb_op(), 1..35)) {
        let start = d(2026, 1, 1);
        let probe_dates = [
            d(2025, 12, 31),
            d(2026, 1, 15),
            d(2026, 1, 31),
            d(2026, 3, 20),
            d(2026, 6, 30),
            d(2026, 9, 15),
            d(2026, 12, 31),
        ];

        let mut ref_data = LedgerData {
            accounts: base_accounts(),
            projects: vec![RawProject {
                name: "Project 1".into(),
                status: ledger_core::ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            }],
            ..Default::default()
        };
        let mut inc = Ledger::build(ref_data.clone()).unwrap();
        let mut staged = inc.clone();

        let mut next_id: u64 = 2_026_010_100_001_000;
        let payees = [None, Some("Costco"), Some("Wise")];
        let tags = [None, Some("tag-a"), Some("tag-b")];

        for op in ops {
            let delta = match op {
                RandomOp::InsertStandard {
                    day_offset,
                    cents,
                    ccy_usd,
                    payee_idx,
                    tag_idx,
                    with_project,
                } => {
                    next_id += 1;
                    assert!(next_id <= MAX_SAFE_JS_INT);
                    let date = start + chrono::Duration::days(day_offset as i64);
                    let amt = ExactDecimal::new(cents as i128, 2).unwrap();
                    let neg = amt.checked_neg().unwrap();
                    let (src, dst, ccy) = if ccy_usd {
                        ("Assets:Bank:USD", "Expenses:Food:Groceries", "USD")
                    } else {
                        ("Assets:Bank:CNY", "Expenses:Home:Supplies", "CNY")
                    };
                    let payee = payees[payee_idx as usize].map(str::to_owned);
                    let tag_vec = tags[tag_idx as usize]
                        .map(|t| vec![t.to_owned()])
                        .unwrap_or_default();

                    LedgerDelta::InsertTransaction(RawTransaction {
                        id: EntityId::new(next_id).unwrap(),
                        date,
                        kind: TransactionKind::Standard,
                        status: TransactionStatus::Cleared,
                        seq: None,
                        project: if with_project {
                            Some("Project 1".into())
                        } else {
                            None
                        },
                        tags: if tag_idx == 1 {
                            vec!["tag-a".into()]
                        } else {
                            vec![]
                        },
                        memo: format!("tx-{next_id}"),
                        postings: vec![
                            RawPosting {
                                account: src.into(),
                                amount: neg.into(),
                                currency: ccy.into(),
                                payee: payee.clone(),
                                tags: vec![],
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                            RawPosting {
                                account: dst.into(),
                                amount: amt.into(),
                                currency: ccy.into(),
                                payee,
                                tags: tag_vec,
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                        ],
                    })
                }
                RandomOp::InsertExchange {
                    day_offset,
                    usd_cents,
                    cny_cents,
                } => {
                    next_id += 1;
                    let date = start + chrono::Duration::days(day_offset as i64);
                    let usd_out = ExactDecimal::new(-(usd_cents as i128), 2).unwrap();
                    let cny_in = ExactDecimal::new(cny_cents as i128, 2).unwrap();
                    LedgerDelta::InsertTransaction(RawTransaction {
                        id: EntityId::new(next_id).unwrap(),
                        date,
                        kind: TransactionKind::Exchange,
                        status: TransactionStatus::Cleared,
                        seq: None,
                        project: None,
                        tags: vec![],
                        memo: format!("fx-{next_id}"),
                        postings: vec![
                            RawPosting {
                                account: "Assets:Bank:USD".into(),
                                amount: usd_out.into(),
                                currency: "USD".into(),
                                payee: Some("Wise".into()),
                                tags: vec![],
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                            RawPosting {
                                account: "Assets:Bank:CNY".into(),
                                amount: cny_in.into(),
                                currency: "CNY".into(),
                                payee: Some("Wise".into()),
                                tags: vec![],
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                        ],
                    })
                }
                RandomOp::UpdateExisting {
                    target_slot,
                    new_day_offset,
                    new_cents,
                } => {
                    if inc.live_tx_count() == 0 {
                        continue;
                    }
                    let idx = target_slot % inc.live_tx_count();
                    let id = inc.live_transactions().nth(idx).unwrap().id;
                    let new_date = start + chrono::Duration::days(new_day_offset as i64);
                    let amt = ExactDecimal::new(new_cents as i128, 2).unwrap();
                    let neg = amt.checked_neg().unwrap();
                    LedgerDelta::UpdateTransaction(RawTransaction {
                        id,
                        date: new_date,
                        kind: TransactionKind::Standard,
                        status: TransactionStatus::Pending,
                        seq: None,
                        project: Some("Project 1".into()),
                        tags: vec!["tag-a".into()],
                        memo: format!("updated-{id}"),
                        postings: vec![
                            RawPosting {
                                account: "Assets:Bank:USD".into(),
                                amount: neg.into(),
                                currency: "USD".into(),
                                payee: Some("Costco".into()),
                                tags: vec![],
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                            RawPosting {
                                account: "Expenses:Food:Groceries".into(),
                                amount: amt.into(),
                                currency: "USD".into(),
                                payee: Some("Costco".into()),
                                tags: vec!["tag-b".into()],
                                links: vec![],
                                memo: None,
                                auto_trading: false,
                            },
                        ],
                    })
                }
                RandomOp::DeleteExisting { target_slot } => {
                    if inc.live_tx_count() == 0 {
                        continue;
                    }
                    let idx = target_slot % inc.live_tx_count();
                    let id = inc.live_transactions().nth(idx).unwrap().id;
                    LedgerDelta::DeleteTransaction(id)
                }
                RandomOp::InsertAssertion { day_offset, cents } => {
                    next_id += 1;
                    let date = start + chrono::Duration::days(day_offset as i64);
                    LedgerDelta::InsertBalanceAssertion(RawBalanceAssertion {
                        id: EntityId::new(next_id).unwrap(),
                        date,
                        account: "Assets:Bank:USD".into(),
                        amount: ExactDecimal::new(cents as i128, 2).unwrap(),
                        currency: "USD".into(),
                    })
                }
                RandomOp::UpdateAssertion {
                    target_slot,
                    new_day_offset,
                    new_cents,
                } => {
                    if inc.balance_assertions().is_empty() {
                        continue;
                    }
                    let idx = target_slot % inc.balance_assertions().len();
                    let id = inc.balance_assertions()[idx].id;
                    let date = start + chrono::Duration::days(new_day_offset as i64);
                    LedgerDelta::UpdateBalanceAssertion(RawBalanceAssertion {
                        id,
                        date,
                        account: "Assets:Bank:USD".into(),
                        amount: ExactDecimal::new(new_cents as i128, 2).unwrap(),
                        currency: "USD".into(),
                    })
                }
                RandomOp::DeleteAssertion { target_slot } => {
                    if inc.balance_assertions().is_empty() {
                        continue;
                    }
                    let idx = target_slot % inc.balance_assertions().len();
                    let id = inc.balance_assertions()[idx].id;
                    LedgerDelta::DeleteBalanceAssertion(id)
                }
            };

            let prev_ref_data = ref_data.clone();
            apply_delta_to_reference_data(&mut ref_data, &delta);
            // Verify read-only validate_delta succeeds before apply_delta!
            inc.validate_delta(&delta).unwrap();
            let change = staged.prepare_delta(&delta).unwrap();
            let stats = inc.apply_delta(delta).unwrap();
            prop_assert_eq!(staged.commit_prepared(change).unwrap(), stats);

            // 1) Compare against independent `FullRecompute(Apply(ref_data, delta))`
            let full = Ledger::build(ref_data.clone()).unwrap();
            assert_ledgers_equivalent(&inc, &full, &probe_dates);
            assert_ledgers_equivalent(&staged, &full, &probe_dates);

            // 2) Verify reload round-trip `Ledger::build(inc.to_raw_data())` ALSO succeeds & matches!
            let reloaded = Ledger::build(inc.to_raw_data()).unwrap();
            assert_ledgers_equivalent(&reloaded, &full, &probe_dates);

            // 3) For transaction mutations, verify toggle_tx_change undo + redo matches both prev & post states!
            if stats.removed_tx_idx.is_some() || stats.added_tx_idx.is_some() {
                inc.validate_toggle_tx_change(stats.added_tx_idx, stats.removed_tx_idx)
                    .unwrap();
                inc.toggle_tx_change(stats.added_tx_idx, stats.removed_tx_idx)
                    .unwrap();
                let prev_full = Ledger::build(prev_ref_data).unwrap();
                assert_ledgers_equivalent(&inc, &prev_full, &probe_dates);
                let toggle = staged.prepare_toggle_tx_change(stats.added_tx_idx, stats.removed_tx_idx).unwrap();
                staged.commit_prepared(toggle).unwrap();
                assert_ledgers_equivalent(&staged, &prev_full, &probe_dates);

                inc.validate_toggle_tx_change(stats.removed_tx_idx, stats.added_tx_idx)
                    .unwrap();
                inc.toggle_tx_change(stats.removed_tx_idx, stats.added_tx_idx)
                    .unwrap();
                assert_ledgers_equivalent(&inc, &full, &probe_dates);
                let toggle = staged.prepare_toggle_tx_change(stats.removed_tx_idx, stats.added_tx_idx).unwrap();
                staged.commit_prepared(toggle).unwrap();
                assert_ledgers_equivalent(&staged, &full, &probe_dates);
            }
        }
    }
}

#[test]
fn posting_loc_size_max_postings_limit_and_same_leg_core_queries() {
    assert_eq!(std::mem::size_of::<PostingLoc>(), 8);
    assert_eq!(MAX_POSTINGS_PER_TX, 256);

    // 1. Standard transaction with exactly 256 postings succeeds (index_in_tx 0..=255)
    let mut postings_256 = Vec::with_capacity(MAX_POSTINGS_PER_TX);
    postings_256.push(RawPosting {
        account: "Assets:Bank:USD".into(),
        amount: ExactDecimal::new(-(MAX_POSTINGS_PER_TX as i128 - 1), 0)
            .unwrap()
            .into(),
        currency: "USD".into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    });
    for _ in 1..MAX_POSTINGS_PER_TX {
        postings_256.push(RawPosting {
            account: "Expenses:Food:Groceries".into(),
            amount: ExactDecimal::new(1, 0).unwrap().into(),
            currency: "USD".into(),
            payee: None,
            tags: vec![],
            links: vec![],
            memo: None,
            auto_trading: false,
        });
    }
    let ok_ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(100).unwrap(),
            date: d(2026, 5, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "Max 256 postings".into(),
            postings: postings_256,
        }],
        ..Default::default()
    })
    .expect("256 postings should fit in u8 index_in_tx");
    assert_eq!(ok_ledger.posting_locs().len(), MAX_POSTINGS_PER_TX);
    let last_loc = ok_ledger.posting_locs()[MAX_POSTINGS_PER_TX - 1];
    assert_eq!(last_loc.index_in_tx, u8::MAX);
    let (tx, last_posting) = ok_ledger
        .posting(PostingIdx((MAX_POSTINGS_PER_TX - 1) as u32))
        .unwrap();
    assert_eq!(tx.id, EntityId::new(100).unwrap());
    assert_eq!(last_posting.amount.sum(), ExactDecimal::new(1, 0).unwrap());
    // Multiple postings to the same account preserve exact posting count in RoaringBitmap!
    let groceries_id = ok_ledger
        .symbols
        .get_account("Expenses:Food:Groceries")
        .unwrap();
    assert_eq!(
        ok_ledger.indexes().postings_by_account[&groceries_id].len(),
        (MAX_POSTINGS_PER_TX - 1) as u64
    );

    // 2. Standard transaction with 257 postings is rejected with TooManyPostings
    let mut postings_257 = Vec::with_capacity(MAX_POSTINGS_PER_TX + 1);
    postings_257.push(RawPosting {
        account: "Assets:Bank:USD".into(),
        amount: ExactDecimal::new(-(MAX_POSTINGS_PER_TX as i128), 0)
            .unwrap()
            .into(),
        currency: "USD".into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    });
    for _ in 0..MAX_POSTINGS_PER_TX {
        postings_257.push(RawPosting {
            account: "Expenses:Food:Groceries".into(),
            amount: ExactDecimal::new(1, 0).unwrap().into(),
            currency: "USD".into(),
            payee: None,
            tags: vec![],
            links: vec![],
            memo: None,
            auto_trading: false,
        });
    }
    let err = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(101).unwrap(),
            date: d(2026, 5, 1),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "257 postings".into(),
            postings: postings_257,
        }],
        ..Default::default()
    })
    .unwrap_err();
    assert!(err.iter().any(|e| e.code == DiagnosticCode::TooManyPostings));

    // 3. Exchange transaction with 255 business postings + 2 auto legs (257 total) -> TooManyPostings
    let mut ex_postings = Vec::with_capacity(255);
    ex_postings.push(RawPosting {
        account: "Assets:Bank:USD".into(),
        amount: ExactDecimal::new(-100, 0).unwrap().into(),
        currency: "USD".into(),
        payee: None,
        tags: vec![],
        links: vec![],
        memo: None,
        auto_trading: false,
    });
    for _ in 0..254 {
        ex_postings.push(RawPosting {
            account: "Assets:Bank:CNY".into(),
            amount: ExactDecimal::new(3, 0).unwrap().into(),
            currency: "CNY".into(),
            payee: None,
            tags: vec![],
            links: vec![],
            memo: None,
            auto_trading: false,
        });
    }
    let ex_err = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(102).unwrap(),
            date: d(2026, 5, 2),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "255 business + 2 auto = 257".into(),
            postings: ex_postings,
        }],
        ..Default::default()
    })
    .unwrap_err();
    assert!(ex_err
        .iter()
        .any(|e| e.code == DiagnosticCode::TooManyPostings));

    // 4. Core `query_transactions` enforces same-leg semantics across posting-scoped filters
    let ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(200).unwrap(),
            date: d(2026, 5, 14),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec!["tx-shared".into()],
            memo: "Split leg test".into(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:USD".into(),
                    amount: PostingAmount::parse("-50.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("Bank".into()),
                    tags: vec!["funding".into()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Groceries".into(),
                    amount: PostingAmount::parse("50.00").unwrap(),
                    currency: "USD".into(),
                    payee: Some("Costco".into()),
                    tags: vec!["groceries".into()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        }],
        ..Default::default()
    })
    .unwrap();

    // Cross-leg: account on leg 0 + payee on leg 1 -> MUST NOT match
    assert!(ledger
        .query_transactions(&RegisterFilter {
            account_prefix: Some("Assets:Bank:USD".into()),
            payee: Some("Costco".into()),
            ..Default::default()
        })
        .is_empty());

    // Cross-leg: account on leg 0 + posting tag on leg 1 -> MUST NOT match
    assert!(ledger
        .query_transactions(&RegisterFilter {
            account_prefix: Some("Assets:Bank:USD".into()),
            tag: Some("groceries".into()),
            tag_scope: TagFilterScope::Posting,
            ..Default::default()
        })
        .is_empty());

    // Same-leg: account + payee + posting tag all on leg 1 -> MUST match
    assert_eq!(
        ledger
            .query_transactions(&RegisterFilter {
                account_prefix: Some("Expenses:Food".into()),
                payee: Some("Costco".into()),
                tag: Some("groceries".into()),
                tag_scope: TagFilterScope::Posting,
                ..Default::default()
            })
            .len(),
        1
    );

    // Same-leg with inherited tx tag via Effective scope on leg 0 -> MUST match
    assert_eq!(
        ledger
            .query_transactions(&RegisterFilter {
                account_prefix: Some("Assets:Bank:USD".into()),
                payee: Some("Bank".into()),
                tag: Some("tx-shared".into()),
                tag_scope: TagFilterScope::Effective,
                ..Default::default()
            })
            .len(),
        1
    );

    // Posting scope does NOT match inherited tx-level tag even on matching account
    assert!(ledger
        .query_transactions(&RegisterFilter {
            account_prefix: Some("Assets:Bank:USD".into()),
            tag: Some("tx-shared".into()),
            tag_scope: TagFilterScope::Posting,
            ..Default::default()
        })
        .is_empty());
}

#[test]
fn issue_7_multi_term_posting_amounts_and_backend_auto_balance_draft() {
    // 1. Multi-term PostingAmount balances strictly by sum and preserves exact terms through Ledger.
    let mut ledger = Ledger::build(LedgerData {
        accounts: base_accounts(),
        transactions: vec![RawTransaction {
            id: EntityId::new(301).unwrap(),
            date: d(2026, 5, 14),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "Split receipt".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-44.7", "USD"),
                posting("Expenses:Food:Groceries", "22.3 + 22.4", "USD"),
            ],
        }],
        ..Default::default()
    })
    .unwrap();

    let bal = ledger.resolved_balances_at(d(2026, 5, 14)).unwrap();
    assert_eq!(
        bal["Expenses:Food:Groceries"]["USD"],
        ExactDecimal::parse("44.7").unwrap()
    );
    assert_eq!(
        bal["Assets:Bank:USD"]["USD"],
        ExactDecimal::parse("-44.7").unwrap()
    );

    let tx = ledger.transaction_by_id(EntityId::new(301).unwrap()).unwrap();
    assert_eq!(tx.postings[1].amount.to_string(), "22.3 + 22.4");
    assert_eq!(tx.postings[1].amount.terms().len(), 2);
    let raw = ledger.transaction_to_raw(tx);
    assert_eq!(raw.postings[1].amount.to_string(), "22.3 + 22.4");

    // Incremental insert with subtraction & multi-term exchange leg works cleanly.
    ledger
        .apply_delta(LedgerDelta::InsertTransaction(RawTransaction {
            id: EntityId::new(302).unwrap(),
            date: d(2026, 5, 15),
            kind: TransactionKind::Exchange,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "FX with fee deduction".into(),
            postings: vec![
                posting("Assets:Bank:USD", "-100 - 5.50", "USD"),
                posting("Assets:Bank:CNY", "750.00 + 10.50", "CNY"),
            ],
        }))
        .unwrap();
    let fx_tx = ledger.transaction_by_id(EntityId::new(302).unwrap()).unwrap();
    let fx_raw = ledger.transaction_to_raw(fx_tx);
    assert_eq!(fx_raw.postings[0].amount.to_string(), "-100 - 5.50");
    assert_eq!(fx_raw.postings[1].amount.to_string(), "750.00 + 10.50");
    let usd_trading = fx_raw
        .postings
        .iter()
        .find(|p| p.auto_trading && p.currency == "USD")
        .unwrap();
    assert_eq!(usd_trading.amount.to_string(), "105.50");

    // 2. Backend `auto_balance_draft` parses `+` / `-` texts and enforces all invariants.
    let res_expr = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "22.3 + 22.4".into(),
                currency: "AUD".into(),
            },
            AutoBalancePostingInput {
                amount: "-10.2".into(),
                currency: "aud".into(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: String::new(),
            },
        ],
        target_index: 2,
        kind: TransactionKind::Standard,
    });
    assert_eq!(
        res_expr,
        AutoBalanceOutcome::Filled {
            currency: "AUD".into(),
            amount: WireDecimal("-34.5".into()),
        }
    );

    // Preserves multi-currency legs and switches to exchange.
    let res_exchange = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "-100.00 - 5.00".into(),
                currency: "USD".into(),
            },
            AutoBalancePostingInput {
                amount: "720.50 + 30.00".into(),
                currency: "CNY".into(),
            },
        ],
        target_index: 1,
        kind: TransactionKind::Standard,
    });
    assert_eq!(res_exchange, AutoBalanceOutcome::SwitchExchange);

    // Empty currencies on all rows still computes exact amount without inventing a fake currency.
    let res_empty_ccy = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "22.3 + 22.4".into(),
                currency: String::new(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: String::new(),
            },
        ],
        target_index: 1,
        kind: TransactionKind::Standard,
    });
    assert_eq!(
        res_empty_ccy,
        AutoBalanceOutcome::Filled {
            currency: String::new(),
            amount: WireDecimal("-44.7".into()),
        }
    );

    // Mixed empty + populated currency across other rows returns a clear error.
    let res_mixed_empty = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "10".into(),
                currency: "AUD".into(),
            },
            AutoBalancePostingInput {
                amount: "5".into(),
                currency: String::new(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: String::new(),
            },
        ],
        target_index: 2,
        kind: TransactionKind::Standard,
    });
    assert!(matches!(res_mixed_empty, AutoBalanceOutcome::Error { .. }));

    // Already balanced -> Noop.
    let res_noop = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "22.3 + 22.4".into(),
                currency: "AUD".into(),
            },
            AutoBalancePostingInput {
                amount: "-44.7".into(),
                currency: "AUD".into(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: "AUD".into(),
            },
        ],
        target_index: 2,
        kind: TransactionKind::Standard,
    });
    assert_eq!(res_noop, AutoBalanceOutcome::Noop);

    // i128::MIN negation overflow surfaces cleanly as Error.
    let res_overflow = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: i128::MIN.to_string(),
                currency: "CNY".into(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: "CNY".into(),
            },
        ],
        target_index: 1,
        kind: TransactionKind::Standard,
    });
    assert!(matches!(res_overflow, AutoBalanceOutcome::Error { .. }));

    // Invalid expression syntax surfaces cleanly as Error.
    let res_bad = auto_balance_draft(&AutoBalanceRequest {
        postings: vec![
            AutoBalancePostingInput {
                amount: "22.3 * 2".into(),
                currency: "AUD".into(),
            },
            AutoBalancePostingInput {
                amount: String::new(),
                currency: "AUD".into(),
            },
        ],
        target_index: 1,
        kind: TransactionKind::Standard,
    });
    assert!(matches!(res_bad, AutoBalanceOutcome::Error { .. }));
}

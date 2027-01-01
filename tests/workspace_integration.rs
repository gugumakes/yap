use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::NaiveDate;
use ledger_core::budget::{
    evaluate_budgets, BudgetCadence, RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap,
};
use ledger_core::decimal::{ExactDecimal, PostingAmount};
use ledger_core::id::{EntityId, MAX_SAFE_JS_INT};
use ledger_core::model::{
    AccountType, ProjectStatus, RawAccount, RawBalanceAssertion, RawFxRate, RawPosting, RawProject,
    RawTagMeta, RawTransaction, TransactionKind, TransactionStatus,
};
use ledger_workspace::{
    atomic_write_file, budget_allocations_rel_path_for_date, format_budget_allocations_file,
    format_budget_envelopes_file, format_journal_file, format_prices_file, format_workspace_config,
    parse_accounts_file, parse_budget_allocations_file, parse_budget_envelopes_file,
    parse_canonical_budget_allocations_year, parse_journal_file, parse_prices_file,
    parse_workspace_config, scan_sync_conflicts, sha256_bytes, sha256_file,
    validate_managed_rel_path, BudgetAllocationsFile, JournalFile,
    OpenOptions, PricesFile, SyncConflictKind, WatcherReloadOutcome, WorkspaceConfig,
    WorkspaceError, WorkspaceEvent, WorkspaceFileLock, WorkspaceManager, WritePlan,
    BUDGET_ENVELOPES_TOML, CURRENT_SCHEMA_VERSION,
};
use tempfile::TempDir;

fn d(y: i32, m: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(y, m, day).unwrap()
}

fn dec(s: &str) -> ExactDecimal {
    ExactDecimal::parse(s).unwrap()
}

fn pamt(s: &str) -> PostingAmount {
    PostingAmount::parse(s).unwrap()
}

fn eid(v: u64) -> EntityId {
    EntityId::new(v).unwrap()
}

#[test]
fn canonical_toml_format_matches_v3_spec_and_roundtrips_idempotently() {
    let jf = JournalFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        transactions: vec![
            RawTransaction {
                id: eid(2026051536420105),
                date: d(2026, 5, 15),
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Exchange,
                seq: None,
                project: None,
                tags: Vec::new(),
                memo: "美元换汇至招行人民币".to_string(),
                postings: vec![
                    RawPosting {
                        account: "Assets:Bank:USD".to_string(),
                        amount: pamt("-100.00"),
                        currency: "USD".to_string(),
                        payee: Some("Wise".to_string()),
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Assets:Bank:CNY".to_string(),
                        amount: pamt("720.50"),
                        currency: "CNY".to_string(),
                        payee: Some("Wise".to_string()),
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Equity:Trading:USD".to_string(),
                        amount: pamt("100.00"),
                        currency: "USD".to_string(),
                        payee: None,
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: true,
                    },
                    RawPosting {
                        account: "Equity:Trading:CNY".to_string(),
                        amount: pamt("-720.50"),
                        currency: "CNY".to_string(),
                        payee: None,
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: true,
                    },
                ],
            },
            RawTransaction {
                id: eid(2026051451234829),
                date: d(2026, 5, 14),
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                seq: None,
                project: Some("Home Renovation 2026".to_string()),
                tags: vec!["shared/family".to_string()],
                memo: "采购装修耗材与日常食材".to_string(),
                postings: vec![
                    RawPosting {
                        account: "Liabilities:Card:Chase".to_string(),
                        amount: pamt("-120.50"),
                        currency: "USD".to_string(),
                        payee: Some("Costco".to_string()),
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Expenses:Home:Supplies".to_string(),
                        amount: pamt("40.00"),
                        currency: "USD".to_string(),
                        payee: Some("Costco".to_string()),
                        tags: vec!["materials".to_string()],
                        links: vec![],
                        memo: Some("腻子粉与美纹纸".to_string()),
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Expenses:Food:Groceries".to_string(),
                        amount: pamt("80.50"),
                        currency: "USD".to_string(),
                        payee: Some("Costco".to_string()),
                        tags: vec!["daily".to_string()],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            },
        ],
        balances: vec![RawBalanceAssertion {
            id: eid(2026053178912441),
            date: d(2026, 5, 31),
            account: "Liabilities:Card:Chase".to_string(),
            amount: dec("-1280.50"),
            currency: "USD".to_string(),
        }],
    };

    let formatted = format_journal_file(&jf);

    // 1. Canonical sort order: May 14 comes BEFORE May 15 despite reversed input order.
    let pos_14 = formatted.find("date = 2026-05-14").unwrap();
    let pos_15 = formatted.find("date = 2026-05-15").unwrap();
    assert!(pos_14 < pos_15, "transactions must be canonically sorted by (date, seq, id)");

    // 2. Single-line inline tables for postings (never [[tx.postings]]).
    assert!(!formatted.contains("[[tx.postings]]"));
    assert!(formatted.contains("  { account = \"Liabilities:Card:Chase\", amount = \"-120.50\", currency = \"USD\", payee = \"Costco\" },"));
    assert!(formatted.contains(", auto = true },"));

    // 3. Unquoted integer IDs & native TOML dates & quoted exact decimal strings.
    assert!(formatted.contains("id = 2026051451234829\n"));
    assert!(formatted.contains("date = 2026-05-14\n"));
    assert!(formatted.contains("amount = \"-1280.50\"\n"));

    // 4. Roundtrip idempotency.
    let parsed = parse_journal_file(&formatted, "journals/2026-05.toml").unwrap();
    let reformatted = format_journal_file(&parsed);
    assert_eq!(formatted, reformatted);
    assert_eq!(parsed.transactions.len(), 2);
    assert_eq!(parsed.transactions[0].id, eid(2026051451234829));
    assert_eq!(parsed.transactions[1].kind, TransactionKind::Exchange);
    assert_eq!(parsed.balances.len(), 1);
}

#[test]
fn parser_rejects_floats_string_dates_string_ids_unsafe_ids_and_wildcards() {
    // Reject unquoted float amount
    let bad_float = r#"
schema_version = 1
[[tx]]
id = 100
date = 2026-05-14
status = "cleared"
postings = [
  { account = "Assets:Cash", amount = -10.50, currency = "USD" },
  { account = "Expenses:Food", amount = 10.50, currency = "USD" },
]
"#;
    assert!(parse_journal_file(bad_float, "journals/2026-05.toml").is_err());

    // Reject quoted string date (must be native TOML date)
    let bad_date = r#"
schema_version = 1
[[tx]]
id = 100
date = "2026-05-14"
status = "cleared"
postings = [
  { account = "Assets:Cash", amount = "-10.50", currency = "USD" },
  { account = "Expenses:Food", amount = "10.50", currency = "USD" },
]
"#;
    assert!(parse_journal_file(bad_date, "journals/2026-05.toml").is_err());

    // Reject quoted string ID
    let bad_id_str = r#"
schema_version = 1
[[tx]]
id = "100"
date = 2026-05-14
status = "cleared"
postings = []
"#;
    assert!(parse_journal_file(bad_id_str, "journals/2026-05.toml").is_err());

    // Reject integer ID > 2^53 - 1
    let bad_id_overflow = format!(
        "schema_version = 1\n[[tx]]\nid = {}\ndate = 2026-05-14\nstatus = \"cleared\"\npostings = []\n",
        MAX_SAFE_JS_INT + 1
    );
    assert!(parse_journal_file(&bad_id_overflow, "journals/2026-05.toml").is_err());

    // Reject unknown manifest fields (`journals` / `prices`) in workspace.toml
    for legacy_ws in [
        "schema_version = 1\ndisplay_currency = \"CNY\"\njournals = [\"journals/2026-05.toml\"]\n",
        "schema_version = 1\ndisplay_currency = \"CNY\"\nprices = [\"prices/2026.toml\"]\n",
    ] {
        assert!(matches!(
            parse_workspace_config(legacy_ws),
            Err(WorkspaceError::TomlParse { .. })
        ));
    }

    // Reject interior '.', traversal '..', and sync-conflict filenames in managed paths
    for bad in [
        "journals/./2026-05.toml",
        "journals/../evil.toml",
        "journals/2026-05.sync-conflict-20260520.toml",
    ] {
        assert!(matches!(
            validate_managed_rel_path(bad, Some("journals/")),
            Err(WorkspaceError::UnsafePath { .. })
        ));
    }

    // Verify clean WorkspaceConfig roundtrips (including owner_emojis)
    let mut cfg = WorkspaceConfig::new("CNY");
    let s = format_workspace_config(&cfg);
    assert!(s.contains("owner_mode = false"));
    assert_eq!(parse_workspace_config(&s).unwrap(), cfg);

    cfg.owner_mode = true;
    cfg.owner_emojis.insert("Bohan".to_string(), "🧑‍💻".to_string());
    cfg.owner_emojis.insert("Family".to_string(), "🏠".to_string());
    cfg.owner_emojis.insert("家人".to_string(), "👨‍👩‍👧".to_string());
    let s_with_emojis = format_workspace_config(&cfg);
    assert!(s_with_emojis.contains("owner_mode = true\n\n[owner_emojis]"));
    assert_eq!(parse_workspace_config(&s_with_emojis).unwrap(), cfg);

    assert!(matches!(
        parse_workspace_config(
            "schema_version = 1\ndisplay_currency = \"CNY\"\n[owner_emojis]\n\"Bad:Key\" = \"🏠\"\n"
        ),
        Err(WorkspaceError::SchemaValidation { .. })
    ));
    assert!(matches!(
        parse_workspace_config(
            "schema_version = 1\ndisplay_currency = \"CNY\"\n[owner_emojis]\nBohan = \"   \"\n"
        ),
        Err(WorkspaceError::SchemaValidation { .. })
    ));
}

#[test]
fn full_workspace_crud_exchange_cross_month_move_and_undo_redo() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
    assert!(mgr.is_valid());

    // Create accounts, project, tag, FX price
    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:CNY".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["CNY".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:USD".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["USD".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Food".to_string(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Equity:Opening".to_string(),
        root_type: AccountType::Equity,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_project(RawProject {
        name: "Home 2026".to_string(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 1, 1)),
        end_date: None,
        description: Some("Renovation".to_string()),
    })
    .unwrap();
    mgr.upsert_tag(RawTagMeta {
        name: "shared/family".to_string(),
        color: Some("#4f46e5".to_string()),
        group: Some("home".to_string()),
        description: None,
    })
    .unwrap();
    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 1),
        base: "USD".to_string(),
        quote: "CNY".to_string(),
        rate: dec("7.2050"),
        source: Some("manual".to_string()),
    })
    .unwrap();

    // 1. Insert Standard transaction (auto-generated safe integer ID)
    let out1 = mgr
        .upsert_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: d(2026, 4, 15),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: Some("Home 2026".to_string()),
            tags: vec!["shared/family".to_string()],
            memo: "Groceries".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:CNY".to_string(),
                    amount: pamt("-100.00"),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food".to_string(),
                    amount: pamt("100.00"),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: vec!["daily".to_string()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    let tx_id = out1.entity_id.unwrap();
    assert!(tx_id > 0 && tx_id <= MAX_SAFE_JS_INT);
    assert!(dir.path().join("journals/2026-04.toml").exists());

    // 2. Insert Exchange transaction WITHOUT manually passing auto trading legs -> auto-generated & persisted!
    let out_ex = mgr
        .upsert_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: d(2026, 4, 20),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Exchange,
            seq: None,
            project: None,
            tags: Vec::new(),
            memo: "USD to CNY".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:USD".to_string(),
                    amount: pamt("-100.00"),
                    currency: "USD".to_string(),
                    payee: Some("Wise".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Assets:Bank:CNY".to_string(),
                    amount: pamt("720.50"),
                    currency: "CNY".to_string(),
                    payee: Some("Wise".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    let ex_id = out_ex.entity_id.unwrap();
    let april_toml = std::fs::read_to_string(dir.path().join("journals/2026-04.toml")).unwrap();
    assert!(april_toml.contains("Equity:Trading:USD"));
    assert!(april_toml.contains("Equity:Trading:CNY"));
    assert!(april_toml.contains("auto = true"));

    // 3. Move tx_id across months: 2026-04-15 -> 2026-05-03 (updates 2026-04.toml, 2026-05.toml, workspace.toml)
    mgr
        .upsert_transaction(mgr.version(), RawTransaction {
            id: eid(tx_id),
            date: d(2026, 5, 3),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: Some("Home 2026".to_string()),
            tags: vec!["shared/family".to_string()],
            memo: "Groceries moved to May".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:CNY".to_string(),
                    amount: pamt("-100.00"),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food".to_string(),
                    amount: pamt("100.00"),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: vec!["daily".to_string()],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    assert!(dir.path().join("journals/2026-05.toml").exists());

    // Verify tx_id stayed immutable and moved cleanly on disk & in memory
    mgr.with_ledger(|ledger| {
        let moved_tx = ledger.transaction_by_id(eid(tx_id)).unwrap();
        assert_eq!(moved_tx.date, d(2026, 5, 3));
    })
    .unwrap();
    let april_disk = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-04.toml")).unwrap(),
        "journals/2026-04.toml",
    )
    .unwrap();
    let may_disk = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap(),
        "journals/2026-05.toml",
    )
    .unwrap();
    assert_eq!(april_disk.transactions.len(), 1);
    assert_eq!(april_disk.transactions[0].id, eid(ex_id));
    assert_eq!(may_disk.transactions.len(), 1);
    assert_eq!(may_disk.transactions[0].id, eid(tx_id));

    // 4. Add End-of-Day BalanceAssertion on 2026-05-03 (720.50 - 100.00 = 620.50 CNY)
    let ba_out = mgr
        .upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 3),
            account: "Assets:Bank:CNY".to_string(),
            amount: dec("620.50"),
            currency: "CNY".to_string(),
        })
        .unwrap();
    let ba_id = ba_out.entity_id.unwrap();
    mgr.with_ledger(|ledger| {
        let results = ledger.balance_assertion_results();
        assert_eq!(results.len(), 1);
        assert!(results[0].passed);
        assert_eq!(results[0].actual, ExactDecimal::parse("620.50").unwrap());
    })
    .unwrap();

    // 5. Undo the balance assertion & undo the cross-month move, then Redo both!
    mgr.undo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.balance_assertions().len()).unwrap(),
        0
    );
    mgr.undo().unwrap();
    // Cross-month move undone: tx_id back in April, 2026-05.toml deleted!
    assert!(!dir.path().join("journals/2026-05.toml").exists());
    let back_in_april = mgr
        .with_ledger(|l| {
            l.transaction_by_id(EntityId::new(tx_id).unwrap())
                .unwrap()
                .date
        })
        .unwrap();
    assert_eq!(back_in_april, d(2026, 4, 15));

    // Redo cross-month move & balance assertion
    mgr.redo().unwrap();
    assert!(dir.path().join("journals/2026-05.toml").exists());
    mgr.redo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.balance_assertions().len()).unwrap(),
        1
    );

    // Delete balance assertion & transaction
    mgr.delete_balance_assertion(ba_id).unwrap();
    mgr.delete_transaction(mgr.version(), tx_id).unwrap();
    assert!(mgr
        .with_ledger(|l| l
            .transaction_by_id(EntityId::new(tx_id).unwrap())
            .is_none())
        .unwrap());

    // Delete & Undo/Redo the Exchange transaction itself, verifying Trading legs & balances revert cleanly!
    mgr.delete_transaction(mgr.version(), ex_id).unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 0);
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);
    mgr.with_ledger(|ledger| {
        let cny_acc = ledger.symbols.get_account("Assets:Bank:CNY").unwrap();
        let cny_ccy = ledger.symbols.get_currency("CNY").unwrap();
        assert_eq!(
            ledger
                .balance_at(cny_acc, d(2026, 5, 31))
                .unwrap()
                .get(cny_ccy)
                .to_string(),
            "720.50"
        );
    })
    .unwrap();

    // Non-canonical journal file on disk MUST be silently ignored (not loaded, no warning).
    std::fs::write(
        dir.path().join("journals/notes.toml"),
        "schema_version = 1\n[[tx]]\nid = 99999\ndate = 2099-12-01\nstatus = \"cleared\"\npostings = []\n",
    )
    .unwrap();
    let st = mgr.reload_from_disk();
    assert!(st.is_valid);
    assert_eq!(st.warnings().count(), 0);
    assert!(mgr
        .with_ledger(|l| l
            .transaction_by_id(EntityId::new(99999).unwrap())
            .is_none())
        .unwrap());
}

#[test]
fn canonical_toml_escapes_unicode_quotes_newlines_and_backslashes_cleanly() {
    let jf = JournalFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        transactions: vec![RawTransaction {
            id: eid(2026051412345001),
            date: d(2026, 5, 14),
            status: TransactionStatus::Pending,
            kind: TransactionKind::Standard,
            seq: Some(2),
            project: Some("proj-α".to_string()),
            tags: vec!["a/b".to_string(), "c\"d".to_string()],
            memo: "Line 1\nLine \"2\" \\path\\to\tfile 🧾".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Cash".to_string(),
                    amount: pamt("-10.123456789012345678"),
                    currency: "ETH".to_string(),
                    payee: Some("O'Reilly \"Books\" \\ Co".to_string()),
                    tags: vec!["tag-1".to_string()],
                    links: vec![],
                    memo: Some("note\nwith\ttab".to_string()),
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Books".to_string(),
                    amount: pamt("10.123456789012345678"),
                    currency: "ETH".to_string(),
                    payee: None,
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        }],
        balances: Vec::new(),
    };

    let text = format_journal_file(&jf);
    let parsed = parse_journal_file(&text, "journals/2026-05.toml").unwrap();
    assert_eq!(parsed.transactions[0].memo, jf.transactions[0].memo);
    assert_eq!(
        parsed.transactions[0].postings[0].payee,
        jf.transactions[0].postings[0].payee
    );
    assert_eq!(
        parsed.transactions[0].postings[0].memo,
        jf.transactions[0].postings[0].memo
    );
    assert_eq!(
        parsed.transactions[0].postings[0].amount.to_string(),
        "-10.123456789012345678"
    );
    assert_eq!(format_journal_file(&parsed), text);
}

#[test]
fn regression_p1_7_p1_8_p1_9_p2_1_and_24_validation_and_update_semantics() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:CNY".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["CNY".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:USD".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["USD".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Food".to_string(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();

    // P1-7: Reject leading '+' decimal strings in TOML, non-[A-Z] currency codes, and whitespace-only tags
    let plus_sign_journal = r#"
schema_version = 1
[[tx]]
id = 100
date = 2026-05-10
status = "cleared"
postings = [
  { account = "Assets:Bank:CNY", amount = "-10.00", currency = "CNY" },
  { account = "Expenses:Food", amount = "+10.00", currency = "CNY" },
]
"#;
    assert!(matches!(
        parse_journal_file(plus_sign_journal, "journals/2026-05.toml"),
        Err(WorkspaceError::SchemaValidation { .. })
    ));

    // Strict [A-Z]-only currency code validation in both TOML parser and live manager
    for bad_ccy in ["usd", "Usd", "USD1", "USD.ALT", "USD_HK", "USD-ALT", "BAD:CCY"] {
        let bad_ccy_journal = format!(
            "schema_version = 1\n[[tx]]\nid = 101\ndate = 2026-05-10\nstatus = \"cleared\"\npostings = [\n  {{ account = \"Assets:Bank:CNY\", amount = \"-10.00\", currency = \"{bad_ccy}\" }},\n  {{ account = \"Expenses:Food\", amount = \"10.00\", currency = \"{bad_ccy}\" }},\n]\n"
        );
        assert!(
            matches!(
                parse_journal_file(&bad_ccy_journal, "journals/2026-05.toml"),
                Err(WorkspaceError::SchemaValidation { .. })
            ),
            "TOML parser must reject non-[A-Z] currency '{bad_ccy}'"
        );
        assert!(
            matches!(
                mgr.upsert_transaction(mgr.version(), RawTransaction {
                    id: EntityId::UNASSIGNED,
                    date: d(2026, 5, 10),
                    status: TransactionStatus::Cleared,
                    kind: TransactionKind::Standard,
                    seq: None,
                    project: None,
                    tags: Vec::new(),
                    memo: String::new(),
                    postings: vec![
                        RawPosting {
                            account: "Assets:Bank:CNY".to_string(),
                            amount: pamt("-10.00"),
                            currency: bad_ccy.to_string(),
                            payee: None,
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Expenses:Food".to_string(),
                            amount: pamt("10.00"),
                            currency: bad_ccy.to_string(),
                            payee: None,
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                }),
                Err(WorkspaceError::SchemaValidation { .. })
            ),
            "upsert_transaction must reject non-[A-Z] currency '{bad_ccy}'"
        );
    }

    assert!(matches!(
        mgr.upsert_tag(RawTagMeta {
            name: "   ".to_string(),
            color: None,
            group: None,
            description: None,
        }),
        Err(WorkspaceError::SchemaValidation { .. })
    ));

    // P1-8: Supplied auto = true Trading legs with injected cancelling JPY legs MUST be rejected (NOT stripped!)
    let forged_exchange = RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 10),
        status: TransactionStatus::Cleared,
        kind: TransactionKind::Exchange,
        seq: None,
        project: None,
        tags: Vec::new(),
        memo: String::new(),
        postings: vec![
            RawPosting {
                account: "Assets:Bank:USD".to_string(),
                amount: pamt("-100.00"),
                currency: "USD".to_string(),
                payee: Some("Wise".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Assets:Bank:CNY".to_string(),
                amount: pamt("720.00"),
                currency: "CNY".to_string(),
                payee: Some("Wise".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Equity:Trading:USD".to_string(),
                amount: pamt("100.00"),
                currency: "USD".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: true,
            },
            RawPosting {
                account: "Equity:Trading:CNY".to_string(),
                amount: pamt("-720.00"),
                currency: "CNY".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: true,
            },
            // Injected cancelling auto leg with payee metadata!
            RawPosting {
                account: "Equity:Trading:JPY".to_string(),
                amount: pamt("900"),
                currency: "JPY".to_string(),
                payee: Some("InjectedVendor".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: true,
            },
            RawPosting {
                account: "Equity:Trading:JPY".to_string(),
                amount: pamt("-900"),
                currency: "JPY".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: true,
            },
        ],
    };
    assert!(matches!(
        mgr.upsert_transaction(mgr.version(), forged_exchange),
        Err(WorkspaceError::ValidationFailed(_))
    ));

    // P1-9: Unknown TOML fields MUST fail parsing (deny_unknown_fields)
    let unknown_field_journal = r#"
schema_version = 1
[[tx]]
id = 123
date = 2026-05-14
status = "cleared"
payee = "WrongLevelPayee"
postings = []
"#;
    assert!(parse_journal_file(unknown_field_journal, "journals/2026-05.toml").is_err());
    let unknown_table = "schema_version = 1\n[[transaction]]\nid = 1\n";
    assert!(parse_journal_file(unknown_table, "journals/2026-05.toml").is_err());

    // #24-1: create_transaction vs update_transaction rejects deleted ID instead of resurrecting!
    let created = mgr
        .create_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 12),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: Some(3),
            project: None,
            tags: Vec::new(),
            memo: "Created".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:CNY".to_string(),
                    amount: pamt("-50.00"),
                    currency: "CNY".to_string(),
                    payee: None,
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food".to_string(),
                    amount: pamt("50.00"),
                    currency: "CNY".to_string(),
                    payee: None,
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    let created_id = created.entity_id.unwrap();
    mgr.delete_transaction(mgr.version(), created_id).unwrap();
    let update_deleted = mgr.update_transaction(mgr.version(), RawTransaction {
        id: eid(created_id),
        date: d(2026, 5, 12),
        status: TransactionStatus::Cleared,
        kind: TransactionKind::Standard,
        seq: Some(3),
        project: None,
        tags: Vec::new(),
        memo: "Stale edit".to_string(),
        postings: vec![
            RawPosting {
                account: "Assets:Bank:CNY".to_string(),
                amount: pamt("-60.00"),
                currency: "CNY".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Food".to_string(),
                amount: pamt("60.00"),
                currency: "CNY".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    });
    assert!(matches!(update_deleted, Err(WorkspaceError::NotFound(_))));
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 0);

    // P2-1: Core validation error maps to real source TOML file (`journals/2026-05.toml`), NOT account name!
    std::fs::write(
        dir.path().join("journals/2026-05.toml"),
        r#"schema_version = 1

[[tx]]
id = 999001
date = 2026-05-15
status = "cleared"
postings = [
  { account = "Assets:Bank:CNY", amount = "-100.00", currency = "CNY" },
  { account = "Expenses:Food", amount = "90.00", currency = "CNY" },
]
"#,
    )
    .unwrap();
    let st = mgr.reload_from_disk();
    assert!(!st.is_valid);
    assert_eq!(
        st.diagnostics[0].file.as_deref(),
        Some("journals/2026-05.toml"),
        "core diagnostic file must map to source TOML file, not account name"
    );

    // P2-3 (Round 2): FX InvalidCurrency maps to exact `prices/2026.toml` file!
    std::fs::write(
        dir.path().join("journals/2026-05.toml"),
        "schema_version = 1\n",
    )
    .unwrap();
    std::fs::create_dir_all(dir.path().join("prices")).unwrap();
    std::fs::write(
        dir.path().join("prices/2026.toml"),
        "schema_version = 1\n\n[[price]]\ndate = 2026-05-01\nbase = \"BAD:CCY\"\nquote = \"CNY\"\nrate = \"7.20\"\n",
    )
    .unwrap();
    let st_fx = mgr.reload_from_disk();
    assert!(!st_fx.is_valid);
    assert_eq!(
        st_fx.diagnostics[0].file.as_deref(),
        Some("prices/2026.toml"),
        "FX diagnostic must map to exact prices file"
    );

    // #24-3: synth.rs returns clean error on invalid params or non-empty dir (never panics!)
    let non_empty = TempDir::new().unwrap();
    std::fs::write(non_empty.path().join("existing.txt"), b"keep").unwrap();
    assert!(matches!(
        ledger_workspace::generate_synthetic_workspace(non_empty.path(), 5, 100, 1),
        Err(WorkspaceError::SchemaValidation { .. })
    ));
    let empty_dir = TempDir::new().unwrap();
    assert!(matches!(
        ledger_workspace::generate_synthetic_workspace(empty_dir.path(), 0, 100, 1),
        Err(WorkspaceError::SchemaValidation { .. })
    ));
    assert!(matches!(
        ledger_workspace::generate_synthetic_workspace(empty_dir.path(), 5, 0, 1),
        Err(WorkspaceError::SchemaValidation { .. })
    ));
}

fn setup_basic_workspace() -> (TempDir, WorkspaceManager) {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "USD").unwrap();
    mgr.upsert_account(RawAccount {
        name: "Assets:Cash".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["USD".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Food".to_string(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["USD".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    (dir, mgr)
}

#[test]
fn account_favourite_roundtrips_and_replays_without_changing_budget_flags() {
    let (dir, mgr) = setup_basic_workspace();
    let path = dir.path().join("accounts.toml");
    let before = fs::read(&path).unwrap();
    let name = "Assets:Cash";
    let flags = || {
        mgr.with_ledger(|ledger| {
            let account = ledger.account_by_name(name).unwrap();
            (account.favourite, account.on_budget)
        })
        .unwrap()
    };
    let version = mgr.version();
    assert_eq!(flags(), (false, false));
    assert!(mgr
        .set_account_favourite(version, "Assets:Missing".into(), true)
        .is_err());
    mgr.set_account_favourite(version, name.into(), true)
        .unwrap();
    assert!(mgr
        .set_account_favourite(version, name.into(), false)
        .is_err());
    assert_eq!(flags(), (true, false));
    assert!(fs::read_to_string(&path)
        .unwrap()
        .contains("favourite = true"));
    mgr.undo().unwrap();
    assert_eq!(flags(), (false, false));
    assert_eq!(fs::read(&path).unwrap(), before);
    mgr.redo().unwrap();
    assert_eq!(flags(), (true, false));
    mgr.set_accounts_on_budget(mgr.version(), vec![(name.into(), true)])
        .unwrap();
    mgr.reload_from_disk();
    assert_eq!(flags(), (true, true));
    mgr.set_account_favourite(mgr.version(), name.into(), false)
        .unwrap();
    assert!(!fs::read_to_string(&path).unwrap().contains("favourite"));
    assert_eq!(flags(), (false, true));
}

fn sample_tx(id: u64, date: NaiveDate, amount: &str) -> RawTransaction {
    let entity_id = if id == 0 {
        EntityId::UNASSIGNED
    } else {
        EntityId::new(id).unwrap()
    };
    let pos = ExactDecimal::parse(amount).unwrap();
    let neg = pos.checked_neg().unwrap();
    RawTransaction {
        id: entity_id,
        date,
        status: TransactionStatus::Cleared,
        kind: TransactionKind::Standard,
        seq: None,
        project: None,
        tags: Vec::new(),
        memo: "Coffee".to_string(),
        postings: vec![
            RawPosting {
                account: "Assets:Cash".to_string(),
                amount: neg.into(),
                currency: "USD".to_string(),
                payee: Some("Cafe".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Food".to_string(),
                amount: pos.into(),
                currency: "USD".to_string(),
                payee: Some("Cafe".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    }
}

#[test]
fn atomic_write_preserves_permissions_and_leaves_no_temp_files() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("accounts.toml");

    atomic_write_file(&target, b"v1").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    }

    atomic_write_file(&target, b"v2-updated").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"v2-updated");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "atomic_write_file must preserve target permissions");
    }

    // Ensure zero leftover `.tmp` files
    let entries: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["accounts.toml".to_string()]);
}

#[test]
fn atomic_write_failed_rename_cleans_up_temp_file() {
    let dir = TempDir::new().unwrap();
    // Create a directory at target path so fs::rename(file -> dir) fails
    let target_dir = dir.path().join("cannot_replace_dir");
    fs::create_dir(&target_dir).unwrap();

    let err = atomic_write_file(&target_dir, b"content").unwrap_err();
    assert!(matches!(err, WorkspaceError::Io { .. }));

    // Ensure zero `.tmp` files remain in parent directory
    let entries: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["cannot_replace_dir".to_string()]);
}

#[test]
fn write_plan_precondition_mismatch_aborts_before_touching_any_file() {
    let dir = TempDir::new().unwrap();
    atomic_write_file(&dir.path().join("a.toml"), b"orig-a").unwrap();
    atomic_write_file(&dir.path().join("b.toml"), b"orig-b").unwrap();

    let plan = WritePlan::new()
        .write_file("a.toml", b"new-a".to_vec(), Some(Some(sha256_bytes(b"orig-a"))))
        .write_file("b.toml", b"new-b".to_vec(), Some(Some(sha256_bytes(b"stale-b"))));

    let err = plan.apply(dir.path()).unwrap_err();
    assert!(matches!(
        err,
        WorkspaceError::PreconditionMismatch { ref rel_path, .. } if rel_path == "b.toml"
    ));

    // Neither file may be modified when any precondition fails.
    assert_eq!(fs::read(dir.path().join("a.toml")).unwrap(), b"orig-a");
    assert_eq!(fs::read(dir.path().join("b.toml")).unwrap(), b"orig-b");
}

#[test]
fn external_edit_before_mutation_rejects_without_publishing_snapshot_or_undo() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(1501, d(2026, 5, 10), "15.00"))
        .unwrap();
    drop(mgr);

    // Reopen fresh so UndoStack starts empty
    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    assert!(!mgr.can_undo());
    let v_before = mgr.version();

    // External editor mutates journals/2026-05.toml without reloading manager
    let jpath = dir.path().join("journals/2026-05.toml");
    let mut content = fs::read_to_string(&jpath).unwrap();
    content.push_str("\n# external edit\n");
    fs::write(&jpath, &content).unwrap();

    let mut tx = sample_tx(1502, d(2026, 5, 11), "20.00");
    tx.tags.push("prepared-only".into());
    let before = mgr
        .with_ledger(|ledger| ledger.resolved_checkpoints())
        .unwrap();
    let err = mgr.upsert_transaction(mgr.version(), tx).unwrap_err();
    assert!(matches!(
        err,
        WorkspaceError::PreconditionMismatch { ref rel_path, .. } if rel_path == "journals/2026-05.toml"
    ));
    assert_eq!(mgr.version(), v_before);
    assert!(
        !mgr.can_undo(),
        "failed write must NEVER push onto UndoStack"
    );
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);
    mgr.with_ledger(|ledger| {
        assert!(ledger.symbols.get_tag("prepared-only").is_none());
        assert_eq!(ledger.resolved_checkpoints(), before);
    })
    .unwrap();
}

#[test]
fn multi_instance_lock_prevents_concurrent_writers() {
    let (dir, mgr1) = setup_basic_workspace();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let state_mode = fs::metadata(dir.path().join(".ledger-state"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(state_mode, 0o700, ".ledger-state must be mode 0700");
    }

    // Second instance attempting to acquire app.lock MUST fail with AlreadyLocked
    let err = match WorkspaceManager::open(dir.path()) {
        Ok(_) => panic!("second WorkspaceManager::open must fail while lock is held"),
        Err(e) => e,
    };
    assert!(matches!(err, WorkspaceError::AlreadyLocked(_)));

    // Direct lock acquisition also fails
    assert!(matches!(
        WorkspaceFileLock::acquire(dir.path()),
        Err(WorkspaceError::AlreadyLocked(_))
    ));

    // Read-only CLI mode (`acquire_lock: false`) can still inspect safely
    let ro = WorkspaceManager::open_with_options(
        dir.path(),
        OpenOptions {
            acquire_lock: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(ro.is_valid());

    // Dropping first instance releases lock so a new writer can open
    drop(mgr1);
    let mgr2 = WorkspaceManager::open(dir.path()).unwrap();
    assert!(mgr2.is_valid());
}

#[test]
fn sync_conflict_copies_detected_and_never_loaded_into_balances() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(1001, d(2026, 5, 10), "25.00"))
        .unwrap();

    let good_journal = fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
    // Create 3 sync-conflict copies containing another valid transaction with different ID
    let duplicate_content = good_journal.replace("1001", "9001");
    fs::write(
        dir.path()
            .join("journals/2026-05.sync-conflict-20260511-120000-ABCDE.toml"),
        &duplicate_content,
    )
    .unwrap();
    fs::write(
        dir.path()
            .join("journals/2026-05 (Alice's conflicted copy 2026-05-11).toml"),
        &duplicate_content,
    )
    .unwrap();
    fs::write(dir.path().join(".workspace.toml.icloud"), b"placeholder").unwrap();

    let st = mgr.reload_from_disk();
    assert!(st.is_valid, "sync-conflict copies must NOT break valid workspace");
    assert_eq!(st.sync_conflict_files.len(), 3);

    let conflicts = scan_sync_conflicts(dir.path()).unwrap();
    assert_eq!(conflicts.len(), 3);
    assert!(conflicts.iter().any(|c| c.kind == SyncConflictKind::Syncthing));
    assert!(conflicts.iter().any(|c| c.kind == SyncConflictKind::ConflictedCopy));
    assert!(conflicts.iter().any(|c| c.kind == SyncConflictKind::ICloudPlaceholder));

    // Critically: ONLY 1 transaction loaded — conflict copies were NEVER loaded into balances!
    mgr.with_ledger(|ledger| {
        assert_eq!(ledger.live_tx_count(), 1);
        let cash_id = ledger.symbols.get_account("Assets:Cash").unwrap();
        let usd_id = ledger.symbols.get_currency("USD").unwrap();
        assert_eq!(
            ledger
                .balance_at(cash_id, d(2026, 5, 31))
                .unwrap()
                .get(usd_id)
                .to_string(),
            "-25.00"
        );
    })
    .unwrap();
}

#[test]
fn undo_refused_after_external_file_edit() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(2001, d(2026, 5, 10), "10.00"))
        .unwrap();
    mgr.upsert_transaction(mgr.version(), sample_tx(2002, d(2026, 5, 11), "20.00"))
        .unwrap();

    assert!(mgr.can_undo());

    // Simulate external editor modifying `journals/2026-05.toml` (e.g. adding a comment)
    let jpath = dir.path().join("journals/2026-05.toml");
    let mut content = fs::read_to_string(&jpath).unwrap();
    content.push_str("\n# external user edit\n");
    fs::write(&jpath, &content).unwrap();
    let external_hash = sha256_file(&jpath).unwrap();

    // Attempting Undo MUST fail with UndoPreconditionFailed and MUST NOT overwrite external edit!
    let err = mgr.undo().unwrap_err();
    assert!(
        matches!(err, WorkspaceError::UndoPreconditionFailed { ref rel_path, .. } if rel_path == "journals/2026-05.toml"),
        "expected UndoPreconditionFailed, got {err:?}"
    );
    assert_eq!(
        sha256_file(&jpath).unwrap(),
        external_hash,
        "external edit must not be blindly overwritten by Undo"
    );
}

#[test]
fn redo_refused_after_external_file_edit() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(6001, d(2026, 5, 10), "10.00"))
        .unwrap();
    mgr.upsert_transaction(mgr.version(), sample_tx(6002, d(2026, 5, 11), "20.00"))
        .unwrap();
    mgr.undo().unwrap();
    assert!(mgr.can_redo());

    // External edit to journals/2026-05.toml before redo
    let jpath = dir.path().join("journals/2026-05.toml");
    let mut content = fs::read_to_string(&jpath).unwrap();
    content.push_str("\n# external edit blocking redo\n");
    fs::write(&jpath, &content).unwrap();

    let err = mgr.redo().unwrap_err();
    assert!(matches!(
        err,
        WorkspaceError::UndoPreconditionFailed { ref rel_path, .. } if rel_path == "journals/2026-05.toml"
    ));
}

#[test]
fn metadata_undo_and_redo_retry_preserves_exact_journal_bytes() {
    let (dir, mgr) = setup_basic_workspace();
    let assertion = RawBalanceAssertion {
        id: eid(1101),
        date: d(2026, 5, 30),
        account: "Assets:Cash".into(),
        amount: dec("0"),
        currency: "USD".into(),
    };
    mgr.upsert_balance_assertion(assertion.clone()).unwrap();

    let may = dir.path().join("journals/2026-05.toml");
    let june = dir.path().join("journals/2026-06.toml");
    let mut original = fs::read(&may).unwrap();
    original.extend_from_slice(b"\r\n# handwritten journal note\r\n");
    fs::write(&may, &original).unwrap();
    assert!(mgr.reload_from_disk().is_valid);

    mgr.upsert_balance_assertion(RawBalanceAssertion {
        date: d(2026, 6, 1),
        ..assertion
    })
    .unwrap();
    let may_after = fs::read(&may).unwrap();
    let june_after = fs::read(&june).unwrap();
    let version = mgr.version();
    let label = mgr.undo_label();

    fs::write(&june, b"# external edit").unwrap();
    assert!(matches!(
        mgr.undo(),
        Err(WorkspaceError::UndoPreconditionFailed { .. })
    ));
    assert_eq!(mgr.version(), version);
    assert_eq!(mgr.undo_label(), label);
    assert!(!mgr.can_redo());
    assert_eq!(fs::read(&may).unwrap(), may_after);
    assert_eq!(fs::read(&june).unwrap(), b"# external edit");

    fs::write(&june, &june_after).unwrap();
    mgr.undo().unwrap();
    assert_eq!(fs::read(&may).unwrap(), original);
    assert!(!june.exists());
    assert_eq!(mgr.redo_label(), label);

    fs::write(&june, b"# externally created").unwrap();
    assert!(matches!(
        mgr.redo(),
        Err(WorkspaceError::UndoPreconditionFailed { .. })
    ));
    assert_eq!(mgr.version(), version + 1);
    assert_eq!(mgr.redo_label(), label);
    assert_eq!(fs::read(&may).unwrap(), original);
    assert_eq!(fs::read(&june).unwrap(), b"# externally created");

    fs::remove_file(&june).unwrap();
    mgr.redo().unwrap();
    assert_eq!(fs::read(&may).unwrap(), may_after);
    assert_eq!(fs::read(&june).unwrap(), june_after);
    assert_eq!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::IgnoredSelfWrite
    );
}

#[test]
fn invalid_state_preserves_last_known_good_and_blocks_mutations() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(3001, d(2026, 5, 10), "42.00"))
        .unwrap();
    let good_journal = fs::read(dir.path().join("journals/2026-05.toml")).unwrap();

    // External user breaks TOML syntax in journals/2026-05.toml
    fs::write(
        dir.path().join("journals/2026-05.toml"),
        b"schema_version = 1\n[[tx]]\nthis is broken toml = [[\n",
    )
    .unwrap();

    let st = mgr.reload_from_disk();
    assert!(!st.is_valid);
    assert!(st.using_lkg);
    assert!(st.mutations_locked);
    assert!(!st.diagnostics.is_empty());
    assert_eq!(mgr.status(), st);
    mgr.with_state(|state| {
        assert!(!state.status.is_valid);
        assert!(!state.status.diagnostics.is_empty());
        let lkg = state.ledger.as_ref().expect("LKG ledger must be preserved");
        assert_eq!(lkg.live_tx_count(), 1);
    });

    // Mutations and Undo MUST be blocked while Invalid
    assert!(matches!(
        mgr.upsert_transaction(mgr.version(), sample_tx(3002, d(2026, 5, 12), "5.00")),
        Err(WorkspaceError::WorkspaceInvalid { .. })
    ));
    assert!(matches!(
        mgr.undo(),
        Err(WorkspaceError::WorkspaceInvalid { .. })
    ));

    // External user repairs the file -> reload returns to Valid!
    fs::write(dir.path().join("journals/2026-05.toml"), &good_journal).unwrap();
    let st2 = mgr.reload_from_disk();
    assert!(st2.is_valid);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);
}

#[test]
fn watcher_ignores_self_writes_and_reloads_external_edits() {
    let (dir, mgr) = setup_basic_workspace();
    let events: Arc<Mutex<Vec<WorkspaceEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);
    let _sub = mgr.subscribe(move |ev| {
        events_cb.lock().unwrap().push(ev);
    });

    // Self-write check via direct quiescent callback:
    mgr.upsert_transaction(mgr.version(), sample_tx(4001, d(2026, 5, 10), "10.00"))
        .unwrap();
    let v_after_self = mgr.version();
    assert_eq!(mgr.on_watcher_quiescent(), WatcherReloadOutcome::IgnoredSelfWrite);
    assert_eq!(mgr.version(), v_after_self);

    // Start real OS notify watcher with short quiescence
    let _watcher = mgr.start_watcher(Duration::from_millis(50)).unwrap();

    // Perform an external edit to journals/2026-05.toml (change memo)
    let jpath = dir.path().join("journals/2026-05.toml");
    let modified = fs::read_to_string(&jpath)
        .unwrap()
        .replace("Coffee", "External Espresso");
    fs::write(&jpath, modified).unwrap();

    // Wait up to 3 seconds for watcher to reload
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut reloaded = false;
    while Instant::now() < deadline {
        let matched = mgr
            .with_ledger(|ledger| {
                ledger
                    .live_transactions()
                    .next()
                    .is_some_and(|tx| tx.memo == "External Espresso")
            })
            .unwrap_or(false);
        if matched {
            reloaded = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    assert!(reloaded, "Watcher did not reload external edit within timeout");
    assert!(mgr.version() > v_after_self);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, WorkspaceEvent::SnapshotPublished { version } if *version > v_after_self)));
}

#[test]
fn watcher_detects_new_sync_conflict_even_when_managed_files_unchanged() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(7001, d(2026, 5, 10), "10.00"))
        .unwrap();

    let events: Arc<Mutex<Vec<WorkspaceEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);
    let _sub = mgr.subscribe(move |ev| {
        events_cb.lock().unwrap().push(ev);
    });

    // Drop a sync-conflict copy without changing any managed file
    fs::write(
        dir.path().join("journals/2026-05.sync-conflict-20260512.toml"),
        b"schema_version = 1\n",
    )
    .unwrap();

    let outcome = mgr.on_watcher_quiescent();
    assert!(matches!(
        outcome,
        WatcherReloadOutcome::ReloadedValid {
            conflict_count: 1,
            ..
        }
    ));
    assert_eq!(mgr.status().sync_conflict_files.len(), 1);
    assert!(events.lock().unwrap().iter().any(|ev| matches!(
        ev,
        WorkspaceEvent::ValidityChanged { status, .. }
            if status.is_valid && status.sync_conflict_files.len() == 1
    )));
}

#[test]
fn concurrent_commit_and_watcher_lock_coordination_never_sees_partial_state() {
    let (_dir, mgr) = setup_basic_workspace();
    let mgr_watcher = mgr.clone();

    let handle = std::thread::spawn(move || {
        for _ in 0..25 {
            let outcome = mgr_watcher.on_watcher_quiescent();
            // Each local commit publishes its hashes before releasing the I/O mutex.
            assert_eq!(outcome, WatcherReloadOutcome::IgnoredSelfWrite);
            assert!(mgr_watcher.is_valid());
        }
    });

    for i in 0..10u64 {
        mgr.upsert_transaction(mgr.version(), sample_tx(
            8000 + i,
            d(2026, 5, (i as u32 % 28) + 1),
            "15.00",
        ))
        .unwrap();
    }
    handle.join().unwrap();
    assert!(mgr.is_valid());
    mgr.with_ledger(|ledger| {
        assert_eq!(ledger.live_tx_count(), 10);
        let cash_id = ledger.symbols.get_account("Assets:Cash").unwrap();
        let food_id = ledger.symbols.get_account("Expenses:Food").unwrap();
        let usd_id = ledger.symbols.get_currency("USD").unwrap();
        assert_eq!(
            ledger
                .balance_at(cash_id, d(2026, 5, 31))
                .unwrap()
                .get(usd_id)
                .to_string(),
            "-150.00"
        );
        assert_eq!(
            ledger
                .balance_at(food_id, d(2026, 5, 31))
                .unwrap()
                .get(usd_id)
                .to_string(),
            "150.00"
        );
    })
    .unwrap();
}

#[test]
fn read_only_mode_rejects_mutations_and_init_acquires_lock() {
    let (dir, _mgr) = setup_basic_workspace();

    // Open in read-only mode (`acquire_lock: false`) while live writer holds lock
    let ro = WorkspaceManager::open_with_options(
        dir.path(),
        OpenOptions {
            acquire_lock: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(ro.is_read_only());
    assert!(ro.is_valid());

    // ALL mutating methods MUST fail with ReadOnlyMode
    assert!(matches!(
        ro.upsert_transaction(ro.version(), sample_tx(9302, d(2026, 5, 11), "5.00")),
        Err(WorkspaceError::ReadOnlyMode)
    ));
    assert!(matches!(
        ro.create_transaction(ro.version(), sample_tx(0, d(2026, 5, 11), "5.00")),
        Err(WorkspaceError::ReadOnlyMode)
    ));
    assert!(matches!(
        ro.update_transaction(ro.version(), sample_tx(9301, d(2026, 5, 11), "5.00")),
        Err(WorkspaceError::ReadOnlyMode)
    ));
    assert!(matches!(
        ro.delete_transaction(ro.version(), 9301),
        Err(WorkspaceError::ReadOnlyMode)
    ));
    assert!(matches!(ro.undo(), Err(WorkspaceError::ReadOnlyMode)));
    assert!(matches!(ro.redo(), Err(WorkspaceError::ReadOnlyMode)));

    // init_empty on an already-locked directory MUST fail with AlreadyLocked before writing!
    let init_dir = TempDir::new().unwrap();
    let _held_lock = WorkspaceFileLock::acquire(init_dir.path()).unwrap();
    let init_err = match WorkspaceManager::init_empty(init_dir.path(), "USD") {
        Ok(_) => panic!("init_empty must fail when app.lock is already held"),
        Err(e) => e,
    };
    assert!(matches!(init_err, WorkspaceError::AlreadyLocked(_)));
    assert!(!init_dir.path().join("workspace.toml").exists());
}

#[cfg(unix)]
#[test]
fn symlink_and_write_plan_path_containment() {
    use std::os::unix::fs::symlink;

    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(9401, d(2026, 5, 10), "10.00"))
        .unwrap();
    drop(mgr);

    // 1. Replace journals/2026-05.toml with a symlink pointing outside the workspace
    let outside = TempDir::new().unwrap();
    let outside_file = outside.path().join("secret.toml");
    fs::write(&outside_file, b"schema_version = 1\n").unwrap();
    let jpath = dir.path().join("journals/2026-05.toml");
    fs::remove_file(&jpath).unwrap();
    symlink(&outside_file, &jpath).unwrap();

    let load_err = ledger_workspace::load_raw_workspace(dir.path()).unwrap_err();
    assert!(
        matches!(load_err, WorkspaceError::UnsafePath { .. }),
        "expected UnsafePath on symlinked journal, got {load_err:?}"
    );

    // 2. WritePlan rejects symlink target and path traversal
    let symlink_write_err = WritePlan::new()
        .write_file("journals/2026-05.toml", b"pwned".to_vec(), None)
        .apply(dir.path())
        .unwrap_err();
    assert!(matches!(symlink_write_err, WorkspaceError::UnsafePath { .. }));
    assert_eq!(fs::read(&outside_file).unwrap(), b"schema_version = 1\n");

    let traversal_err = WritePlan::new()
        .write_file("../outside.toml", b"pwned".to_vec(), None)
        .apply(dir.path())
        .unwrap_err();
    assert!(matches!(traversal_err, WorkspaceError::UnsafePath { .. }));
    assert!(!dir.path().parent().unwrap().join("outside.toml").exists());
}

#[test]
fn subscribe_scoped_releases_app_lock_on_drop() {
    let dir = TempDir::new().unwrap();
    // Keep SubscriptionGuard ALIVE in outer scope while dropping WorkspaceManager!
    // Proves SubscriptionGuard only holds Weak<ManagerInner> and NEVER pins `.ledger-state/app.lock`.
    let _guard = {
        let mgr = WorkspaceManager::init_empty(dir.path(), "USD").unwrap();
        let guard = mgr.subscribe(|_ev| {});
        drop(mgr);
        guard
    };
    // `_guard` is still alive here, yet reopening MUST succeed immediately!
    let mgr2 = WorkspaceManager::open(dir.path()).unwrap();
    assert!(mgr2.is_valid());
    drop(_guard);
}

#[cfg(unix)]
#[test]
fn rejects_symlinked_app_lock_in_ledger_state() {
    use std::os::unix::fs::symlink;

    let outside = TempDir::new().unwrap();
    let victim = outside.path().join("victim.txt");
    fs::write(&victim, b"do-not-truncate").unwrap();

    let dir = TempDir::new().unwrap();
    fs::create_dir_all(dir.path().join(".ledger-state")).unwrap();
    symlink(&victim, dir.path().join(".ledger-state/app.lock")).unwrap();
    let lock_err = WorkspaceFileLock::acquire(dir.path()).unwrap_err();
    assert!(matches!(lock_err, WorkspaceError::UnsafePath { .. }));
    assert_eq!(fs::read(&victim).unwrap(), b"do-not-truncate");
}

#[test]
fn init_empty_creates_nonexistent_nested_root() {
    let parent = TempDir::new().unwrap();
    let nested = parent.path().join("brand-new/nested-ledger");
    assert!(!nested.exists());
    let mgr = WorkspaceManager::init_empty(&nested, "USD").unwrap();
    assert!(mgr.is_valid());
    assert!(nested.join("workspace.toml").exists());
}

#[test]
fn open_or_init_seeds_accounts_and_preserves_existing_workspace() {
    let dir = TempDir::new().unwrap();
    let seed = vec![
        RawAccount {
            name: "Assets:Bank:Checking".to_string(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Expenses:Food".to_string(),
            root_type: AccountType::Expenses,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
    ];

    // 1. Fresh open_or_init seeds accounts with empty Undo stack
    let mgr = WorkspaceManager::open_or_init(dir.path(), "USD", &seed).unwrap();
    assert!(mgr.is_valid());
    assert!(!mgr.can_undo());
    assert_eq!(mgr.with_ledger(|l| l.accounts().len()).unwrap(), 2);
    drop(mgr);

    // 2. Re-calling open_or_init on an existing workspace opens it WITHOUT overwriting accounts
    let mgr2 = WorkspaceManager::open_or_init(dir.path(), "CNY", &[]).unwrap();
    assert!(mgr2.is_valid());
    assert_eq!(mgr2.with_ledger(|l| l.accounts().len()).unwrap(), 2);
    assert_eq!(
        mgr2.with_state(|s| s.config.as_ref().unwrap().display_currency.clone()),
        "USD"
    );
}

#[cfg(unix)]
#[test]
fn mid_plan_price_write_failure_reverts_shard_reconciles_state_and_allows_retry() {
    use std::os::unix::fs::PermissionsExt;

    struct ChmodGuard {
        path: std::path::PathBuf,
    }
    impl Drop for ChmodGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o700));
        }
    }

    let (dir, mgr) = setup_basic_workspace();
    drop(mgr);
    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    let v_before = mgr.version();
    assert!(!mgr.can_undo());

    // Pre-create writable `prices/` subdir, then make workspace root read-only (`0o500`):
    // - Op 0 (`prices/2026.toml`) SUCCEEDS (inside writable `prices/` dir)
    // - Op 1 (`workspace.toml`) FAILS (cannot create temp file in read-only root dir)
    let prices_dir = dir.path().join("prices");
    fs::create_dir_all(&prices_dir).unwrap();
    fs::set_permissions(&prices_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let _restore_root = ChmodGuard {
        path: dir.path().to_path_buf(),
    };
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();

    // Only enforce when not running as root (root bypasses 0o500 permissions on Unix)
    let root_unwritable = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.path().join(".probe_write"))
        .is_err();
    if !root_unwritable {
        let _ = fs::remove_file(dir.path().join(".probe_write"));
        return;
    }

    let price = RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.10"),
        source: Some("manual".to_string()),
    };

    // Multi-file WritePlan: Op 0 (`prices/2026.toml`) writes in writable `prices/`,
    // then Op 1 (`workspace.toml`) fails on read-only root -> best-effort revert unlinks `prices/2026.toml`!
    let plan_err = WritePlan::new()
        .write_file(
            "prices/2026.toml",
            format_prices_file(&PricesFile {
                schema_version: CURRENT_SCHEMA_VERSION,
                prices: vec![price.clone()],
            })
            .into_bytes(),
            Some(None),
        )
        .write_file("workspace.toml", b"schema_version = 1\n".to_vec(), None)
        .apply(dir.path())
        .unwrap_err();
    assert!(matches!(plan_err, WorkspaceError::Io { .. }));

    // Best-effort revert MUST have deleted the newly created `prices/2026.toml` shard!
    assert!(
        !prices_dir.join("2026.toml").exists(),
        "failed multi-file write must revert created prices/2026.toml shard"
    );
    assert!(mgr.is_valid());
    assert_eq!(mgr.version(), v_before);
    assert!(!mgr.can_undo());
    assert_eq!(mgr.on_watcher_quiescent(), WatcherReloadOutcome::IgnoredSelfWrite);

    // Restore write permissions on workspace root and upsert price -> MUST succeed cleanly!
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let outcome = mgr.upsert_price(price).unwrap();
    assert_eq!(outcome.version, v_before + 1);
    assert!(prices_dir.join("2026.toml").exists());
    assert!(mgr.is_valid());
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
    assert_eq!(mgr.on_watcher_quiescent(), WatcherReloadOutcome::IgnoredSelfWrite);
}

#[cfg(unix)]
#[test]
fn prices_dir_mode_0300_sync_dir_failure_reverts_shard_and_allows_retry() {
    use std::os::unix::fs::PermissionsExt;

    struct ChmodGuard {
        path: std::path::PathBuf,
    }
    impl Drop for ChmodGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o755));
        }
    }

    let (dir, mgr) = setup_basic_workspace();
    drop(mgr);
    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    let v_before = mgr.version();

    // `0o300` (`-wx------`): writable + searchable, NOT readable!
    // `fs::rename` into `prices/2026.toml` succeeds, and then `sync_dir("prices")` fails with EACCES.
    let prices_dir = dir.path().join("prices");
    fs::create_dir_all(&prices_dir).unwrap();
    let _restore_prices = ChmodGuard {
        path: prices_dir.clone(),
    };
    fs::set_permissions(&prices_dir, fs::Permissions::from_mode(0o300)).unwrap();

    // Skip if running as root (root bypasses 0o300 read restriction)
    if fs::read_dir(&prices_dir).is_ok() {
        return;
    }

    let price = RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.12"),
        source: Some("manual".to_string()),
    };

    let err = mgr.upsert_price(price.clone()).unwrap_err();
    assert!(matches!(err, WorkspaceError::Io { .. }));

    // Because rename was recorded BEFORE `sync_dir`, rollback MUST have unlinked `prices/2026.toml`!
    assert!(
        matches!(
            fs::symlink_metadata(prices_dir.join("2026.toml")),
            Err(ref e) if e.kind() == std::io::ErrorKind::NotFound
        ),
        "prices/2026.toml must be reverted when sync_dir(prices/) fails"
    );
    assert!(mgr.is_valid());
    assert_eq!(mgr.version(), v_before);
    assert!(!mgr.can_undo());

    // Restore `0o755` on `prices/` -> watcher sees clean disk state and retry MUST succeed cleanly!
    fs::set_permissions(&prices_dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(mgr.on_watcher_quiescent(), WatcherReloadOutcome::IgnoredSelfWrite);
    let outcome = mgr.upsert_price(price).unwrap();
    assert_eq!(outcome.version, v_before + 1);
    assert!(prices_dir.join("2026.toml").exists());
    assert!(mgr.is_valid());
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
}

#[cfg(unix)]
#[test]
fn failed_write_never_mutates_in_memory_state_or_emits_events_until_write_succeeds() {
    use std::os::unix::fs::PermissionsExt;

    struct ChmodGuard {
        path: std::path::PathBuf,
    }
    impl Drop for ChmodGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o700));
        }
    }

    let (dir, mgr) = setup_basic_workspace();
    mgr.upsert_transaction(mgr.version(), sample_tx(7701, d(2026, 5, 10), "30.00"))
        .unwrap();
    drop(mgr);

    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    let v_before = mgr.version();
    assert!(!mgr.can_undo());

    let events: Arc<Mutex<Vec<WorkspaceEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);
    let _sub = mgr.subscribe(move |ev| {
        events_cb.lock().unwrap().push(ev);
    });

    let prices_dir = dir.path().join("prices");
    fs::create_dir_all(&prices_dir).unwrap();
    let _restore_prices = ChmodGuard {
        path: prices_dir.clone(),
    };
    fs::set_permissions(&prices_dir, fs::Permissions::from_mode(0o500)).unwrap();

    // Skip if running as root
    let prices_unwritable = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(prices_dir.join(".probe_write"))
        .is_err();
    if !prices_unwritable {
        let _ = fs::remove_file(prices_dir.join(".probe_write"));
        return;
    }

    let price = RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.15"),
        source: Some("manual".to_string()),
    };

    // Writing `prices/2026.toml` fails on read-only `prices/` dir:
    // `WorkspaceManager` keeps in-memory state completely untouched (no version bump, no undo,
    // no events, no price visible to readers).
    let err = mgr.upsert_price(price.clone()).unwrap_err();
    assert!(matches!(err, WorkspaceError::Io { .. }));
    assert!(!prices_dir.join("2026.toml").exists());
    assert!(mgr.is_valid());
    assert_eq!(mgr.version(), v_before);
    assert!(!mgr.can_undo());
    assert!(events.lock().unwrap().is_empty());
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 0);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);

    // Restore permissions: only once the writer succeeds does memory update and emit to subscribers.
    fs::set_permissions(&prices_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let outcome = mgr.upsert_price(price).unwrap();
    assert_eq!(outcome.version, v_before + 1);
    assert!(mgr.is_valid());
    assert!(mgr.can_undo());
    assert_eq!(
        *events.lock().unwrap(),
        vec![WorkspaceEvent::SnapshotPublished {
            version: v_before + 1
        }]
    );
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
}

#[test]
fn tag_and_project_history_preserve_transaction_slots_and_checkpoints() {
    let (dir, mgr) = setup_basic_workspace();
    let generation = mgr.with_state(|s| s.ledger_generation);
    let project = RawProject {
        name: "Home".into(),
        status: ProjectStatus::Active,
        start_date: None,
        end_date: None,
        description: None,
    };
    mgr.upsert_project(project.clone()).unwrap();
    let mut tx = sample_tx(123, d(2026, 4, 1), "10");
    tx.project = Some("Home".into());
    tx.tags = vec!["family".into()];
    mgr.create_transaction(mgr.version(), tx.clone()).unwrap();
    // Preserve a tombstoned slot as well as the live one.
    mgr.update_transaction(mgr.version(), tx).unwrap();

    let (project_id, tag_id, slot, checkpoint) = mgr
        .with_ledger(|l| {
            (
                l.symbols.get_project("Home").unwrap(),
                l.symbols.get_tag("family").unwrap(),
                l.indexes().tx_idx_by_id[&eid(123)],
                l.checkpoints().values().next().unwrap().balances.clone(),
            )
        })
        .unwrap();
    let tag = RawTagMeta {
        name: "family".into(),
        color: Some("red".into()),
        group: None,
        description: None,
    };
    mgr.upsert_tag(tag.clone()).unwrap(); // The tag already exists on a transaction.
    mgr.upsert_tag(RawTagMeta {
        color: Some("blue".into()),
        ..tag
    })
    .unwrap();
    mgr.upsert_project(RawProject {
        status: ProjectStatus::Archived,
        ..project
    })
    .unwrap();

    let check = |expected_color: Option<&str>, status: ProjectStatus| {
        mgr.with_ledger(|l| {
            let tx = l.transaction(slot).unwrap();
            assert_eq!(tx.id, eid(123));
            assert_eq!(tx.project_id, Some(project_id));
            assert_eq!(tx.tag_ids, [tag_id]);
            assert_eq!(l.project(project_id).unwrap().status, status);
            assert_eq!(
                l.tag_metas().first().and_then(|t| t.color.as_deref()),
                expected_color
            );
        })
        .unwrap();
        assert_eq!(mgr.with_state(|s| s.ledger_generation), generation);
        let raw = ledger_workspace::load_raw_workspace(dir.path())
            .unwrap()
            .data;
        assert_eq!(raw.projects[0].status, status);
        assert_eq!(
            raw.tags.first().and_then(|t| t.color.as_deref()),
            expected_color
        );
    };
    check(Some("blue"), ProjectStatus::Archived);
    mgr.undo().unwrap();
    check(Some("blue"), ProjectStatus::Active);
    mgr.undo().unwrap();
    check(Some("red"), ProjectStatus::Active);
    mgr.undo().unwrap();
    check(None, ProjectStatus::Active);
    mgr.with_ledger(|l| {
        assert!(Arc::ptr_eq(
            &l.checkpoints().values().next().unwrap().balances,
            &checkpoint
        ));
    })
    .unwrap();
    mgr.undo().unwrap(); // Undo transaction update and create before removing the project.
    mgr.undo().unwrap();
    mgr.undo().unwrap();
    assert!(mgr
        .with_ledger(|l| l.project(project_id).is_none())
        .unwrap());
    for _ in 0..6 {
        mgr.redo().unwrap();
    }
    check(Some("blue"), ProjectStatus::Archived);
}

#[test]
fn undo_project_creation_respects_live_references_after_external_reload() {
    let (dir, mgr) = setup_basic_workspace();
    let project = RawProject {
        name: "Home".into(),
        status: ProjectStatus::Active,
        start_date: None,
        end_date: None,
        description: None,
    };
    // On reload the canonical file orders "Home" first and reassigns both project IDs.
    mgr.upsert_project(RawProject {
        name: "Work".into(),
        ..project.clone()
    })
    .unwrap();
    mgr.upsert_project(project).unwrap();
    let mut tx = sample_tx(234, d(2026, 4, 1), "10");
    tx.project = Some("Home".into());
    let journal = dir.path().join("journals/2026-04.toml");
    fs::create_dir_all(journal.parent().unwrap()).unwrap();
    fs::write(
        &journal,
        format_journal_file(&JournalFile {
            transactions: vec![tx],
            ..Default::default()
        }),
    )
    .unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    let version = mgr.version();
    let projects = dir.path().join("metadata/projects.toml");
    let original = fs::read(&projects).unwrap();
    assert!(matches!(
        mgr.undo(),
        Err(WorkspaceError::ValidationFailed(_))
    ));
    assert_eq!(fs::read(&projects).unwrap(), original);
    assert_eq!(mgr.version(), version);
    assert!(mgr.can_undo());

    fs::remove_file(journal).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    mgr.undo().unwrap();
    mgr.with_ledger(|l| {
        assert_eq!(l.projects().len(), 1);
        assert_eq!(
            l.project(l.symbols.get_project("Work").unwrap())
                .unwrap()
                .name,
            "Work"
        );
    })
    .unwrap();
    mgr.redo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.projects().len()), Some(2));
}

#[test]
fn tombstone_tx_undo_redo_avoids_rebuild_and_handles_generation_bump_fallback() {
    let (dir, mgr) = setup_basic_workspace();
    let initial_gen = mgr.with_state(|st| st.ledger_generation);

    // 1. Create tx, same-month update, cross-month update, delete, plus price upsert —
    //    NONE of these should rebuild Ledger (`ledger_generation` must stay constant)!
    let created = mgr
        .create_transaction(mgr.version(), sample_tx(0, d(2026, 4, 10), "20.00"))
        .unwrap();
    let tx_id = created.entity_id.unwrap();

    mgr.update_transaction(mgr.version(), sample_tx(tx_id, d(2026, 4, 12), "35.00"))
        .unwrap();
    mgr.update_transaction(mgr.version(), sample_tx(tx_id, d(2026, 5, 15), "50.00"))
        .unwrap();
    mgr.delete_transaction(mgr.version(), tx_id).unwrap();
    let slot_count = || mgr.with_ledger(|l| l.raw_transactions().len()).unwrap();
    let slots_after_edits = slot_count();

    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.10"),
        source: Some("manual".to_string()),
    })
    .unwrap();

    assert_eq!(
        mgr.with_state(|st| st.ledger_generation),
        initial_gen,
        "tx and price mutations must update Ledger in place without full rebuild"
    );

    // Undo all 5 ops in reverse order -> generation MUST stay identical!
    mgr.undo().unwrap(); // undo price (deletes prices/2026.toml)
    assert!(!dir.path().join("prices/2026.toml").exists());
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 0);

    mgr.undo().unwrap(); // undo delete -> tx back in May with $50
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);
    assert_eq!(
        mgr.with_ledger(|l| l.transaction_by_id(eid(tx_id)).unwrap().date)
            .unwrap(),
        d(2026, 5, 15)
    );

    mgr.undo().unwrap(); // undo cross-month move -> tx back in April with $35, May deleted
    assert!(!dir.path().join("journals/2026-05.toml").exists());
    assert_eq!(
        mgr.with_ledger(|l| l.transaction_by_id(eid(tx_id)).unwrap().date)
            .unwrap(),
        d(2026, 4, 12)
    );

    mgr.undo().unwrap(); // undo same-month update -> tx back on April 10 with $20
    assert_eq!(
        mgr.with_ledger(|l| l.transaction_by_id(eid(tx_id)).unwrap().date)
            .unwrap(),
        d(2026, 4, 10)
    );

    mgr.undo().unwrap(); // undo create -> 0 live txs, April deleted
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 0);
    assert!(!dir.path().join("journals/2026-04.toml").exists());
    assert_eq!(slot_count(), slots_after_edits);

    assert_eq!(
        mgr.with_state(|st| st.ledger_generation),
        initial_gen,
        "tombstone undo must NOT trigger full Ledger rebuild"
    );

    // Redo all 5 ops -> generation MUST still stay identical!
    for _ in 0..5 {
        mgr.redo().unwrap();
    }
    assert_eq!(slot_count(), slots_after_edits);
    assert_eq!(mgr.with_state(|st| st.ledger_generation), initial_gen);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 0);
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
    assert!(dir.path().join("prices/2026.toml").exists());

    // 2. Interleaved account upsert bumps `ledger_generation`:
    //    undoing account + earlier tx mutation must fall back & re-anchor cleanly!
    let tx2 = mgr
        .create_transaction(mgr.version(), sample_tx(0, d(2026, 6, 1), "15.00"))
        .unwrap();
    let tx2_id = tx2.entity_id.unwrap();
    let gen_before_acc = mgr.with_state(|st| st.ledger_generation);

    mgr.upsert_account(RawAccount {
        name: "Assets:Savings".to_string(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["USD".to_string()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    assert!(mgr.with_state(|st| st.ledger_generation) > gen_before_acc);

    mgr.undo().unwrap(); // undo account upsert (FullReload)
    let gen_after_acc_undo = mgr.with_state(|st| st.ledger_generation);
    assert!(mgr.with_ledger(|l| l.account_by_name("Assets:Savings").is_none()).unwrap());

    mgr.undo().unwrap(); // undo tx2 create via fallback + re-anchor!
    assert_eq!(mgr.with_state(|st| st.ledger_generation), gen_after_acc_undo);
    assert!(mgr.with_ledger(|l| l.transaction_by_id(eid(tx2_id)).is_none()).unwrap());

    mgr.redo().unwrap(); // redo tx2 create via re-anchored fast toggle!
    assert_eq!(mgr.with_state(|st| st.ledger_generation), gen_after_acc_undo);
    assert!(mgr.with_ledger(|l| l.transaction_by_id(eid(tx2_id)).is_some()).unwrap());
}

#[test]
fn single_transaction_edits_replay_exact_journal_versions() {
    let (dir, mgr) = setup_basic_workspace();
    let date = d(2026, 5, 10);
    let id = mgr.upsert_transaction(mgr.version(), sample_tx(1, date, "10.00")).unwrap();
    assert_eq!(id.entity_id, Some(1));
    assert_eq!(mgr.undo_label().as_deref(), Some("Create transaction 1"));

    let path = dir.path().join("journals/2026-05.toml");
    let original = format!(
        "# Preserve this comment\n{}",
        fs::read_to_string(&path).unwrap()
    );
    fs::write(&path, &original).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    assert!(matches!(
        mgr.create_transaction(mgr.version(), sample_tx(1, date, "12.00")),
        Err(WorkspaceError::ValidationFailed(_))
    ));
    assert!(matches!(
        mgr.update_transaction(mgr.version(), sample_tx(2, date, "12.00")),
        Err(WorkspaceError::NotFound(_))
    ));

    let updated = mgr.upsert_transaction(mgr.version(), sample_tx(1, date, "12.00")).unwrap();
    assert_eq!(updated.entity_id, Some(1));
    assert_eq!(mgr.undo_label().as_deref(), Some("Update transaction 1"));
    let updated_bytes = fs::read(&path).unwrap();
    let deleted = mgr.delete_transaction(mgr.version(), 1).unwrap();
    assert_eq!(deleted.entity_id, Some(1));
    assert_eq!(mgr.undo_label().as_deref(), Some("Delete transaction 1"));
    let deleted_bytes = fs::read(&path).unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()), Some(0));

    assert!(mgr.reload_from_disk().is_valid);
    mgr.undo().unwrap();
    assert_eq!(fs::read(&path).unwrap(), updated_bytes);
    mgr.undo().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    mgr.redo().unwrap();
    assert_eq!(fs::read(&path).unwrap(), updated_bytes);
    mgr.redo().unwrap();
    assert_eq!(fs::read(&path).unwrap(), deleted_bytes);
}

#[test]
fn non_canonical_journals_are_ignored_and_misplaced_entries_relocated_on_load() {
    let (dir, mgr) = setup_basic_workspace();
    // Create an existing Jan 2026 tx in journals/2026-01.toml and a Feb 2026 tx in journals/2026-02.toml
    let jan_existing = mgr
        .create_transaction(mgr.version(), sample_tx(0, d(2026, 1, 10), "10.00"))
        .unwrap()
        .entity_id
        .unwrap();
    let feb_stay = mgr
        .create_transaction(mgr.version(), sample_tx(0, d(2026, 2, 15), "20.00"))
        .unwrap()
        .entity_id
        .unwrap();
    drop(mgr);

    // 1. Place a non-canonical file `journals/custom.toml` and malformed month `journals/2026-13.toml`:
    //    both must be completely ignored on load (no warnings, entries not loaded).
    let custom_jf = JournalFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        transactions: vec![sample_tx(555_001, d(2026, 1, 5), "99.00")],
        balances: Vec::new(),
    };
    fs::write(
        dir.path().join("journals/custom.toml"),
        format_journal_file(&custom_jf),
    )
    .unwrap();
    fs::write(
        dir.path().join("journals/2026-13.toml"),
        "not even valid toml = [[",
    )
    .unwrap();

    // 2. Put a 2026-01-01 transaction, a 2026-03-05 transaction (brand-new target shard),
    //    and a 2026-01-31 balance assertion into `journals/2026-02.toml`!
    let misplaced_jan_tx_id = 555_002u64;
    let misplaced_mar_tx_id = 555_003u64;
    let misplaced_jan_bal_id = 555_004u64;
    let mut feb_jf = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-02.toml")).unwrap(),
        "journals/2026-02.toml",
    )
    .unwrap();
    feb_jf
        .transactions
        .push(sample_tx(misplaced_jan_tx_id, d(2026, 1, 1), "15.00"));
    feb_jf
        .transactions
        .push(sample_tx(misplaced_mar_tx_id, d(2026, 3, 5), "25.00"));
    feb_jf.balances.push(RawBalanceAssertion {
        id: eid(misplaced_jan_bal_id),
        date: d(2026, 1, 31),
        account: "Assets:Cash".to_string(),
        amount: dec("-25.00"),
        currency: "USD".to_string(),
    });
    fs::write(
        dir.path().join("journals/2026-02.toml"),
        format_journal_file(&feb_jf),
    )
    .unwrap();

    // 3. Place a non-canonical price file `prices/custom.toml` (must be ignored) and put a
    //    2025-06-01 FX rate inside `prices/2026.toml` (must be relocated to `prices/2025.toml`).
    fs::create_dir_all(dir.path().join("prices")).unwrap();
    fs::write(
        dir.path().join("prices/custom.toml"),
        "not valid toml = [[",
    )
    .unwrap();
    fs::write(
        dir.path().join("prices/2026.toml"),
        format_prices_file(&PricesFile {
            schema_version: CURRENT_SCHEMA_VERSION,
            prices: vec![
                RawFxRate {
                    date: d(2025, 6, 1),
                    base: "EUR".to_string(),
                    quote: "USD".to_string(),
                    rate: dec("1.08"),
                    source: Some("moved".into()),
                },
                RawFxRate {
                    date: d(2026, 2, 1),
                    base: "EUR".to_string(),
                    quote: "USD".to_string(),
                    rate: dec("1.12"),
                    source: Some("retained".into()),
                },
            ],
        }),
    )
    .unwrap();

    // Opening the workspace immediately relocates misplaced journal and price entries without warning.
    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    let status = mgr.status();
    assert!(status.is_valid);
    assert!(status.diagnostics.is_empty(), "expected no warnings or errors, got {:?}", status.diagnostics);

    // Non-canonical files were ignored.
    assert!(mgr
        .with_ledger(|l| l.transaction_by_id(eid(555_001)).is_none())
        .unwrap());
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 4);
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 2);

    // Verify price shards on disk were immediately relocated to canonical YYYY.toml files.
    let p2025 = parse_prices_file(
        &fs::read_to_string(dir.path().join("prices/2025.toml")).unwrap(),
        "prices/2025.toml",
    )
    .unwrap();
    assert_eq!(p2025.prices.len(), 1);
    assert_eq!(p2025.prices[0].date, d(2025, 6, 1));
    assert_eq!(p2025.prices[0].source.as_deref(), Some("moved"));
    let p2026 = parse_prices_file(
        &fs::read_to_string(dir.path().join("prices/2026.toml")).unwrap(),
        "prices/2026.toml",
    )
    .unwrap();
    assert_eq!(p2026.prices.len(), 1);
    assert_eq!(p2026.prices[0].date, d(2026, 2, 1));
    assert_eq!(p2026.prices[0].source.as_deref(), Some("retained"));

    // Verify files on disk were immediately rewritten to canonical YYYY-MM.toml shards.
    let jan_disk = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-01.toml")).unwrap(),
        "journals/2026-01.toml",
    )
    .unwrap();
    let jan_tx_ids: Vec<u64> = jan_disk.transactions.iter().map(|t| t.id.raw()).collect();
    assert_eq!(jan_tx_ids.len(), 2);
    assert!(jan_tx_ids.contains(&jan_existing));
    assert!(jan_tx_ids.contains(&misplaced_jan_tx_id));
    assert_eq!(jan_disk.balances.len(), 1);
    assert_eq!(jan_disk.balances[0].id, eid(misplaced_jan_bal_id));

    let feb_disk = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-02.toml")).unwrap(),
        "journals/2026-02.toml",
    )
    .unwrap();
    assert_eq!(feb_disk.transactions.len(), 1);
    assert_eq!(feb_disk.transactions[0].id, eid(feb_stay));
    assert!(feb_disk.balances.is_empty());

    let mar_disk = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-03.toml")).unwrap(),
        "journals/2026-03.toml",
    )
    .unwrap();
    assert_eq!(mar_disk.transactions.len(), 1);
    assert_eq!(mar_disk.transactions[0].id, eid(misplaced_mar_tx_id));

    // File hashes were updated so the watcher treats the relocation as a self-write (no reload loop).
    assert_eq!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::IgnoredSelfWrite
    );

    // Deleting a relocated tx updates its new canonical shard cleanly and undo restores it.
    mgr.delete_transaction(mgr.version(), misplaced_mar_tx_id).unwrap();
    let mar_after_del = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-03.toml")).unwrap(),
        "journals/2026-03.toml",
    )
    .unwrap();
    assert!(mar_after_del.transactions.is_empty());

    mgr.undo().unwrap();
    let mar_after_undo = parse_journal_file(
        &fs::read_to_string(dir.path().join("journals/2026-03.toml")).unwrap(),
        "journals/2026-03.toml",
    )
    .unwrap();
    assert_eq!(mar_after_undo.transactions.len(), 1);
    assert_eq!(mar_after_undo.transactions[0].id, eid(misplaced_mar_tx_id));
}

#[test]
fn price_crud_updates_ledger_overwrites_file_and_supports_undo_redo() {
    let (dir, mgr) = setup_basic_workspace();
    let initial_gen = mgr.with_state(|s| s.ledger_generation);

    // Create price
    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.10"),
        source: Some("manual".to_string()),
    })
    .unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
    assert_eq!(mgr.with_ledger(|l| l.fx_rates()[0].rate).unwrap(), dec("1.10"));

    // Update price in place
    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".to_string(),
        quote: "USD".to_string(),
        rate: dec("1.15"),
        source: None,
    })
    .unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
    assert_eq!(mgr.with_ledger(|l| l.fx_rates()[0].rate).unwrap(), dec("1.15"));

    // Delete price
    mgr.delete_price(d(2026, 5, 1), "EUR", "USD").unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 0);
    assert!(matches!(
        mgr.delete_price(d(2026, 5, 1), "EUR", "USD"),
        Err(WorkspaceError::NotFound(_))
    ));

    // Undo delete -> 1.15, undo update -> 1.10, redo update -> 1.15, redo delete -> empty
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates()[0].rate).unwrap(), dec("1.15"));
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates()[0].rate).unwrap(), dec("1.10"));
    mgr.redo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates()[0].rate).unwrap(), dec("1.15"));
    mgr.redo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 0);
    assert_eq!(mgr.with_state(|s| s.ledger_generation), initial_gen);

    // Reload from disk matches empty prices file
    let st = mgr.reload_from_disk();
    assert!(st.is_valid);
    assert!(dir.path().join("prices/2026.toml").exists());
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 0);
}

#[test]
fn issue_7_multi_term_posting_amounts_persist_reload_and_undo_redo() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
    for (name, root_type) in [
        ("Assets:Bank:AUD", AccountType::Assets),
        ("Expenses:Food", AccountType::Expenses),
    ] {
        mgr.upsert_account(RawAccount {
            name: name.to_string(),
            root_type,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        })
        .unwrap();
    }

    let created = mgr
        .create_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 14),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: None,
            tags: Vec::new(),
            memo: "Combined groceries".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:AUD".to_string(),
                    amount: pamt("-44.7"),
                    currency: "AUD".to_string(),
                    payee: None,
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food".to_string(),
                    amount: pamt("22.3 + 22.4"),
                    currency: "AUD".to_string(),
                    payee: Some("Woolworths".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    let tx_id = created.entity_id.unwrap();

    // 1. Raw expression text is persisted verbatim to disk in journals/2026-05.toml!
    let toml_text = fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
    assert!(
        toml_text.contains(r#"amount = "22.3 + 22.4""#),
        "expected raw sum expression on disk, got:\n{toml_text}"
    );
    assert!(toml_text.contains(r#"amount = "-44.7""#));

    // 2. Balance assertion matches exact sum (44.70 == 22.3 + 22.4).
    mgr.upsert_balance_assertion(RawBalanceAssertion {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 31),
        account: "Expenses:Food".to_string(),
        amount: dec("44.70"),
        currency: "AUD".to_string(),
    })
    .unwrap();
    assert!(mgr
        .with_ledger(|l| l.balance_assertion_results().iter().all(|r| r.passed))
        .unwrap());

    // 3. Reloading from disk preserves exact Vec<ExactDecimal> terms & string representation!
    let st = mgr.reload_from_disk();
    assert!(st.is_valid);
    let raw_after_reload = mgr
        .with_ledger(|l| l.transaction_to_raw(l.transaction_by_id(eid(tx_id)).unwrap()))
        .unwrap();
    assert_eq!(raw_after_reload.postings[1].amount.to_string(), "22.3 + 22.4");
    assert_eq!(raw_after_reload.postings[1].amount.terms().len(), 2);

    // 4. Update with subtraction expression, then undo & redo preserves expressions cleanly.
    mgr.update_transaction(mgr.version(), RawTransaction {
        id: eid(tx_id),
        date: d(2026, 5, 14),
        status: TransactionStatus::Cleared,
        kind: TransactionKind::Standard,
        seq: None,
        project: None,
        tags: Vec::new(),
        memo: "Updated with refund".to_string(),
        postings: vec![
            RawPosting {
                account: "Assets:Bank:AUD".to_string(),
                amount: pamt("-40.0"),
                currency: "AUD".to_string(),
                payee: None,
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Food".to_string(),
                amount: pamt("22.3 + 22.4 - 4.7"),
                currency: "AUD".to_string(),
                payee: Some("Woolworths".to_string()),
                tags: Vec::new(),
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();
    let updated_toml = fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
    assert!(updated_toml.contains(r#"amount = "22.3 + 22.4 - 4.7""#));

    mgr.undo().unwrap();
    let undone_toml = fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
    assert!(undone_toml.contains(r#"amount = "22.3 + 22.4""#));

    mgr.redo().unwrap();
    let redone_toml = fs::read_to_string(dir.path().join("journals/2026-05.toml")).unwrap();
    assert!(redone_toml.contains(r#"amount = "22.3 + 22.4 - 4.7""#));

    // 5. Compact spacing on disk parses cleanly and formats idempotently.
    let compact_toml = r#"
schema_version = 1
[[tx]]
id = 2026051400000099
date = 2026-05-14
status = "cleared"
postings = [
  { account = "Assets:Bank:AUD", amount = "-22.3-22.4", currency = "AUD" },
  { account = "Expenses:Food", amount = "22.3+22.4", currency = "AUD" },
]
"#;
    let parsed = parse_journal_file(compact_toml, "journals/2026-05.toml").unwrap();
    assert_eq!(parsed.transactions[0].postings[0].amount.to_string(), "-22.3 - 22.4");
    assert_eq!(parsed.transactions[0].postings[1].amount.to_string(), "22.3 + 22.4");
    let formatted = format_journal_file(&parsed);
    assert_eq!(format_journal_file(&parse_journal_file(&formatted, "journals/2026-05.toml").unwrap()), formatted);
}

#[test]
fn single_price_edits_retain_other_quotes_sources_across_reload_and_history() {
    let (dir, mgr) = setup_basic_workspace();
    let path = "prices/2026.toml";
    let read_quotes = || {
        let text = fs::read_to_string(dir.path().join(path)).unwrap();
        parse_prices_file(&text, path).unwrap().prices
    };
    let seed = RawFxRate {
        date: d(2026, 5, 1),
        base: "EUR".into(),
        quote: "CNY".into(),
        rate: dec("7.9"),
        source: Some("provider".into()),
    };
    mgr.upsert_price(seed.clone()).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    let mut edit = RawFxRate {
        date: d(2026, 5, 2),
        source: Some("manual".into()),
        ..seed.clone()
    };
    mgr.upsert_price(edit.clone()).unwrap();
    assert_eq!(read_quotes(), [seed.clone(), edit.clone()]);

    edit.rate = dec("8.1");
    edit.source = None;
    mgr.upsert_price(edit.clone()).unwrap();
    assert_eq!(read_quotes(), [seed.clone(), edit.clone()]);
    mgr.delete_price(edit.date, &edit.base, &edit.quote).unwrap();
    assert_eq!(read_quotes(), [seed.clone()]);
    mgr.undo().unwrap();
    assert_eq!(read_quotes(), [seed.clone(), edit]);
    mgr.redo().unwrap();
    assert_eq!(read_quotes(), [seed]);
}

#[test]
fn batch_upsert_prices_preserves_existing_sources_and_supports_single_undo_redo() {
    let (dir, mgr) = setup_basic_workspace();

    // Seed an earlier manual quote in 2026 with explicit source
    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 1),
        base: "USD".to_string(),
        quote: "CNY".to_string(),
        rate: dec("7.2000"),
        source: Some("manual-seed".to_string()),
    })
    .unwrap();

    // Batch upsert 2 quotes for 2026-12-07
    mgr.upsert_prices(
        vec![
            RawFxRate {
                date: d(2026, 12, 7),
                base: "USD".to_string(),
                quote: "CNY".to_string(),
                rate: dec("7.246377"),
                source: Some("open.er-api.com".to_string()),
            },
            RawFxRate {
                date: d(2026, 12, 7),
                base: "EUR".to_string(),
                quote: "CNY".to_string(),
                rate: dec("7.6512"),
                source: Some("open.er-api.com".to_string()),
            },
        ],
        Some("Sync 2 FX rates for 2026-12-07".to_string()),
    )
    .unwrap();

    let prices_content = fs::read_to_string(dir.path().join("prices/2026.toml")).unwrap();
    assert!(prices_content.contains(r#"source = "manual-seed""#));
    assert!(prices_content.contains(r#"rate = "7.246377""#));
    assert!(prices_content.contains(r#"rate = "7.6512""#));
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 3);

    // Single Undo reverts BOTH batch-inserted quotes while keeping the manual seed
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 1);
    let undone_content = fs::read_to_string(dir.path().join("prices/2026.toml")).unwrap();
    assert!(undone_content.contains(r#"source = "manual-seed""#));
    assert!(!undone_content.contains("2026-12-07"));

    // Single Redo restores BOTH quotes
    mgr.redo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.fx_rates().len()).unwrap(), 3);
    let redone_content = fs::read_to_string(dir.path().join("prices/2026.toml")).unwrap();
    assert!(redone_content.contains(r#"rate = "7.246377""#));
    assert!(redone_content.contains(r#"rate = "7.6512""#));
}

#[test]
fn create_transactions_batch_links_persists_across_months_and_undoes_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let seed_accounts = vec![
        RawAccount {
            name: "Assets:Fixed:iPhone".to_string(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Liabilities:CreditCard:CMB:Unbilled".to_string(),
            root_type: AccountType::Liabilities,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Liabilities:CreditCard:CMB:billed".to_string(),
            root_type: AccountType::Liabilities,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
        RawAccount {
            name: "Expenses:Interest".to_string(),
            root_type: AccountType::Expenses,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        },
    ];
    let mgr = WorkspaceManager::open_or_init(dir.path(), "CNY", &seed_accounts).unwrap();

    // 1. Original purchase in 2026-12
    let src_out = mgr
        .create_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: d(2026, 12, 3),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec![],
            memo: "Buy iPhone".to_string(),
            postings: vec![
                RawPosting {
                    account: "Assets:Fixed:iPhone".to_string(),
                    amount: pamt("301.00"),
                    currency: "CNY".to_string(),
                    payee: Some("Apple".to_string()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Liabilities:CreditCard:CMB:Unbilled".to_string(),
                    amount: pamt("-301.00"),
                    currency: "CNY".to_string(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
    let src_id = EntityId::new(src_out.entity_id.unwrap()).unwrap();
    let link = format!("inst-{src_id}");

    // 2. Batch-create 3 monthly installments across 2026-12, 2027-01, 2027-02 and link source posting
    let mut updated_src = mgr
        .with_ledger(|l| l.transaction_to_raw(l.transaction_by_id(src_id).unwrap()))
        .unwrap();
    updated_src.postings[1].links.push(link.clone());

    let make_inst = |date, memo: &str, principal: &str, interest: Option<&str>, total: &str| {
        let mut postings = vec![RawPosting {
            account: "Liabilities:CreditCard:CMB:Unbilled".to_string(),
            amount: pamt(principal),
            currency: "CNY".to_string(),
            payee: None,
            tags: vec![],
            links: vec![link.clone()],
            memo: None,
            auto_trading: false,
        }];
        if let Some(intr) = interest {
            postings.push(RawPosting {
                account: "Expenses:Interest".to_string(),
                amount: pamt(intr),
                currency: "CNY".to_string(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            });
        }
        postings.push(RawPosting {
            account: "Liabilities:CreditCard:CMB:billed".to_string(),
            amount: pamt(total),
            currency: "CNY".to_string(),
            payee: None,
            tags: vec![],
            links: vec![],
            memo: None,
            auto_trading: false,
        });
        RawTransaction {
            id: EntityId::UNASSIGNED,
            date,
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec!["installment".to_string()],
            memo: memo.to_string(),
            postings,
        }
    };

    let batch_out = mgr
        .create_transactions_batch(
            mgr.version(),
            Some(updated_src),
            vec![
                make_inst(
                    d(2026, 12, 15),
                    "Buy iPhone (1/3)",
                    "100.34",
                    Some("2.00"),
                    "-102.34",
                ),
                make_inst(
                    d(2027, 1, 15),
                    "Buy iPhone (2/3)",
                    "100.33",
                    None,
                    "-100.33",
                ),
                make_inst(
                    d(2027, 2, 15),
                    "Buy iPhone (3/3)",
                    "100.33",
                    Some("2.00"),
                    "-102.33",
                ),
            ],
            Some("Installment Buy iPhone (3 periods)".to_string()),
        )
        .unwrap();
    assert_eq!(batch_out.entity_ids.len(), 3);
    assert_eq!(batch_out.updated_source_id, Some(src_id.raw()));
    assert!(dir.path().join("journals/2027-01.toml").exists());
    assert!(dir.path().join("journals/2027-02.toml").exists());

    // Link filter returns exact 4 linked transactions (1 source + 3 installments)
    let matched_count = mgr
        .with_ledger(|l| {
            let filter = ledger_core::RegisterFilter {
                link: Some(link.clone()),
                ..Default::default()
            };
            l.query_transactions(&filter).len()
        })
        .unwrap();
    assert_eq!(matched_count, 4);

    let storage = || {
        mgr.with_state(|state| {
            let ledger = state.ledger.as_ref().unwrap();
            (
                state.ledger_generation,
                ledger.raw_transactions().len(),
                ledger.posting_locs().len(),
            )
        })
    };
    let initial_storage = storage();
    for _ in 0..3 {
        mgr.undo().unwrap();
        assert_eq!(storage(), initial_storage);
        mgr.redo().unwrap();
        assert_eq!(storage(), initial_storage);
    }
    mgr.undo().unwrap();
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 0);
    mgr.redo().unwrap();
    mgr.redo().unwrap();
    assert_eq!(storage(), initial_storage);

    // Reload from disk verifies TOML `links = [...]` roundtrip
    let status = mgr.reload_from_disk();
    assert!(status.is_valid);
    let matched_after_reload = mgr
        .with_ledger(|l| {
            let filter = ledger_core::RegisterFilter {
                link: Some(format!("^{link}")),
                ..Default::default()
            };
            l.query_transactions(&filter).len()
        })
        .unwrap();
    assert_eq!(matched_after_reload, 4);

    // Single Undo deletes created future monthly shards AND strips link from source posting!
    mgr.undo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 1);
    assert!(!dir.path().join("journals/2027-01.toml").exists());
    assert!(!dir.path().join("journals/2027-02.toml").exists());
    let src_after_undo = mgr
        .with_ledger(|l| l.transaction_to_raw(l.transaction_by_id(src_id).unwrap()))
        .unwrap();
    assert!(src_after_undo.postings[1].links.is_empty());

    // Single Redo restores all 3 installments and bidirectional links!
    mgr.redo().unwrap();
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()).unwrap(), 4);
    assert!(dir.path().join("journals/2027-01.toml").exists());
    assert!(dir.path().join("journals/2027-02.toml").exists());
    let src_after_redo = mgr
        .with_ledger(|l| l.transaction_to_raw(l.transaction_by_id(src_id).unwrap()))
        .unwrap();
    assert_eq!(src_after_redo.postings[1].links, vec![link]);
    let rebound_storage = storage();
    mgr.undo().unwrap();
    mgr.redo().unwrap();
    assert_eq!(storage(), rebound_storage);
}

#[test]
fn transaction_batch_preserves_trading_assertion_when_replacing_last_exchange() {
    let (_dir, mgr) = setup_basic_workspace();
    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:CNY".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: Some(vec!["CNY".into()]),
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    let date = d(2026, 5, 10);
    let mut exchange = sample_tx(1, date, "100");
    exchange.kind = TransactionKind::Exchange;
    exchange.postings[1].account = "Assets:Bank:CNY".into();
    exchange.postings[1].currency = "CNY".into();
    exchange.postings[1].amount = pamt("720");
    mgr.create_transaction(mgr.version(), exchange.clone()).unwrap();
    mgr.upsert_balance_assertion(RawBalanceAssertion {
        id: eid(2),
        date: d(2026, 5, 30),
        account: "Equity:Trading:USD".into(),
        currency: "USD".into(),
        amount: dec("100"),
    })
    .unwrap();

    let source_after = sample_tx(1, d(2026, 7, 10), "1");
    exchange.id = eid(3);
    exchange.date = d(2026, 5, 11);
    mgr.create_transactions_batch(
        mgr.version(),
        Some(source_after),
        vec![sample_tx(4, d(2026, 6, 10), "2"), exchange],
        None,
    )
    .unwrap();
    let verify_rebuild = || {
        mgr.with_ledger(|ledger| {
            ledger.validate_strict().unwrap();
            let rebuilt = ledger_core::Ledger::build(ledger.to_raw_data()).unwrap();
            assert_eq!(
                ledger.resolved_checkpoints(),
                rebuilt.resolved_checkpoints()
            );
            assert_eq!(ledger.balance_assertion_results()[0].actual, dec("100"));
            assert_eq!(
                ledger.balance_assertion_results()[0].actual,
                rebuilt.balance_assertion_results()[0].actual
            );
        })
        .unwrap();
    };
    verify_rebuild();
    mgr.undo().unwrap();
    verify_rebuild();
    mgr.redo().unwrap();
    verify_rebuild();
}

#[test]
fn transaction_batch_replays_exact_journal_bytes_with_hash_preconditions() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.create_transaction(mgr.version(), sample_tx(1, d(2026, 5, 10), "1"))
        .unwrap();
    let path = dir.path().join("journals/2026-05.toml");
    let original = format!(
        "# Keep this comment\n{}",
        fs::read_to_string(&path).unwrap()
    );
    fs::write(&path, &original).unwrap();
    assert!(mgr.reload_from_disk().is_valid);

    let mut changed_source = sample_tx(1, d(2026, 5, 10), "2");
    changed_source.postings[0].links.push("rf-batch".into());
    let generated_path = dir.path().join("journals/2026-06.toml");
    let snapshot = || mgr.with_state(|state| state.version);
    let before = snapshot();
    fs::write(&path, format!("{original}# external edit\n")).unwrap();
    let additions = vec![sample_tx(2, d(2026, 6, 10), "2")];
    assert!(matches!(
        mgr.create_transactions_batch(
            mgr.version(),
            Some(changed_source.clone()),
            additions.clone(),
            None,
        ),
        Err(WorkspaceError::PreconditionMismatch { .. })
    ));
    assert_eq!(snapshot(), before);
    assert!(!generated_path.exists());
    mgr.with_ledger(|ledger| {
        assert_eq!(ledger.live_tx_count(), 1);
        assert!(ledger.symbols.get_link("rf-batch").is_none());
    })
    .unwrap();

    fs::write(&path, &original).unwrap();
    let commit = mgr
        .create_transactions_batch(mgr.version(), Some(changed_source), additions, None)
        .unwrap();
    let committed = fs::read_to_string(&path).unwrap();
    let generated = fs::read(&generated_path).unwrap();
    fs::write(&generated_path, b"changed after commit").unwrap();
    assert!(matches!(
        mgr.undo(),
        Err(WorkspaceError::UndoPreconditionFailed { .. })
    ));
    assert_eq!(snapshot(), commit.version);
    assert_eq!(fs::read_to_string(&path).unwrap(), committed);

    fs::write(&generated_path, &generated).unwrap();
    mgr.undo().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    assert!(!generated_path.exists());
    mgr.redo().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), committed);
    assert_eq!(fs::read(&generated_path).unwrap(), generated);
}

#[test]
fn transaction_batch_registers_missing_catalog_entries_and_replays_them() {
    let (dir, mgr) = setup_basic_workspace();
    let make_tx = |id, date| {
        let mut tx = sample_tx(id, date, "10");
        tx.project = Some("new-project".into());
        tx.tags.push("new-tag".into());
        tx.postings[1].account = "Expenses:New".into();
        tx.postings[1].tags = vec!["new-tag".into(), "posting-tag".into()];
        tx
    };
    let added = mgr
        .create_transactions_batch(
            mgr.version(),
            None,
            vec![make_tx(101, d(2026, 6, 10)), make_tx(102, d(2026, 5, 10))],
            None,
        )
        .unwrap();
    assert_eq!(added.entity_ids, vec![101, 102]);

    let check_saved = || {
        let raw = ledger_workspace::load_raw_workspace(dir.path())
            .unwrap()
            .data;
        let account = raw
            .accounts
            .iter()
            .find(|a| a.name == "Expenses:New")
            .unwrap();
        assert_eq!(account.root_type, AccountType::Expenses);
        assert_eq!(account.open_date, d(2026, 5, 10));
        assert_eq!(account.allowed_currencies, None);
        assert_eq!(raw.projects.len(), 1);
        assert_eq!(raw.projects[0].name, "new-project");
        assert_eq!(raw.projects[0].status, ProjectStatus::Active);
        assert_eq!(
            raw.tags.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["new-tag", "posting-tag"]
        );
        assert_eq!(raw.transactions.len(), 2);
    };
    check_saved();
    assert!(mgr.reload_from_disk().is_valid);
    mgr.undo().unwrap();
    let raw = ledger_workspace::load_raw_workspace(dir.path())
        .unwrap()
        .data;
    assert!(!raw.accounts.iter().any(|a| a.name == "Expenses:New"));
    assert!(raw.projects.is_empty());
    assert!(raw.tags.is_empty());
    assert!(raw.transactions.is_empty());
    mgr.redo().unwrap();
    check_saved();
}

#[test]
fn undo_transaction_catalog_registration_preserves_external_references() {
    let (dir, mgr) = setup_basic_workspace();
    let make_tx = |id, date| {
        let mut tx = sample_tx(id, date, "10");
        tx.postings[1].account = "Expenses:New".into();
        tx
    };
    mgr.create_transaction(mgr.version(), make_tx(101, d(2026, 5, 10)))
        .unwrap();
    let external_path = dir.path().join("journals/2026-06.toml");
    fs::write(
        &external_path,
        format_journal_file(&JournalFile {
            transactions: vec![make_tx(102, d(2026, 6, 10))],
            ..JournalFile::default()
        }),
    )
    .unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    let version = mgr.with_state(|st| st.version);
    let account_path = dir.path().join("accounts.toml");
    let accounts = fs::read(&account_path).unwrap();
    let saved_path = dir.path().join("journals/2026-05.toml");
    let saved = fs::read(&saved_path).unwrap();
    assert!(matches!(
        mgr.undo(),
        Err(WorkspaceError::ValidationFailed(_))
    ));
    assert_eq!(mgr.with_state(|st| st.version), version);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()), Some(2));
    assert_eq!(fs::read(account_path).unwrap(), accounts);
    assert_eq!(fs::read(saved_path).unwrap(), saved);
}

#[test]
fn legacy_projects_migrate_to_names_without_losing_journal_references() {
    let (dir, mgr) = setup_basic_workspace();
    drop(mgr);
    let legacy = r#"schema_version = 1

[[project]]
slug = "first-trip"
name = "旅行"
status = "completed"

[[project]]
slug = "second-trip"
name = "旅行"

[[project]]
slug = "third-trip"
name = "旅行 (2)"
"#;
    let projects = dir.path().join("metadata/projects.toml");
    fs::create_dir_all(projects.parent().unwrap()).unwrap();
    fs::write(&projects, legacy).unwrap();

    let write_journal = |month, id, reference: Option<&str>| {
        let path = dir.path().join(format!("journals/2026-{month:02}.toml"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut tx = sample_tx(id, d(2026, month, 10), "10");
        tx.project = reference.map(str::to_owned);
        fs::write(
            &path,
            format_journal_file(&JournalFile {
                transactions: vec![tx],
                ..Default::default()
            }),
        )
        .unwrap();
        path
    };
    let first = write_journal(4, 101, Some("first-trip"));
    let second = write_journal(5, 102, Some("second-trip"));
    // Simulate a journal already written before an interrupted migration.
    let migrated = write_journal(6, 103, Some("旅行 (2)"));
    let unrelated = write_journal(7, 104, None);
    let unchanged = [fs::read(&migrated).unwrap(), fs::read(&unrelated).unwrap()];
    let check_projects = |mgr: &WorkspaceManager| {
        assert!(mgr.status().is_valid, "{:?}", mgr.status());
        mgr.with_ledger(|ledger| {
            for (id, name) in [(101, "旅行"), (102, "旅行 (3)"), (103, "旅行 (2)")] {
                let tx = ledger.transaction_by_id(eid(id)).unwrap();
                let project = ledger.project(tx.project_id.unwrap()).unwrap();
                assert_eq!(project.name, name);
                let filter = ledger_core::RegisterFilter {
                    project: Some(name.to_owned()),
                    ..Default::default()
                };
                assert_eq!(ledger.query_transactions(&filter).len(), 1);
            }
            let first = ledger.symbols.get_project("旅行").unwrap();
            assert_eq!(
                ledger.project(first).unwrap().status,
                ProjectStatus::Completed
            );
        })
        .unwrap();
    };

    let reader = WorkspaceManager::open_with_options(
        dir.path(),
        OpenOptions {
            acquire_lock: false,
            ..Default::default()
        },
    )
    .unwrap();
    check_projects(&reader);
    assert_eq!(fs::read_to_string(&projects).unwrap(), legacy);
    assert!(fs::read_to_string(&first).unwrap().contains("first-trip"));
    assert!(fs::read_to_string(&second).unwrap().contains("second-trip"));
    drop(reader);

    let manager = WorkspaceManager::open(dir.path()).unwrap();
    check_projects(&manager);
    let migrated_projects = fs::read_to_string(&projects).unwrap();
    assert!(!migrated_projects.contains("slug ="));
    assert!(fs::read_to_string(&first)
        .unwrap()
        .contains("project = \"旅行\""));
    assert!(fs::read_to_string(&second)
        .unwrap()
        .contains("project = \"旅行 (3)\""));
    assert_eq!(fs::read(&migrated).unwrap(), unchanged[0]);
    assert_eq!(fs::read(&unrelated).unwrap(), unchanged[1]);
    assert!(manager.reload_from_disk().is_valid);
    check_projects(&manager);
    assert_eq!(fs::read_to_string(projects).unwrap(), migrated_projects);
}

#[test]
fn name_only_project_registry_rejects_duplicate_names() {
    let content =
        "schema_version = 1\n[[project]]\nname = \"Trip\"\n[[project]]\nname = \"Trip\"\n";
    assert!(matches!(
        ledger_workspace::parse_projects_file(content),
        Err(WorkspaceError::SchemaValidation { ref message, .. })
            if message.contains("duplicate project name")
    ));
}

#[test]
fn with_io_lock_and_reload_reloads_disk_even_on_err_and_releases_io_lock_before_emitting_events() {
    let (dir, mgr) = setup_basic_workspace();
    let seen_versions = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_versions);
    let hooked_versions = Arc::new(Mutex::new(Vec::new()));
    let hooked_clone = Arc::clone(&hooked_versions);
    let mgr_for_sub = mgr.clone();

    // Subscriber re-enters `with_io_lock` during event emission to prove `io_lock` was released first,
    // and checks `hooked_versions` already recorded `version` before `emit_all` fired.
    let _guard = mgr.subscribe(move |ev| {
        if let WorkspaceEvent::SnapshotPublished { version } = ev {
            assert!(
                hooked_clone.lock().unwrap().contains(&version),
                "on_reloaded hook must run before SnapshotPublished is emitted"
            );
            let live_count = mgr_for_sub.with_io_lock(|| {
                mgr_for_sub.with_ledger(|l| l.live_tx_count()).unwrap_or(0)
            });
            seen_clone.lock().unwrap().push((version, live_count));
        }
    });

    // Even when `f` mutates disk and returns `Err`, reload MUST still synchronize in-memory state.
    let (err_res, err_status) = mgr.with_io_lock_and_reload_hook(
        || -> Result<(), &str> {
            fs::create_dir_all(dir.path().join("journals")).unwrap();
            let jf = JournalFile {
                schema_version: CURRENT_SCHEMA_VERSION,
                transactions: vec![sample_tx(777_000, d(2026, 5, 19), "19.00")],
                balances: Vec::new(),
            };
            fs::write(
                dir.path().join("journals/2026-05.toml"),
                format_journal_file(&jf),
            )
            .unwrap();
            Err("aborted after disk write")
        },
        |ver, _st| {
            hooked_versions.lock().unwrap().push(ver);
        },
    );
    assert_eq!(err_res.unwrap_err(), "aborted after disk write");
    assert!(err_status.is_valid);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()), Some(1));
    assert_eq!(seen_versions.lock().unwrap().len(), 1);

    let (ok_res, status) = mgr.with_io_lock_and_reload_hook(
        || -> Result<u32, String> {
            let jf = JournalFile {
                schema_version: CURRENT_SCHEMA_VERSION,
                transactions: vec![
                    sample_tx(777_000, d(2026, 5, 19), "19.00"),
                    sample_tx(777_001, d(2026, 5, 20), "42.00"),
                ],
                balances: Vec::new(),
            };
            fs::write(
                dir.path().join("journals/2026-05.toml"),
                format_journal_file(&jf),
            )
            .unwrap();
            Ok(42)
        },
        |ver, _st| {
            hooked_versions.lock().unwrap().push(ver);
        },
    );

    assert_eq!(ok_res.unwrap(), 42);
    assert!(status.is_valid);
    assert_eq!(mgr.with_ledger(|l| l.live_tx_count()), Some(2));
    let events = seen_versions.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].1, 2);
}

#[test]
fn external_write_lock_blocks_all_workspace_manager_mutations_under_io_lock() {
    let (_dir, mgr) = setup_basic_workspace();
    mgr.create_transaction(mgr.version(), sample_tx(888_001, d(2026, 5, 10), "15.00"))
        .unwrap();
    mgr.upsert_price(RawFxRate {
        date: d(2026, 5, 10),
        base: "USD".into(),
        quote: "CNY".into(),
        rate: dec("7.20"),
        source: None,
    })
    .unwrap();
    let bal_id = mgr
        .upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 10),
            account: "Assets:Cash".into(),
            amount: dec("-15.00"),
            currency: "USD".into(),
        })
        .unwrap()
        .entity_id
        .unwrap();

    let reason = "Ledger edits are locked: Git sync conflict detected.".to_string();
    mgr.set_external_write_lock(Some(reason.clone()));
    assert_eq!(mgr.external_write_lock().as_deref(), Some(reason.as_str()));

    fn assert_locked<T: std::fmt::Debug>(res: Result<T, WorkspaceError>, expected: &str) {
        match res {
            Err(WorkspaceError::ExternalWriteLocked(msg)) => assert_eq!(msg, expected),
            other => panic!("expected ExternalWriteLocked, got {other:?}"),
        }
    }

    assert_locked(
        mgr.create_transaction(mgr.version(), sample_tx(888_002, d(2026, 5, 11), "10.00")),
        &reason,
    );
    assert_locked(
        mgr.update_transaction(mgr.version(), sample_tx(888_001, d(2026, 5, 10), "25.00")),
        &reason,
    );
    assert_locked(
        mgr.upsert_transaction(mgr.version(), sample_tx(888_003, d(2026, 5, 12), "10.00")),
        &reason,
    );
    assert_locked(mgr.delete_transaction(mgr.version(), 888_001), &reason);
    assert_locked(
        mgr.create_transactions_batch(
            mgr.version(),
            None,
            vec![sample_tx(888_004, d(2026, 5, 12), "10.00")],
            None,
        ),
        &reason,
    );
    assert_locked(
        mgr.upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 12),
            account: "Assets:Cash".into(),
            amount: dec("-15.00"),
            currency: "USD".into(),
        }),
        &reason,
    );
    assert_locked(mgr.delete_balance_assertion(bal_id), &reason);
    assert_locked(
        mgr.upsert_account(RawAccount {
            name: "Assets:Savings".into(),
            root_type: AccountType::Assets,
            open_date: d(2020, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: false,
            favourite: false,
        }),
        &reason,
    );
    assert_locked(
        mgr.upsert_project(RawProject {
            name: "BlockedProj".into(),
            status: ProjectStatus::Active,
            start_date: None,
            end_date: None,
            description: None,
        }),
        &reason,
    );
    assert_locked(
        mgr.upsert_tag(RawTagMeta {
            name: "blocked-tag".into(),
            color: None,
            group: None,
            description: None,
        }),
        &reason,
    );
    assert_locked(
        mgr.upsert_price(RawFxRate {
            date: d(2026, 5, 11),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: dec("7.25"),
            source: None,
        }),
        &reason,
    );
    assert_locked(
        mgr.upsert_prices(
            vec![RawFxRate {
                date: d(2026, 5, 11),
                base: "USD".into(),
                quote: "CNY".into(),
                rate: dec("7.25"),
                source: None,
            }],
            None,
        ),
        &reason,
    );
    assert_locked(mgr.delete_price(d(2026, 5, 10), "USD", "CNY"), &reason);
    assert_locked(mgr.undo(), &reason);
    assert_locked(mgr.redo(), &reason);

    mgr.set_external_write_lock(None);
    assert!(mgr.external_write_lock().is_none());
    mgr.undo().unwrap();
    mgr.redo().unwrap();
}

#[test]
fn legacy_workspace_without_budgets_opens_cleanly_and_budget_toml_roundtrips() {
    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join("workspace.toml"),
        "schema_version = 1\ndisplay_currency = \"CNY\"\ndisplay_precision = 2\n",
    )
    .unwrap();
    let legacy_accounts = concat!(
        "schema_version = 1\n\n",
        "[[account]]\n",
        "name = \"Assets:Checking\"\n",
        "type = \"assets\"\n",
        "open = 2025-01-01\n\n",
        "[[account]]\n",
        "name = \"Liabilities:Card\"\n",
        "type = \"liabilities\"\n",
        "open = 2025-01-01\n\n",
        "[[account]]\n",
        "name = \"Expenses:Food\"\n",
        "type = \"expenses\"\n",
        "open = 2025-01-01\n",
    );
    fs::write(dir.path().join("accounts.toml"), legacy_accounts).unwrap();

    // 1. Legacy workspace opens with zero errors and does not touch accounts.toml or create budgets/
    let mgr = WorkspaceManager::open(dir.path()).unwrap();
    assert!(mgr.is_valid());
    assert!(!dir.path().join("budgets").exists());
    assert_eq!(
        fs::read_to_string(dir.path().join("accounts.toml")).unwrap(),
        legacy_accounts
    );
    let snap0 = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 5, 15)).unwrap())
        .unwrap();
    assert!(snap0.on_budget_accounts.is_empty());
    assert!(snap0.pools.is_empty());

    // 2. set_accounts_on_budget writes `on_budget = true` ONLY on enabled accounts and supports undo/redo
    assert!(mgr
        .set_accounts_on_budget(mgr.version(), vec![("Expenses:Food".into(), true)])
        .is_err());
    mgr.set_accounts_on_budget(mgr.version(), vec![
        ("Assets:Checking".into(), true),
        ("Liabilities:Card".into(), true),
    ])
    .unwrap();
    let acc_toml = fs::read_to_string(dir.path().join("accounts.toml")).unwrap();
    assert!(acc_toml.contains("on_budget = true"));
    let parsed_acc = parse_accounts_file(&acc_toml).unwrap();
    assert_eq!(parsed_acc.accounts.iter().filter(|a| a.on_budget).count(), 2);

    mgr.undo().unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("accounts.toml")).unwrap(),
        legacy_accounts
    );
    mgr.redo().unwrap();

    // 3. Project + Cap + Envelope + Allocations CRUD & cross-year move
    mgr.upsert_project(RawProject {
        name: "Japan 2026".into(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 4, 1)),
        end_date: Some(d(2026, 4, 15)),
        description: Some("Cherry blossoms".into()),
    })
    .unwrap();
    mgr.upsert_project_budget_cap(RawProjectBudgetCap {
        project: "Japan 2026".into(),
        currency: "CNY".into(),
        target: dec("15000.00"),
    })
    .unwrap();

    let env_res = mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Food".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec!["Expenses:Food".into()],
            match_all_outflows: false,
            cadence: BudgetCadence::Months {
                count: 1,
                anchor: d(2026, 1, 1),
            },
            target: dec("2000.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap();
    let food_id = eid(env_res.entity_id.unwrap());

    let env_toml = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    let parsed_env = parse_budget_envelopes_file(&env_toml).unwrap();
    assert_eq!(format_budget_envelopes_file(&parsed_env), env_toml);
    let legacy = env_toml.replace("[[envelope]]", "[[envelope]]\nrollover = true");
    let error = parse_budget_envelopes_file(&legacy).unwrap_err();
    assert!(error.to_string().contains("rollover"));
    assert_eq!(parsed_env.project_caps.len(), 1);
    assert_eq!(parsed_env.envelopes.len(), 1);

    let alloc_res = mgr
        .upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
            id: EntityId::UNASSIGNED,
            date: d(2025, 12, 31),
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(food_id),
            amount: dec("800.00"),
            memo: Some("Initial seed".into()),
        })
        .unwrap();
    let alloc_id = eid(alloc_res.entity_id.unwrap());
    assert!(dir.path().join("budgets/allocations/2025.toml").exists());

    // Delete envelope while referenced by allocation MUST fail with clear archive guidance!
    let del_err = mgr.delete_budget_envelope(mgr.version(), food_id).unwrap_err().to_string();
    assert!(
        del_err.to_lowercase().contains("archive"),
        "expected archive hint, got: {del_err}"
    );

    // Move allocation across year boundary (2025 -> 2026) atomically
    mgr.upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
        id: alloc_id,
        date: d(2026, 1, 2),
        currency: "CNY".into(),
        from_envelope: None,
        to_envelope: Some(food_id),
        amount: dec("950.00"),
        memo: Some("Moved to 2026".into()),
    })
    .unwrap();
    let af_2025 = parse_budget_allocations_file(
        &fs::read_to_string(dir.path().join("budgets/allocations/2025.toml")).unwrap(),
        "budgets/allocations/2025.toml",
    )
    .unwrap();
    let af_2026 = parse_budget_allocations_file(
        &fs::read_to_string(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        "budgets/allocations/2026.toml",
    )
    .unwrap();
    assert!(af_2025.allocations.is_empty());
    assert_eq!(af_2026.allocations.len(), 1);
    assert_eq!(af_2026.allocations[0].amount, dec("950.00"));

    // Undo cross-year move restores 2025.toml and removes 2026.toml!
    mgr.undo().unwrap();
    assert!(!dir.path().join("budgets/allocations/2026.toml").exists());
    let af_2025_restored = parse_budget_allocations_file(
        &fs::read_to_string(dir.path().join("budgets/allocations/2025.toml")).unwrap(),
        "budgets/allocations/2025.toml",
    )
    .unwrap();
    assert_eq!(af_2025_restored.allocations.len(), 1);
    assert_eq!(af_2025_restored.allocations[0].amount, dec("800.00"));

    // Delete allocation, then delete envelope succeeds cleanly
    mgr.delete_budget_allocation(mgr.version(), alloc_id).unwrap();
    mgr.delete_budget_envelope(mgr.version(), food_id).unwrap();
    mgr.delete_project_budget_cap("Japan 2026", "CNY").unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes().len()).unwrap(),
        0
    );
}

#[test]
fn misplaced_budget_allocation_year_migrates_on_writable_open_and_stays_readonly_safe() {
    assert_eq!(
        budget_allocations_rel_path_for_date(d(2026, 5, 1)),
        "budgets/allocations/2026.toml"
    );
    assert_eq!(
        parse_canonical_budget_allocations_year("budgets/allocations/2026.toml"),
        Some(2026)
    );
    assert_eq!(
        parse_canonical_budget_allocations_year("budgets/allocations/notes.toml"),
        None
    );

    let dir = TempDir::new().unwrap();
    {
        let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
        mgr.upsert_account(RawAccount {
            name: "Assets:Checking".into(),
            root_type: AccountType::Assets,
            open_date: d(2025, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget: true,
            favourite: false,
        })
        .unwrap();
        mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: eid(1),
            name: "Savings".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("1000"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap();
    }

    // Write a 2025 allocation inside `budgets/allocations/2026.toml`!
    fs::create_dir_all(dir.path().join("budgets/allocations")).unwrap();
    let misplaced = BudgetAllocationsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        allocations: vec![RawBudgetAllocation {
            id: eid(501),
            date: d(2025, 11, 20),
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(eid(1)),
            amount: dec("300.00"),
            memo: Some("Misplaced in 2026 shard".into()),
        }],
    };
    fs::write(
        dir.path().join("budgets/allocations/2026.toml"),
        format_budget_allocations_file(&misplaced),
    )
    .unwrap();

    // Read-only open loads the allocation without modifying disk
    {
        let ro = WorkspaceManager::open_with_options(
            dir.path(),
            OpenOptions {
                acquire_lock: false,
                max_undo_depth: 10,
            },
        )
        .unwrap();
        assert!(ro.is_valid());
        assert_eq!(ro.with_ledger(|l| l.budget_allocations().len()).unwrap(), 1);
        assert!(!dir.path().join("budgets/allocations/2025.toml").exists());
    }

    // Writable open automatically relocates the 2025 allocation to `budgets/allocations/2025.toml`!
    let rw = WorkspaceManager::open(dir.path()).unwrap();
    assert!(rw.is_valid());
    let af_2025 = parse_budget_allocations_file(
        &fs::read_to_string(dir.path().join("budgets/allocations/2025.toml")).unwrap(),
        "budgets/allocations/2025.toml",
    )
    .unwrap();
    let af_2026 = parse_budget_allocations_file(
        &fs::read_to_string(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        "budgets/allocations/2026.toml",
    )
    .unwrap();
    assert_eq!(af_2025.allocations.len(), 1);
    assert_eq!(af_2025.allocations[0].id, eid(501));
    assert!(af_2026.allocations.is_empty());
}

#[test]
fn close_project_with_sweep_and_multi_year_batch_allocations_undo_redo_atomically() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Checking".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: true,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Equity:Opening".into(),
        root_type: AccountType::Equity,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Travel:Hotel".into(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Travel:Food".into(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();

    // Deposit 10,000 CNY into on-budget checking
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2025, 12, 1),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "Opening cash".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Checking".into(),
                amount: pamt("10000.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Equity:Opening".into(),
                amount: pamt("-10000.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    mgr.upsert_project(RawProject {
        name: "Hokkaido Trip".into(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 1, 10)),
        end_date: None,
        description: Some("Winter ski trip".into()),
    })
    .unwrap();

    let hotel_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Hotels".into(),
            project: Some("Hokkaido Trip".into()),
            currency: "CNY".into(),
            categories: vec!["Expenses:Travel:Hotel".into()],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("5000.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    let dining_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Trip Dining".into(),
            project: Some("Hokkaido Trip".into()),
            currency: "CNY".into(),
            categories: vec!["Expenses:Travel:Food".into()],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("2000.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    // Batch multi-year allocation (2025 + 2026) in a single atomic write & single Undo step
    let batch_res = mgr
        .create_budget_allocations_batch(mgr.version(), vec![
            RawBudgetAllocation {
                id: EntityId::UNASSIGNED,
                date: d(2025, 12, 20),
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(hotel_id),
                amount: dec("5000.00"),
                memo: Some("Fund hotels".into()),
            },
            RawBudgetAllocation {
                id: EntityId::UNASSIGNED,
                date: d(2026, 1, 5),
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(dining_id),
                amount: dec("2000.00"),
                memo: Some("Fund dining".into()),
            },
        ])
        .unwrap();
    assert_eq!(batch_res.entity_ids.len(), 2);

    // Spend 4,200 on Hotels (leaving +800) and 2,000 on Dining (leaving 0)
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 1, 12),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: Some("Hokkaido Trip".into()),
        tags: vec![],
        memo: "Trip expenses".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Checking".into(),
                amount: pamt("-6200.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Travel:Hotel".into(),
                amount: pamt("4200.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Travel:Food".into(),
                amount: pamt("2000.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    // Before closing: CashPool = 3800, Hotels available = 800, Dining available = 0 -> ReadyToAssign = 3000
    let before_close_snap = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 1, 20)).unwrap())
        .unwrap();
    assert_eq!(before_close_snap.pools["CNY"].ready_to_assign, dec("3000.00"));

    let proj_bytes_before = fs::read(dir.path().join("metadata/projects.toml")).unwrap();
    let env_bytes_before = fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    let alloc_2026_bytes_before =
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap();

    // Close project with sweep_remaining = true: sweeps +800 back to ReadyToAssign, archives both envelopes, sets Completed
    mgr.close_project(
        mgr.version(),
        "Hokkaido Trip",
        ProjectStatus::Completed,
        Some(d(2026, 1, 18)),
        d(2026, 1, 20),
        true,
    )
    .unwrap();

    let after_close_snap = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 1, 20)).unwrap())
        .unwrap();
    assert_eq!(after_close_snap.pools["CNY"].ready_to_assign, dec("3800.00"));
    assert_eq!(after_close_snap.projects[0].status, ProjectStatus::Completed);
    assert_eq!(after_close_snap.projects[0].end_date, Some(d(2026, 1, 18)));
    assert!(after_close_snap.envelopes.iter().all(|e| e.envelope.archived));
    assert!(after_close_snap
        .envelopes
        .iter()
        .all(|e| e.available.is_zero()));

    let proj_bytes_closed = fs::read(dir.path().join("metadata/projects.toml")).unwrap();
    let env_bytes_closed = fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    let alloc_2026_bytes_closed =
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap();

    // Single-step Undo reverts projects.toml, envelopes.toml, and allocations/2026.toml byte-for-byte!
    mgr.undo().unwrap();
    assert_eq!(
        fs::read(dir.path().join("metadata/projects.toml")).unwrap(),
        proj_bytes_before
    );
    assert_eq!(
        fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap(),
        env_bytes_before
    );
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        alloc_2026_bytes_before
    );
    let undone_snap = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 1, 20)).unwrap())
        .unwrap();
    assert_eq!(undone_snap, before_close_snap);

    // Single-step Redo restores closed state byte-for-byte!
    mgr.redo().unwrap();
    assert_eq!(
        fs::read(dir.path().join("metadata/projects.toml")).unwrap(),
        proj_bytes_closed
    );
    assert_eq!(
        fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap(),
        env_bytes_closed
    );
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        alloc_2026_bytes_closed
    );
    let redone_snap = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 1, 20)).unwrap())
        .unwrap();
    assert_eq!(redone_snap, after_close_snap);
}

#[test]
fn external_budget_edits_trigger_reload_lkg_protection_and_atomic_rejection_rollback() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Checking".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: true,
        favourite: false,
    })
    .unwrap();

    let env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Groceries".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: true,
            cadence: BudgetCadence::Months {
                count: 1,
                anchor: d(2026, 5, 1),
            },
            target: dec("1500.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    // Self-write filter ignores untouched managed files
    assert_eq!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::IgnoredSelfWrite
    );

    // Failed batch validation leaves version, undo stack, and disk untouched
    let v_before = mgr.version();
    let undo_label_before = mgr.undo_label();
    assert!(mgr
        .create_budget_allocations_batch(mgr.version(), vec![
            RawBudgetAllocation {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 1),
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(env_id),
                amount: dec("500.00"),
                memo: None,
            },
            // Invalid second item (currency mismatch USD vs CNY envelope)
            RawBudgetAllocation {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 2),
                currency: "USD".into(),
                from_envelope: None,
                to_envelope: Some(env_id),
                amount: dec("100.00"),
                memo: None,
            },
        ])
        .is_err());
    assert_eq!(mgr.version(), v_before);
    assert_eq!(mgr.undo_label(), undo_label_before);
    assert!(!dir.path().join("budgets/allocations/2026.toml").exists());

    // Valid external edit on `budgets/envelopes.toml` reloads cleanly
    let valid_good_env = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML))
        .unwrap()
        .replace("1500.00", "1800.00");
    fs::write(dir.path().join(BUDGET_ENVELOPES_TOML), &valid_good_env).unwrap();
    assert!(matches!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::ReloadedValid { .. }
    ));
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes()[0].target).unwrap(),
        dec("1800.00")
    );

    // Corrupt `budgets/envelopes.toml` externally -> triggers LKG protection, locks mutations, reports file
    fs::write(
        dir.path().join(BUDGET_ENVELOPES_TOML),
        "schema_version = 1\n[[envelope]]\nid = \"bad\"\n",
    )
    .unwrap();
    assert!(matches!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::ReloadedInvalid { .. }
    ));
    let status = mgr.status();
    assert!(!status.is_valid);
    assert!(status.using_lkg);
    assert!(status.mutations_locked);
    assert_eq!(
        status.diagnostics[0].file.as_deref(),
        Some(BUDGET_ENVELOPES_TOML)
    );
    // LKG still serves the 1800.00 target for reads, while mutations are locked!
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes()[0].target).unwrap(),
        dec("1800.00")
    );
    assert!(mgr
        .upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
            id: EntityId::UNASSIGNED,
            date: d(2026, 5, 1),
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(env_id),
            amount: dec("100.00"),
            memo: None,
        })
        .is_err());

    // Fix external file -> workspace recovers back to Valid!
    fs::write(dir.path().join(BUDGET_ENVELOPES_TOML), &valid_good_env).unwrap();
    assert!(matches!(
        mgr.on_watcher_quiescent(),
        WatcherReloadOutcome::ReloadedValid { .. }
    ));
    assert!(mgr.is_valid());
}

#[test]
fn close_project_with_prior_archived_envelope_sharing_prefix_sweeps_cleanly_and_persists_archived_at() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Checking".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: true,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Equity:Opening".into(),
        root_type: AccountType::Equity,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Food".into(),
        root_type: AccountType::Expenses,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();

    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 1),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "Seed cash".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Checking".into(),
                amount: pamt("1000.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Equity:Opening".into(),
                amount: pamt("-1000.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    mgr.upsert_project(RawProject {
        name: "Summit".into(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 5, 1)),
        end_date: None,
        description: None,
    })
    .unwrap();

    // Envelope 1: previously archived envelope with smaller ID sharing prefix `Expenses:Food`
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: eid(1),
        name: "Legacy Food".into(),
        project: Some("Summit".into()),
        currency: "CNY".into(),
        categories: vec!["Expenses:Food".into()],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: None,
            end: None,
        },
        target: dec("0"),
        archived: true,
        auto_allocate_rules: vec![],
        archived_at: Some(d(2026, 5, 1)),
    })
    .unwrap();

    // Envelope 2: active envelope with larger ID sharing prefix `Expenses:Food`
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: eid(2),
        name: "Active Food".into(),
        project: Some("Summit".into()),
        currency: "CNY".into(),
        categories: vec!["Expenses:Food".into()],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: None,
            end: None,
        },
        target: dec("100.00"),
        archived: false,
        auto_allocate_rules: vec![],
        archived_at: None,
    })
    .unwrap();

    // Assign 100 to envelope 2, spend 30 on May 10
    mgr.upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 2),
        currency: "CNY".into(),
        from_envelope: None,
        to_envelope: Some(eid(2)),
        amount: dec("100.00"),
        memo: None,
    })
    .unwrap();

    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 10),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: Some("Summit".into()),
        tags: vec![],
        memo: "Lunch".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Checking".into(),
                amount: pamt("-30.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Food".into(),
                amount: pamt("30.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    // Close project with sweep on May 15 -> sweeps +70, sets archived_at = 2026-05-15, final balances 0 & 0!
    mgr.close_project(
        mgr.version(),
        "Summit",
        ProjectStatus::Completed,
        Some(d(2026, 5, 15)),
        d(2026, 5, 15),
        true,
    )
    .unwrap();

    let env_toml = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    assert!(env_toml.contains("archived_at = 2026-05-15"));

    let snap_close = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 5, 15)).unwrap())
        .unwrap();
    assert_eq!(snap_close.envelopes[0].available, dec("0"));
    assert_eq!(snap_close.envelopes[1].available, dec("0"));
    assert_eq!(
        snap_close.envelopes[1].envelope.archived_at,
        Some(d(2026, 5, 15))
    );
    assert_eq!(snap_close.pools["CNY"].ready_to_assign, dec("970.00"));

    // Late post-close expense on May 20 (> archived_at) must go to unbudgeted, NOT archived envelope!
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 20),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: Some("Summit".into()),
        tags: vec![],
        memo: "Late receipt".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Checking".into(),
                amount: pamt("-18.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Expenses:Food".into(),
                amount: pamt("18.00"),
                currency: "CNY".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    let snap_late = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 5, 25)).unwrap())
        .unwrap();
    assert_eq!(snap_late.envelopes[0].available, dec("0"));
    assert_eq!(snap_late.envelopes[1].available, dec("0"));
    assert_eq!(snap_late.pools["CNY"].unbudgeted_outflow_total, dec("18.00"));
}

#[test]
fn undo_status_only_close_project_preserves_external_envelope_edits() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Checking".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: true,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_project(RawProject {
        name: "SideQuest".into(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 4, 1)),
        end_date: None,
        description: None,
    })
    .unwrap();
    let env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Groceries".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("500.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    // Close project WITHOUT sweep (does not touch budgets/envelopes.toml)
    mgr.close_project(
        mgr.version(),
        "SideQuest",
        ProjectStatus::Completed,
        Some(d(2026, 5, 10)),
        d(2026, 5, 10),
        false,
    )
    .unwrap();

    // Externally rename the unrelated envelope in `budgets/envelopes.toml` and reload
    let edited_env_toml = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML))
        .unwrap()
        .replace("\"Groceries\"", "\"Weekly Groceries\"");
    fs::write(dir.path().join(BUDGET_ENVELOPES_TOML), &edited_env_toml).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes()[0].name.clone())
            .unwrap(),
        "Weekly Groceries"
    );

    // Undo the status-only project close -> MUST preserve "Weekly Groceries" in memory and on disk!
    mgr.undo().unwrap();
    mgr.with_ledger(|l| {
        let p = l
            .projects()
            .iter()
            .find(|p| p.name == "SideQuest")
            .unwrap();
        assert_eq!(p.status, ProjectStatus::Active);
        assert_eq!(l.budget_envelopes().len(), 1);
        assert_eq!(l.budget_envelopes()[0].id, env_id);
        assert_eq!(l.budget_envelopes()[0].name, "Weekly Groceries");
    })
    .unwrap();

    // Subsequent envelope save preserves "Weekly Groceries" too!
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: EntityId::UNASSIGNED,
        name: "Books".into(),
        project: None,
        currency: "CNY".into(),
        categories: vec![],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: None,
            end: None,
        },
        target: dec("100.00"),
        archived: false,
        auto_allocate_rules: vec![],
        archived_at: None,
    })
    .unwrap();
    let final_env_toml = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    assert!(final_env_toml.contains("\"Weekly Groceries\""));
    assert!(final_env_toml.contains("\"Books\""));
}

#[test]
fn undo_allocation_delete_rejects_id_collision_with_external_shard_edit() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Checking".into(),
        root_type: AccountType::Assets,
        open_date: d(2025, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: true,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: eid(1),
        name: "Savings".into(),
        project: None,
        currency: "CNY".into(),
        categories: vec![],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: None,
            end: None,
        },
        target: dec("1000.00"),
        archived: false,
        auto_allocate_rules: vec![],
        archived_at: None,
    })
    .unwrap();

    // Create allocation ID 42 in 2025, then delete it
    mgr.upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
        id: eid(42),
        date: d(2025, 6, 15),
        currency: "CNY".into(),
        from_envelope: None,
        to_envelope: Some(eid(1)),
        amount: dec("200.00"),
        memo: Some("2025 alloc".into()),
    })
    .unwrap();
    mgr.delete_budget_allocation(mgr.version(), eid(42)).unwrap();

    let bytes_2025_after_delete = fs::read(dir.path().join("budgets/allocations/2025.toml")).unwrap();

    // Externally add allocation ID 42 in 2026 shard and reload
    let ext_2026 = BudgetAllocationsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        allocations: vec![RawBudgetAllocation {
            id: eid(42),
            date: d(2026, 3, 10),
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(eid(1)),
            amount: dec("350.00"),
            memo: Some("External 2026 alloc".into()),
        }],
    };
    let bytes_2026 = format_budget_allocations_file(&ext_2026).into_bytes();
    fs::write(dir.path().join("budgets/allocations/2026.toml"), &bytes_2026).unwrap();

    // Case A (P0 #4): Undo BEFORE watcher reload must STILL reject the external 2026 ID 42 collision!
    let ver_before_prereload_undo = mgr.version();
    let prereload_undo = mgr.undo();
    assert!(
        matches!(prereload_undo, Err(WorkspaceError::PreconditionFailed(ref msg)) if msg.contains("42")),
        "expected PreconditionFailed before reload on colliding allocation ID 42, got: {prereload_undo:?}"
    );
    assert_eq!(mgr.version(), ver_before_prereload_undo);
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2025.toml")).unwrap(),
        bytes_2025_after_delete
    );
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        bytes_2026
    );

    // Case B: After reload, undo must also reject the colliding ID cleanly.
    assert!(mgr.reload_from_disk().is_valid);

    let ver_before_undo = mgr.version();
    let undo_res = mgr.undo();
    assert!(
        matches!(undo_res, Err(WorkspaceError::PreconditionFailed(ref msg)) if msg.contains("42")),
        "expected PreconditionFailed on colliding allocation ID 42, got: {undo_res:?}"
    );
    assert!(mgr.is_valid());
    assert_eq!(mgr.version(), ver_before_undo);
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2025.toml")).unwrap(),
        bytes_2025_after_delete
    );
    assert_eq!(
        fs::read(dir.path().join("budgets/allocations/2026.toml")).unwrap(),
        bytes_2026
    );
    mgr.with_ledger(|l| {
        assert_eq!(l.budget_allocations().len(), 1);
        assert_eq!(l.budget_allocations()[0].date, d(2026, 3, 10));
        assert_eq!(l.budget_allocations()[0].amount, dec("350.00"));
    })
    .unwrap();
}

#[test]
fn project_date_order_and_4_digit_year_bounds_enforced_in_codec_and_manager() {
    // 1. parse_projects_file rejects end_date < start_date and year 0000
    let inverted_proj_toml = concat!(
        "schema_version = 1\n\n",
        "[[project]]\n",
        "name = \"BadTrip\"\n",
        "start_date = 2026-06-10\n",
        "end_date = 2026-06-01\n",
    );
    assert!(matches!(
        ledger_workspace::parse_projects_file(inverted_proj_toml),
        Err(WorkspaceError::SchemaValidation { .. })
    ));

    let year_zero_proj_toml = concat!(
        "schema_version = 1\n\n",
        "[[project]]\n",
        "name = \"YearZero\"\n",
        "start_date = 0000-01-01\n",
    );
    assert!(matches!(
        ledger_workspace::parse_projects_file(year_zero_proj_toml),
        Err(WorkspaceError::SchemaValidation { .. })
    ));

    // 2. WorkspaceManager rejects end_date < start_date, year 10000, and out-of-range cadence count
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
    assert!(mgr
        .upsert_project(RawProject {
            name: "Inverted".into(),
            status: ProjectStatus::Active,
            start_date: Some(d(2026, 5, 10)),
            end_date: Some(d(2026, 5, 1)),
            description: None,
        })
        .is_err());

    let year_10000 = chrono::NaiveDate::from_ymd_opt(10_000, 1, 1).unwrap();
    assert!(mgr
        .upsert_project(RawProject {
            name: "FarFuture".into(),
            status: ProjectStatus::Active,
            start_date: Some(year_10000),
            end_date: None,
            description: None,
        })
        .is_err());

    let env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Valid".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Months {
                count: 1,
                anchor: d(2026, 1, 1),
            },
            target: dec("100"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    assert!(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "HugeYears".into(),
            project: None,
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Years {
                count: 300_000,
                anchor: d(2026, 1, 1),
            },
            target: dec("100"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .is_err());

    assert!(mgr
        .upsert_budget_allocation(mgr.version(), RawBudgetAllocation {
            id: EntityId::UNASSIGNED,
            date: year_10000,
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(env_id),
            amount: dec("10"),
            memo: None,
        })
        .is_err());
}

#[test]
fn upsert_project_with_caps_atomic_commit_single_undo_and_validation_rollback() {
    use std::sync::{Arc, Mutex};

    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    let published_versions: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
    let pv_clone = Arc::clone(&published_versions);
    let _sub = mgr.subscribe(move |ev| {
        if let WorkspaceEvent::SnapshotPublished { version } = ev {
            pv_clone.lock().unwrap().push(version);
        }
    });

    // 1. Create a new project with 2 caps in ONE atomic mutation -> 1 version bump, 1 event, 1 Undo step!
    let v0 = mgr.version();
    let create_out = mgr
        .upsert_project_with_caps(
            RawProject {
                name: "Kyoto 2027".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2027, 4, 1)),
                end_date: Some(d(2027, 9, 30)),
                description: Some("Spring & summer residency".into()),
            },
            vec![
                RawProjectBudgetCap {
                    project: "Kyoto 2027".into(),
                    currency: "USD".into(),
                    target: dec("3000.00"),
                },
                RawProjectBudgetCap {
                    project: "Kyoto 2027".into(),
                    currency: "CNY".into(),
                    target: dec("25000.00"),
                },
            ],
        )
        .unwrap();
    assert_eq!(create_out.version, v0 + 1);
    assert_eq!(*published_versions.lock().unwrap(), vec![v0 + 1]);

    // Undo once removes both project AND both caps completely!
    mgr.undo().unwrap();
    assert!(!mgr.can_undo());
    mgr.with_ledger(|l| {
        assert!(l.projects().is_empty());
        assert!(l.budget_project_caps().is_empty());
    })
    .unwrap();

    // Redo once restores project AND both caps!
    mgr.redo().unwrap();
    mgr.with_ledger(|l| {
        assert_eq!(l.projects().len(), 1);
        assert_eq!(l.budget_project_caps().len(), 2);
    })
    .unwrap();

    // 2. Validation failure on a cap (negative target, duplicate currency, or mismatched project)
    // leaves project fields, caps, version, and disk 100% untouched!
    let v_before_fail = mgr.version();
    let proj_bytes_before_fail = fs::read(dir.path().join("metadata/projects.toml")).unwrap();
    let env_bytes_before_fail = fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();

    assert!(mgr
        .upsert_project_with_caps(
            RawProject {
                name: "Kyoto 2027".into(),
                status: ProjectStatus::Completed,
                start_date: Some(d(2027, 4, 1)),
                end_date: Some(d(2027, 8, 31)),
                description: Some("Should NOT persist".into()),
            },
            vec![RawProjectBudgetCap {
                project: "Kyoto 2027".into(),
                currency: "CNY".into(),
                target: dec("-10.00"),
            }],
        )
        .is_err());
    assert!(mgr
        .upsert_project_with_caps(
            RawProject {
                name: "BrandNewUncreated".into(),
                status: ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            },
            vec![
                RawProjectBudgetCap {
                    project: "BrandNewUncreated".into(),
                    currency: "CNY".into(),
                    target: dec("100.00"),
                },
                RawProjectBudgetCap {
                    project: "BrandNewUncreated".into(),
                    currency: "cny".into(),
                    target: dec("200.00"),
                },
            ],
        )
        .is_err());
    assert_eq!(mgr.version(), v_before_fail);
    assert_eq!(
        fs::read(dir.path().join("metadata/projects.toml")).unwrap(),
        proj_bytes_before_fail
    );
    assert_eq!(
        fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap(),
        env_bytes_before_fail
    );

    // 3. Edit project description + dates AND 2 caps (modify CNY, drop USD, add JPY) -> 1 version bump, 1 Undo step!
    published_versions.lock().unwrap().clear();
    let v1 = mgr.version();
    let edit_out = mgr
        .upsert_project_with_caps(
            RawProject {
                name: "Kyoto 2027".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2027, 4, 10)),
                end_date: Some(d(2027, 10, 15)),
                description: Some("Updated dates & caps".into()),
            },
            vec![
                RawProjectBudgetCap {
                    project: "Kyoto 2027".into(),
                    currency: "CNY".into(),
                    target: dec("32000.00"),
                },
                RawProjectBudgetCap {
                    project: "Kyoto 2027".into(),
                    currency: "JPY".into(),
                    target: dec("450000"),
                },
            ],
        )
        .unwrap();
    assert_eq!(edit_out.version, v1 + 1);
    assert_eq!(*published_versions.lock().unwrap(), vec![v1 + 1]);

    // Single Undo reverts BOTH project fields AND both cap changes atomically!
    mgr.undo().unwrap();
    mgr.with_ledger(|l| {
        let p = &l.projects()[0];
        assert_eq!(p.start_date, Some(d(2027, 4, 1)));
        assert_eq!(p.end_date, Some(d(2027, 9, 30)));
        assert_eq!(p.description.as_deref(), Some("Spring & summer residency"));
        let caps: Vec<(&str, ExactDecimal)> = l
            .budget_project_caps()
            .iter()
            .map(|c| (c.currency.as_str(), c.target))
            .collect();
        assert_eq!(caps, vec![("CNY", dec("25000.00")), ("USD", dec("3000.00"))]);
    })
    .unwrap();

    mgr.redo().unwrap();
    mgr.with_ledger(|l| {
        let p = &l.projects()[0];
        assert_eq!(p.end_date, Some(d(2027, 10, 15)));
        let caps: Vec<(&str, ExactDecimal)> = l
            .budget_project_caps()
            .iter()
            .map(|c| (c.currency.as_str(), c.target))
            .collect();
        assert_eq!(caps, vec![("CNY", dec("32000.00")), ("JPY", dec("450000"))]);
    })
    .unwrap();

    // 4. Editing project fields WITHOUT changing caps records CatalogEdit::Project (does not touch envelopes.toml)
    mgr.upsert_project_with_caps(
        RawProject {
            name: "Kyoto 2027".into(),
            status: ProjectStatus::Active,
            start_date: Some(d(2027, 4, 10)),
            end_date: Some(d(2027, 10, 15)),
            description: Some("Caps unchanged edit".into()),
        },
        vec![
            RawProjectBudgetCap {
                project: "Kyoto 2027".into(),
                currency: "CNY".into(),
                target: dec("32000.00"),
            },
            RawProjectBudgetCap {
                project: "Kyoto 2027".into(),
                currency: "JPY".into(),
                target: dec("450000"),
            },
        ],
    )
    .unwrap();

    // External edit to envelopes.toml + reload does NOT block undoing the project-only description edit!
    let tweaked_env = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML))
        .unwrap()
        .replace("450000", "480000");
    fs::write(dir.path().join(BUDGET_ENVELOPES_TOML), tweaked_env).unwrap();
    assert!(mgr.reload_from_disk().is_valid);

    mgr.undo().unwrap();
    mgr.with_ledger(|l| {
        assert_eq!(
            l.projects()[0].description.as_deref(),
            Some("Updated dates & caps")
        );
        // External JPY cap edit 480000 is preserved!
        assert_eq!(l.budget_project_caps()[1].target, dec("480000"));
    })
    .unwrap();
}

#[test]
fn compact_delta_undo_redo_and_effective_total_cadence_bounds_across_workspace_mutations() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();

    mgr.upsert_project(RawProject {
        name: "SummerBuild".into(),
        status: ProjectStatus::Active,
        start_date: Some(d(2026, 4, 1)),
        end_date: Some(d(2026, 8, 31)),
        description: None,
    })
    .unwrap();

    // Reject Total envelope starting Sep 15 (blank end) on project ending Aug 31
    let bad_env_err = mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "LateRoof".into(),
            project: Some("SummerBuild".into()),
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: Some(d(2026, 9, 15)),
                end: None,
            },
            target: dec("4000.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap_err();
    assert!(bad_env_err.to_string().contains("2026-09-15"));
    assert!(bad_env_err.to_string().contains("2026-08-31"));

    // Valid Total envelope starting July 1 (inherits end Aug 31) succeeds
    let env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Framing".into(),
            project: Some("SummerBuild".into()),
            currency: "CNY".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: Some(d(2026, 7, 1)),
                end: None,
            },
            target: dec("4000.00"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());

    // Shortening project end_date to June 30 is rejected across upsert_project, upsert_project_with_caps, AND close_project!
    assert!(mgr
        .upsert_project(RawProject {
            name: "SummerBuild".into(),
            status: ProjectStatus::Active,
            start_date: Some(d(2026, 4, 1)),
            end_date: Some(d(2026, 6, 30)),
            description: None,
        })
        .is_err());
    assert!(mgr
        .upsert_project_with_caps(
            RawProject {
                name: "SummerBuild".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2026, 4, 1)),
                end_date: Some(d(2026, 6, 30)),
                description: None,
            },
            vec![],
        )
        .is_err());
    assert!(mgr
        .close_project(
            mgr.version(),
            "SummerBuild",
            ProjectStatus::Completed,
            Some(d(2026, 6, 30)),
            d(2026, 6, 30),
            false,
        )
        .is_err());

    // Compact delta undo/redo for envelope rename & cap edit
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: env_id,
        name: "Timber Framing".into(),
        project: Some("SummerBuild".into()),
        currency: "CNY".into(),
        categories: vec![],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: Some(d(2026, 7, 1)),
            end: None,
        },
        target: dec("4500.00"),
        archived: false,
        auto_allocate_rules: vec![],
        archived_at: None,
    })
    .unwrap();
    mgr.undo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes()[0].name.clone())
            .unwrap(),
        "Framing"
    );
    mgr.redo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_envelopes()[0].name.clone())
            .unwrap(),
        "Timber Framing"
    );

    mgr.upsert_project_budget_cap(RawProjectBudgetCap {
        project: "SummerBuild".into(),
        currency: "CNY".into(),
        target: dec("10000.00"),
    })
    .unwrap();
    mgr.upsert_project_budget_cap(RawProjectBudgetCap {
        project: "SummerBuild".into(),
        currency: "CNY".into(),
        target: dec("12000.00"),
    })
    .unwrap();
    mgr.undo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_project_caps()[0].target).unwrap(),
        dec("10000.00")
    );
    mgr.redo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_project_caps()[0].target).unwrap(),
        dec("12000.00")
    );
}

#[test]
fn budget_start_date_roundtrip_atomic_onboarding_preservation_and_undo_redo() {
    let dir = TempDir::new().unwrap();
    let mgr = WorkspaceManager::init_empty(dir.path(), "AUD").unwrap();

    mgr.upsert_account(RawAccount {
        name: "Assets:Bank:AUD".into(),
        root_type: AccountType::Assets,
        open_date: d(2024, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Income:Salary".into(),
        root_type: AccountType::Income,
        open_date: d(2024, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();
    mgr.upsert_account(RawAccount {
        name: "Expenses:Food".into(),
        root_type: AccountType::Expenses,
        open_date: d(2024, 1, 1),
        close_date: None,
        allowed_currencies: None,
        on_budget: false,
        favourite: false,
    })
    .unwrap();

    // Multi-year history: +89,665.43 AUD salary, -72,467.00 AUD historical expenses -> 17,198.43 cash
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2024, 6, 15),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "Historical salary".into(),
        postings: vec![
            RawPosting {
                account: "Assets:Bank:AUD".into(),
                amount: pamt("89665.43"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Income:Salary".into(),
                amount: pamt("-89665.43"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 12, 5),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "Early Dec food".into(),
        postings: vec![
            RawPosting {
                account: "Expenses:Food".into(),
                amount: pamt("72467.00"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Assets:Bank:AUD".into(),
                amount: pamt("-72467.00"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();

    // 1. Legacy state without budgets/envelopes.toml has budget_start_date == None
    assert_eq!(mgr.with_ledger(|l| l.budget_start_date()).unwrap(), None);
    let acc_bytes_before = fs::read(dir.path().join("accounts.toml")).unwrap();
    assert!(!dir.path().join(BUDGET_ENVELOPES_TOML).exists());

    let events: Arc<Mutex<Vec<WorkspaceEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_clone = Arc::clone(&events);
    let _sub = mgr.subscribe(move |ev| {
        events_clone.lock().unwrap().push(ev.clone());
    });
    let v_before = mgr.version();

    // 2. Atomic onboarding: set_accounts_on_budget_with_start_date writes BOTH accounts.toml
    //    and budgets/envelopes.toml in 1 commit, 1 version bump, 1 snapshot event, 1 undo entry.
    let res = mgr
        .set_accounts_on_budget_with_start_date(
            mgr.version(),
            vec![("Assets:Bank:AUD".into(), true)],
            Some(Some(d(2026, 12, 11))),
        )
        .unwrap();
    assert_eq!(res.version, v_before + 1);
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|ev| matches!(ev, WorkspaceEvent::SnapshotPublished { .. }))
            .count(),
        1
    );

    let env_toml_onboard = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    assert_eq!(env_toml_onboard, "schema_version = 1\nstart_date = 2026-12-11\n");
    let snap_onboard = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 12, 11)).unwrap())
        .unwrap();
    assert_eq!(snap_onboard.budget_start_date, Some(d(2026, 12, 11)));
    assert_eq!(snap_onboard.pools["AUD"].cash_pool, dec("17198.43"));
    assert_eq!(snap_onboard.pools["AUD"].ready_to_assign, dec("17198.43"));
    assert_eq!(snap_onboard.pools["AUD"].unbudgeted_outflow_total, ExactDecimal::ZERO);

    // Single undo reverts BOTH accounts.toml and deletes budgets/envelopes.toml!
    mgr.undo().unwrap();
    assert_eq!(fs::read(dir.path().join("accounts.toml")).unwrap(), acc_bytes_before);
    assert!(!dir.path().join(BUDGET_ENVELOPES_TOML).exists());
    assert_eq!(mgr.with_ledger(|l| l.budget_start_date()).unwrap(), None);
    assert!(mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 12, 11)).unwrap())
        .unwrap()
        .on_budget_accounts
        .is_empty());

    // Single redo restores BOTH!
    mgr.redo().unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap(),
        "schema_version = 1\nstart_date = 2026-12-11\n"
    );
    assert_eq!(
        mgr.with_ledger(|l| l.budget_start_date()).unwrap(),
        Some(d(2026, 12, 11))
    );

    // 3. Every writer of budgets/envelopes.toml and catalog-rebuilding transaction write preserves start_date!
    mgr.upsert_project_with_caps(
        RawProject {
            name: "Trip".into(),
            status: ProjectStatus::Active,
            start_date: Some(d(2026, 12, 11)),
            end_date: None,
            description: None,
        },
        vec![RawProjectBudgetCap {
            project: "Trip".into(),
            currency: "AUD".into(),
            target: dec("2000.00"),
        }],
    )
    .unwrap();
    assert!(fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML))
        .unwrap()
        .starts_with("schema_version = 1\nstart_date = 2026-12-11\n"));

    mgr.upsert_project_budget_cap(RawProjectBudgetCap {
        project: "Trip".into(),
        currency: "AUD".into(),
        target: dec("2500.00"),
    })
    .unwrap();
    assert_eq!(
        parse_budget_envelopes_file(
            &fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap()
        )
        .unwrap()
        .start_date,
        Some(d(2026, 12, 11))
    );

    mgr.delete_project_budget_cap("Trip", "AUD").unwrap();
    assert_eq!(
        parse_budget_envelopes_file(
            &fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap()
        )
        .unwrap()
        .start_date,
        Some(d(2026, 12, 11))
    );

    let temp_env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Temp".into(),
            project: None,
            currency: "AUD".into(),
            categories: vec![],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("100"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());
    mgr.delete_budget_envelope(mgr.version(), temp_env_id).unwrap();

    let trip_env_id = eid(mgr
        .upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
            id: EntityId::UNASSIGNED,
            name: "Trip Dining".into(),
            project: Some("Trip".into()),
            currency: "AUD".into(),
            categories: vec!["Expenses:Food".into()],
            match_all_outflows: false,
            cadence: BudgetCadence::Total {
                start: None,
                end: None,
            },
            target: dec("500"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        })
        .unwrap()
        .entity_id
        .unwrap());
    assert_ne!(temp_env_id, trip_env_id);

    mgr.close_project(
        mgr.version(),
        "Trip",
        ProjectStatus::Completed,
        Some(d(2026, 12, 12)),
        d(2026, 12, 12),
        true,
    )
    .unwrap();
    assert_eq!(
        parse_budget_envelopes_file(
            &fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap()
        )
        .unwrap()
        .start_date,
        Some(d(2026, 12, 11))
    );

    // Transaction introducing a brand-new account triggers prepare_transaction_catalog_write rebuild:
    // budget_start_date MUST remain intact in memory!
    mgr.create_transaction(mgr.version(), RawTransaction {
        id: EntityId::UNASSIGNED,
        date: d(2026, 12, 11),
        kind: TransactionKind::Standard,
        status: TransactionStatus::Cleared,
        seq: None,
        project: None,
        tags: vec![],
        memo: "New coffee category".into(),
        postings: vec![
            RawPosting {
                account: "Expenses:Coffee".into(),
                amount: pamt("6.50"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
            RawPosting {
                account: "Assets:Bank:AUD".into(),
                amount: pamt("-6.50"),
                currency: "AUD".into(),
                payee: None,
                tags: vec![],
                links: vec![],
                memo: None,
                auto_trading: false,
            },
        ],
    })
    .unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_start_date()).unwrap(),
        Some(d(2026, 12, 11))
    );

    // 4. set_budget_start_date undo/redo + None omission + disk reopen + legacy file without start_date
    let bytes_dec11 = fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    mgr.set_budget_start_date(mgr.version(), Some(d(2026, 12, 1))).unwrap();
    let snap_dec01 = mgr
        .with_ledger(|l| evaluate_budgets(l, d(2026, 12, 11)).unwrap())
        .unwrap();
    assert_eq!(
        snap_dec01.pools["AUD"].unbudgeted_outflow_total,
        dec("72473.50")
    );

    mgr.set_budget_start_date(mgr.version(), None).unwrap();
    let cleared_toml = fs::read_to_string(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap();
    assert!(!cleared_toml.contains("start_date"));
    assert_eq!(mgr.with_ledger(|l| l.budget_start_date()).unwrap(), None);

    // Undo clear -> restores 2026-12-01; Undo again -> restores exact 2026-12-11 bytes
    mgr.undo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_start_date()).unwrap(),
        Some(d(2026, 12, 1))
    );
    mgr.undo().unwrap();
    assert_eq!(
        fs::read(dir.path().join(BUDGET_ENVELOPES_TOML)).unwrap(),
        bytes_dec11
    );
    assert_eq!(
        mgr.with_ledger(|l| l.budget_start_date()).unwrap(),
        Some(d(2026, 12, 11))
    );
    mgr.redo().unwrap();
    assert_eq!(
        mgr.with_ledger(|l| l.budget_start_date()).unwrap(),
        Some(d(2026, 12, 1))
    );

    drop(mgr);

    // Reopen from disk preserves start_date = 2026-12-01
    {
        let reopened = WorkspaceManager::open(dir.path()).unwrap();
        assert_eq!(
            reopened.with_ledger(|l| l.budget_start_date()).unwrap(),
            Some(d(2026, 12, 1))
        );
    }

    // Legacy envelopes.toml without start_date loads cleanly with None
    fs::write(dir.path().join(BUDGET_ENVELOPES_TOML), &cleared_toml).unwrap();
    let legacy_reopened = WorkspaceManager::open(dir.path()).unwrap();
    assert!(legacy_reopened.is_valid());
    assert_eq!(legacy_reopened.with_ledger(|l| l.budget_start_date()).unwrap(), None);
}

#[test]
fn settlement_shards_history_conflicts_and_read_only_relocation() {
    use ledger_core::budget::{
        prepare_resolutions, ResolutionChange, ResolutionRequest, ValueSource,
    };
    let (dir, mgr) = setup_basic_workspace();
    let root = dir.path();
    mgr.set_accounts_on_budget(mgr.version(), vec![("Assets:Cash".into(), true)])
        .unwrap();
    mgr.upsert_budget_envelope(mgr.version(), RawBudgetEnvelope {
        id: eid(71),
        name: "Food".into(),
        project: None,
        currency: "CNY".into(),
        categories: vec!["Expenses:Food".into()],
        match_all_outflows: false,
        cadence: BudgetCadence::Total {
            start: None,
            end: None,
        },
        target: dec("100"),
        archived: false,
        auto_allocate_rules: vec![],
        archived_at: None,
    })
    .unwrap();
    let alloc = RawBudgetAllocation {
        id: eid(72),
        date: d(2025, 12, 1),
        currency: "CNY".into(),
        from_envelope: None,
        to_envelope: Some(eid(71)),
        amount: dec("100"),
        memo: None,
    };
    mgr.upsert_budget_allocation(mgr.version(), alloc.clone()).unwrap();
    mgr.create_transaction(mgr.version(), sample_tx(0, d(2025, 12, 30), "10"))
        .unwrap();
    let journal = root.join("journals/2025-12.toml");
    let bytes = fs::read(&journal).unwrap();
    let first = root.join("budgets/settlements/2025.toml");
    let second = root.join("budgets/settlements/2026.toml");
    let snapshot = |mgr: &WorkspaceManager, date| {
        mgr.with_ledger(|l| evaluate_budgets(l, date).unwrap())
            .unwrap()
    };
    let day = d(2025, 12, 31);
    let today = d(2026, 1, 2);
    let item = snapshot(&mgr, day).items.remove(0);
    assert_eq!(item.statuses, ["needsValue"]);
    let mut parts = item.parts;
    parts[0].target_amount = Some(dec("45.000000000000000001"));
    parts[0].value_source = ValueSource::Manual;
    parts[0].settled = true;
    let mut input = ResolutionRequest {
        expected_version: mgr.version(),
        as_of_date: day,
        changes: vec![ResolutionChange {
            transaction_id: item.transaction_id,
            effective_date: day,
            source_hash: item.source_hash,
            parts,
        }],
    };
    let preview = mgr
        .with_ledger(|l| prepare_resolutions(l, &input, today).unwrap().1)
        .unwrap();
    assert!(!first.exists());
    // Simulate a path that cannot be created even by a privileged test user.
    let blocked = root.join("budgets/settlements");
    let previous = snapshot(&mgr, day);
    let undo = mgr.undo_label();
    fs::write(&blocked, "not a directory").unwrap();
    assert!(mgr.apply_budget_resolution(&input, today).is_err());
    assert_eq!(mgr.version(), input.expected_version);
    assert_eq!(mgr.undo_label(), undo);
    assert_eq!(snapshot(&mgr, day), previous);
    assert_eq!(fs::read(&journal).unwrap(), bytes);
    fs::remove_file(blocked).unwrap();

    let out = mgr.apply_budget_resolution(&input, today).unwrap();
    assert_eq!(snapshot(&mgr, day), preview);
    assert_eq!(preview.envelopes[0].reserved, dec("54.999999999999999999"));
    assert!(mgr
        .apply_budget_resolution(&input, today)
        .unwrap_err()
        .to_string()
        .contains("STALE_SNAPSHOT"));
    input.expected_version = out.version;
    assert_eq!(
        mgr.apply_budget_resolution(&input, today).unwrap().version,
        out.version
    );
    let saved = fs::read(&first).unwrap();
    let saved_text = std::str::from_utf8(&saved).unwrap();
    assert!(saved_text.contains("[[resolution.part]]"));
    for field in ["kind", "value_source", "settled"] {
        let incomplete = saved_text
            .lines()
            .filter(|line| !line.trim_start().starts_with(&format!("{field} =")))
            .collect::<Vec<_>>()
            .join("\n");
        let error = ledger_workspace::codec::parse_budget_settlements_file(
            incomplete.as_bytes(),
            "budgets/settlements/2025.toml",
        )
        .unwrap_err();
        assert!(error.to_string().contains(field), "{error}");
    }
    assert_eq!(fs::read(&journal).unwrap(), bytes);
    mgr.undo().unwrap();
    assert!(!first.exists());
    mgr.redo().unwrap();
    assert_eq!(fs::read(&first).unwrap(), saved);
    let mut over = alloc;
    over.id = EntityId::UNASSIGNED;
    over.from_envelope = over.to_envelope.take();
    over.date = day;
    over.amount = dec("55");
    assert!(mgr
        .upsert_budget_allocation(mgr.version(), over)
        .unwrap_err()
        .to_string()
        .contains("RETURN_EXCEEDS_RESERVED"));
    input.expected_version = mgr.version();
    input.changes[0].effective_date = today;
    input.changes[0].parts = preview.items[0].parts.clone();
    input.changes[0].parts[0].target_amount = Some(dec("50"));
    fs::write(&journal, [bytes.as_slice(), b"\n# external\n"].concat()).unwrap();
    assert!(mgr.apply_budget_resolution(&input, today).is_err());
    assert!(!second.exists());
    assert_eq!(mgr.version(), input.expected_version);
    fs::write(&journal, &bytes).unwrap();
    mgr.apply_budget_resolution(&input, today).unwrap();
    assert_eq!(snapshot(&mgr, day), preview);
    assert_eq!(snapshot(&mgr, today).envelopes[0].reserved, dec("50"));
    let correction = fs::read(&second).unwrap();
    fs::write(&second, "invalid = [").unwrap();
    assert!(!mgr.reload_from_disk().is_valid);
    assert_eq!(snapshot(&mgr, today).items[0].history.len(), 2);
    fs::write(&second, &correction).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    drop(mgr);
    let misplaced = root.join("budgets/settlements/2024.toml");
    fs::rename(&first, &misplaced).unwrap();
    let ro = WorkspaceManager::open_with_options(
        root,
        OpenOptions {
            acquire_lock: false,
            max_undo_depth: 10,
        },
    )
    .unwrap();
    assert_eq!(snapshot(&ro, day), preview);
    assert!(!first.exists());
    drop(ro);
    let reopened = WorkspaceManager::open(root).unwrap();
    assert_eq!(fs::read(&first).unwrap(), saved);
    assert_eq!(snapshot(&reopened, day), preview);
    assert_eq!(snapshot(&reopened, today).items[0].history.len(), 2);
}

#[test]
fn only_one_write_can_commit_from_the_same_budget_snapshot() {
    let (_dir, mgr) = setup_basic_workspace();
    let version = mgr.version();
    let undo_before = mgr.undo_label();
    let other = mgr.clone();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let start = barrier.clone();
    let tx = std::thread::spawn(move || {
        start.wait();
        other.create_transaction(version, sample_tx(0, d(2026, 1, 3), "10"))
    });
    barrier.wait();
    let budget = mgr.set_budget_start_date(version, Some(d(2026, 1, 1)));
    let transaction = tx.join().unwrap();
    let err = match (budget, transaction) {
        (Ok(_), Err(e)) | (Err(e), Ok(_)) => e,
        _ => panic!("exactly one writer must commit"),
    };
    assert!(err.to_string().contains("STALE_SNAPSHOT"));
    assert_eq!(mgr.version(), version + 1);
    mgr.undo().unwrap();
    assert_eq!(mgr.undo_label(), undo_before);
}

#[test]
fn auto_allocate_rules_roundtrip_without_persisting_grants() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.set_accounts_on_budget(mgr.version(), vec![("Assets:Cash".into(), true)])
        .unwrap();
    let mut income = sample_tx(0, d(2026, 1, 1), "-120");
    income.postings[1].account = "Income:Salary".into();
    mgr.create_transaction(mgr.version(), income).unwrap();

    // An existing rule-free file remains byte-for-byte compatible.
    let legacy = format!(
        r#"schema_version = {}

[[envelope]]
id = 77
name = "Coffee"
currency = "USD"
categories = ["Expenses:Food"]
cadence = {{ kind = "months", count = 1, anchor = 2026-01-01 }}
target = "80"
"#,
        CURRENT_SCHEMA_VERSION
    );
    let mut env = parse_budget_envelopes_file(&legacy)
        .unwrap()
        .envelopes
        .remove(0);
    assert!(env.auto_allocate_rules.is_empty());
    mgr.upsert_budget_envelope(mgr.version(), env.clone())
        .unwrap();
    let path = dir.path().join(BUDGET_ENVELOPES_TOML);
    assert_eq!(fs::read_to_string(&path).unwrap(), legacy);

    env.auto_allocate_rules = vec![
        ledger_core::AutoAllocateRule {
            from: d(2026, 1, 1),
            target: Some(dec("80.000000000000000001")),
        },
        ledger_core::AutoAllocateRule {
            from: d(2026, 2, 1),
            target: None,
        },
    ];
    mgr.upsert_budget_envelope(mgr.version(), env.clone())
        .unwrap();
    let written = fs::read_to_string(&path).unwrap();
    let parsed = parse_budget_envelopes_file(&written).unwrap();
    assert_eq!(parsed.envelopes[0], env);
    assert_eq!(format_budget_envelopes_file(&parsed), written);
    for invalid in [
        written.replace("from = 2026-02-01", "from = 2026-01-01"),
        written.replace("from = 2026-02-01", "from = 2025-12-31"),
        written.replace("80.000000000000000001", "-1"),
        written.replace("\"80.000000000000000001\"", "0.5"),
        written.replace("from = 2026-02-01", "typo = 2026-02-01"),
        written.replace(
            "kind = \"months\", count = 1, anchor = 2026-01-01",
            "kind = \"total\"",
        ),
    ] {
        assert!(parse_budget_envelopes_file(&invalid).is_err(), "{invalid}");
    }
    mgr.undo().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), legacy);
    mgr.redo().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), written);
    drop(mgr);

    for acquire_lock in [false, true] {
        let reopened = WorkspaceManager::open_with_options(
            dir.path(),
            OpenOptions {
                acquire_lock,
                ..Default::default()
            },
        )
        .unwrap();
        reopened
            .with_ledger(|ledger| {
                let snapshot = evaluate_budgets(ledger, d(2026, 3, 1)).unwrap();
                assert_eq!(snapshot.envelopes[0].auto_allocations.len(), 1);
                assert_eq!(snapshot.envelopes[0].reserved, dec("80.000000000000000001"));
                assert_eq!(
                    snapshot.pools["USD"].ready_to_assign,
                    dec("39.999999999999999999")
                );
                assert!(ledger.budget_allocations().is_empty());
            })
            .unwrap();
        assert!(!dir.path().join("budgets/allocations/2026.toml").exists());
        assert_eq!(fs::read_to_string(&path).unwrap(), written);
    }
}

#[test]
fn auto_allocate_replays_backdated_cash_changes_without_invalidating_existing_returns() {
    let (dir, mgr) = setup_basic_workspace();
    mgr.set_accounts_on_budget(mgr.version(), vec![("Assets:Cash".into(), true)])
        .unwrap();
    let mut income = sample_tx(0, d(2026, 1, 1), "-120");
    income.postings[1].account = "Income:Salary".into();
    let saved = mgr
        .create_transaction(mgr.version(), income.clone())
        .unwrap();
    income.id = eid(saved.entity_id.unwrap());
    let env = RawBudgetEnvelope {
        id: EntityId::UNASSIGNED,
        name: "Savings".into(),
        project: None,
        currency: "USD".into(),
        categories: vec![],
        match_all_outflows: false,
        cadence: BudgetCadence::Months {
            count: 1,
            anchor: d(2026, 1, 1),
        },
        target: dec("100"),
        archived: false,
        auto_allocate_rules: vec![ledger_core::AutoAllocateRule {
            from: d(2026, 1, 1),
            target: Some(dec("100")),
        }],
        archived_at: None,
    };
    let saved = mgr.upsert_budget_envelope(mgr.version(), env).unwrap();
    let mut release = RawBudgetAllocation {
        id: EntityId::UNASSIGNED,
        date: d(2026, 1, 1),
        currency: "USD".into(),
        from_envelope: Some(eid(saved.entity_id.unwrap())),
        to_envelope: None,
        amount: dec("101"),
        memo: None,
    };
    assert!(mgr
        .upsert_budget_allocation(mgr.version(), release.clone())
        .is_err());
    release.amount = dec("60");
    mgr.upsert_budget_allocation(mgr.version(), release)
        .unwrap();
    let path = dir.path().join("budgets/allocations/2026.toml");
    let original = fs::read(&path).unwrap();
    income.date = d(2026, 1, 2);
    mgr.update_transaction(mgr.version(), income).unwrap();
    assert!(mgr.reload_from_disk().is_valid);
    mgr.with_ledger(|ledger| {
        let snapshot = evaluate_budgets(ledger, d(2026, 1, 31)).unwrap();
        let e = &snapshot.envelopes[0];
        assert!(e.auto_allocations.is_empty());
        assert_eq!(e.true_balances[0].available, dec("-60"));
        assert_eq!(e.reserved, dec("0"));
        assert_eq!(e.auto_allocation_shortfall, dec("100"));
        assert_eq!(snapshot.pools["USD"].ready_to_assign, dec("120"));
    })
    .unwrap();
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn journal_cache_updates_only_changed_months_at_next_locked_open() {
    let (dir, mgr) = setup_basic_workspace();
    let root = dir.path();
    let cache = root.join(".ledger-state/cache");
    for month in [5, 6] {
        mgr.upsert_transaction(
            mgr.version(),
            sample_tx(month.into(), d(2026, month, 1), "5"),
        )
        .unwrap();
    }
    mgr.undo().unwrap();
    mgr.redo().unwrap();
    mgr.reload_from_disk();
    drop(mgr);
    let ro = WorkspaceManager::open_with_options(
        root,
        OpenOptions {
            acquire_lock: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(ro.is_valid());
    drop(ro);
    assert!(!cache.exists());

    let open = || WorkspaceManager::open(root).unwrap();
    let mgr = open();
    let entry = |month| {
        let journal = root.join(format!("journals/2026-{month:02}.toml"));
        let key = sha256_file(&journal).unwrap().unwrap();
        cache.join(format!("journal-v1-{key}.bin"))
    };
    let may = entry(5);
    let june = entry(6);
    let june_bytes = fs::read(&june).unwrap();
    fs::write(cache.join("unrelated.bin"), "keep").unwrap();
    mgr.update_transaction(mgr.version(), sample_tx(5, d(2026, 5, 1), "7"))
        .unwrap();
    let changed = entry(5);
    assert_ne!(may, changed);
    assert!(may.is_file() && !changed.exists());
    drop(mgr);

    drop(open());
    assert!(!may.exists() && changed.is_file());
    assert_eq!(fs::read(&june).unwrap(), june_bytes);

    let journal = root.join("journals/2026-05.toml");
    let edited = fs::read_to_string(&journal)
        .unwrap()
        .replace("Coffee", "Toffee");
    fs::write(&journal, &edited).unwrap();
    fs::write(&june, b"corrupt").unwrap();
    let mgr = open();
    assert!(mgr
        .with_ledger(|l| l.live_transactions().any(|tx| tx.memo == "Toffee"))
        .unwrap());
    assert_eq!(fs::read(&june).unwrap(), june_bytes);
    assert!(!changed.exists() && entry(5).is_file());
    assert_eq!(fs::read_to_string(journal).unwrap(), edited);
    let current = entry(5);
    drop(mgr);
    fs::remove_file(root.join("journals/2026-05.toml")).unwrap();
    assert_eq!(open().with_ledger(|l| l.live_tx_count()).unwrap(), 1);
    assert!(!current.exists() && june.is_file());
    assert_eq!(
        fs::read_to_string(cache.join("unrelated.bin")).unwrap(),
        "keep"
    );
}

#[test]
fn journal_cache_never_masks_invalid_toml_or_publishes_a_failed_open() {
    let (dir, mgr) = setup_basic_workspace();
    let root = dir.path();
    mgr.upsert_transaction(mgr.version(), sample_tx(1, d(2026, 5, 1), "5"))
        .unwrap();
    drop(mgr);
    drop(WorkspaceManager::open(root).unwrap());
    let cache = root.join(".ledger-state/cache");
    let original = fs::read_dir(&cache)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let may = root.join("journals/2026-05.toml");
    let june = root.join("journals/2026-06.toml");
    let valid = fs::read_to_string(&may).unwrap();
    fs::write(&june, valid.replace("2026-05", "2026-06")).unwrap();
    fs::write(&may, "[[broken").unwrap();
    assert!(!WorkspaceManager::open(root).unwrap().is_valid());
    // Both months parse, but their duplicate transaction ID fails ledger validation.
    fs::write(&may, valid).unwrap();
    assert!(!WorkspaceManager::open(root).unwrap().is_valid());
    assert!(original.is_file());
    assert_eq!(fs::read_dir(cache).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn journal_cache_ignores_symlinks_and_unavailable_cache_directory() {
    use std::os::unix::fs::symlink;
    let (dir, mgr) = setup_basic_workspace();
    let root = dir.path();
    mgr.upsert_transaction(mgr.version(), sample_tx(1, d(2026, 5, 1), "5"))
        .unwrap();
    drop(mgr);
    let outside = TempDir::new().unwrap();
    let cache = root.join(".ledger-state/cache");
    symlink(outside.path(), &cache).unwrap();
    assert!(WorkspaceManager::open(root).unwrap().is_valid());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    fs::remove_file(&cache).unwrap();
    fs::write(&cache, "unavailable").unwrap();
    assert!(WorkspaceManager::open(root).unwrap().is_valid());
    assert_eq!(fs::read_to_string(&cache).unwrap(), "unavailable");
    fs::remove_file(&cache).unwrap();
    drop(WorkspaceManager::open(root).unwrap());
    let entry = fs::read_dir(cache).unwrap().next().unwrap().unwrap().path();
    fs::remove_file(&entry).unwrap();
    symlink(outside.path().join("missing"), &entry).unwrap();
    assert!(WorkspaceManager::open(root).unwrap().is_valid());
    assert!(entry.is_symlink());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
}

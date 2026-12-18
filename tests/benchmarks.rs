use std::mem::size_of;
use std::time::Instant;

use chrono::NaiveDate;
use ledger_core::decimal::{ExactDecimal, PostingAmount};
use ledger_core::id::{EntityId, PostingIdx, TxIdx};
use ledger_core::ledger::{Ledger, LedgerDelta};
use ledger_core::model::{
    AccountBalance, BalanceAssertion, FxRate, Posting, PostingLoc, RawPosting, RawTransaction,
    Transaction, TransactionKind, TransactionStatus,
};
use ledger_workspace::{
    generate_synthetic_workspace, load_raw_workspace, OpenOptions, WorkspaceManager,
};
use tempfile::TempDir;

fn percentile_us(sorted_us: &[u128], pct: f64) -> f64 {
    if sorted_us.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_us.len() - 1) as f64 * pct).round() as usize;
    sorted_us[idx.min(sorted_us.len() - 1)] as f64
}

fn current_rss_mb() -> f64 {
    #[cfg(unix)]
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            // macOS reports ru_maxrss in bytes; Linux reports in kilobytes.
            #[cfg(target_os = "macos")]
            {
                return usage.ru_maxrss as f64 / (1024.0 * 1024.0);
            }
            #[cfg(not(target_os = "macos"))]
            {
                return usage.ru_maxrss as f64 / 1024.0;
            }
        }
    }
    0.0
}

fn run_synthetic_benchmark(label: &str, years: u32, total_txs: usize, seed: u64) {
    let dir = TempDir::new().unwrap();

    // 1. Generate synthetic TOML workspace
    let t_gen = Instant::now();
    let stats = generate_synthetic_workspace(dir.path(), years, total_txs, seed).unwrap();
    let gen_ms = t_gen.elapsed().as_secs_f64() * 1000.0;

    // 2. Parallel TOML parse time (`load_raw_workspace`)
    let t_parse = Instant::now();
    let raw = load_raw_workspace(dir.path()).unwrap();
    let parse_ms = t_parse.elapsed().as_secs_f64() * 1000.0;

    // 3. Compile + Validate + Build Indexes & CoW Checkpoints (`Ledger::build`, zero-clone move)
    let t_build = Instant::now();
    let mut ledger = Ledger::build(raw.data).unwrap();
    let build_ms = t_build.elapsed().as_secs_f64() * 1000.0;

    // Verify ALL monthly End-of-Day balance assertions pass!
    assert!(
        ledger.validate_strict().is_ok(),
        "{label}: synthetic workspace must pass all EOD balance assertions"
    );
    assert_eq!(ledger.live_tx_count(), total_txs);

    // 4. Measure pure in-memory incremental latency (`Ledger::apply_delta`):
    //    (a) 50 tail-append inserts
    let mut tail_latencies_us = Vec::with_capacity(50);
    let mut next_id = 8_000_000_000_000u64 + seed;
    for i in 0..50u32 {
        next_id += 1;
        let tx = RawTransaction {
            id: EntityId::new(next_id).unwrap(),
            date: NaiveDate::from_ymd_opt(2025, 12, 28).unwrap(),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec!["bench".to_string()],
            memo: format!("Tail bench tx {i}"),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:CMB".to_string(),
                    amount: PostingAmount::parse("-12.34").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Starbucks".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Coffee".to_string(),
                    amount: PostingAmount::parse("12.34").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Starbucks".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        };
        let t0 = Instant::now();
        ledger
            .apply_delta(LedgerDelta::InsertTransaction(tx))
            .unwrap();
        tail_latencies_us.push(t0.elapsed().as_micros());
    }
    tail_latencies_us.sort_unstable();

    //    (b) 20 mid-ledger inserts (2 months before end)
    let mut mid_latencies_us = Vec::with_capacity(20);
    for i in 0..20u32 {
        next_id += 1;
        let tx = RawTransaction {
            id: EntityId::new(next_id).unwrap(),
            date: NaiveDate::from_ymd_opt(2025, 10, 15).unwrap(),
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: Vec::new(),
            memo: format!("Mid bench tx {i}"),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:CMB".to_string(),
                    amount: PostingAmount::parse("-50.00").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Groceries".to_string(),
                    amount: PostingAmount::parse("50.00").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        };
        let t0 = Instant::now();
        ledger
            .apply_delta(LedgerDelta::InsertTransaction(tx))
            .unwrap();
        mid_latencies_us.push(t0.elapsed().as_micros());
    }
    mid_latencies_us.sort_unstable();

    // Capture checkpoint count and drop standalone ledger before measuring single-instance WorkspaceManager
    let checkpoint_count = ledger.checkpoints().len();
    drop(ledger);

    // 5. Measure end-to-end disk-persisted atomic write + F_FULLFSYNC save latency via WorkspaceManager (5 ops)
    let mgr = WorkspaceManager::open_with_options(
        dir.path(),
        OpenOptions {
            acquire_lock: true,
            ..Default::default()
        },
    )
    .unwrap();
    let mut e2e_save_ms = Vec::with_capacity(5);
    for i in 0..5u32 {
        let t0 = Instant::now();
        mgr.upsert_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: NaiveDate::from_ymd_opt(2025, 12, 29).unwrap(),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: None,
            tags: Vec::new(),
            memo: format!("E2E fsync save {i}"),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:CMB".to_string(),
                    amount: PostingAmount::parse("-25.00").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Starbucks".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Coffee".to_string(),
                    amount: PostingAmount::parse("25.00").unwrap(),
                    currency: "CNY".to_string(),
                    payee: Some("Starbucks".to_string()),
                    tags: Vec::new(),
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
        e2e_save_ms.push(t0.elapsed().as_micros());
    }
    e2e_save_ms.sort_unstable();

    let rss_mb = current_rss_mb();

    println!("=== BENCHMARK [{label}] ===");
    println!(
        "Dataset: {} years | {} txs | {} postings | {} EOD assertions | {} journal files | {:.2} MB on disk (gen {:.1} ms)",
        stats.years,
        stats.total_transactions,
        stats.total_postings,
        stats.total_balance_assertions,
        stats.journal_file_count,
        stats.total_disk_bytes as f64 / (1024.0 * 1024.0),
        gen_ms
    );
    println!(
        "Startup: TOML parallel parse = {:.2} ms | Ledger::build = {:.2} ms | Total = {:.2} ms | Checkpoints = {}",
        parse_ms,
        build_ms,
        parse_ms + build_ms,
        checkpoint_count
    );
    println!(
        "Incremental (tail-append, n=50): p50 = {:.2} ms | p95 = {:.2} ms | max = {:.2} ms",
        percentile_us(&tail_latencies_us, 0.50) / 1000.0,
        percentile_us(&tail_latencies_us, 0.95) / 1000.0,
        (*tail_latencies_us.last().unwrap() as f64) / 1000.0,
    );
    println!(
        "Incremental (mid-ledger, n=20):  p50 = {:.2} ms | p95 = {:.2} ms | max = {:.2} ms",
        percentile_us(&mid_latencies_us, 0.50) / 1000.0,
        percentile_us(&mid_latencies_us, 0.95) / 1000.0,
        (*mid_latencies_us.last().unwrap() as f64) / 1000.0,
    );
    println!(
        "End-to-End atomic+F_FULLFSYNC save (n=5): p50 = {:.2} ms | p95 = {:.2} ms | Peak RSS = {:.1} MB",
        percentile_us(&e2e_save_ms, 0.50) / 1000.0,
        percentile_us(&e2e_save_ms, 0.95) / 1000.0,
        rss_mb
    );
}

#[test]
fn report_core_and_workspace_struct_sizes() {
    println!("=== STRUCT size_of REPORT (bytes) ===");
    println!("  ExactDecimal     = {} B", size_of::<ExactDecimal>());
    println!("  EntityId         = {} B", size_of::<EntityId>());
    println!("  TxIdx            = {} B", size_of::<TxIdx>());
    println!("  PostingIdx       = {} B", size_of::<PostingIdx>());
    println!("  PostingLoc       = {} B", size_of::<PostingLoc>());
    println!("  AccountBalance   = {} B", size_of::<AccountBalance>());
    println!("  Posting          = {} B", size_of::<Posting>());
    println!("  Transaction      = {} B", size_of::<Transaction>());
    println!("  BalanceAssertion = {} B", size_of::<BalanceAssertion>());
    println!("  FxRate           = {} B", size_of::<FxRate>());
    println!("  RawTransaction   = {} B", size_of::<RawTransaction>());
    println!("  RawPosting       = {} B", size_of::<RawPosting>());

    assert_eq!(size_of::<EntityId>(), 8);
    assert_eq!(size_of::<TxIdx>(), 4);
    assert_eq!(size_of::<PostingIdx>(), 4);
    assert_eq!(size_of::<PostingLoc>(), 8);
}

#[test]
fn bench_synthetic_5y_20k_transactions() {
    run_synthetic_benchmark("5-Year / 20k Tx", 5, 20_000, 42);
}

#[test]
fn bench_synthetic_30y_110k_transactions() {
    run_synthetic_benchmark("30-Year / 110k Tx", 30, 110_000, 3030);
}

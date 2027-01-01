//! Companion CLI library (`ledger-cli`) providing `check`, `balances`, and `bench`.

use std::collections::BTreeMap;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::{Local, NaiveDate};
use clap::{Parser, Subcommand, ValueEnum};
use ledger_core::{
    balance_to_display_sign, compute_overview, AccountBalance, EntityId, ExactDecimal, Ledger,
    LedgerDelta, Posting, PostingAmount, PostingLoc, RawPosting, RawTransaction, RegisterFilter,
    Transaction, TransactionKind, TransactionStatus, TxIdx, ValuationConfig, ValuationStatus,
    WireDecimal,
};
use ledger_workspace::{
    generate_synthetic_workspace, load_raw_workspace, OpenOptions, WorkspaceManager,
};
use serde::Serialize;

#[derive(Parser, Debug)]
#[command(
    name = "ledger",
    version,
    about = "YAP — local-first exact double-entry ledger CLI"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Validate a canonical TOML workspace (schema, double-entry balance, account bounds, EOD assertions, sync conflicts)
    Check {
        /// Path to the workspace directory containing `workspace.toml`
        workspace: PathBuf,
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
        /// Treat warnings (sync conflicts, unmanaged journal files) as failures (exit code 1)
        #[arg(long)]
        strict_warnings: bool,
    },
    /// Query real-time exact account balances and optional read-only display FX valuation
    Balances {
        /// Path to the workspace directory containing `workspace.toml`
        workspace: PathBuf,
        /// Valuation & balance as-of date (`YYYY-MM-DD`; defaults to latest transaction date or today)
        #[arg(long)]
        as_of: Option<String>,
        /// Filter to a specific account or parent prefix (e.g. `Assets:Bank`)
        #[arg(long)]
        account: Option<String>,
        /// Show raw ledger signs instead of display-converted signs
        #[arg(long)]
        raw: bool,
        /// Optional target display currency for read-only FX valuation summary (e.g. `CNY`, `USD`)
        #[arg(long)]
        currency: Option<String>,
        /// Override FX staleness threshold in days (default: workspace.toml `fx_stale_days` or 7)
        #[arg(long)]
        stale_days: Option<u32>,
        /// Output machine-readable JSON (monetary amounts strictly encoded as WireDecimal strings)
        #[arg(long)]
        json: bool,
    },
    /// Synthesize and benchmark 5-year (20k tx) / 30-year (110k tx) workspaces
    Bench {
        /// Benchmark preset (`smoke`, `5y`, `30y`, `both`)
        #[arg(long, value_enum, default_value_t = BenchPreset::FiveYear)]
        preset: BenchPreset,
        /// Override years (when set alongside `--txs`, runs a single custom scenario)
        #[arg(long)]
        years: Option<u32>,
        /// Override transaction count (when set alongside `--years`, runs a single custom scenario)
        #[arg(long)]
        txs: Option<usize>,
        /// Deterministic PRNG seed
        #[arg(long, default_value_t = 20261129)]
        seed: u64,
        /// Number of incremental in-memory `apply_delta` mutations to time
        #[arg(long, default_value_t = 50)]
        mutations: usize,
        /// Number of disk-first atomic `WorkspaceManager::upsert_transaction` commits to time
        #[arg(long, default_value_t = 10)]
        commits: usize,
        /// Persist generated synthetic workspace under this directory instead of a temp dir
        #[arg(long)]
        keep_dir: Option<PathBuf>,
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
    },
}

#[derive(Copy, Clone, Debug, Eq, PartialEq, ValueEnum)]
pub enum BenchPreset {
    /// Quick 1-year / 1,000 tx smoke benchmark
    Smoke,
    /// Phase 0 5-year / 20,000 tx benchmark
    #[value(name = "5y")]
    FiveYear,
    /// Phase 0 30-year / 110,000 tx benchmark
    #[value(name = "30y")]
    ThirtyYear,
    /// Run both 5y (20k) and 30y (110k) benchmarks
    Both,
}

#[derive(Debug, Serialize)]
pub struct CheckReport {
    pub workspace_path: String,
    pub ok: bool,
    pub is_valid: bool,
    pub account_count: usize,
    pub transaction_count: usize,
    pub balance_assertions_total: usize,
    pub balance_assertions_passed: usize,
    pub balance_assertions_failed: usize,
    pub sync_conflict_files: Vec<String>,
    pub warnings: Vec<String>,
    pub diagnostics: Vec<ledger_core::Diagnostic>,
}

pub fn run_check(workspace: &Path, strict_warnings: bool) -> Result<CheckReport, String> {
    let opts = OpenOptions {
        acquire_lock: false,
        ..Default::default()
    };
    let mgr = WorkspaceManager::open_with_options(workspace, opts)
        .map_err(|e| format!("failed to open workspace '{}': {e}", workspace.display()))?;
    let report = mgr.with_state(|state| {
        let status = &state.status;
        let is_valid = status.is_valid;

        let mut account_count = 0;
        let mut transaction_count = 0;
        let mut assertions_total = 0;
        let mut assertions_passed = 0;
        let mut assertions_failed = 0;

        if let Some(ledger) = state.ledger.as_ref() {
            account_count = ledger
                .accounts()
                .iter()
                .filter(|a| !a.is_system_trading)
                .count();
            transaction_count = ledger.live_tx_count();
            let results = ledger.balance_assertion_results();
            assertions_total = results.len();
            assertions_passed = results.iter().filter(|r| r.passed).count();
            assertions_failed = assertions_total - assertions_passed;
        }

        let sync_conflict_files = status.sync_conflict_files.clone();
        let warnings: Vec<String> = status
            .warnings()
            .map(|w| format!("[{}] {}", w.code, w.message))
            .collect();
        let diagnostics: Vec<ledger_core::Diagnostic> = status.errors().cloned().collect();

        let ok = is_valid
            && assertions_failed == 0
            && (!strict_warnings || (sync_conflict_files.is_empty() && warnings.is_empty()));

        CheckReport {
            workspace_path: workspace.display().to_string(),
            ok,
            is_valid,
            account_count,
            transaction_count,
            balance_assertions_total: assertions_total,
            balance_assertions_passed: assertions_passed,
            balance_assertions_failed: assertions_failed,
            sync_conflict_files,
            warnings,
            diagnostics,
        }
    });

    Ok(report)
}

#[derive(Debug, Serialize)]
pub struct AccountBalanceRow {
    pub account: String,
    pub root_type: String,
    pub balances: BTreeMap<String, WireDecimal>,
}

#[derive(Debug, Serialize)]
pub struct FxSummaryReport {
    pub display_currency: String,
    pub assets: Option<WireDecimal>,
    pub liabilities: Option<WireDecimal>,
    pub net_worth: Option<WireDecimal>,
    pub assets_status: ValuationStatus,
    pub liabilities_status: ValuationStatus,
    pub net_worth_status: ValuationStatus,
}

#[derive(Debug, Serialize)]
pub struct BalancesReport {
    pub workspace_path: String,
    pub as_of: String,
    pub sign_mode: String,
    pub account_filter: Option<String>,
    pub rows: Vec<AccountBalanceRow>,
    pub fx_summary: Option<FxSummaryReport>,
}

pub fn run_balances(
    workspace: &Path,
    as_of: Option<&str>,
    account_prefix: Option<&str>,
    raw_signs: bool,
    target_currency: Option<&str>,
    stale_days: Option<u32>,
) -> Result<BalancesReport, String> {
    let opts = OpenOptions {
        acquire_lock: false,
        ..Default::default()
    };
    let mgr = WorkspaceManager::open_with_options(workspace, opts)
        .map_err(|e| format!("failed to open workspace '{}': {e}", workspace.display()))?;
    mgr.with_state(|state| {
        let ledger = state
            .ledger
            .as_ref()
            .ok_or_else(|| "workspace is invalid and has no readable ledger".to_string())?;
        let ws_cfg = state
            .config
            .as_ref()
            .ok_or_else(|| "workspace is invalid and has no readable config".to_string())?;

        let date = match as_of {
            Some(s) => NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d")
                .map_err(|e| format!("invalid --as-of date '{s}': {e}"))?,
            None => ledger
                .latest_transaction_date()
                .unwrap_or_else(|| Local::now().date_naive()),
        };

        let all_bals = ledger
            .all_balances_at(date)
            .map_err(|e| format!("failed to compute balances at {date}: {e}"))?;
        let tree = ledger.account_tree();

        let mut rows = Vec::new();
        for &node_idx in tree.preorder() {
            let node = &tree.nodes()[node_idx];
            if let Some(prefix) = account_prefix {
                let matches = node.name == prefix
                    || node
                        .name
                        .strip_prefix(prefix)
                        .is_some_and(|rest| rest.starts_with(':'));
                if !matches {
                    continue;
                }
            }
            let rollup_raw = tree
                .rollup_balance(&node.name, &all_bals)
                .map_err(|e| format!("rollup failed for '{}': {e}", node.name))?;
            if rollup_raw.is_empty() {
                continue;
            }
            let shown = if raw_signs {
                rollup_raw
            } else {
                balance_to_display_sign(node.root_type, &rollup_raw)
                    .map_err(|e| format!("sign conversion failed for '{}': {e}", node.name))?
            };
            let mut map = BTreeMap::new();
            for (ccy_id, amt) in shown.iter() {
                if let Some(code) = ledger.symbols.currency_code(ccy_id) {
                    map.insert(code.to_owned(), amt.to_wire());
                }
            }
            if !map.is_empty() {
                rows.push(AccountBalanceRow {
                    account: node.name.clone(),
                    root_type: node.root_type.root_prefix().to_lowercase(),
                    balances: map,
                });
            }
        }

        let fx_summary = if let Some(ccy) = target_currency {
            let mut cfg = ValuationConfig::new(ccy, ws_cfg.display_precision);
            cfg.stale_after_days =
                stale_days.unwrap_or_else(|| ws_cfg.fx_stale_days.unwrap_or(7));
            let ov =
                compute_overview(ledger, date, date, date, &cfg).map_err(|e| e.to_string())?;

            Some(FxSummaryReport {
                display_currency: ccy.to_owned(),
                assets: ov.assets_valued.amount,
                liabilities: ov.liabilities_valued.amount,
                net_worth: ov.net_worth_valued.amount,
                assets_status: ov.assets_valued.status,
                liabilities_status: ov.liabilities_valued.status,
                net_worth_status: ov.net_worth_valued.status,
            })
        } else {
            None
        };

        Ok(BalancesReport {
            workspace_path: workspace.display().to_string(),
            as_of: date.format("%Y-%m-%d").to_string(),
            sign_mode: if raw_signs { "raw" } else { "display" }.to_string(),
            account_filter: account_prefix.map(str::to_owned),
            rows,
            fx_summary,
        })
    })
}

#[derive(Debug, Serialize)]
pub struct CoreTypeSizes {
    pub exact_decimal_bytes: usize,
    pub entity_id_bytes: usize,
    pub tx_idx_bytes: usize,
    pub posting_bytes: usize,
    pub posting_loc_bytes: usize,
    pub transaction_bytes: usize,
    pub account_balance_bytes: usize,
}

#[derive(Debug, Serialize)]
pub struct BenchScenarioReport {
    pub label: String,
    pub years: u32,
    pub total_transactions: usize,
    pub total_postings: usize,
    pub total_balance_assertions: usize,
    pub journal_files: usize,
    pub disk_bytes: u64,
    pub synth_ms: f64,
    pub toml_parse_ms: f64,
    pub ledger_build_ms: f64,
    pub cold_load_ms: f64,
    pub all_balances_query_us: f64,
    pub register_filter_query_us: f64,
    pub incremental_mutations: usize,
    pub incremental_p50_us: f64,
    pub incremental_p95_us: f64,
    pub incremental_p99_us: f64,
    pub disk_commits: usize,
    pub disk_commit_p50_ms: f64,
    pub disk_commit_p95_ms: f64,
}

#[derive(Debug, Serialize)]
pub struct BenchSuiteReport {
    pub type_sizes: CoreTypeSizes,
    pub scenarios: Vec<BenchScenarioReport>,
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub fn run_bench_scenario(
    label: &str,
    years: u32,
    total_txs: usize,
    seed: u64,
    mutations: usize,
    commits: usize,
    keep_dir: Option<&Path>,
) -> Result<BenchScenarioReport, String> {
    if !(1..=50).contains(&years) {
        return Err(format!(
            "invalid --years value {years}: must be between 1 and 50"
        ));
    }
    if total_txs == 0 {
        return Err("invalid --txs value 0: must be >= 1".to_string());
    }

    let _tmp_guard: Option<tempfile::TempDir>;
    let dir_path: PathBuf = match keep_dir {
        Some(p) => {
            let sub = p.join(label);
            if sub.exists() {
                if !sub.is_dir() {
                    return Err(format!(
                        "target path '{}' already exists and is not a directory",
                        sub.display()
                    ));
                }
                let mut entries = std::fs::read_dir(&sub)
                    .map_err(|e| format!("failed to read directory '{}': {e}", sub.display()))?;
                if entries.next().is_some() {
                    return Err(format!(
                        "refusing to overwrite non-empty directory '{}'; pass a fresh --keep-dir",
                        sub.display()
                    ));
                }
            } else {
                std::fs::create_dir_all(&sub)
                    .map_err(|e| format!("mkdir {}: {e}", sub.display()))?;
            }
            _tmp_guard = None;
            sub
        }
        None => {
            let td = tempfile::tempdir().map_err(|e| format!("tempdir: {e}"))?;
            let p = td.path().to_path_buf();
            _tmp_guard = Some(td);
            p
        }
    };

    let t_synth = Instant::now();
    let stats = generate_synthetic_workspace(&dir_path, years, total_txs, seed)
        .map_err(|e| format!("synthetic generation failed: {e}"))?;
    let synth_ms = t_synth.elapsed().as_secs_f64() * 1000.0;

    let t_parse = Instant::now();
    let raw = load_raw_workspace(&dir_path).map_err(|e| format!("load_raw_workspace failed: {e}"))?;
    let toml_parse_ms = t_parse.elapsed().as_secs_f64() * 1000.0;

    let t_build = Instant::now();
    let mut ledger = Ledger::build(raw.data)
        .map_err(|diags| format!("Ledger::build failed with {} diagnostics", diags.len()))?;
    let ledger_build_ms = t_build.elapsed().as_secs_f64() * 1000.0;
    let cold_load_ms = toml_parse_ms + ledger_build_ms;

    // Query timings
    let latest_date = ledger
        .latest_transaction_date()
        .unwrap_or_else(|| NaiveDate::from_ymd_opt(2025, 12, 31).unwrap());
    let t_bal = Instant::now();
    let _ = ledger
        .all_balances_at(latest_date)
        .map_err(|e| e.to_string())?;
    let all_balances_query_us = t_bal.elapsed().as_secs_f64() * 1_000_000.0;

    let t_filt = Instant::now();
    let _ = ledger.query_transactions(&RegisterFilter {
        account_prefix: Some("Expenses:Food".to_string()),
        payee: Some("Costco".to_string()),
        ..Default::default()
    });
    let register_filter_query_us = t_filt.elapsed().as_secs_f64() * 1_000_000.0;

    // Incremental in-memory recompute latencies (tail inserts + mid-history edits)
    let mut inc_us = Vec::with_capacity(mutations);
    let amt_pos = ExactDecimal::parse("42.50").unwrap();
    let amt_neg = ExactDecimal::parse("-42.50").unwrap();
    for (i, next_id) in (0..mutations).zip(2026_1129_0000_0001_u64..) {
        let day = 1 + (i as u32 % 28);
        let date = if i % 3 == 0 {
            // Tail month
            NaiveDate::from_ymd_opt(2025, 12, day).unwrap()
        } else if i % 3 == 1 {
            // Recent month
            NaiveDate::from_ymd_opt(2025, 6, day).unwrap()
        } else {
            // Mid-history
            let mid_year = 2025 - (years as i32 / 2);
            NaiveDate::from_ymd_opt(mid_year, 6, day).unwrap()
        };
        let raw_tx = RawTransaction {
            id: EntityId::new(next_id).unwrap(),
            date,
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: None,
            tags: vec!["bench".to_string()],
            memo: format!("bench mutation {i}"),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:CMB".to_string(),
                    amount: amt_neg.into(),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Groceries".to_string(),
                    amount: amt_pos.into(),
                    currency: "CNY".to_string(),
                    payee: Some("Costco".to_string()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        };
        let t0 = Instant::now();
        ledger
            .apply_delta(LedgerDelta::InsertTransaction(raw_tx))
            .map_err(|d| format!("apply_delta failed: {} diagnostics", d.len()))?;
        inc_us.push(t0.elapsed().as_secs_f64() * 1_000_000.0);
    }
    inc_us.sort_by(|a, b| a.total_cmp(b));

    // Disk-first atomic commit latencies via WorkspaceManager
    let mut disk_ms = Vec::with_capacity(commits);
    if commits > 0 {
        let mgr = WorkspaceManager::open(&dir_path)
            .map_err(|e| format!("WorkspaceManager::open failed: {e}"))?;
        for i in 0..commits {
            let day = 1 + (i as u32 % 28);
            let tx = RawTransaction {
                id: EntityId::UNASSIGNED,
                date: NaiveDate::from_ymd_opt(2025, 12, day).unwrap(),
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                seq: None,
                project: None,
                tags: vec!["bench".to_string()],
                memo: format!("disk atomic commit {i}"),
                postings: vec![
                    RawPosting {
                        account: "Liabilities:Card:CMB".to_string(),
                        amount: PostingAmount::parse("-25.00").unwrap(),
                        currency: "CNY".to_string(),
                        payee: Some("Costco".to_string()),
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Expenses:Food:Groceries".to_string(),
                        amount: PostingAmount::parse("25.00").unwrap(),
                        currency: "CNY".to_string(),
                        payee: Some("Costco".to_string()),
                        tags: vec![],
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            };
            let t0 = Instant::now();
            mgr.upsert_transaction(mgr.version(), tx)
                .map_err(|e| format!("disk atomic commit failed: {e}"))?;
            disk_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        disk_ms.sort_by(|a, b| a.total_cmp(b));
    }

    Ok(BenchScenarioReport {
        label: label.to_owned(),
        years,
        total_transactions: stats.total_transactions,
        total_postings: stats.total_postings,
        total_balance_assertions: stats.total_balance_assertions,
        journal_files: stats.journal_file_count,
        disk_bytes: stats.total_disk_bytes,
        synth_ms,
        toml_parse_ms,
        ledger_build_ms,
        cold_load_ms,
        all_balances_query_us,
        register_filter_query_us,
        incremental_mutations: mutations,
        incremental_p50_us: percentile(&inc_us, 0.50),
        incremental_p95_us: percentile(&inc_us, 0.95),
        incremental_p99_us: percentile(&inc_us, 0.99),
        disk_commits: commits,
        disk_commit_p50_ms: percentile(&disk_ms, 0.50),
        disk_commit_p95_ms: percentile(&disk_ms, 0.95),
    })
}

pub fn core_type_sizes() -> CoreTypeSizes {
    CoreTypeSizes {
        exact_decimal_bytes: size_of::<ExactDecimal>(),
        entity_id_bytes: size_of::<EntityId>(),
        tx_idx_bytes: size_of::<TxIdx>(),
        posting_bytes: size_of::<Posting>(),
        posting_loc_bytes: size_of::<PostingLoc>(),
        transaction_bytes: size_of::<Transaction>(),
        account_balance_bytes: size_of::<AccountBalance>(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ledger_core::{AccountType, RawAccount, RawBalanceAssertion, RawFxRate};

    fn make_sample_workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
        let open = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
        for (name, ty, ccys) in [
            ("Assets:Bank:USD", AccountType::Assets, Some(vec!["USD".into()])),
            ("Assets:Bank:CNY", AccountType::Assets, Some(vec!["CNY".into()])),
            ("Liabilities:Card:Chase", AccountType::Liabilities, Some(vec!["USD".into()])),
            ("Expenses:Food:Groceries", AccountType::Expenses, None),
        ] {
            mgr.upsert_account(RawAccount {
                name: name.into(),
                root_type: ty,
                open_date: open,
                close_date: None,
                allowed_currencies: ccys,
                on_budget: false,
                favourite: false,
            })
            .unwrap();
        }
        mgr.upsert_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: NaiveDate::from_ymd_opt(2026, 5, 14).unwrap(),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: None,
            tags: vec!["daily".into()],
            memo: "Costco".into(),
            postings: vec![
                RawPosting {
                    account: "Liabilities:Card:Chase".into(),
                    amount: PostingAmount::parse("-120.50").unwrap(),
                    currency: "USD".into(),
                    payee: Some("Costco".into()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Expenses:Food:Groceries".into(),
                    amount: PostingAmount::parse("120.50").unwrap(),
                    currency: "USD".into(),
                    payee: Some("Costco".into()),
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
        mgr.upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date: NaiveDate::from_ymd_opt(2026, 5, 31).unwrap(),
            account: "Liabilities:Card:Chase".into(),
            amount: ExactDecimal::parse("-120.50").unwrap(),
            currency: "USD".into(),
        })
        .unwrap();
        mgr.upsert_price(RawFxRate {
            date: NaiveDate::from_ymd_opt(2026, 5, 20).unwrap(),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("7.20").unwrap(),
            source: None,
        })
        .unwrap();
        dir
    }

    #[test]
    fn check_and_balances_read_without_locking_or_migrating_journals() {
        let dir = make_sample_workspace();
        let _writer = WorkspaceManager::open(dir.path()).unwrap();
        let canonical = dir.path().join("journals/2026-05.toml");
        let misplaced = dir.path().join("journals/2026-04.toml");
        std::fs::rename(&canonical, &misplaced).unwrap();
        let original = std::fs::read(&misplaced).unwrap();

        let report = run_check(dir.path(), false).unwrap();
        assert_eq!(report.transaction_count, 1);
        let balances = run_balances(
            dir.path(),
            Some("2026-05-31"),
            Some("Liabilities:Card:Chase"),
            true,
            None,
            None,
        )
        .unwrap();
        assert_eq!(balances.rows[0].balances["USD"].0, "-120.50");
        assert_eq!(std::fs::read(misplaced).unwrap(), original);
        assert!(!canonical.exists());
    }

    #[test]
    fn cli_check_passes_valid_and_detects_sync_conflict() {
        let dir = make_sample_workspace();
        let report = run_check(dir.path(), false).unwrap();
        assert!(report.ok);
        assert!(report.is_valid);
        assert_eq!(report.transaction_count, 1);
        assert_eq!(report.balance_assertions_passed, 1);
        assert_eq!(report.balance_assertions_failed, 0);

        // Drop a Syncthing sync-conflict copy — must be flagged and NOT loaded
        std::fs::write(
            dir.path().join("journals/2026-05.sync-conflict-20260531.toml"),
            "schema_version = 1\n",
        )
        .unwrap();
        let report_warn = run_check(dir.path(), true).unwrap();
        assert!(!report_warn.ok, "strict-warnings must fail on sync conflict");
        assert_eq!(report_warn.sync_conflict_files.len(), 1);
        assert_eq!(report_warn.transaction_count, 1);
    }

    #[test]
    fn cli_balances_supports_display_raw_subtree_and_fx_valuation() {
        let dir = make_sample_workspace();
        let disp = run_balances(
            dir.path(),
            Some("2026-05-31"),
            Some("Liabilities"),
            false,
            Some("CNY"),
            None,
        )
        .unwrap();
        let card = disp
            .rows
            .iter()
            .find(|r| r.account == "Liabilities:Card:Chase")
            .unwrap();
        assert_eq!(card.balances.get("USD").unwrap().0, "120.50");
        let fx = disp.fx_summary.unwrap();
        assert_eq!(fx.liabilities.unwrap().0, "867.60");
        assert_eq!(fx.net_worth.unwrap().0, "-867.60");

        let raw = run_balances(
            dir.path(),
            Some("2026-05-31"),
            Some("Liabilities:Card:Chase"),
            true,
            None,
            None,
        )
        .unwrap();
        assert_eq!(raw.rows[0].balances.get("USD").unwrap().0, "-120.50");
    }

    #[test]
    fn cli_check_fails_on_balance_assertion_mismatch() {
        let dir = make_sample_workspace();
        let mgr = WorkspaceManager::open(dir.path()).unwrap();
        mgr.upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date: NaiveDate::from_ymd_opt(2026, 5, 31).unwrap(),
            account: "Liabilities:Card:Chase".into(),
            amount: ExactDecimal::parse("-999.99").unwrap(),
            currency: "USD".into(),
        })
        .unwrap();
        drop(mgr);

        let report = run_check(dir.path(), false).unwrap();
        assert!(!report.ok);
        assert_eq!(report.balance_assertions_failed, 1);
    }

    #[test]
    fn cli_bench_smoke_runs_cleanly() {
        let report = run_bench_scenario("smoke", 1, 200, 42, 10, 3, None).unwrap();
        assert_eq!(report.total_transactions, 200);
        assert!(report.cold_load_ms >= 0.0);
        assert!(report.incremental_p95_us >= 0.0);
        assert!(report.disk_commit_p95_ms >= 0.0);
    }

    #[test]
    fn cli_bench_rejects_non_empty_keep_dir_and_invalid_args() {
        let err_y0 = run_bench_scenario("bad", 0, 100, 1, 0, 0, None).unwrap_err();
        assert!(err_y0.contains("--years"), "unexpected: {err_y0}");
        let err_y51 = run_bench_scenario("bad", 51, 100, 1, 0, 0, None).unwrap_err();
        assert!(err_y51.contains("--years"), "unexpected: {err_y51}");
        let err_tx0 = run_bench_scenario("bad", 1, 0, 1, 0, 0, None).unwrap_err();
        assert!(err_tx0.contains("--txs"), "unexpected: {err_tx0}");

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("custom");
        std::fs::create_dir_all(&target).unwrap();
        let sentinel = target.join("existing.txt");
        std::fs::write(&sentinel, "do not overwrite").unwrap();

        let err = run_bench_scenario("custom", 1, 10, 1, 0, 0, Some(dir.path())).unwrap_err();
        assert!(err.contains("non-empty"), "unexpected: {err}");
        assert_eq!(std::fs::read_to_string(&sentinel).unwrap(), "do not overwrite");
    }

    #[test]
    fn cli_balances_reconciles_net_worth_with_assets_minus_liabilities() {
        // Construct Assets = 1.004 CNY + 0.0007 USD, Liabilities = 0.004 CNY + 0.0007 USD
        // where raw-rounded Assets - raw-rounded Liabilities would otherwise diverge by 0.01
        let dir = tempfile::tempdir().unwrap();
        let mgr = WorkspaceManager::init_empty(dir.path(), "CNY").unwrap();
        let open = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
        for (name, ty) in [
            ("Assets:Bank:USD", AccountType::Assets),
            ("Liabilities:Card:USD", AccountType::Liabilities),
            ("Equity:Opening", AccountType::Equity),
        ] {
            mgr.upsert_account(RawAccount {
                name: name.into(),
                root_type: ty,
                open_date: open,
                close_date: None,
                allowed_currencies: None,
                on_budget: false,
                favourite: false,
            })
            .unwrap();
        }
        // Assets = 1.004 USD, Liabilities = 0.004 USD -> at rate 1.005 CNY/USD:
        // Assets = 1.00902 -> 1.01, Liabilities = 0.00402 -> 0.00, raw Net Worth = 1.00 * 1.005 = 1.005 -> 1.00 (banker's),
        // reconciled Net Worth MUST equal Assets (1.01) - Liabilities (0.00) = 1.01!
        mgr.upsert_transaction(mgr.version(), RawTransaction {
            id: EntityId::UNASSIGNED,
            date: NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(),
            status: TransactionStatus::Cleared,
            kind: TransactionKind::Standard,
            seq: None,
            project: None,
            tags: vec![],
            memo: "rounding test".into(),
            postings: vec![
                RawPosting {
                    account: "Assets:Bank:USD".into(),
                    amount: PostingAmount::parse("1.004").unwrap(),
                    currency: "USD".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Liabilities:Card:USD".into(),
                    amount: PostingAmount::parse("-0.004").unwrap(),
                    currency: "USD".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
                RawPosting {
                    account: "Equity:Opening".into(),
                    amount: PostingAmount::parse("-1.000").unwrap(),
                    currency: "USD".into(),
                    payee: None,
                    tags: vec![],
                    links: vec![],
                    memo: None,
                    auto_trading: false,
                },
            ],
        })
        .unwrap();
        mgr.upsert_price(RawFxRate {
            date: NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(),
            base: "USD".into(),
            quote: "CNY".into(),
            rate: ExactDecimal::parse("1.005").unwrap(),
            source: None,
        })
        .unwrap();
        drop(mgr);

        let report = run_balances(dir.path(), Some("2026-05-10"), None, false, Some("CNY"), None)
            .unwrap();
        let fx = report.fx_summary.unwrap();
        let a = ExactDecimal::parse(&fx.assets.unwrap().0).unwrap();
        let l = ExactDecimal::parse(&fx.liabilities.unwrap().0).unwrap();
        let nw = ExactDecimal::parse(&fx.net_worth.unwrap().0).unwrap();
        assert_eq!(nw, a.checked_sub(l).unwrap());
    }
}

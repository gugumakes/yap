use std::process::ExitCode;

use clap::Parser;
use ledger_cli::{
    core_type_sizes, run_balances, run_bench_scenario, run_check, BenchPreset, BenchSuiteReport,
    Cli, Commands,
};

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Check {
            workspace,
            json,
            strict_warnings,
        } => match run_check(&workspace, strict_warnings) {
            Ok(report) => {
                if json {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                } else {
                    println!("Workspace: {}", report.workspace_path);
                    println!(
                        "Status:    {}",
                        if report.ok { "OK" } else { "FAILED" }
                    );
                    println!(
                        "Summary:   {} accounts, {} transactions, {}/{} balance assertions passed",
                        report.account_count,
                        report.transaction_count,
                        report.balance_assertions_passed,
                        report.balance_assertions_total
                    );
                    if !report.sync_conflict_files.is_empty() {
                        println!("Sync Conflicts ({}):", report.sync_conflict_files.len());
                        for f in &report.sync_conflict_files {
                            println!("  ! {f}");
                        }
                    }
                    if !report.warnings.is_empty() {
                        println!("Warnings ({}):", report.warnings.len());
                        for w in &report.warnings {
                            println!("  - {w}");
                        }
                    }
                    if !report.diagnostics.is_empty() {
                        println!("Diagnostics ({}):", report.diagnostics.len());
                        for d in &report.diagnostics {
                            let loc = d
                                .file
                                .as_deref()
                                .map(|f| format!(" ({f})"))
                                .unwrap_or_default();
                            println!("  [{}]{} {}: {}", d.severity, loc, d.code, d.message);
                        }
                    }
                }
                if report.ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(1)
                }
            }
            Err(err) => {
                eprintln!("error: {err}");
                ExitCode::from(1)
            }
        },
        Commands::Balances {
            workspace,
            as_of,
            account,
            raw,
            currency,
            stale_days,
            json,
        } => match run_balances(
            &workspace,
            as_of.as_deref(),
            account.as_deref(),
            raw,
            currency.as_deref(),
            stale_days,
        ) {
            Ok(report) => {
                if json {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                } else {
                    println!(
                        "Balances as of {} (sign: {}) — {}",
                        report.as_of, report.sign_mode, report.workspace_path
                    );
                    for row in &report.rows {
                        let amts: Vec<String> = row
                            .balances
                            .iter()
                            .map(|(ccy, val)| format!("{} {}", val.0, ccy))
                            .collect();
                        println!("  {:<42} {}", row.account, amts.join(", "));
                    }
                    if let Some(fx) = &report.fx_summary {
                        println!("\nDisplay FX Valuation ({}):", fx.display_currency);
                        println!(
                            "  Assets:      {} ({:?})",
                            fx.assets
                                .as_ref()
                                .map(|w| w.0.as_str())
                                .unwrap_or("UNVALUED"),
                            fx.assets_status
                        );
                        println!(
                            "  Liabilities: {} ({:?})",
                            fx.liabilities
                                .as_ref()
                                .map(|w| w.0.as_str())
                                .unwrap_or("UNVALUED"),
                            fx.liabilities_status
                        );
                        println!(
                            "  Net Worth:   {} ({:?})",
                            fx.net_worth
                                .as_ref()
                                .map(|w| w.0.as_str())
                                .unwrap_or("UNVALUED"),
                            fx.net_worth_status
                        );
                    }
                }
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("error: {err}");
                ExitCode::from(1)
            }
        },
        Commands::Bench {
            preset,
            years,
            txs,
            seed,
            mutations,
            commits,
            keep_dir,
            json,
        } => {
            let specs: Vec<(&str, u32, usize)> = match (years, txs) {
                (Some(y), Some(t)) => vec![("custom", y, t)],
                (Some(_), None) | (None, Some(_)) => {
                    eprintln!("error: --years and --txs must be provided together");
                    return ExitCode::from(1);
                }
                (None, None) => match preset {
                    BenchPreset::Smoke => vec![("1y-1k", 1, 1_000)],
                    BenchPreset::FiveYear => vec![("5y-20k", 5, 20_000)],
                    BenchPreset::ThirtyYear => vec![("30y-110k", 30, 110_000)],
                    BenchPreset::Both => vec![("5y-20k", 5, 20_000), ("30y-110k", 30, 110_000)],
                },
            };

            let mut scenarios = Vec::with_capacity(specs.len());
            for (label, y, t) in specs {
                match run_bench_scenario(label, y, t, seed, mutations, commits, keep_dir.as_deref())
                {
                    Ok(s) => scenarios.push(s),
                    Err(err) => {
                        eprintln!("error running benchmark '{label}': {err}");
                        return ExitCode::from(1);
                    }
                }
            }

            let suite = BenchSuiteReport {
                type_sizes: core_type_sizes(),
                scenarios,
            };

            if json {
                println!("{}", serde_json::to_string_pretty(&suite).unwrap());
            } else {
                let sz = &suite.type_sizes;
                println!("Core type sizes (bytes):");
                println!(
                    "  ExactDecimal={} EntityId={} TxIdx={} Posting={} PostingLoc={} Transaction={} AccountBalance={}",
                    sz.exact_decimal_bytes,
                    sz.entity_id_bytes,
                    sz.tx_idx_bytes,
                    sz.posting_bytes,
                    sz.posting_loc_bytes,
                    sz.transaction_bytes,
                    sz.account_balance_bytes
                );
                for s in &suite.scenarios {
                    println!(
                        "\nScenario {} ({}y, {} txs, {} postings, {} assertions, {} journal files, {:.2} MiB):",
                        s.label,
                        s.years,
                        s.total_transactions,
                        s.total_postings,
                        s.total_balance_assertions,
                        s.journal_files,
                        s.disk_bytes as f64 / (1024.0 * 1024.0)
                    );
                    println!(
                        "  TOML parse: {:.2} ms | Ledger::build: {:.2} ms | Cold load: {:.2} ms",
                        s.toml_parse_ms, s.ledger_build_ms, s.cold_load_ms
                    );
                    println!(
                        "  Queries: all_balances_at={:.1} us | filtered register={:.1} us",
                        s.all_balances_query_us, s.register_filter_query_us
                    );
                    println!(
                        "  Incremental recompute ({} ops): p50={:.1} us | p95={:.1} us | p99={:.1} us",
                        s.incremental_mutations,
                        s.incremental_p50_us,
                        s.incremental_p95_us,
                        s.incremental_p99_us
                    );
                    println!(
                        "  Disk-first atomic commit ({} ops): p50={:.2} ms | p95={:.2} ms",
                        s.disk_commits, s.disk_commit_p50_ms, s.disk_commit_p95_ms
                    );
                }
            }
            ExitCode::SUCCESS
        }
    }
}

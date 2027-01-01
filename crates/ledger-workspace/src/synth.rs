use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use chrono::NaiveDate;
use ledger_core::decimal::ExactDecimal;
use ledger_core::id::EntityId;
use ledger_core::model::{
    AccountType, ProjectStatus, RawAccount, RawBalanceAssertion, RawFxRate, RawPosting, RawProject,
    RawTagMeta, RawTransaction, TransactionKind, TransactionStatus,
};
use rayon::prelude::*;

use crate::atomic::atomic_write_file;
use crate::codec::{
    format_accounts_file, format_journal_file, format_prices_file, format_projects_file,
    format_tags_file, format_workspace_config, ACCOUNTS_TOML, PROJECTS_TOML, TAGS_TOML,
    WORKSPACE_TOML,
};
use crate::error::{WorkspaceError, WorkspaceResult};
use crate::schema::{
    journal_rel_path_for_date, prices_rel_path_for_date, AccountsFile, JournalFile, PricesFile,
    ProjectsFile, TagsFile, WorkspaceConfig, CURRENT_SCHEMA_VERSION,
};

/// Summary returned after generating a synthetic TOML workspace on disk.
#[derive(Debug, Clone)]
pub struct SyntheticWorkspaceStats {
    pub years: u32,
    pub total_transactions: usize,
    pub total_postings: usize,
    pub total_balance_assertions: usize,
    pub journal_file_count: usize,
    pub price_file_count: usize,
    pub total_disk_bytes: u64,
}

/// Generate a realistic, 100% balanced synthetic TOML workspace on disk for Phase 0 benchmarks
/// (e.g. 5-year / 20,000 tx and 30-year / 110,000 tx) and `ledger-cli bench`.
///
/// Uses a deterministic SplitMix64 PRNG seeded by `seed` so runs are completely reproducible.
pub fn generate_synthetic_workspace(
    root: &Path,
    years: u32,
    total_txs: usize,
    seed: u64,
) -> WorkspaceResult<SyntheticWorkspaceStats> {
    if !(1..=50).contains(&years) {
        return Err(WorkspaceError::SchemaValidation {
            file: root.display().to_string(),
            message: format!("synthetic benchmark years `{years}` must be in 1..=50"),
        });
    }
    if total_txs == 0 {
        return Err(WorkspaceError::SchemaValidation {
            file: root.display().to_string(),
            message: "synthetic benchmark total_txs must be >= 1".to_string(),
        });
    }
    match fs::symlink_metadata(root) {
        Ok(_) => {
            let mut rd = fs::read_dir(root).map_err(|e| WorkspaceError::io(root, e))?;
            if rd.next().is_some() {
                return Err(WorkspaceError::SchemaValidation {
                    file: root.display().to_string(),
                    message: format!(
                        "refusing to overwrite non-empty directory `{}`",
                        root.display()
                    ),
                });
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(WorkspaceError::io(root, e)),
    }

    fs::create_dir_all(root.join("metadata"))
        .map_err(|e| WorkspaceError::io(root.join("metadata"), e))?;
    fs::create_dir_all(root.join("journals"))
        .map_err(|e| WorkspaceError::io(root.join("journals"), e))?;
    fs::create_dir_all(root.join("prices"))
        .map_err(|e| WorkspaceError::io(root.join("prices"), e))?;

    let end_year: i32 = 2025;
    let start_year: i32 = end_year - (years as i32) + 1;
    let open_date = NaiveDate::from_ymd_opt(start_year, 1, 1).unwrap();

    // 1. Accounts (~26 realistic accounts across all 5 roots + CNY/USD/EUR)
    let accounts_list = build_synthetic_accounts(open_date);
    let accounts_file = AccountsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        accounts: accounts_list,
    };

    // 2. Projects & Tags
    let projects_file = build_synthetic_projects(start_year, end_year);
    let tags_file = build_synthetic_tags();

    let expense_cny = [
        "Expenses:Food:Groceries",
        "Expenses:Food:Dining",
        "Expenses:Food:Coffee",
        "Expenses:Housing:Rent",
        "Expenses:Housing:Utilities",
        "Expenses:Housing:Supplies",
        "Expenses:Transport:Transit",
        "Expenses:Transport:RideHail",
        "Expenses:Shopping:Electronics",
        "Expenses:Shopping:Clothing",
        "Expenses:Health:Medical",
        "Expenses:Entertainment:Books",
        "Expenses:Entertainment:Streaming",
        "Expenses:Travel:Flights",
        "Expenses:Travel:Hotels",
    ];
    let payees = [
        "Costco",
        "Whole Foods",
        "Hema Fresh",
        "Starbucks",
        "Luckin Coffee",
        "Apple Store",
        "JD.com",
        "Amazon",
        "Didi",
        "Metro Transit",
        "State Grid",
        "China Telecom",
        "Wise",
        "CMB Payroll",
        "Landlord",
        "Air China",
        "Marriott",
        "Kindle Store",
        "Hospital Clinic",
        "IKEA",
    ];
    let tx_tags = [
        "shared/family",
        "reimbursable",
        "recurring",
        "travel",
        "tax-deductible",
    ];
    let posting_tags = ["daily", "materials", "essential", "discretionary", "gift"];
    let project_names: Vec<&str> = projects_file
        .projects
        .iter()
        .map(|p| p.name.as_str())
        .collect();

    // 3. Generate transactions distributed evenly across all months, tracking exact CNY bank
    //    balance in integer cents so monthly End-of-Day balance assertions are 100% exact!
    let total_months = (years * 12) as usize;
    let base_per_month = total_txs / total_months;
    let remainder = total_txs % total_months;

    let mut rng = SplitMix64::new(seed);
    let mut journals: BTreeMap<String, JournalFile> = BTreeMap::new();
    let mut next_entity_id: u64 = 1_000_000_000_000; // Strictly <= 2^53 - 1
    let mut cmb_cny_cents: i128 = 0;
    let mut total_postings = 0usize;
    let mut total_balance_assertions = 0usize;

    for m_idx in 0..total_months {
        let year = start_year + (m_idx / 12) as i32;
        let month = (m_idx % 12) as u32 + 1;
        let count = base_per_month + if m_idx < remainder { 1 } else { 0 };
        let days_in_month = days_in_ym(year, month);
        let rel_path = format!("journals/{year:04}-{month:02}.toml");

        let mut jf = JournalFile::default();

        // Opening deposit on first month so balances look realistic.
        if m_idx == 0 {
            next_entity_id += 1;
            let opening_cents: i128 = 10_000_000; // 100,000.00 CNY
            cmb_cny_cents += opening_cents;
            let tx = RawTransaction {
                id: EntityId::new(next_entity_id).unwrap(),
                date: open_date,
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                seq: None,
                project: None,
                tags: vec!["opening".to_string()],
                memo: "Initial opening balances".to_string(),
                postings: vec![
                    RawPosting {
                        account: "Assets:Bank:CMB".to_string(),
                        amount: cents_dec(opening_cents).into(),
                        currency: "CNY".to_string(),
                        payee: Some("Opening".to_string()),
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Equity:Opening".to_string(),
                        amount: cents_dec(-opening_cents).into(),
                        currency: "CNY".to_string(),
                        payee: None,
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Assets:Bank:USD".to_string(),
                        amount: ExactDecimal::new(2_000_000, 2).unwrap().into(),
                        currency: "USD".to_string(),
                        payee: Some("Opening".to_string()),
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    RawPosting {
                        account: "Equity:Opening".to_string(),
                        amount: ExactDecimal::new(-2_000_000, 2).unwrap().into(),
                        currency: "USD".to_string(),
                        payee: None,
                        tags: Vec::new(),
                        links: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            };
            total_postings += tx.postings.len();
            jf.transactions.push(tx);
        }

        let start_i = if m_idx == 0 { 1 } else { 0 };
        for i in start_i..count {
            next_entity_id += 1;
            let day = ((i * days_in_month as usize) / count.max(1)) as u32 + 1;
            let date = NaiveDate::from_ymd_opt(year, month, day.min(days_in_month)).unwrap();
            let roll = rng.next_u64() % 100;

            let status = if i + 1 == count && m_idx + 1 == total_months {
                TransactionStatus::Pending
            } else {
                TransactionStatus::Cleared
            };

            let project = if roll.is_multiple_of(5) && !project_names.is_empty() {
                Some(project_names[(rng.next_u64() as usize) % project_names.len()].to_string())
            } else {
                None
            };

            let tags = if roll.is_multiple_of(3) {
                vec![tx_tags[(rng.next_u64() as usize) % tx_tags.len()].to_string()]
            } else {
                Vec::new()
            };

            let eid = EntityId::new(next_entity_id).unwrap();
            let tx = if roll < 7 {
                // Multi-currency Exchange transaction (USD -> CNY) with auto Trading legs
                let usd_cents = ((rng.next_u64() % 50_000) + 10_000) as i128; // 100.00..600.00 USD
                let rate_bp = 700 + (rng.next_u64() % 40) as i128; // 7.00..7.39
                let cny_cents = (usd_cents * rate_bp) / 100;
                cmb_cny_cents += cny_cents;
                RawTransaction {
                    id: eid,
                    date,
                    status,
                    kind: TransactionKind::Exchange,
                    seq: None,
                    project,
                    tags,
                    memo: "FX transfer USD to CNY".to_string(),
                    postings: vec![
                        RawPosting {
                            account: "Assets:Bank:USD".to_string(),
                            amount: cents_dec(-usd_cents).into(),
                            currency: "USD".to_string(),
                            payee: Some("Wise".to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Assets:Bank:CMB".to_string(),
                            amount: cents_dec(cny_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some("Wise".to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Equity:Trading:USD".to_string(),
                            amount: cents_dec(usd_cents).into(),
                            currency: "USD".to_string(),
                            payee: None,
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: true,
                        },
                        RawPosting {
                            account: "Equity:Trading:CNY".to_string(),
                            amount: cents_dec(-cny_cents).into(),
                            currency: "CNY".to_string(),
                            payee: None,
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: true,
                        },
                    ],
                }
            } else if roll < 15 {
                // Salary / Income deposit into CMB
                let sal_cents = ((rng.next_u64() % 1_500_000) + 1_500_000) as i128;
                cmb_cny_cents += sal_cents;
                RawTransaction {
                    id: eid,
                    date,
                    status,
                    kind: TransactionKind::Standard,
                    seq: None,
                    project,
                    tags,
                    memo: "Monthly payroll".to_string(),
                    postings: vec![
                        RawPosting {
                            account: "Assets:Bank:CMB".to_string(),
                            amount: cents_dec(sal_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some("CMB Payroll".to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: "Income:Salary".to_string(),
                            amount: cents_dec(-sal_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some("CMB Payroll".to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                }
            } else if roll < 33 {
                // Multi-posting split expense (3 postings)
                let a_cents = ((rng.next_u64() % 20_000) + 500) as i128;
                let b_cents = ((rng.next_u64() % 15_000) + 500) as i128;
                let total_cents = a_cents + b_cents;
                let use_card = (rng.next_u64() & 1) == 0;
                let src_acc = if use_card {
                    "Liabilities:Card:CMB"
                } else {
                    cmb_cny_cents -= total_cents;
                    "Assets:Bank:CMB"
                };
                let payee = payees[(rng.next_u64() as usize) % payees.len()];
                let e1 = expense_cny[(rng.next_u64() as usize) % expense_cny.len()];
                let e2 = expense_cny[(rng.next_u64() as usize) % expense_cny.len()];
                let ptag = posting_tags[(rng.next_u64() as usize) % posting_tags.len()];
                RawTransaction {
                    id: eid,
                    date,
                    status,
                    kind: TransactionKind::Standard,
                    seq: None,
                    project,
                    tags,
                    memo: format!("Split purchase at {payee}"),
                    postings: vec![
                        RawPosting {
                            account: src_acc.to_string(),
                            amount: cents_dec(-total_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some(payee.to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: e1.to_string(),
                            amount: cents_dec(a_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some(payee.to_string()),
                            tags: vec![ptag.to_string()],
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: e2.to_string(),
                            amount: cents_dec(b_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some(payee.to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                }
            } else {
                // Standard 2-posting expense
                let amt_cents = ((rng.next_u64() % 50_000) + 150) as i128;
                let use_card = !rng.next_u64().is_multiple_of(3);
                let src_acc = if use_card {
                    "Liabilities:Card:CMB"
                } else {
                    cmb_cny_cents -= amt_cents;
                    "Assets:Bank:CMB"
                };
                let payee = payees[(rng.next_u64() as usize) % payees.len()];
                let exp = expense_cny[(rng.next_u64() as usize) % expense_cny.len()];
                RawTransaction {
                    id: eid,
                    date,
                    status,
                    kind: TransactionKind::Standard,
                    seq: None,
                    project,
                    tags,
                    memo: format!("Purchase at {payee}"),
                    postings: vec![
                        RawPosting {
                            account: src_acc.to_string(),
                            amount: cents_dec(-amt_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some(payee.to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                        RawPosting {
                            account: exp.to_string(),
                            amount: cents_dec(amt_cents).into(),
                            currency: "CNY".to_string(),
                            payee: Some(payee.to_string()),
                            tags: Vec::new(),
                            links: vec![],
                            memo: None,
                            auto_trading: false,
                        },
                    ],
                }
            };

            total_postings += tx.postings.len();
            jf.transactions.push(tx);
        }

        // End-of-Month balance assertion on Assets:Bank:CMB
        next_entity_id += 1;
        let eom_date = NaiveDate::from_ymd_opt(year, month, days_in_month).unwrap();
        jf.balances.push(RawBalanceAssertion {
            id: EntityId::new(next_entity_id).unwrap(),
            date: eom_date,
            account: "Assets:Bank:CMB".to_string(),
            amount: cents_dec(cmb_cny_cents),
            currency: "CNY".to_string(),
        });
        total_balance_assertions += 1;

        journals.insert(rel_path, jf);
    }

    // 4. Generate annual FX rates (prices/YYYY.toml)
    let mut prices: BTreeMap<String, PricesFile> = BTreeMap::new();
    for year in start_year..=end_year {
        let mut pf = PricesFile::default();
        for month in 1..=12u32 {
            let date = NaiveDate::from_ymd_opt(year, month, 1).unwrap();
            let usd_rate = (71_000 + ((year * 13 + month as i32 * 7) % 2500)) as i128;
            let eur_rate = (77_000 + ((year * 17 + month as i32 * 11) % 3000)) as i128;
            pf.prices.push(RawFxRate {
                date,
                base: "USD".to_string(),
                quote: "CNY".to_string(),
                rate: ExactDecimal::new(usd_rate, 4).unwrap(),
                source: Some("synthetic".to_string()),
            });
            pf.prices.push(RawFxRate {
                date,
                base: "EUR".to_string(),
                quote: "CNY".to_string(),
                rate: ExactDecimal::new(eur_rate, 4).unwrap(),
                source: Some("synthetic".to_string()),
            });
        }
        prices.insert(
            prices_rel_path_for_date(NaiveDate::from_ymd_opt(year, 1, 1).unwrap()),
            pf,
        );
    }

    // 5. Write workspace.toml, accounts.toml, metadata/*.toml
    let ws_cfg = WorkspaceConfig::new("CNY");

    let mut total_disk_bytes = 0u64;

    let ws_str = format_workspace_config(&ws_cfg);
    total_disk_bytes += ws_str.len() as u64;
    atomic_write_file(&root.join(WORKSPACE_TOML), ws_str.as_bytes())?;

    let acc_str = format_accounts_file(&accounts_file);
    total_disk_bytes += acc_str.len() as u64;
    atomic_write_file(&root.join(ACCOUNTS_TOML), acc_str.as_bytes())?;

    let proj_str = format_projects_file(&projects_file);
    total_disk_bytes += proj_str.len() as u64;
    atomic_write_file(&root.join(PROJECTS_TOML), proj_str.as_bytes())?;

    let tag_str = format_tags_file(&tags_file);
    total_disk_bytes += tag_str.len() as u64;
    atomic_write_file(&root.join(TAGS_TOML), tag_str.as_bytes())?;

    // 6. Format & write journals and prices in parallel
    let journal_entries: Vec<(String, JournalFile)> = journals.into_iter().collect();
    let journal_file_count = journal_entries.len();
    let journal_bytes: WorkspaceResult<Vec<u64>> = journal_entries
        .par_iter()
        .map(|(rel, jf)| {
            let content = format_journal_file(jf);
            let len = content.len() as u64;
            fs::write(root.join(rel), content.as_bytes())
                .map_err(|e| WorkspaceError::io(root.join(rel), e))?;
            Ok(len)
        })
        .collect();
    total_disk_bytes += journal_bytes?.into_iter().sum::<u64>();

    let price_entries: Vec<(String, PricesFile)> = prices.into_iter().collect();
    let price_file_count = price_entries.len();
    let price_bytes: WorkspaceResult<Vec<u64>> = price_entries
        .par_iter()
        .map(|(rel, pf)| {
            let content = format_prices_file(pf);
            let len = content.len() as u64;
            fs::write(root.join(rel), content.as_bytes())
                .map_err(|e| WorkspaceError::io(root.join(rel), e))?;
            Ok(len)
        })
        .collect();
    total_disk_bytes += price_bytes?.into_iter().sum::<u64>();

    let _ = journal_rel_path_for_date;

    Ok(SyntheticWorkspaceStats {
        years,
        total_transactions: total_txs,
        total_postings,
        total_balance_assertions,
        journal_file_count,
        price_file_count,
        total_disk_bytes,
    })
}

fn build_synthetic_accounts(open_date: NaiveDate) -> Vec<RawAccount> {
    let defs: &[(&str, AccountType, Option<&[&str]>)] = &[
        ("Assets:Bank:CMB", AccountType::Assets, Some(&["CNY"])),
        ("Assets:Bank:USD", AccountType::Assets, Some(&["USD"])),
        ("Assets:Bank:EUR", AccountType::Assets, Some(&["EUR"])),
        ("Assets:Cash:Wallet", AccountType::Assets, None),
        ("Assets:Savings:Emergency", AccountType::Assets, Some(&["CNY"])),
        ("Liabilities:Card:CMB", AccountType::Liabilities, Some(&["CNY"])),
        ("Liabilities:Card:Chase", AccountType::Liabilities, Some(&["USD"])),
        ("Equity:Opening", AccountType::Equity, None),
        ("Income:Salary", AccountType::Income, Some(&["CNY"])),
        ("Income:Bonus", AccountType::Income, None),
        ("Income:Interest", AccountType::Income, None),
        ("Expenses:Food:Groceries", AccountType::Expenses, None),
        ("Expenses:Food:Dining", AccountType::Expenses, None),
        ("Expenses:Food:Coffee", AccountType::Expenses, None),
        ("Expenses:Housing:Rent", AccountType::Expenses, None),
        ("Expenses:Housing:Utilities", AccountType::Expenses, None),
        ("Expenses:Housing:Supplies", AccountType::Expenses, None),
        ("Expenses:Transport:Transit", AccountType::Expenses, None),
        ("Expenses:Transport:RideHail", AccountType::Expenses, None),
        ("Expenses:Shopping:Electronics", AccountType::Expenses, None),
        ("Expenses:Shopping:Clothing", AccountType::Expenses, None),
        ("Expenses:Health:Medical", AccountType::Expenses, None),
        ("Expenses:Entertainment:Books", AccountType::Expenses, None),
        ("Expenses:Entertainment:Streaming", AccountType::Expenses, None),
        ("Expenses:Travel:Flights", AccountType::Expenses, None),
        ("Expenses:Travel:Hotels", AccountType::Expenses, None),
    ];

    defs.iter()
        .map(|(name, root_type, ccys)| RawAccount {
            name: (*name).to_string(),
            root_type: *root_type,
            open_date,
            close_date: None,
            allowed_currencies: ccys.map(|s| s.iter().map(|c| (*c).to_string()).collect()),
            on_budget: false,
            favourite: false,
        })
        .collect()
}

fn build_synthetic_projects(start_year: i32, end_year: i32) -> ProjectsFile {
    let mut projects = Vec::new();
    for (idx, name) in [
        "Home Renovation",
        "Japan Autumn Trip",
        "Europe Summer Trip",
        "Home Office Upgrade",
        "Annual Health Check",
    ]
    .iter()
    .enumerate()
    {
        projects.push(RawProject {
            name: (*name).to_string(),
            status: if idx % 2 == 0 {
                ProjectStatus::Active
            } else {
                ProjectStatus::Completed
            },
            start_date: NaiveDate::from_ymd_opt(start_year, 1, 1),
            end_date: NaiveDate::from_ymd_opt(end_year, 12, 31),
            description: Some(format!("Synthetic project: {name}")),
        });
    }
    ProjectsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        projects,
    }
}

fn build_synthetic_tags() -> TagsFile {
    let tags = [
        ("shared/family", "#4f46e5", "household"),
        ("reimbursable", "#059669", "work"),
        ("recurring", "#0284c7", "billing"),
        ("travel", "#d97706", "lifestyle"),
        ("tax-deductible", "#7c3aed", "tax"),
        ("daily", "#64748b", "category"),
        ("materials", "#b45309", "home"),
    ]
    .iter()
    .map(|(name, color, group)| RawTagMeta {
        name: (*name).to_string(),
        color: Some((*color).to_string()),
        group: Some((*group).to_string()),
        description: None,
    })
    .collect();
    TagsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        tags,
    }
}

fn days_in_ym(year: i32, month: u32) -> u32 {
    let (ny, nm) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(ny, nm, 1)
        .unwrap()
        .pred_opt()
        .unwrap()
        .format("%d")
        .to_string()
        .parse()
        .unwrap()
}

fn cents_dec(cents: i128) -> ExactDecimal {
    ExactDecimal::new(cents, 2).expect("synthetic cents fit in ExactDecimal")
}

struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self {
            state: seed.wrapping_add(0x9e3779b97f4a7c15),
        }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
}

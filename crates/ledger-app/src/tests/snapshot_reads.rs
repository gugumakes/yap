use super::*;
use crate::dto::{
    ActivityDimensionDto, CatalogReadRequest, DashboardReadRequest, NetWorthGroupByDto,
};
use crate::{NoopEventSink, WorkspaceHost};
use std::sync::Arc;

include!("../../../../tests/fixtures/nsh.rs");

fn open(dir: &tempfile::TempDir) -> WorkspaceHost {
    WorkspaceHost::open_at(
        &dir.path().join("ledger"),
        "CNY",
        dir.path().join("prefs"),
        Arc::new(NoopEventSink),
    )
    .unwrap()
}

fn dashboard() -> DashboardReadRequest {
    DashboardReadRequest {
        as_of_date: Some("2026-05-20".into()),
        month: Some("2026-05".into()),
        range_months: Some(1),
        filter: Some(RegisterFilter {
            date_from: Some(d(2026, 5, 1)),
            date_to: Some(d(2026, 5, 20)),
            ..Default::default()
        }),
        include_account_tree: true,
    }
}

fn catalog() -> CatalogReadRequest {
    CatalogReadRequest {
        as_of_date: Some("2026-05-20".into()),
        include_filter_options: true,
        include_autocomplete_catalog: true,
        ..Default::default()
    }
}

#[test]
fn dashboard_and_catalog_match_legacy_views_and_omit_unrequested_payloads() {
    let dir = tempfile::tempdir().unwrap();
    baseline_roots(&dir);
    let host = open(&dir);
    let version = host.get_workspace_summary().unwrap().snapshot_version;
    let req = dashboard();
    let result = host.read_dashboard(req.clone()).unwrap();
    assert_eq!(result.snapshot_version, version);
    assert_eq!(
        result.overview,
        host.get_overview(
            req.as_of_date.clone(),
            req.month.clone(),
            req.filter.clone(),
            req.range_months
        )
        .unwrap()
    );
    assert_eq!(
        result.account_tree.unwrap(),
        host.get_account_tree(req.as_of_date.clone(), req.filter.clone())
            .unwrap()
    );
    let lean = host
        .read_dashboard(DashboardReadRequest {
            include_account_tree: false,
            ..req
        })
        .unwrap();
    assert_eq!(lean.overview, result.overview);
    assert!(serde_json::to_value(lean)
        .unwrap()
        .get("accountTree")
        .is_none());
    let req = catalog();
    let result = host.read_catalog(req.clone()).unwrap();
    assert_eq!(result.snapshot_version, version);
    assert_eq!(
        result.filter_options.unwrap(),
        host.get_register_filter_options(req.filter.clone(), req.as_of_date.clone())
            .unwrap()
    );
    assert_eq!(
        result.autocomplete_catalog.unwrap(),
        host.get_autocomplete_catalog().unwrap()
    );
    let lean = host
        .read_catalog(CatalogReadRequest {
            include_autocomplete_catalog: false,
            ..req
        })
        .unwrap();
    assert!(lean.filter_options.is_some());
    assert!(serde_json::to_value(lean)
        .unwrap()
        .get("autocompleteCatalog")
        .is_none());
    let only = host
        .read_catalog(CatalogReadRequest {
            include_autocomplete_catalog: true,
            ..Default::default()
        })
        .unwrap();
    assert!(only.filter_options.is_none() && only.autocomplete_catalog.is_some());
}

#[test]
fn report_versions_survive_interleaved_edits_and_cache_hits() {
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let host = open(&dir);
    let date = || Some("2026-05-20".into());
    let versions = || {
        [
            host.read_dashboard(dashboard()).unwrap().snapshot_version,
            host.read_catalog(catalog()).unwrap().snapshot_version,
            host.read_analytics_cashflow(date(), None, Some(1), Some(2))
                .unwrap()
                .snapshot_version,
            host.read_analytics_hierarchy(date(), None, AccountType::Expenses)
                .unwrap()
                .snapshot_version,
            host.read_analytics_net_worth(date(), None, Some(1), NetWorthGroupByDto::Currency)
                .unwrap()
                .snapshot_version,
            host.read_analytics_activity(
                date(),
                None,
                Some(2026),
                ActivityDimensionDto::Payee,
                None,
                None,
            )
            .unwrap()
            .snapshot_version,
            host.read_analytics_fx_history("USD".into(), date(), Some(1))
                .unwrap()
                .snapshot_version,
            host.read_budget_overview(date()).unwrap().snapshot_version,
        ]
    };
    let old = host.read_dashboard(dashboard()).unwrap();
    let cash = host
        .read_analytics_cashflow(date(), None, Some(1), Some(2))
        .unwrap();
    assert_eq!(
        cash.data,
        host.get_cashflow_analytics(date(), None, Some(1), Some(2))
            .unwrap()
    );
    assert_eq!(versions(), [old.snapshot_version; 8]);
    let path = root.join("journals/2026-05.toml");
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("payee = \"A\"", "payee = \"Changed\"")
        .replace("amount = \"-30\"", "amount = \"-31\"")
        .replace("Food\", amount = \"10\"", "Food\", amount = \"11\"");
    std::fs::write(path, edited).unwrap();
    let new = host.reload_workspace().unwrap();
    assert!(new.health.is_valid && new.snapshot_version > old.snapshot_version);
    assert_eq!(versions(), [new.snapshot_version; 8]);
    let current = host.read_dashboard(dashboard()).unwrap();
    assert_ne!(
        old.overview.monthly_expenses,
        current.overview.monthly_expenses
    );
    assert_ne!(old.account_tree, current.account_tree);
    let updated = host
        .read_analytics_cashflow(date(), None, Some(1), Some(2))
        .unwrap();
    assert_ne!(cash.data.total_expenses, updated.data.total_expenses);
    assert_eq!(cash.snapshot_version, old.snapshot_version);
    let fresh = host.read_catalog(catalog()).unwrap();
    assert!(fresh
        .filter_options
        .unwrap()
        .payees
        .contains(&"Changed".to_string()));
    assert!(fresh
        .autocomplete_catalog
        .unwrap()
        .payees
        .iter()
        .any(|p| p.name == "Changed"));
}

#[test]
fn diagnostics_remain_available_without_a_snapshot_and_lkg_is_readable() {
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let journal = root.join("journals/2026-05.toml");
    let valid = std::fs::read(&journal).unwrap();
    std::fs::write(&journal, "[[broken").unwrap();
    let host = open(&dir);
    let bad = host.get_workspace_summary().unwrap();
    assert!(!bad.health.is_valid && !bad.health.using_lkg);
    assert!(bad.health.errors().next().is_some());
    assert!(host.read_dashboard(dashboard()).is_err());
    assert!(host.read_catalog(catalog()).is_err());
    assert!(host.read_budget_overview(None).is_err());
    std::fs::write(&journal, valid).unwrap();
    assert!(host.reload_workspace().unwrap().health.is_valid);
    let good = host.read_dashboard(dashboard()).unwrap();
    std::fs::write(&journal, "[[broken").unwrap();
    let lkg = host.reload_workspace().unwrap();
    assert!(lkg.health.using_lkg && !lkg.health.is_valid);
    let result = host.read_dashboard(dashboard()).unwrap();
    assert_eq!(result.snapshot_version, lkg.snapshot_version);
    assert_eq!(result.overview, good.overview);
    assert_eq!(
        host.read_catalog(catalog()).unwrap().snapshot_version,
        lkg.snapshot_version
    );
}

#[test]
fn concurrent_deposits_cannot_mix_dashboard_and_catalog_components() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(&dir);
    let base = host.get_workspace_summary().unwrap().snapshot_version;
    let deposit = |n: u64| {
        host.upsert_transaction(
            base + n,
            RawTransaction {
                id: EntityId::UNASSIGNED,
                date: d(2026, 5, 19),
                seq: None,
                status: TransactionStatus::Cleared,
                kind: TransactionKind::Standard,
                project: None,
                tags: vec![],
                memo: format!("Deposit {n}"),
                postings: vec![
                    posting("Assets:Cash", "1", "CNY", None, &[]),
                    posting(
                        "Income:Salary",
                        "-1",
                        "CNY",
                        Some(&format!("Payer {n}")),
                        &[],
                    ),
                ],
            },
        )
        .unwrap();
    };
    let check = || {
        let result = host.read_dashboard(dashboard()).unwrap();
        let n = result.snapshot_version - base;
        let amount = dec(&n.to_string());
        assert_eq!(
            result
                .overview
                .monthly_income
                .amount
                .unwrap()
                .to_exact()
                .unwrap(),
            amount
        );
        let tree = result.account_tree.unwrap();
        let assets = tree.iter().find(|node| node.name == "Assets").unwrap();
        assert_eq!(assets.rollup_balances[0].amount.to_exact().unwrap(), amount);
        // A different snapshot is legal here. Both catalog components must agree with it.
        let items = host.read_catalog(catalog()).unwrap();
        let count = (items.snapshot_version - base) as usize;
        assert_eq!(items.filter_options.unwrap().payees.len(), count);
        assert_eq!(items.autocomplete_catalog.unwrap().payees.len(), count);
    };
    deposit(0);
    std::thread::scope(|scope| {
        let writer = scope.spawn(|| {
            for n in 1..8 {
                deposit(n);
            }
        });
        for _ in 0..24 {
            check();
            std::thread::yield_now();
        }
        writer.join().unwrap();
    });
    check();
}

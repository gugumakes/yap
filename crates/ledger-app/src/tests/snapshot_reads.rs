use super::*;
use crate::dto::{
    ActivityDimensionDto, CatalogReadRequest, DashboardReadRequest, NetWorthGroupByDto,
};
use serde_json::json;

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
    let (_dir, host) = baseline_host();
    let version = host.test_version();
    let mut req = dashboard();
    let full = host.read_dashboard(req.clone()).unwrap();
    assert_eq!(full.snapshot_version, version);
    req.include_account_tree = false;
    let lean = host.read_dashboard(req.clone()).unwrap();
    assert_eq!(lean.overview, full.overview);
    assert!(json!(lean).get("accountTree").is_none());

    let date = req.as_of_date;
    let filter = req.filter;
    let overview = host
        .get_overview(date.clone(), req.month, filter.clone(), req.range_months)
        .unwrap();
    assert_eq!(full.overview, overview);
    assert_eq!(
        full.account_tree.unwrap(),
        host.get_account_tree(date, filter).unwrap()
    );

    let mut req = catalog();
    let full = host.read_catalog(req.clone()).unwrap();
    assert_eq!(full.snapshot_version, version);
    let options = host
        .get_register_filter_options(req.filter.clone(), req.as_of_date.clone())
        .unwrap();
    let items = host.get_autocomplete_catalog().unwrap();
    assert_eq!(full.filter_options.as_ref(), Some(&options));
    assert_eq!(full.autocomplete_catalog.as_ref(), Some(&items));

    req.include_autocomplete_catalog = false;
    let lean = host.read_catalog(req).unwrap();
    assert_eq!(lean.filter_options, full.filter_options);
    assert!(json!(lean).get("autocompleteCatalog").is_none());
    let autocomplete = CatalogReadRequest {
        include_autocomplete_catalog: true,
        ..Default::default()
    };
    let only = host.read_catalog(autocomplete).unwrap();
    assert!(json!(only).get("filterOptions").is_none());
    assert_eq!(only.autocomplete_catalog, full.autocomplete_catalog);
}

#[test]
fn report_versions_survive_interleaved_edits_and_cache_hits() {
    let (_dir, host) = baseline_host();
    let root = host.current_root().unwrap();
    let date = || Some("2026-05-20".into());
    let cashflow = || host.read_analytics_cashflow(date(), None, Some(1), Some(2));
    let check_versions = |version| {
        macro_rules! at_version {
            ($($read:expr;)*) => {$(
                assert_eq!($read.unwrap().snapshot_version, version, "{}", stringify!($read));
            )*};
        }
        at_version! {
            host.read_dashboard(dashboard());
            host.read_catalog(catalog());
            cashflow();
            host.read_analytics_hierarchy(date(), None, AccountType::Expenses);
            host.read_analytics_net_worth(date(), None, Some(1), NetWorthGroupByDto::Currency);
            host.read_analytics_activity(date(), None, Some(2026), ActivityDimensionDto::Payee, None, None);
            host.read_analytics_fx_history("USD".into(), date(), Some(1));
            host.read_budget_overview(date());
        }
    };
    let old = host.read_dashboard(dashboard()).unwrap();
    let cash = cashflow().unwrap();
    assert_eq!(
        cash.data,
        host.get_cashflow_analytics(date(), None, Some(1), Some(2))
            .unwrap()
    );
    check_versions(old.snapshot_version);
    let path = root.join("journals/2026-05.toml");
    let edited = std::fs::read_to_string(&path)
        .unwrap()
        .replace("payee = \"A\"", "payee = \"Changed\"")
        .replace("amount = \"-30\"", "amount = \"-31\"")
        .replace("Food\", amount = \"10\"", "Food\", amount = \"11\"");
    std::fs::write(path, edited).unwrap();
    let new = host.reload_workspace().unwrap();
    assert!(new.health.is_valid && new.snapshot_version > old.snapshot_version);
    check_versions(new.snapshot_version);
    let current = host.read_dashboard(dashboard()).unwrap();
    assert_ne!(
        old.overview.monthly_expenses,
        current.overview.monthly_expenses
    );
    assert_ne!(old.account_tree, current.account_tree);
    let updated = cashflow().unwrap();
    assert_ne!(cash.data.total_expenses, updated.data.total_expenses);
    assert_eq!(cash.snapshot_version, old.snapshot_version);
    let fresh = host.read_catalog(catalog()).unwrap();
    let names = fresh.filter_options.unwrap().payees;
    let items = fresh.autocomplete_catalog.unwrap().payees;
    assert!(names.iter().any(|name| name == "Changed"));
    assert!(items.iter().any(|p| p.name == "Changed"));
}

#[test]
fn diagnostics_remain_available_without_a_snapshot_and_lkg_is_readable() {
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let journal = root.join("journals/2026-05.toml");
    let valid = std::fs::read(&journal).unwrap();
    std::fs::write(&journal, "[[broken").unwrap();
    let host = open_host(&dir);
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
    let (_dir, host) = empty_host();
    let base = host.test_version();
    let deposit = |n: u64| {
        let payer = format!("Payer {n}");
        let tx = transaction(
            d(2026, 5, 19),
            &format!("Deposit {n}"),
            vec![
                posting("Assets:Cash", "1", "CNY", None, &[]),
                posting("Income:Salary", "-1", "CNY", Some(&payer), &[]),
            ],
        );
        host.upsert_transaction(base + n, tx).unwrap();
    };
    let check = || {
        let result = host.read_dashboard(dashboard()).unwrap();
        let n = result.snapshot_version - base;
        let amount = dec(&n.to_string());
        let income = result.overview.monthly_income.amount.unwrap();
        assert_eq!(income.to_exact().unwrap(), amount);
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
    concurrent_reads(24, || (1..8).for_each(deposit), check);
}

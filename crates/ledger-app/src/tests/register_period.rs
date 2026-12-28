use super::*;
use serde_json::{json, Value};
use std::collections::HashSet;

use SortDirectionDto::{Asc, Desc};

fn page(
    manager: &WorkspaceManager,
    filter: RegisterFilter,
    sort_direction: SortDirectionDto,
    offset: u32,
    limit: u32,
) -> Value {
    let request = RegisterPageRequestDto {
        filter,
        offset,
        limit,
        sort_direction,
    };
    serde_json::to_value(commands::register_page(manager, &request).unwrap()).unwrap()
}

fn filter(account: &str) -> RegisterFilter {
    RegisterFilter {
        account_prefix: Some(account.into()),
        ..Default::default()
    }
}

#[test]
fn split_matches_original_postings_and_preserves_detail() {
    let (_dir, manager) = baseline_manager();
    for (payee, index, amount) in [("A", 0, "10"), ("B", 1, "20")] {
        let mut expenses = filter("Expenses");
        expenses.payee = Some(payee.into());
        let result = page(&manager, expenses, Asc, 0, 10);
        let row = &result["rows"][0];
        assert_eq!(row["transaction"]["postings"].as_array().unwrap().len(), 3);
        assert_eq!(row["matchedPostingIndices"], json!([index]));
        let expected = json!([{"currency":"CNY","amount":amount}]);
        assert_eq!(row["matchedNet"], expected);
        assert_eq!(row["runningBalance"], expected);
        assert_eq!(result["finalBalance"], expected);
        let cny = &result["accountStats"]["currencies"][0];
        assert_eq!(cny["net"], amount);
        assert_eq!(cny["months"][0], json!({"month":"2026-05","net":amount}));
        assert_eq!(
            cny["topPayees"][0],
            json!({"payee":payee,"amount":amount,"count":1})
        );
    }
}

#[test]
fn closing_balance_follows_sequence_before_id_and_assertions_do_not_add_opening_twice() {
    let (_dir, manager) = baseline_manager();
    let mut cash = filter("Assets:Cash");
    cash.date_from = Some(d(2026, 5, 14));
    cash.date_to = Some(d(2026, 5, 15));
    let asc = page(&manager, cash.clone(), Asc, 0, 1);
    let desc = page(&manager, cash.clone(), Desc, 0, 1);
    assert_eq!(asc["rows"][0]["transaction"]["id"], 2);
    assert_eq!(asc["rows"][0]["runningBalance"][0]["amount"], "10");
    assert_eq!(desc["rows"][0]["balanceAssertion"]["actual"], "30");
    assert_eq!(asc["accountStats"], desc["accountStats"]);
    assert_eq!(asc["totalCount"], 3);
    assert_eq!(asc["accountStats"]["txCount"], 2);
    assert_eq!(
        asc["accountStats"]["currencies"][0]["eod"],
        json!([
            {"date":"2026-05-14","balance":"30"},
            {"date":"2026-05-15","balance":"30","assertionPassed":true,"assertionOnly":true}
        ])
    );
    cash.date_from = cash.date_to;
    let assertion = page(&manager, cash, Asc, 0, 1);
    assert_eq!(assertion["finalBalance"], json!([]));
    assert_eq!(
        assertion["accountStats"]["currencies"][0]["eod"][0]["balance"],
        "30"
    );
}

#[test]
fn same_day_assertion_marks_the_period_delta_without_replacing_it_with_lifetime_cash() {
    let (_dir, manager) = baseline_manager();
    let date = d(2026, 5, 16);
    manager
        .upsert_balance_assertion(RawBalanceAssertion {
            id: EntityId::UNASSIGNED,
            date,
            account: "Assets:Cash".into(),
            amount: dec("0"),
            currency: "CNY".into(),
        })
        .unwrap();
    let mut cash = filter("Assets:Cash");
    cash.date_from = Some(date);
    cash.date_to = Some(date);
    let result = page(&manager, cash, Desc, 0, 1);
    assert_eq!(result["rows"][0]["balanceAssertion"]["actual"], "0");
    assert_eq!(
        result["accountStats"]["currencies"][0]["eod"],
        json!([
            {"date":"2026-05-16","balance":"-30","assertionPassed":true}
        ])
    );
}

fn salary(month: u32, raw: &str, cash: &str, payee: Option<&str>) -> RawTransaction {
    transaction(
        d(2026, month, 1),
        "Period",
        vec![
            posting("Income:Salary", raw, "CNY", payee, &[]),
            posting("Assets:Bank:CNY", cash, "CNY", None, &[]),
        ],
    )
}

fn append(manager: &WorkspaceManager, entries: Vec<RawTransaction>) {
    manager
        .create_transactions_batch(manager.version(), None, entries, None)
        .unwrap();
}

#[test]
fn income_is_not_a_refund_and_negative_months_are_not_clipped() {
    let (_dir, state) = sample_disk_state();
    let manager = &state.manager;
    append(
        manager,
        vec![
            salary(1, "-100", "100", Some("Employer")),
            salary(2, "10", "-10", Some("Employer")),
        ],
    );
    let mut income = filter("Income");
    income.date_to = Some(d(2026, 1, 31));
    let first = page(manager, income.clone(), Asc, 0, 1);
    let cny = &first["accountStats"]["currencies"][0];
    assert_eq!(cny["inflow"], "-100");
    assert_eq!(cny["refund"], "0");
    assert_eq!(cny["monthlyAverage"], "-100");
    income.date_to = None;
    let both = page(manager, income, Desc, 0, 1);
    let cny = &both["accountStats"]["currencies"][0];
    assert_eq!(cny["outflow"], "10");
    assert_eq!(cny["refund"], "10");
    assert_eq!(cny["monthlyAverage"], "-45");
    assert_eq!(
        cny["months"],
        json!([{"month":"2026-01","net":"-100"},{"month":"2026-02","net":"10"}])
    );
}

#[test]
fn recurring_average_rounds_only_the_derived_value() {
    let (_dir, state) = sample_disk_state();
    let manager = &state.manager;
    append(
        manager,
        vec![
            salary(1, "-1", "1", None),
            salary(2, "-2", "2", None),
            salary(3, "-2", "2", None),
        ],
    );
    let result = page(manager, filter("Income"), Desc, 0, 0);
    let cny = &result["accountStats"]["currencies"][0];
    assert_eq!(cny["net"], "-5");
    assert_eq!(cny["monthlyAverage"], "-1.666666666666666667");
}

#[test]
fn full_period_matches_are_independent_of_pagination_and_currency() {
    let (_dir, state) = sample_disk_state();
    let manager = &state.manager;
    let transactions = (0..1002)
        .map(|i| {
            let currency = if i % 2 == 0 { "CNY" } else { "USD" };
            let mut food = posting(
                "Expenses:Food:Groceries",
                "0.01",
                currency,
                Some("Cafe"),
                &["lunch"],
            );
            food.links.push("group".into());
            let mut other = food.clone();
            other.links.clear();
            let bank = format!("Assets:Bank:{currency}");
            let offset = posting(&bank, "-0.02", currency, None, &[]);
            transaction(d(2026, 1 + i % 3, 1), "Period", vec![other, food, offset])
        })
        .collect();
    append(manager, transactions);
    let mut filter = RegisterFilter {
        tag: Some("lunch".into()),
        tag_scope: TagFilterScope::Posting,
        link: Some("^group".into()),
        ..filter("Expenses:Food")
    };
    let first = page(manager, filter.clone(), Desc, 0, 200);
    assert_eq!(first["totalCount"], 1002);
    let stats = &first["accountStats"];
    assert_eq!(stats["txCount"], 1002);
    assert_eq!(stats["postingCount"], 1002);
    for (i, currency) in ["CNY", "USD"].iter().enumerate() {
        let values = &stats["currencies"][i];
        assert_eq!(values["currency"], *currency);
        assert_eq!(values["postingCount"], 501);
        assert_eq!(values["net"], "5.01");
        assert_eq!(values["monthlyAverage"], "1.67");
    }
    let mut ids = HashSet::new();
    for offset in (0..1002).step_by(200) {
        let result = page(manager, filter.clone(), Desc, offset, 200);
        assert_eq!(result["accountStats"], *stats);
        let rows = result["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 200.min(1002 - offset as usize));
        for row in rows {
            assert_eq!(row["matchedPostingIndices"], json!([1]));
            assert!(ids.insert(row["transaction"]["id"].as_u64().unwrap()));
        }
    }
    assert_eq!(ids.len(), 1002);
    filter.payee = Some("Missing".into());
    let empty = page(manager, filter, Asc, 0, 100);
    assert_eq!(empty["rows"], json!([]));
    assert_eq!(
        empty["accountStats"],
        json!({"txCount":0,"postingCount":0,"currencies":[]})
    );
}

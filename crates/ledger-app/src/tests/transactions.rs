use super::*;
use serde_json::{json, Value};

#[test]
fn equal_periods_share_exact_half_even_savings() {
    let (_dir, host) = empty_host();
    let version = host.test_version();
    let tx = json!({"date":"2026-05-01","memo":"Rate","postings":[
        {"account":"Income:Salary","amount":"-16","currency":"CNY"},
        {"account":"Expenses:Food","amount":"15","currency":"CNY"},
        {"account":"Assets:Cash","amount":"1","currency":"CNY"}
    ]});
    host.dispatch(
        "upsert_transaction",
        json!({"expectedVersion":version,"input":tx}),
    )
    .unwrap();
    let mut period = json!({"asOfDate":"2026-05-31","rangeMonths":1});
    let cf = host
        .dispatch("get_cashflow_analytics", period.clone())
        .unwrap();
    period["month"] = json!("2026-05");
    let ov = host.dispatch("get_overview", period).unwrap();
    assert_eq!(cf["savingsRatePct"], 6.2);
    for result in [ov, cf] {
        assert_eq!(result["savingsRatePctExact"], "6.2");
        assert_eq!(
            result["monthlySeries"].as_array().unwrap().last().unwrap()["savingsRatePctExact"],
            "6.2"
        );
    }
}

#[test]
fn exchange_preflight_rejects_reserved_and_is_idempotent() {
    let (_dir, host) = empty_host();
    let preview = |legs: Value| {
        host.dispatch(
            "auto_balance_postings",
            json!({"request":{"exchangePreflight":legs}}),
        )
    };
    let mut legs = json!([
        {"account":"Assets:Cash","currency":"CNY","amount":"-70"},
        {"account":"Assets:USD","currency":"USD","amount":"10"}
    ]);
    let valid = preview(legs.clone()).unwrap();
    assert_eq!(valid["kind"], "exchange-preview");
    assert_eq!(valid["postings"].as_array().unwrap().len(), 4);
    assert_eq!(valid["postings"][3]["amount"], "-10");
    assert_eq!(preview(valid["postings"].clone()).unwrap(), valid);
    legs[1]["account"] = json!("Equity:Trading:USD");
    assert!(preview(legs).unwrap_err().contains("reserved"));
    let mut forged = valid["postings"].clone();
    forged[2]["amount"] = json!("1");
    assert!(preview(forged).is_err());
}

fn refund() -> Value {
    json!({"refund":{"sourceId":7,"sourcePostingIndex":0,"refundPostingIndex":0},
    "transactions":[{"date":"2026-05-17","memo":"Partial refund","postings":[
        {"account":"Expenses:Food","amount":"-3","currency":"CNY"},
        {"account":"Assets:Cash","amount":"3","currency":"CNY"}
    ]}]})
}

fn legacy_refund(manager: &WorkspaceManager, link: &str) -> Value {
    let mut source = manager
        .with_ledger(|l| {
            l.transaction_to_raw(l.transaction_by_id(EntityId::new(7).unwrap()).unwrap())
        })
        .unwrap();
    source.postings[0].links.push("rf-7".into());
    let mut input = refund();
    input.as_object_mut().unwrap().remove("refund");
    input["transactions"][0]["postings"][0]["links"] = json!([link]);
    input["sourceTxUpdate"] = json!(source);
    input
}

fn save_refund(
    manager: &WorkspaceManager,
    version: u64,
    input: Value,
) -> Result<crate::dto::BatchMutationResultDto, String> {
    commands::save_transactions_batch(manager, version, serde_json::from_value(input).unwrap())
}

#[test]
fn refund_links_are_derived_from_the_snapshot_and_undo_is_atomic() {
    let (_dir, manager) = baseline_manager();
    let original = std::fs::read(manager.root().join("journals/2026-05.toml")).unwrap();
    let save = |input| save_refund(&manager, manager.version(), input).unwrap();
    let first = save(refund());
    assert_eq!(first.updated_source_id, Some(7));
    let again = save(refund());
    assert_eq!(again.updated_source_id, None);
    let mut another = refund();
    another["refund"]["sourcePostingIndex"] = json!(1);
    save(another);
    let count = |link: &str| {
        manager
            .with_ledger(|l| {
                l.query_transactions(&RegisterFilter {
                    link: Some(link.into()),
                    ..Default::default()
                })
                .len()
            })
            .unwrap()
    };
    assert_eq!(count("rf-7"), 3);
    assert_eq!(count("rf-7-2"), 2);
    for _ in 0..3 {
        manager.undo().unwrap();
    }
    assert_eq!(
        std::fs::read(manager.root().join("journals/2026-05.toml")).unwrap(),
        original
    );
    assert!(!manager.can_undo());
}

#[test]
fn rejected_refunds_leave_disk_snapshot_and_history_untouched() {
    let (_dir, manager) = baseline_manager();
    let path = manager.root().join("journals/2026-05.toml");
    let before = std::fs::read(&path).unwrap();
    let version = manager.version();
    let reject = |expected: u64, input| {
        let error = save_refund(&manager, expected, input).unwrap_err();
        if expected != version {
            assert!(error.contains("STALE_SNAPSHOT"), "{error}");
        }
        assert_eq!(manager.version(), version);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(!manager.can_undo());
    };
    reject(version + 1, refund());
    let mut bad_index = refund();
    bad_index["refund"]["sourcePostingIndex"] = json!(99);
    reject(version, bad_index);
    let mut wrong_link = refund();
    wrong_link["transactions"][0]["postings"][0]["links"] = json!(["rf-8"]);
    reject(version, wrong_link);
    let mut unbalanced = refund();
    unbalanced["transactions"][0]["postings"][1]["amount"] = json!("4");
    reject(version, unbalanced);
    let mut wrong_sign = refund();
    let postings = &mut wrong_sign["transactions"][0]["postings"];
    postings[0]["amount"] = json!("3");
    postings[1]["amount"] = json!("-3");
    reject(version, wrong_sign);
    reject(version, legacy_refund(&manager, "rf-8"));
}

#[test]
fn savings_decimal_ties_signs_and_large_values() {
    for (net, income, expected) in [
        ("1", "16", Some("6.2")),
        ("9.05", "100", Some("9.0")),
        ("-9.15", "100.0", Some("-9.2")),
        ("-0.00005", "1", Some("0.0")),
        ("0.000051", "0.01", Some("0.5")),
        ("9007199254740993.001", "9007199254740993.00", Some("100.0")),
        (
            "10000000000000000000000000000000000000",
            "160000000000000000000000000000000000000",
            Some("6.2"),
        ),
        ("1", "0.000000000000000001", Some("100000000000000000000.0")),
        ("1", "0", None),
        ("1", "-2", None),
    ] {
        assert_eq!(
            crate::mapper::savings_percentage(dec(net), dec(income)).as_deref(),
            expected,
            "{net}/{income}"
        );
    }
}

#[test]
fn legacy_refund_accepts_the_canonical_link_but_cannot_edit_source_content() {
    let (_dir, manager) = baseline_manager();
    let input = legacy_refund(&manager, "rf-7");
    let version = manager.version();
    let save = |value| save_refund(&manager, version, value);
    let mut forged = input.clone();
    forged["sourceTxUpdate"]["memo"] = json!("Unrelated change");
    assert!(save(forged).unwrap_err().contains("SOURCE_CHANGED"));
    assert_eq!(manager.version(), version);
    assert_eq!(save(input).unwrap().updated_source_id, Some(7));
}

use super::*;
use crate::{dispatch_sync, NoopEventSink, WorkspaceHost};
use serde_json::{json, Value};
use std::sync::Arc;

include!("../../../../tests/fixtures/nsh.rs");

fn invoke(host: &WorkspaceHost, cmd: &str, args: Value) -> Result<Value, String> {
    dispatch_sync(host, cmd, &args.to_string()).map(|raw| serde_json::from_str(&raw).unwrap())
}

#[test]
fn equal_periods_share_exact_half_even_savings() {
    let dir = tempfile::tempdir().unwrap();
    let host = WorkspaceHost::open_at(
        &dir.path().join("ledger"),
        "CNY",
        dir.path().join("prefs"),
        Arc::new(NoopEventSink),
    )
    .unwrap();
    let version = host.get_workspace_summary().unwrap().snapshot_version;
    invoke(
        &host,
        "upsert_transaction",
        json!({"expectedVersion":version,"input":{
            "date":"2026-05-01","memo":"Rate","postings":[
                {"account":"Income:Salary","amount":"-16","currency":"CNY"},
                {"account":"Expenses:Food","amount":"15","currency":"CNY"},
                {"account":"Assets:Cash","amount":"1","currency":"CNY"}
            ]
        }}),
    )
    .unwrap();
    let ov = invoke(
        &host,
        "get_overview",
        json!({"asOfDate":"2026-05-31","month":"2026-05","rangeMonths":1}),
    )
    .unwrap();
    let cf = invoke(
        &host,
        "get_cashflow_analytics",
        json!({"asOfDate":"2026-05-31","rangeMonths":1}),
    )
    .unwrap();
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
    let dir = tempfile::tempdir().unwrap();
    let host = WorkspaceHost::open_at(
        &dir.path().join("ledger"),
        "CNY",
        dir.path().join("prefs"),
        Arc::new(NoopEventSink),
    )
    .unwrap();
    let preview = |legs: Value| {
        invoke(
            &host,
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

#[test]
fn refund_links_are_derived_from_the_snapshot_and_undo_is_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let manager = WorkspaceManager::open(&root).unwrap();
    let original = std::fs::read(root.join("journals/2026-05.toml")).unwrap();
    let save = |input| {
        commands::save_transactions_batch(
            &manager,
            manager.version(),
            serde_json::from_value(input).unwrap(),
        )
        .unwrap()
    };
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
        std::fs::read(root.join("journals/2026-05.toml")).unwrap(),
        original
    );
    assert!(!manager.can_undo());
}

#[test]
fn rejected_refunds_leave_disk_snapshot_and_history_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let manager = WorkspaceManager::open(&root).unwrap();
    let path = root.join("journals/2026-05.toml");
    let before = std::fs::read(&path).unwrap();
    let version = manager.version();
    for case in [
        "stale",
        "index",
        "wrong link",
        "wrong sign",
        "unbalanced",
        "legacy mismatch",
    ] {
        let mut input = refund();
        match case {
            "index" => input["refund"]["sourcePostingIndex"] = json!(99),
            "wrong link" => input["transactions"][0]["postings"][0]["links"] = json!(["rf-8"]),
            "wrong sign" => {
                input["transactions"][0]["postings"][0]["amount"] = json!("3");
                input["transactions"][0]["postings"][1]["amount"] = json!("-3");
            }
            "unbalanced" => input["transactions"][0]["postings"][1]["amount"] = json!("4"),
            "legacy mismatch" => {
                input.as_object_mut().unwrap().remove("refund");
                let mut tx = manager
                    .with_ledger(|l| {
                        l.transaction_to_raw(
                            l.transaction_by_id(EntityId::new(7).unwrap()).unwrap(),
                        )
                    })
                    .unwrap();
                tx.postings[0].links.push("rf-7".into());
                input["sourceTxUpdate"] = json!(tx);
                input["transactions"][0]["postings"][0]["links"] = json!(["rf-8"]);
            }
            _ => {}
        }
        let result = commands::save_transactions_batch(
            &manager,
            if case == "stale" {
                version + 1
            } else {
                version
            },
            serde_json::from_value(input).unwrap(),
        );
        assert!(result.is_err(), "{case}");
        if case == "stale" {
            assert!(result.unwrap_err().contains("STALE_SNAPSHOT"));
        }
        assert_eq!(manager.version(), version);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(!manager.can_undo());
    }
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
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let manager = WorkspaceManager::open(&root).unwrap();
    let mut source = manager
        .with_ledger(|l| {
            l.transaction_to_raw(l.transaction_by_id(EntityId::new(7).unwrap()).unwrap())
        })
        .unwrap();
    source.postings[0].links.push("rf-7".into());
    let mut input = refund();
    input.as_object_mut().unwrap().remove("refund");
    input["transactions"][0]["postings"][0]["links"] = json!(["rf-7"]);
    input["sourceTxUpdate"] = json!(source);
    let version = manager.version();
    let save = |value| {
        commands::save_transactions_batch(&manager, version, serde_json::from_value(value).unwrap())
    };
    let mut forged = input.clone();
    forged["sourceTxUpdate"]["memo"] = json!("Unrelated change");
    assert!(save(forged).unwrap_err().contains("SOURCE_CHANGED"));
    assert_eq!(manager.version(), version);
    assert_eq!(save(input).unwrap().updated_source_id, Some(7));
}

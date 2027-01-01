use chrono::NaiveDate;
use ledger_core::{budget::*, *};
use proptest::prelude::*;
use serde_json::{json, Value};

fn date(s: &str) -> NaiveDate {
    s.parse().unwrap()
}
fn id(n: u64) -> EntityId {
    EntityId::new(n).unwrap()
}
fn m(s: &str) -> ExactDecimal {
    ExactDecimal::parse(s).unwrap()
}
fn tx(n: u64, day: &str, legs: &[(&str, &str, &str)], exchange: bool) -> RawTransaction {
    let mut tx:RawTransaction=serde_json::from_value(json!({"id":n,"date":day,"postings":legs.iter().map(|(a,v,c)|json!({"account":a,"amount":v,"currency":c})).collect::<Vec<_>>()})).unwrap();
    if exchange {
        tx.kind = TransactionKind::Exchange;
        tx.postings
            .extend(generate_exchange_trading_postings(&tx.postings).unwrap());
    }
    tx
}
const CASH: &str = "Assets:现金";
const FOOD: &str = "Expenses:Food";
const EQ: &str = "Equity:Opening";
fn setup(c: &Value) -> LedgerData {
    let field = |key: &str| c[key].as_str().unwrap();
    let (pc, ec) = (field("paidCurrency"), field("expenseCurrency"));
    let mut data = LedgerData::default();
    for name in [CASH, FOOD, EQ, "Expenses:Transport"] {
        data.accounts.push(RawAccount {
            name: name.into(),
            root_type: AccountType::from_account_name(name).unwrap(),
            open_date: date("2025-01-01"),
            close_date: None,
            allowed_currencies: None,
            on_budget: name == CASH,
            favourite: false,
        });
    }
    data.transactions.push(tx(
        1,
        "2026-01-01",
        &[
            (CASH, "100", "AUD"),
            (EQ, "-100", "AUD"),
            (CASH, "200", "CNY"),
            (EQ, "-200", "CNY"),
        ],
        false,
    ));
    let direct = field("direct");
    if direct != "0" {
        data.transactions.push(tx(
            2,
            "2026-01-02",
            &[(CASH, &format!("-{direct}"), "CNY"), (FOOD, direct, "CNY")],
            false,
        ))
    }
    data.transactions.push(tx(
        3,
        "2026-01-03",
        &[
            (CASH, &format!("-{}", field("paid")), pc),
            (FOOD, field("expense"), ec),
        ],
        pc != ec,
    ));
    for (n, name, currency, amount) in [
        (7, "Food", "CNY", field("assigned")),
        (
            8,
            "Travel",
            "AUD",
            if c["id"] == "F05" { "100" } else { "0" },
        ),
    ] {
        data.budget_envelopes.push(RawBudgetEnvelope {
            id: id(n),
            name: name.into(),
            project: None,
            currency: currency.into(),
            categories: if n == 7 { vec![FOOD.into()] } else { vec![] },
            match_all_outflows: false,
            cadence: BudgetCadence::Months {
                count: 1,
                anchor: date("2026-01-01"),
            },
            target: m("100"),
            archived: false,
            auto_allocate_rules: vec![],
            archived_at: None,
        });
        if amount != "0" {
            data.budget_allocations.push(RawBudgetAllocation {
                id: id(n + 10),
                date: date("2026-01-01"),
                from_envelope: None,
                to_envelope: Some(id(n)),
                currency: currency.into(),
                amount: m(amount),
                memo: None,
            })
        }
    }
    data
}
fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../tests/fixtures/budget-settlement.json"
    ))
    .unwrap()
}
fn change(item: &ResolutionItem, day: &str) -> ResolutionChange {
    ResolutionChange {
        transaction_id: item.transaction_id,
        effective_date: date(day),
        source_hash: item.source_hash.clone(),
        parts: item.parts.clone(),
    }
}
fn apply(ledger: &mut Ledger, c: ResolutionChange) -> Result<BudgetSnapshot, String> {
    let input = ResolutionRequest {
        expected_version: 1,
        as_of_date: c.effective_date,
        changes: vec![c],
    };
    let (records, snapshot) = prepare_resolutions(ledger, &input, date("2026-12-13"))?;
    ledger.replace_resolutions_unchecked(records);
    Ok(snapshot)
}
#[test]
fn shared_conservation_and_historical_views() {
    let f = fixture();
    assert_eq!(f["currencies"], json!(["AUD", "CNY"]));
    let cases = f["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 14);
    for (i, c) in cases.iter().enumerate() {
        assert_eq!(c["id"], format!("F{:02}", i + 1));
        if c.get("paid").is_none() {
            continue;
        }
        let mut l = Ledger::build(setup(c)).unwrap();
        let day = if c["id"] == "F07" {
            "2026-02-01"
        } else {
            "2026-01-03"
        };
        let before = evaluate_budgets(&l, date(day)).unwrap();
        let e = &before.envelopes[0];
        assert_eq!(e.reserved, m(c["before"].as_str().unwrap()));
        assert_eq!(
            e.unknown,
            c["expenseCurrency"] == "AUD" && c["paidCurrency"] == "AUD"
        );
        if c["id"] == "F01" {
            for d in ["2026-01-01", "2026-01-02", "2026-01-03"] {
                let snap = evaluate_budgets(&l, date(d)).unwrap();
                assert_eq!(
                    snap.pools["CNY"].ready_to_assign,
                    m(if d == day { "140" } else { "100" })
                );
                assert_eq!(
                    snap.pools["AUD"].ready_to_assign,
                    m(if d == day { "90" } else { "100" })
                );
            }
            assert_eq!(before.items[0].source_hash, f["sourceHash"]);
            assert_eq!(e.available, m("50"));
            assert_eq!(before.items[0].statuses, ["settled"]);
            assert!(before.items[0].history.is_empty());
            assert_eq!(e.true_balances[1].available, m("0"));
        }
        let mut c1 = change(
            &before.items[0],
            if c["id"] == "F07" {
                "2026-02-02"
            } else {
                "2026-01-04"
            },
        );
        let p = &mut c1.parts[0];
        if p.target_amount.is_none() {
            p.target_amount = Some(m(c["value"].as_str().unwrap()));
            p.value_source = ValueSource::Manual;
        }
        p.settled = p.paid_currency != p.target_currency;
        let after = apply(&mut l, c1.clone()).unwrap();
        let a = &after.envelopes[0];
        assert_eq!(a.reserved, m(c["reserved"].as_str().unwrap()), "{c}");
        assert_eq!(a.show_assigned, e.show_assigned);
        assert_eq!(a.true_balances[0].available.max(m("0")), a.available);
        if c["id"] == "F07" {
            assert_eq!(a.period_assigned, m("60"));
            assert_eq!(a.period_activity, m("0"))
        }
        for (i, currency) in ["AUD", "CNY"].iter().enumerate() {
            let pool = &after.pools[*currency];
            assert_eq!(
                pool.ready_to_assign,
                m(c["ready"][i].as_str().unwrap()),
                "{c}"
            );
            assert_eq!(
                pool.cash_pool,
                pool.ready_to_assign
                    .checked_add(pool.reserved_total)
                    .unwrap()
            )
        }
        assert_eq!(apply(&mut l, c1).unwrap(), after);
        assert_eq!(evaluate_budgets(&l, date(day)).unwrap(), before);
        assert_eq!(
            evaluate_budgets(&Ledger::build(l.to_raw_data()).unwrap(), after.as_of_date).unwrap(),
            after
        );
    }
}
#[test]
fn mixed_payments_conserve_both_sides_and_lock_consideration() {
    let mut data = setup(&fixture()["cases"][0]);
    data.budget_envelopes[1].currency = "CNY".into();
    data.budget_envelopes[1].categories = vec!["Expenses:Transport".into()];
    data.transactions = vec![tx(
        3,
        "2026-01-03",
        &[
            (CASH, "-5", "AUD"),
            (CASH, "-25", "CNY"),
            (FOOD, "25", "CNY"),
            ("Expenses:Transport", "25", "CNY"),
        ],
        true,
    )];
    let mut l = Ledger::build(data).unwrap();
    let before = evaluate_budgets(&l, date("2026-01-03")).unwrap();
    assert_eq!(before.items[0].statuses, ["needsSplit", "needsSplit"]);
    assert_eq!(before.envelopes[0].reserved, m("100"));
    assert_eq!(before.envelopes[0].available, m("75"));
    let mut c = change(&before.items[0], "2026-01-04");
    for (i, p) in c.parts.iter_mut().enumerate() {
        p.payment_index = Some(i);
        p.paid_currency = Some(["AUD", "CNY"][i].into());
        p.paid_amount = Some(m(["5", "25"][i]));
        if i == 1 {
            p.value_source = ValueSource::Payment
        }
    }
    c.parts[0].settled = true;
    let mut invalid = c.clone();
    invalid.parts[0].paid_amount = Some(m("5.01"));
    assert!(apply(&mut l, invalid)
        .unwrap_err()
        .contains("INVALID_SPLIT"));
    let mut invalid = c.clone();
    invalid.parts[0].target_amount = Some(m("26"));
    assert!(apply(&mut l, invalid).is_err());
    let after = apply(&mut l, c).unwrap();
    assert_eq!(after.envelopes[0].reserved, m("75"));
    assert_eq!(after.envelopes[1].available, m("0"));
    assert_eq!(after.envelopes[1].true_balances[0].available, m("-25"));
}
proptest! {
    #[test]
    fn refunds_reverse_original_amount_once(first in 1i64..10, reverse in any::<bool>()){
        let mut data=setup(&fixture()["cases"][7]);
        for (n,amount) in [(4,first),(5,10-first)]{
            data.transactions.push(tx(n,&format!("2026-01-0{n}"),&[(CASH,&amount.to_string(),"AUD"),(FOOD,&(-4*amount).to_string(),"CNY")],true))
        }
        if reverse{data.transactions.reverse()}
        let mut l=Ledger::build(data).unwrap();
        for (day,remaining) in [("2026-01-04",10-first),("2026-01-05",0)]{
            let before = evaluate_budgets(&l, date(day)).unwrap();
            let original = before.items.iter().find(|item| item.transaction_id == id(3)).unwrap();
            let mut r = change(&before.items[0], day);
            let p = &mut r.parts[0];
            p.original_transaction_id = Some(id(3));
            p.original_part_id = original.parts[0].id;
            p.reversed_paid_amount = p.paid_amount;
            // The first refund anchors the auto-settled source in the same batch.
            // Subsequent refunds reference that saved part without a new revision.
            let snap = if original.history.is_empty() {
                prop_assert!(original.parts[0].settled && original.parts[0].id.is_none());
                let request = ResolutionRequest {
                    expected_version: 1, as_of_date: date(day),
                    changes: vec![change(original, day), r],
                };
                let (records, snap) = prepare_resolutions(&l, &request, date(day)).unwrap();
                l.replace_resolutions_unchecked(records);
                snap
            } else {
                apply(&mut l, r).unwrap()
            };
            let source = snap.items.iter().find(|item| item.transaction_id == id(3)).unwrap();
            prop_assert_eq!(source.history.len(), 1);
            prop_assert_eq!(snap.items[0].parts[0].original_part_id, source.parts[0].id);
            let e=&snap.envelopes[0];
            prop_assert_eq!(e.cumulative_activity,ExactDecimal::from_i64(4*remaining));
            prop_assert_eq!(e.true_balances[1].spent,ExactDecimal::from_i64(remaining));
            prop_assert_eq!(e.true_balances[1].assigned,ExactDecimal::from_i64(remaining));
            prop_assert_eq!(e.reserved,ExactDecimal::from_i64(100-4*remaining));
        }
    }
}

#[test]
fn latest_effective_revision_wins_even_when_its_source_is_stale() {
    #[derive(serde::Deserialize)]
    struct Revision {
        id: EntityId,
        date: NaiveDate,
        amount: ExactDecimal,
        stale: bool,
    }
    #[derive(serde::Deserialize)]
    struct View {
        date: NaiveDate,
        ids: Vec<EntityId>,
        status: String,
        reserved: ExactDecimal,
    }
    #[derive(serde::Deserialize)]
    struct Scenario {
        records: Vec<Revision>,
        views: Vec<View>,
    }
    let f = fixture();
    let scenario: Scenario = serde_json::from_value(f["revisionHistory"].clone()).unwrap();
    let mut data = setup(&f["cases"][1]);
    let initial = Ledger::build(data.clone()).unwrap();
    let snapshot = evaluate_budgets(&initial, date("2026-01-03")).unwrap();
    let item = &snapshot.items[0];
    for revision in scenario.records {
        let mut part = item.parts[0].clone();
        part.id = Some(id(30));
        part.target_amount = Some(revision.amount);
        part.value_source = ValueSource::Manual;
        part.settled = true;
        data.budget_resolutions.push(RawBudgetResolution {
            id: revision.id,
            date: revision.date,
            transaction_id: item.transaction_id,
            source_hash: if revision.stale {
                "0".repeat(64)
            } else {
                item.source_hash.clone()
            },
            parts: vec![part],
        });
    }
    let ledger = Ledger::build(data).unwrap();
    for view in scenario.views {
        let snap = evaluate_budgets(&ledger, view.date).unwrap();
        let item = &snap.items[0];
        let envelope = &snap.envelopes[0];
        let ids: Vec<_> = item.history.iter().map(|r| r.id).collect();
        assert_eq!(ids, view.ids);
        assert_eq!(item.statuses, [view.status.as_str()]);
        assert_eq!(envelope.reserved, view.reserved);
        assert_eq!(envelope.unknown, view.status != "settled");
        if !envelope.unknown {
            assert_eq!(envelope.period_assigned, view.reserved);
            assert_eq!(envelope.period_activity, m("0"));
        }
    }
}

#[test]
fn source_changes_do_not_reuse_a_settlement_for_different_postings() {
    let mut ledger = Ledger::build(setup(&fixture()["cases"][0])).unwrap();
    let day = date("2026-01-04");
    let initial = evaluate_budgets(&ledger, day).unwrap();
    let mut input = change(&initial.items[0], "2026-01-04");
    input.parts[0].settled = true;
    let settled = apply(&mut ledger, input).unwrap();
    let mut data = ledger.to_raw_data();
    let snapshot =
        |d: &LedgerData| evaluate_budgets(&Ledger::build(d.clone()).unwrap(), day).unwrap();
    let source = data
        .transactions
        .iter()
        .position(|t| t.id == id(3))
        .unwrap();
    data.transactions[source].memo = "Edited memo".into();
    assert_eq!(snapshot(&data), settled);
    data.transactions[source].postings.swap(0, 1);
    let edited = snapshot(&data);
    assert_eq!(edited.items[0].statuses, ["needsReview"]);
    assert_eq!(edited.envelopes[0].reserved, m("90"));
    data.transactions.remove(source);
    let missing = snapshot(&data);
    assert_eq!(missing.items[0].statuses, ["needsReview"]);
    assert_eq!(missing.envelopes[0].reserved, m("90"));
}

#[test]
fn one_payment_split_between_envelopes_settles_both_parts_together() {
    let mut data = setup(&fixture()["cases"][0]);
    data.budget_envelopes[1].currency = "CNY".into();
    data.budget_envelopes[1].categories = vec!["Expenses:Transport".into()];
    data.transactions = vec![tx(
        3,
        "2026-01-03",
        &[
            (CASH, "-10", "AUD"),
            (FOOD, "25", "CNY"),
            ("Expenses:Transport", "25", "CNY"),
        ],
        true,
    )];
    let mut ledger = Ledger::build(data).unwrap();
    let before = evaluate_budgets(&ledger, date("2026-01-03")).unwrap();
    let mut c = change(&before.items[0], "2026-01-04");
    for p in &mut c.parts {
        p.payment_index = Some(0);
        p.paid_currency = Some("AUD".into());
        p.paid_amount = Some(m("5"));
    }
    c.parts[0].settled = true;
    let invalid = c.clone();
    assert!(apply(&mut ledger, invalid)
        .unwrap_err()
        .contains("INVALID_SPLIT"));
    c.parts[1].settled = true;
    let mut invalid = c.clone();
    invalid.parts[1].expense_amount = Some(m("24.999999999999999999"));
    assert!(apply(&mut ledger, invalid)
        .unwrap_err()
        .contains("INVALID_SPLIT"));
    let after = apply(&mut ledger, c.clone()).unwrap();
    assert_eq!(after.envelopes[0].reserved, m("75"));
    assert_eq!(after.envelopes[1].true_balances[1].available, m("0"));
    assert_eq!(apply(&mut ledger, c).unwrap(), after);
}

// Deterministic workload. Run with --release --ignored --nocapture.
#[test]
#[ignore = "manual performance comparison"]
fn budget_settlement_scale() {
    use std::time::Instant;
    for count in [10_000_u64, 100_000] {
        let mut data = setup(&fixture()["cases"][0]);
        let template = data.budget_envelopes[0].clone();
        data.transactions.clear();
        data.budget_allocations.clear();
        data.budget_envelopes.clear();
        let currencies = ["AUD", "CNY", "USD", "EUR", "JPY"];
        let mut templates = Vec::new();
        for i in 0..100 {
            let category = format!("Expenses:Category{i}");
            data.accounts.push(RawAccount {
                name: category.clone(),
                ..data.accounts[1].clone()
            });
            let c = currencies[i % 5];
            let paid = currencies[(i + 1) % 5];
            data.budget_envelopes.push(RawBudgetEnvelope {
                id: id(i as u64 + 1),
                currency: c.into(),
                name: format!("Category {i}"),
                categories: vec![category.clone()],
                ..template.clone()
            });
            templates.push((
                tx(
                    1000,
                    "2026-01-03",
                    &[(CASH, "-10", paid), (&category, "40", c)],
                    true,
                ),
                tx(
                    1001,
                    "2026-01-04",
                    &[(CASH, "10", paid), (&category, "-40", c)],
                    true,
                ),
            ));
        }
        for n in 0..count {
            let source = if n % 100 == 99 { n - 9 } else { n };
            let tpl = &templates[((source + source / 100) % 100) as usize];
            let mut raw = if n == source {
                tpl.0.clone()
            } else {
                tpl.1.clone()
            };
            raw.id = id(1000 + n);
            data.transactions.push(raw);
        }
        let mut ledger = Ledger::build(data).unwrap();
        let day = date("2026-01-05");
        let mut records = vec![];
        let mut candidate = None;
        for item in evaluate_budgets(&ledger, day).unwrap().items {
            let n = item.transaction_id.raw() - 1000;
            if n == 1 {
                candidate = Some(change(&item, "2026-01-05"));
            }
            if n % 10 != 0 && n % 100 != 99 {
                continue;
            }
            let mut parts = item.parts;
            let p = &mut parts[0];
            p.id = Some(id(200_000 + n));
            if n % 100 == 99 {
                p.original_transaction_id = Some(id(1000 + n - 9));
                p.original_part_id = Some(id(200_000 + n - 9));
                p.reversed_paid_amount = p.paid_amount;
            } else {
                p.settled = true;
            }
            records.push(RawBudgetResolution {
                id: id(400_000 + n),
                transaction_id: item.transaction_id,
                date: day,
                source_hash: item.source_hash,
                parts,
            });
        }
        validate_resolutions(&records).unwrap();
        ledger.replace_resolutions_unchecked(records);
        let mut change = candidate.unwrap();
        change.parts[0].settled = true;
        let input = ResolutionRequest {
            expected_version: 1,
            as_of_date: day,
            changes: vec![change],
        };
        let mut eval = vec![];
        let mut preview = vec![];
        for run in 0..6 {
            let start = Instant::now();
            let snapshot = evaluate_budgets(&ledger, day).unwrap();
            let time = start.elapsed();
            assert_eq!(snapshot.items.len(), count as usize);
            assert_eq!(
                snapshot
                    .items
                    .iter()
                    .map(|i| i.history.len())
                    .sum::<usize>(),
                (count * 11 / 100) as usize
            );
            assert_eq!(
                snapshot
                    .items
                    .iter()
                    .filter(|i| i.statuses == ["refund"])
                    .count(),
                (count / 100) as usize
            );
            assert!(snapshot.items.iter().all(|i| i.conflict.is_none()));
            drop(snapshot);
            let start = Instant::now();
            let result = prepare_resolutions(&ledger, &input, day).unwrap();
            let preview_time = start.elapsed();
            assert_eq!(result.0.len(), ledger.budget_resolutions().len() + 1);
            if run > 0 {
                eval.push(time);
                preview.push(preview_time);
            }
        }
        eval.sort();
        preview.sort();
        eprintln!(
            "transactions={count}, revisions={}, refunds={}, evaluate={:?}, preview={:?}",
            count * 11 / 100,
            count / 100,
            eval[2],
            preview[2]
        );
    }
}

#[test]
fn unresolved_period_is_recalculated_when_pricing_and_settling() {
    let mut ledger = Ledger::build(setup(&fixture()["cases"][1])).unwrap();
    let blocked = evaluate_budgets(&ledger, date("2026-03-01")).unwrap();
    assert!(blocked.envelopes[0].unknown);
    assert_eq!(blocked.envelopes[0].reserved, m("100"));
    let mut c = change(&blocked.items[0], "2026-03-01");
    c.parts[0].value_source = ValueSource::Manual;
    c.parts[0].target_amount = Some(m("45"));
    assert!(apply(&mut ledger, c.clone())
        .unwrap_err()
        .contains("INVALID_SPLIT"));
    c.parts[0].settled = true;
    let settled = apply(&mut ledger, c).unwrap();
    assert_eq!(settled.envelopes[0].reserved, m("55"));
    assert_eq!(settled.envelopes[0].period_assigned, m("55"));
    assert_eq!(settled.envelopes[0].period_activity, m("0"));
    let past = evaluate_budgets(&ledger, date("2026-02-01")).unwrap();
    assert!(past.envelopes[0].unknown);
    assert_eq!(past.envelopes[0].reserved, m("100"));
}

#[test]
fn known_cross_currency_payment_carries_only_net_balance_into_next_period() {
    for (direct, carry, assigned, spent, available, shortfall) in [
        ("100", "60", "60", "0", "60", "140"),
        ("210", "-50", "0", "50", "0", "200"),
        ("160", "0", "0", "0", "0", "200"),
    ] {
        let mut c = fixture()["cases"][0].clone();
        c["assigned"] = json!("200");
        c["direct"] = json!(direct);
        let mut data = setup(&c);
        data.budget_envelopes[0].target = m("200");
        let mut funding = data.budget_allocations[0].clone();
        funding.id = id(20);
        funding.date = date("2026-02-02");
        if direct == "100" {
            funding.amount = m("150");
            data.transactions.push(tx(
                4,
                "2026-02-03",
                &[(CASH, "-20", "CNY"), (FOOD, "20", "CNY")],
                false,
            ));
        }
        data.budget_allocations.push(funding);
        let ledger = Ledger::build(data).unwrap();
        let snap = evaluate_budgets(&ledger, date("2026-02-01")).unwrap();
        let e = &snap.envelopes[0];
        assert_eq!(e.carryover_in, m(carry));
        assert_eq!(e.period_assigned, m(assigned));
        assert_eq!(e.period_activity, m(spent));
        assert!(e.period_activity_tx_ids.is_empty());
        assert_eq!(e.available, m(available));
        assert_eq!(e.underfunded, m(shortfall));
        assert_eq!(snap.items[0].statuses, ["settled"]);
        assert!(snap.items[0].history.is_empty());
        let funded = evaluate_budgets(&ledger, date("2026-02-02")).unwrap();
        assert_eq!(
            funded.envelopes[0].available,
            m("200").checked_sub(m(spent)).unwrap()
        );
        assert_eq!(funded.envelopes[0].underfunded, m("0"));
        if direct == "100" {
            assert_eq!(funded.envelopes[0].period_assigned, m("210"));
            assert_eq!(funded.envelopes[0].reserved, m("210"));
            let mid = evaluate_budgets(&ledger, date("2026-02-03")).unwrap();
            let e = &mid.envelopes[0];
            assert_eq!(e.period_activity_tx_ids, [id(4)]);
            assert_eq!(e.period_activity, m("20"));
            assert_eq!(e.available, m("180"));
            assert_eq!(e.reserved, m("190"));
            let april = evaluate_budgets(&ledger, date("2026-04-01")).unwrap();
            assert_eq!(april.envelopes[0].period_assigned, e.reserved);
            assert_eq!(april.pools["AUD"].cash_pool, m("90"));
        }
    }
}

#[test]
fn periodic_target_caps_available_without_releasing_reserves() {
    for (target, direct, available, reserved, shortfall) in [
        ("100", "0", "60", "160", "0"),
        ("100", "60", "0", "100", "0"),
        ("100", "70", "0", "90", "0"),
        ("100", "170", "0", "0", "10"),
        ("0", "0", "160", "160", "0"),
    ] {
        let mut c = fixture()["cases"][0].clone();
        c["assigned"] = json!("200");
        c["direct"] = json!(direct);
        let mut data = setup(&c);
        data.budget_envelopes[0].target = m(target);
        let snap = evaluate_budgets(&Ledger::build(data).unwrap(), date("2026-01-03")).unwrap();
        let e = &snap.envelopes[0];
        assert_eq!(e.available, m(available));
        assert_eq!(e.reserved, m(reserved));
        assert_eq!(e.underfunded, m(shortfall));
    }
}

#[test]
fn resolution_wire_format_requires_explicit_attribution_and_status() {
    let mut part = serde_json::to_value(ResolutionPart::default()).unwrap();
    for field in ["kind", "valueSource", "settled"] {
        let value = part.as_object_mut().unwrap().remove(field).unwrap();
        let err = serde_json::from_value::<ResolutionPart>(part.clone()).unwrap_err();
        assert!(err.to_string().contains(field), "{err}");
        part[field] = value;
    }
    let mut data = serde_json::to_value(LedgerData::default()).unwrap();
    data.as_object_mut()
        .unwrap()
        .remove("budget_resolutions")
        .unwrap();
    assert!(serde_json::from_value::<LedgerData>(data).is_err());
}

#[test]
fn auto_allocations_match_shared_history_and_do_not_modify_manual_entries() {
    let case: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/budget-auto-allocation.json"
    ))
    .unwrap();
    let mut data = LedgerData {
        transactions: serde_json::from_value(case["transactions"].clone()).unwrap(),
        budget_envelopes: serde_json::from_value(case["envelopes"].clone()).unwrap(),
        budget_allocations: serde_json::from_value(case["allocations"].clone()).unwrap(),
        ..Default::default()
    };
    for account in ["Assets:Cash", FOOD, EQ] {
        data.accounts.push(RawAccount {
            name: account.into(),
            root_type: AccountType::from_account_name(account).unwrap(),
            open_date: date("2025-01-01"),
            close_date: None,
            allowed_currencies: None,
            on_budget: account == "Assets:Cash",
            favourite: false,
        });
    }
    let ledger = Ledger::build(data).unwrap();
    let mut reversed = ledger.raw_budget_envelopes();
    reversed.reverse();
    for check in case["checks"].as_array().unwrap() {
        let day = date(check["asOf"].as_str().unwrap());
        let snap = evaluate_budgets(&ledger, day).unwrap();
        assert_eq!(snap.items, budget_resolution_items(&ledger, day).unwrap());
        assert_eq!(
            json!(snap.pools["CNY"].ready_to_assign),
            check["readyToAssign"]
        );
        // Preview candidates need not be sorted in persistent ID order.
        let preview =
            evaluate_budgets_with_overrides(&ledger, day, None, None, Some(&reversed), None)
                .unwrap();
        assert_eq!(snap.pools, preview.pools);
        assert!(snap.envelopes.iter().eq(preview.envelopes.iter().rev()));
        for (e, expected) in snap
            .envelopes
            .iter()
            .zip(check["envelopes"].as_array().unwrap())
        {
            assert_eq!(
                json!({
                    "id": e.envelope.id,
                    "autoAllocations": e.auto_allocations,
                    "autoAllocationShortfall": e.auto_allocation_shortfall,
                    "periodAssigned": e.period_assigned,
                    "reserved": e.reserved,
                }),
                *expected,
                "{day}"
            );
            assert_eq!(e.sweepable, e.reserved);
            assert_eq!(e.true_balances[0].available, e.reserved);
        }
    }
    assert_eq!(json!(ledger.budget_allocations()), case["allocations"]);
}

fn rule(from: &str, target: &str) -> AutoAllocateRule {
    AutoAllocateRule {
        from: date(from),
        target: Some(m(target)),
    }
}

#[test]
fn auto_allocations_use_historical_cash_and_settled_carry_by_currency() {
    let mut data = setup(&fixture()["cases"][0]);
    data.budget_allocations.clear();
    data.budget_envelopes[0].auto_allocate_rules = vec![rule("2026-01-01", "100")];
    data.budget_envelopes[1].auto_allocate_rules = vec![rule("2026-01-01", "200")];
    let ledger = Ledger::build(data.clone()).unwrap();
    let feb = evaluate_budgets(&ledger, date("2026-02-01")).unwrap();
    let food = &feb.envelopes[0];
    assert_eq!(food.carryover_in, m("50"));
    assert_eq!(food.auto_allocations[1].amount, m("50"));
    assert_eq!(food.period_assigned, m("100"));
    assert_eq!(food.reserved, m("100"));
    assert_eq!(food.true_balances[0].assigned, m("110"));
    assert_eq!(feb.envelopes[1].auto_allocation_shortfall, m("100"));
    assert_eq!(feb.pools["AUD"].ready_to_assign, m("-10"));
    assert_eq!(feb.pools["CNY"].ready_to_assign, m("90"));

    // Move the deposit one day later. Same-month income cannot retry a missed
    // opening. Debt does not increase the request at the next opening.
    data.transactions[0].date = date("2026-01-02");
    let ledger = Ledger::build(data).unwrap();
    let jan = evaluate_budgets(&ledger, date("2026-01-31")).unwrap();
    assert!(jan.envelopes[0].auto_allocations.is_empty());
    assert_eq!(jan.envelopes[0].auto_allocation_shortfall, m("100"));
    let feb = evaluate_budgets(&ledger, date("2026-02-01")).unwrap();
    let food = &feb.envelopes[0];
    assert_eq!(food.carryover_in, m("-50"));
    assert_eq!(food.auto_allocations.len(), 1);
    assert_eq!(food.auto_allocations[0].amount, m("100"));
    assert_eq!(food.reserved, m("50"));
}

#[test]
fn auto_allocations_clip_first_opening_and_respect_project_and_archive_dates() {
    let mut data = setup(&fixture()["cases"][0]);
    data.transactions.truncate(1);
    data.budget_allocations.clear();
    data.budget_start_date = Some(date("2026-01-03"));
    data.projects.push(RawProject {
        name: "Trip".into(),
        status: ProjectStatus::Active,
        start_date: Some(date("2026-01-05")),
        end_date: Some(date("2026-02-15")),
        description: None,
    });
    let food = &mut data.budget_envelopes[0];
    food.project = Some("Trip".into());
    food.auto_allocate_rules = vec![
        rule("2026-01-01", "20"),
        rule("2026-01-07", "50"),
        rule("2026-03-01", "80"),
    ];
    let other = &mut data.budget_envelopes[1];
    other.archived = true;
    other.archived_at = Some(date("2026-01-03"));
    other.auto_allocate_rules = vec![rule("2026-01-01", "10"), rule("2026-02-01", "20")];
    let ledger = Ledger::build(data).unwrap();
    let snap = evaluate_budgets(&ledger, date("2026-05-01")).unwrap();
    assert_eq!(
        json!(snap.envelopes[0].auto_allocations),
        json!([{"date":"2026-01-05","amount":"20"}, {"date":"2026-02-01","amount":"30"}])
    );
    assert_eq!(
        json!(snap.envelopes[1].auto_allocations),
        json!([{"date":"2026-01-03","amount":"10"}])
    );
    let (_, _, close) =
        evaluate_project_close_sweep_snapshot(&ledger, "Trip", date("2026-02-01"), None).unwrap();
    assert_eq!(close.envelopes[0].sweepable, m("50"));
    assert_eq!(close.projects[0].currencies[0].reserved_total, m("50"));
}

#[test]
fn auto_allocations_skip_idle_daily_cycles_and_report_current_gap() {
    let mut data = setup(&fixture()["cases"][0]);
    data.transactions.truncate(1);
    data.budget_allocations.clear();
    for (index, env) in data.budget_envelopes.iter_mut().enumerate() {
        env.cadence = BudgetCadence::Days {
            count: 1,
            anchor: date("0001-01-01"),
        };
        env.auto_allocate_rules = vec![rule("0001-01-01", ["300", "20"][index])];
    }
    // Staggered two-day schedules should also skip all dormant periods.
    for (i, anchor) in ["0001-01-01", "0001-01-02"].iter().enumerate() {
        data.budget_envelopes.push(RawBudgetEnvelope {
            id: id(40 + i as u64),
            name: format!("Staggered {i}"),
            categories: vec![],
            cadence: BudgetCadence::Days {
                count: 2,
                anchor: date(anchor),
            },
            ..data.budget_envelopes[0].clone()
        });
    }
    let ledger = Ledger::build(data).unwrap();
    let as_of = date("9999-12-31");
    assert!(budget_resolution_items(&ledger, as_of).unwrap().is_empty());
    let snap = evaluate_budgets(&ledger, as_of).unwrap();
    assert_eq!(
        json!(snap.envelopes[0].auto_allocations),
        json!([{"date": "2026-01-01", "amount": "200"}])
    );
    assert_eq!(snap.envelopes[0].auto_allocation_shortfall, m("100"));
    assert_eq!(snap.envelopes[1].auto_allocations.len(), 1);
    assert_eq!(snap.envelopes[1].period_assigned, m("20"));
    assert_eq!(snap.envelopes[2].auto_allocation_shortfall, m("300"));
    assert_eq!(snap.envelopes[3].auto_allocation_shortfall, m("300"));
}

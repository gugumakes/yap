use super::*;
use crate::dto::BudgetEstimate;
use ledger_core::model::LedgerData;
use serde_json::json;

fn envelope(unit: &str, anchor: &str, target: &str) -> LedgerData {
    serde_json::from_value(json!({
        "accounts": [
            {"name":"Assets:Bank","rootType":"assets","openDate":"2020-01-01","onBudget":true},
            {"name":"Income:Pay","rootType":"income","openDate":"2020-01-01"},
            {"name":"Expenses:Food","rootType":"expenses","openDate":"2020-01-01"}
        ],
        "budget_envelopes": [{
            "id":1,"name":"Food","currency":"CNY","categories":["Expenses:Food"],
            "cadence":{"kind":unit,"count":1,"anchor":anchor},"target":target
        }],
        "budget_resolutions": []
    }))
    .unwrap()
}

fn request(as_of: &str, selected: &str, scope: PeriodScope) -> EnvelopeDetailRequest {
    EnvelopeDetailRequest {
        expected_version: 1,
        as_of_date: as_of.into(),
        envelope_id: 1,
        selected: selected.into(),
        scope,
        display_scale: 2,
        estimates: vec![],
        target_offset: None,
    }
}

fn query<T>(data: LedgerData, as_of: &str, f: impl FnOnce(Query<'_>) -> T) -> T {
    let ledger = Ledger::build(data).unwrap();
    let cache = DashboardCache::default();
    let as_of = date(as_of).unwrap();
    let cached = cache.budget(1, &ledger, as_of, "CNY").unwrap();
    f(Query {
        ledger: &ledger,
        cache: &cache,
        overview: &cached.overview,
        env: &cached.overview.envelopes[0],
        id: EntityId::new(1).unwrap(),
        as_of,
    })
}

fn event(day: &str, amount: &str, kind: MovementKind) -> Event<'static> {
    Event::new(date(day).unwrap(), Amount::parse(amount).unwrap(), kind)
}

fn view(q: &Query<'_>, selected: &str, scope: PeriodScope, events: Vec<Event<'_>>) -> EnvelopeDetail {
    let input = request(&q.as_of.to_string(), selected, scope);
    let periods = forecast::Periods::new(q, &input, MIN, &events).unwrap();
    forecast::build(q.env, q.as_of, events, periods, &input).unwrap()
}

#[test]
fn weekly_debt_rolls_forward_once_and_history_stops_at_cutoff() {
    query(envelope("weeks", "2026-12-01", "880.00"), "2026-12-18", |q| {
        let show = |day, scope| {
            view(
                &q,
                day,
                scope,
                vec![
                    event("2026-12-10", "2291.40", MovementKind::Payment),
                    event("2026-12-18", "2291.40", MovementKind::Memo),
                    event("2026-12-20", "25.25", MovementKind::Payment),
                    event("2027-01-05", "100", MovementKind::Memo),
                ],
            )
        };
        let now = show("2026-12-18", PeriodScope::Period);
        let t = now.timeline.unwrap();
        assert_eq!((now.from.as_str(), now.to.as_str()), ("2026-12-15", "2026-12-21"));
        assert_eq!(t.carry, "-2291.40");
        assert_eq!(t.targets[2].used.as_deref(), Some("0.00"));
        assert_eq!(now.days[1].values, ["2291.40", "2291.40", "880.00"]);
        assert_eq!(t.previous.as_deref(), Some("2026-12-08"));
        assert_eq!(t.next.as_deref(), Some("2026-12-22"));
        let prior = show(t.previous.as_deref().unwrap(), PeriodScope::Period);
        assert_eq!(prior.to, "2026-12-14");
        assert_eq!(prior.rows.len(), 1);
        let future = show(t.next.as_deref().unwrap(), PeriodScope::Period);
        assert_eq!(future.timeline.unwrap().carry, "-25.25");
        let history = show("2026-12-18", PeriodScope::History);
        assert_eq!(history.to, "2026-12-18");
        assert_eq!(history.rows.len(), 2);
        assert_eq!(history.days.last().unwrap().values, ["2291.40", "2291.40", "2640.00"]);
        let all = show("2026-12-18", PeriodScope::All);
        assert_eq!(all.to, "2027-01-11");
        assert_eq!(all.days.last().unwrap().values, ["2316.65", "2391.40", "5280.00"]);
        let targets = all.timeline.unwrap().targets;
        assert_eq!(targets[2].used.as_deref(), Some("25.25"));
        assert_eq!(targets[3].net, "0.00");
    });
}

#[test]
fn month_end_respects_leap_day_partial_start_and_exact_targets() {
    let mut data = envelope("months", "2024-01-31", "0.000000000000000007");
    data.budget_start_date = Some(date("2024-02-12").unwrap());
    query(data, "2024-03-01", |q| {
        let show = |day, scope| q.detail(&request("2024-03-01", day, scope)).unwrap();
        let feb = show("2024-03-01", PeriodScope::Period);
        assert_eq!((feb.from.as_str(), feb.to.as_str()), ("2024-02-29", "2024-03-30"));
        let t = feb.timeline.unwrap();
        assert_eq!(t.previous.as_deref(), Some("2024-02-12"));
        assert_eq!(t.next.as_deref(), Some("2024-03-31"));
        assert!(show("2024-02-12", PeriodScope::Period).timeline.unwrap().previous.is_none());
        assert_eq!(show("2024-03-31", PeriodScope::Period).to, "2024-04-29");
        assert_eq!(show("2024-03-01", PeriodScope::All).target, "0.000000000000000021");
    });
}

#[test]
fn corrections_before_anchor_refunds_and_transfers_do_not_repeat_carry() {
    query(envelope("months", "2026-09-01", "100"), "2026-09-30", |q| {
        let all = view(
            &q,
            "2026-12-18",
            PeriodScope::All,
            vec![
                event("2026-08-01", "150", MovementKind::From),
                event("2026-08-31", "80", MovementKind::Payment),
                event("2026-09-05", "-20", MovementKind::Payment),
                event("2026-09-06", "-30", MovementKind::To),
            ],
        );
        assert_eq!(all.from, "2026-08-01");
        assert_eq!(all.to, "2026-12-31");
        let t = all.timeline.unwrap();
        assert_eq!(t.targets[1].net, "-30");
        assert_eq!(t.targets[1].used.as_deref(), Some("-20"));
        assert_eq!(t.targets[1].gap.as_deref(), Some("60"));
        assert_eq!(all.days.last().unwrap().values, ["60", "120", "500"]);
    });
}

#[test]
fn payment_order_and_later_automatic_grants_use_the_selected_snapshot() {
    let mut data = envelope("months", "2026-01-01", "100");
    data.budget_envelopes[0].auto_allocate_rules = vec![ledger_core::AutoAllocateRule {
        from: date("2026-01-01").unwrap(),
        target: Some(Amount::from_i64(100)),
    }];
    let tx = |id: u64, day: &str, bank: &str, other: &str, amount: &str| {
        serde_json::from_value(json!({"id":id,"date":day,"memo":"Example","postings":[
            {"account":"Assets:Bank","amount":bank,"currency":"CNY"},
            {"account":other,"amount":amount,"currency":"CNY"}
        ]}))
        .unwrap()
    };
    data.transactions = vec![
        tx(1, "2026-01-01", "500", "Income:Pay", "-500"),
        tx(2, "2026-01-02", "-30", "Expenses:Food", "30"),
        tx(3, "2026-01-02", "-20", "Expenses:Food", "20"),
    ];
    data.budget_allocations = serde_json::from_value(json!([
        {"id":1,"date":"2026-01-02","toEnvelope":1,"amount":"5","currency":"CNY"},
        {"id":2,"date":"2026-02-03","toEnvelope":1,"amount":"10","currency":"CNY"}
    ]))
    .unwrap();
    query(data, "2026-02-05", |q| {
        assert!(q.env.auto_allocations.iter().any(|g| g.date == date("2026-02-01").unwrap()));
        let first = q.payment_balance(2).unwrap().unwrap();
        let second = q.payment_balance(3).unwrap().unwrap();
        assert_eq!(first.before, "105");
        assert_eq!(first.after, "75");
        assert_eq!(second.before, "75");
        assert_eq!(second.after, "55");
        assert!(q.payment_balance(999).unwrap().is_none());
        let mut input = request("2026-02-05", "2026-02-05", PeriodScope::Period);
        input.estimates.push(BudgetEstimate { date: "2026-02-06".into(), amount: "150".into(), estimate: 1 });
        let preview = q.detail(&input).unwrap();
        assert_eq!(preview.first_gap.as_deref(), Some("2026-02-06"));
        assert_eq!(preview.gap, "40");
        input.estimates.clear();
        assert_eq!(q.detail(&input).unwrap().closing.as_deref(), Some("110"));
    });
}

#[test]
fn future_reassignment_cannot_rewrite_a_historical_payment() {
    // Keep just the May 3 payment and move its reassignment to May 5.
    let mut data = super::super::resolution_history::tests::sample_resolution_ledger().to_raw_data();
    data.transactions.retain(|tx| tx.id.raw() == 104);
    data.budget_envelopes[1].project = None;
    data.budget_resolutions.retain(|r| r.id.raw() == 2);
    data.budget_resolutions[0].date = date("2026-05-05").unwrap();
    let read = |day| query(data.clone(), day, |q| q.detail(&request(day, day, PeriodScope::Period)).unwrap());
    let earlier = read("2026-05-03");
    assert_eq!(earlier.rows.len(), 1);
    assert_eq!(earlier.rows[0].amount, "80.00");
    assert!(read("2026-05-06").rows.is_empty());
}

#[test]
fn long_daily_range_bounds_the_chart_and_returns_only_the_requested_target_page() {
    query(envelope("days", "2000-01-01", "1"), "2026-01-01", |q| {
        let mut input = request("2026-01-01", "2026-01-01", PeriodScope::History);
        input.target_offset = Some(12);
        let detail = q.detail(&input).unwrap();
        let timeline = detail.timeline.unwrap();
        assert!(timeline.total > 9000);
        assert_eq!(timeline.offset, 12);
        assert_eq!(timeline.targets.len(), 12);
        assert_eq!(timeline.targets[0].start, "2000-01-13");
        assert!(detail.days.len() <= 4002);
        assert_eq!(detail.target, timeline.total.to_string());
    });
}

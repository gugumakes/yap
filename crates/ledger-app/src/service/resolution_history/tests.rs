use super::*;
use crate::dto::{AccountOnBudgetUpdateDto, BudgetAllocationFilterDto as Filter};
use crate::mapper::query_budget_allocations;
use crate::tests::{
    empty_host,
    sample::{d, dec, posting, transaction},
};
use ledger_core::budget::{RawBudgetResolution, ResolutionPart, ValueSource};
use ledger_core::model::LedgerData;
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Barrier,
};

fn eid(id: u64) -> EntityId {
    EntityId::new(id).unwrap()
}

fn raw<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn ledger_data(names: &[&str]) -> LedgerData {
    let mut data: LedgerData = raw(json!({
        "accounts":[
            {"name":"Assets:Checking","rootType":"assets","openDate":"2020-01-01","onBudget":true},
            {"name":"Liabilities:Card","rootType":"liabilities","openDate":"2020-01-01","onBudget":true}
        ],
        "projects":[{"name":"Trip","startDate":"2026-01-01"}],
        "budget_resolutions":[]
    }));
    for (i, name) in names.iter().enumerate() {
        let account = format!("Expenses:{name}");
        data.accounts.push(raw(json!({"name":account,"rootType":"expenses","openDate":"2020-01-01"})));
        data.budget_envelopes.push(raw(json!({
            "id":i+1,"name":name,"currency":"CNY","categories":[account],
            "cadence":{"kind":"total"},"target":"1000.00"
        })));
    }
    data
}

pub(in crate::service) fn sample_resolution_ledger() -> Ledger {
    let mut data = ledger_data(&["Food", "Travel", "Misc"]);
    data.budget_envelopes[1].project = Some("Trip".into());
    for (id, day, name, value) in [
        (101, 1, "Food", 100),
        (102, 1, "Food", 20),
        (103, 2, "Travel", 50),
        (104, 3, "Food", 80),
        (105, 41, "Travel", 200),
        (106, 4, "Food", -30),
        (107, 2, "Misc", 15),
    ] {
        let (account, ccy) = if id == 103 { ("Liabilities:Card", "USD") } else { ("Assets:Checking", "CNY") };
        let date = d(2026, 4, 30) + chrono::Duration::days(day);
        let mut tx = transaction(
            date,
            name,
            vec![
                posting(account, &format!("{}.00", -value), ccy, None, &[]),
                posting(&format!("Expenses:{name}"), &format!("{value}.00"), ccy, None, &[]),
            ],
        );
        tx.id = eid(id);
        if matches!(id, 101 | 106) {
            for p in &mut tx.postings {
                p.links.push("rf-1".into());
            }
        }
        data.transactions.push(tx);
    }
    let base = Ledger::build(data).unwrap();
    let mut data = base.to_raw_data();
    for (id, day, tx, env, parts) in [
        (1, 1, 101, 1, &[(11, 100)][..]),
        (2, 3, 104, 2, &[(12, 80)]),
        (3, 4, 104, 1, &[(13, 50), (14, 30)]),
        (4, 3, 107, 2, &[(15, 15)]),
        (5, 4, 106, 1, &[(16, 30)]),
    ] {
        let source = base.transaction_by_id(eid(tx)).unwrap();
        let parts = parts
            .iter()
            .map(|&(part, value)| {
                let amount = Some(dec(&format!("{value}.00")));
                let cny = || Some("CNY".into());
                let refund = tx == 106;
                ResolutionPart {
                    id: Some(eid(part)),
                    envelope_id: Some(eid(env)),
                    kind: if refund { PartKind::Refund } else { PartKind::Expense },
                    payment_index: Some(0),
                    expense_index: Some(1),
                    value_source: ValueSource::Payment,
                    paid_currency: cny(),
                    expense_currency: cny(),
                    target_currency: cny(),
                    paid_amount: amount,
                    expense_amount: amount,
                    target_amount: amount,
                    original_transaction_id: refund.then(|| eid(104)),
                    original_part_id: refund.then(|| eid(14)),
                    reversed_paid_amount: if refund { amount } else { None },
                    settled: false,
                }
            })
            .collect();
        data.budget_resolutions.push(RawBudgetResolution {
            id: eid(id),
            date: d(2026, 5, day),
            transaction_id: eid(tx),
            parts,
            source_hash: ledger_core::budget::source_hash(&base, source),
        });
    }
    Ledger::build(data).unwrap()
}

fn filter(day: &str) -> ResolutionFilter {
    ResolutionFilter { as_of_date: day.into(), ..Default::default() }
}

// Independent reference on the seven receipts above. The selected part of
// 104 outranks the linked receipt 101 when refund 106 is being edited.
fn expected(items: &[ResolutionItem], f: &ResolutionFilter) -> Result<ResolutionPage, String> {
    let mut rows: Vec<_> = items.iter().collect();
    // Specify the fixture's expected ordering directly, independently of the index and sort.
    let ordered = |rows: &mut Vec<&ResolutionItem>, order: &[u64]| {
        rows.retain(|r| order.contains(&r.transaction_id.raw()));
        rows.sort_by_key(|r| order.iter().position(|&id| r.transaction_id.raw() == id));
    };
    match f.history_envelope_ids.as_deref() {
        None => {}
        Some([2]) => ordered(&mut rows, &[107, 104]),
        Some([1, 2]) => ordered(&mut rows, &[106, 104, 107, 101]),
        Some([] | [99]) => rows.clear(),
        _ => unreachable!(),
    }
    if let Some(id) = f.refund_for {
        if !rows.iter().any(|r| r.transaction_id.raw() == id) {
            return Err("SOURCE_CHANGED missing refund".into());
        }
        match id {
            106 => ordered(&mut rows, &[104, 101, 102]),
            101 => ordered(&mut rows, &[102]),
            _ => unreachable!(),
        }
    }
    rows.retain(|r| {
        let parts = r.parts.iter().chain(r.history.iter().flat_map(|h| &h.parts));
        f.envelope_id.is_none_or(|id| parts.filter_map(|p| p.envelope_id).any(|e| e.raw() == id))
            && f.transaction_id.is_none_or(|tx| r.transaction_id.raw() == tx)
            && f.status.as_ref().is_none_or(|s| r.statuses.contains(s))
    });
    let pending = |r: &&ResolutionItem| r.statuses.iter().any(|s| s.starts_with("needs"));
    let matched_total = rows.len();
    let pending_count = rows.iter().copied().filter(pending).count();
    if let Some(want) = f.pending {
        rows.retain(|r| pending(r) == want);
    }
    let total = rows.len();
    let items: Vec<_> =
        rows.into_iter().skip(f.offset.unwrap_or(0)).take(f.limit.unwrap_or(100).min(200)).cloned().collect();
    let memos = items
        .iter()
        .map(|i| {
            let id = i.transaction_id.raw();
            let name = match id {
                103 | 105 => "Travel",
                107 => "Misc",
                _ => "Food",
            };
            (id, name.to_owned())
        })
        .collect();
    Ok(ResolutionPage {
        snapshot_version: 1,
        as_of_date: f.as_of_date.clone(),
        items,
        memos,
        total,
        pending_count,
        matched_total,
    })
}

#[test]
fn resolution_query_matches_uncached_reference_across_filters() {
    let ledger = sample_resolution_ledger();
    let cache = DashboardCache::default();
    for day in ["2026-05-04", "9999-12-31"] {
        let date = day.parse().unwrap();
        let items = budget_resolution_items(&ledger, date).unwrap();
        let h = cache.resolution_history(1, &ledger, date).unwrap();
        let check = |f: ResolutionFilter| {
            assert_eq!(h.page(&ledger, 1, f.clone()), expected(&items, &f), "{f:?}");
        };
        for ids in [None, Some(vec![]), Some(vec![2]), Some(vec![1, 2]), Some(vec![99])] {
            for refund_for in [None, Some(106), Some(101), Some(999)] {
                for envelope_id in [None, Some(1), Some(2), Some(3), Some(99), Some(0)] {
                    for transaction_id in [None, Some(101), Some(104), Some(106), Some(999), Some(0)] {
                        let base = ResolutionFilter {
                            history_envelope_ids: ids.clone(),
                            refund_for,
                            envelope_id,
                            transaction_id,
                            ..filter(day)
                        };
                        check_pages(&check, base);
                    }
                }
            }
        }
    }
}

fn check_pages(check: &impl Fn(ResolutionFilter), mut f: ResolutionFilter) {
    for status in ["", "direct", "needsValue", "refund", "refunded", "nonexistent"] {
        f.status = (!status.is_empty()).then(|| status.into());
        for pending in [None, Some(true), Some(false)] {
            for (offset, limit) in
                [(None, None), (Some(0), Some(0)), (Some(1), Some(2)), (Some(0), Some(500))]
            {
                check(ResolutionFilter { pending, offset, limit, ..f.clone() });
            }
        }
    }
}

#[test]
fn resolution_history_cache_reuses_arc_and_evicts_lru() {
    let cache = DashboardCache::default();
    let load = |version, day| {
        cache.resolution_history_with(version, d(2026, 5, day), || Ok(Default::default())).unwrap()
    };
    let hot = Arc::downgrade(&load(1, 1));
    let cold = Arc::downgrade(&load(1, 2));
    load(1, 3);
    load(1, 4);
    assert!(Arc::ptr_eq(&hot.upgrade().unwrap(), &load(1, 1)));
    load(1, 5);
    assert!(hot.upgrade().is_some() && cold.upgrade().is_none());
    cache.evict_stale_resolution_history(2);
    assert!(hot.upgrade().is_none());
    let newer = load(2, 1);
    assert!(!Arc::ptr_eq(&newer, &load(1, 1)));
    assert!(Arc::ptr_eq(&newer, &load(2, 1)));
    assert!(cache.resolution_history_with(2, d(2026, 5, 2), || Err("boom".into())).is_err());
    load(2, 3);
}

#[test]
fn resolution_history_cache_single_flight_and_no_global_lock() {
    let cache = DashboardCache::default();
    let builds = AtomicUsize::new(0);
    let start = Barrier::new(4);
    let load = || {
        start.wait();
        cache
            .resolution_history_with(1, d(2026, 5, 1), || {
                builds.fetch_add(1, Ordering::SeqCst);
                Ok(Default::default())
            })
            .unwrap()
    };
    std::thread::scope(|scope| {
        let jobs = [(); 4].map(|_| scope.spawn(load));
        let results = jobs.map(|job| job.join().unwrap());
        assert!(results.iter().all(|v| Arc::ptr_eq(v, &results[0])));
    });
    assert_eq!(builds.load(Ordering::SeqCst), 1);
    let both = Barrier::new(2);
    std::thread::scope(|scope| {
        for date in [d(2026, 5, 10), d(9999, 12, 31)] {
            let (cache, both) = (&cache, &both);
            scope.spawn(move || {
                cache
                    .resolution_history_with(2, date, || {
                        both.wait();
                        Ok(Default::default())
                    })
                    .unwrap()
            });
        }
    });
}

#[test]
fn resolution_cache_isolates_workspaces_and_invalidates_eagerly() {
    let (_dir, host) = empty_host();
    let other = tempfile::tempdir().unwrap();
    let checking = "Assets:Bank:Checking";
    let enable = || {
        let update = AccountOnBudgetUpdateDto { name: checking.into(), on_budget: true };
        host.set_accounts_on_budget(host.test_version(), vec![update], Some("2026-01-01".into())).unwrap();
    };
    let add = |memo| {
        let legs = vec![
            posting(checking, "-10", "CNY", None, &[]),
            posting("Expenses:Food", "10", "CNY", None, &[]),
        ];
        host.upsert_transaction(host.test_version(), transaction(d(2026, 5, 10), memo, legs)).unwrap();
    };
    let page = || host.get_budget_resolution_items(filter("9999-12-31")).unwrap();
    let cached = || {
        let state = host.current().unwrap();
        let guard = state.dashboard_cache.histories();
        Arc::downgrade(guard.entries[0].1.get().unwrap().as_ref().unwrap())
    };
    enable();
    add("WorkspaceA");
    let a = page();
    assert_eq!(a.total, 1);
    assert!(a.memos.values().any(|m| m == "WorkspaceA"));
    let state = host.current().unwrap();
    assert!(state.dashboard_cache.budget_overviews.lock().unwrap().1.entries.is_empty());
    drop(state);
    let first = cached();
    add("WorkspaceA-2");
    assert!(first.upgrade().is_none());
    assert_eq!(page().total, 2);
    let second = cached();
    assert!(host.undo_last_action().unwrap().applied);
    assert!(second.upgrade().is_none());
    assert_eq!(page().total, 1);
    let undone = cached();
    assert!(host.redo_last_action().unwrap().applied);
    assert!(undone.upgrade().is_none());
    assert_eq!(page().total, 2);
    let redo = cached();
    host.reload_workspace().unwrap();
    assert!(redo.upgrade().is_none());
    assert!(host.get_budget_resolution_items(filter("2026-02-30")).is_err());
    assert!(host.switch_workspace_to(other.path()).unwrap());
    assert_eq!(page().total, 0);
    enable();
    add("WorkspaceB");
    assert_eq!(page().memos.values().collect::<Vec<_>>(), ["WorkspaceB"]);
}

#[test]
fn query_budget_allocations_matches_reference_across_filters() {
    let mut data = ledger_data(&["Food", "Flight", "Hotel"]);
    for env in &mut data.budget_envelopes[1..] {
        env.project = Some("Trip".into());
    }
    data.budget_envelopes[1].currency = "USD".into();
    data.budget_allocations = raw(json!([
        {"id":10,"date":"2026-05-01","currency":"CNY","toEnvelope":1,"amount":"100","memo":"a"},
        {"id":12,"date":"2026-05-02","currency":"CNY","fromEnvelope":1,"toEnvelope":3,"amount":"25","memo":"cross"},
        {"id":11,"date":"2026-05-02","currency":"USD","toEnvelope":2,"amount":"50"},
        {"id":13,"date":"2026-05-05","currency":"CNY","toEnvelope":1,"amount":"200","memo":"later"}
    ]));
    let ledger = Ledger::build(data).unwrap();
    let all = query_budget_allocations(&ledger, None).unwrap();
    assert_eq!(all.iter().map(|a| a.id).collect::<Vec<_>>(), [13, 12, 11, 10]);
    assert_eq!(all[1].from_envelope_name.as_deref(), Some("Food"));
    assert_eq!(all[1].to_envelope_name.as_deref(), Some("Hotel"));
    assert_eq!(all[1].memo.as_deref(), Some("cross"));
    let check = |f: Filter| {
        let mut expected = all.clone();
        expected.retain(|a| {
            let sides = [a.from_envelope, a.to_envelope];
            let general = sides.contains(&Some(1));
            let trip = sides.contains(&Some(2)) || sides.contains(&Some(3));
            f.date_from.as_ref().is_none_or(|d| d <= &a.date)
                && f.date_to.as_ref().is_none_or(|d| d >= &a.date)
                && f.currency.as_ref().is_none_or(|c| a.currency.eq_ignore_ascii_case(c))
                && f.envelope_id.is_none_or(|id| sides.contains(&Some(id)))
                && f.project.as_deref().map_or(!f.general_only || general, |p| p == "Trip" && trip)
        });
        assert_eq!(query_budget_allocations(&ledger, Some(&f)).unwrap(), expected, "{f:?}");
    };
    for from in [None, Some("2026-05-02"), Some("2026-05-05"), Some("2026-05-10")] {
        for to in [None, Some("2026-05-02"), Some("2026-05-01")] {
            for ccy in [None, Some("cny"), Some("USD"), Some("EUR")] {
                for envelope_id in [None, Some(1), Some(2), Some(99)] {
                    for project in [None, Some("Trip"), Some("Missing")] {
                        for general_only in [false, true] {
                            check(Filter {
                                envelope_id,
                                general_only,
                                project: project.map(str::to_owned),
                                currency: ccy.map(str::to_owned),
                                date_from: from.map(str::to_owned),
                                date_to: to.map(str::to_owned),
                            });
                        }
                    }
                }
            }
        }
    }
    for bad in [json!({"dateFrom":"2026-02-30"}), json!({"envelopeId":u64::MAX})] {
        assert!(query_budget_allocations(&ledger, Some(&raw(bad))).is_err());
    }
}

fn generated_ledger(count: u64, allocations: u64) -> Ledger {
    let names = ["A", "B", "C", "D"];
    let mut data = ledger_data(&names);
    let date = |i| d(2024, 1, 1) + chrono::Duration::days((i % 900u64) as i64);
    for i in 1..=count {
        let account = format!("Expenses:{}", names[i as usize % names.len()]);
        let legs = vec![
            posting("Assets:Checking", "-10", "CNY", None, &[]),
            posting(&account, "10", "CNY", None, &[]),
        ];
        let mut tx = transaction(date(i), &format!("tx-{i}"), legs);
        tx.id = eid(i);
        data.transactions.push(tx);
    }
    data.budget_allocations = (1..=allocations)
        .map(|i| {
            raw(json!({
                "id":i,"date":date(i),"currency":"CNY","toEnvelope":i%4+1,"amount":"50.00"
            }))
        })
        .collect();
    Ledger::build(data).unwrap()
}

#[test]
fn pages_share_one_history_and_respect_the_200_row_limit() {
    let ledger = generated_ledger(1605, 0);
    let date = d(9999, 12, 31);
    let cache = DashboardCache::default();
    let first = cache.resolution_history(1, &ledger, date).unwrap();
    for envelope_id in [None, Some(1)] {
        let rows: Vec<_> = first
            .items
            .iter()
            .filter(|r| envelope_id.is_none_or(|id| r.parts[0].envelope_id == Some(eid(id))))
            .collect();
        for offset in [0, 200, 400, 600, 800, usize::MAX] {
            let f = ResolutionFilter {
                envelope_id,
                offset: Some(offset),
                limit: Some(500),
                ..filter("9999-12-31")
            };
            let h = cache.resolution_history(1, &ledger, date).unwrap();
            assert!(Arc::ptr_eq(&h, &first));
            let page = h.page(&ledger, 1, f).unwrap();
            assert_eq!(page.total, rows.len());
            assert_eq!(page.pending_count, 0);
            assert_eq!(
                page.items.iter().collect::<Vec<_>>(),
                rows.iter().skip(offset).take(200).copied().collect::<Vec<_>>()
            );
            for (id, memo) in page.memos {
                assert_eq!(memo, format!("tx-{id}"));
            }
        }
    }
}

#[test]
#[ignore]
fn measure_budget_queries_representative() {
    use std::time::Instant;
    let ledger = generated_ledger(2000, 600);
    let cache = DashboardCache::default();
    let read = |cached: bool| {
        let start = Instant::now();
        let mut rows = 0;
        for id in 1..=4 {
            for day in ["2025-12-31", "9999-12-31"] {
                let mut offset = 0;
                loop {
                    if !cached {
                        cache.clear_resolution_history();
                    }
                    let h = cache.resolution_history(1, &ledger, day.parse().unwrap()).unwrap();
                    let f = ResolutionFilter {
                        envelope_id: Some(id),
                        offset: Some(offset),
                        limit: Some(200),
                        ..filter(day)
                    };
                    let page = h.page(&ledger, 1, f).unwrap();
                    rows += page.items.len();
                    offset += page.items.len();
                    if offset >= page.total {
                        break;
                    }
                }
            }
        }
        println!("cached={cached}, {rows} rows in {:?}", start.elapsed());
        rows
    };
    let cold = read(false);
    cache.clear_resolution_history();
    assert_eq!(cold, read(true));
    assert_eq!(cache.histories().entries.len(), 2);
    let f = raw(json!({"envelopeId":3,"dateFrom":"2025-06-01","dateTo":"2025-12-31"}));
    let start = Instant::now();
    for _ in 0..100 {
        assert!(!query_budget_allocations(&ledger, Some(&f)).unwrap().is_empty());
    }
    println!("100 allocation windows in {:?}", start.elapsed());
}

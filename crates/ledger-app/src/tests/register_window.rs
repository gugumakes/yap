use super::*;
use crate::dto::{
    RegisterArchiveIndexRequestDto, RegisterMonthRange, RegisterWindowRequest,
    RegisterWindowResponse,
};
use crate::{AppError, WorkspaceHost};

fn request() -> RegisterWindowRequest {
    RegisterWindowRequest {
        filter: RegisterFilter {
            account_prefix: Some("Assets:Cash".into()),
            ..Default::default()
        },
        sort_direction: SortDirectionDto::Asc,
        offset: 0,
        limit: 200,
        selected_id: None,
        expanded_months: vec![],
        include_archive_index: true,
        include_account_stats: true,
    }
}

fn month(name: &str, limit: u32) -> RegisterMonthRange {
    RegisterMonthRange {
        year_month: name.into(),
        offset: 0,
        limit,
    }
}

fn append(host: &WorkspaceHost, count: u32) {
    let transactions = (0..count)
        .map(|i| {
            let mut tx = transaction(
                d(2026, 5, 14),
                &format!("deposit-{i}"),
                vec![
                    posting("Assets:Cash", "1", "CNY", None, &[]),
                    posting("Income:Salary", "-1", "CNY", None, &[]),
                ],
            );
            tx.seq = Some(i.into());
            tx
        })
        .collect();
    let version = host.test_version();
    host.current()
        .unwrap()
        .manager
        .create_transactions_batch(version, None, transactions, None)
        .unwrap();
}

#[test]
fn chunk_boundaries_selection_and_deleted_tail_clamp() {
    let (_dir, host) = empty_host();
    let window = |offset, selected_id, sort_direction| {
        host.read_register_window(RegisterWindowRequest {
            offset,
            selected_id,
            sort_direction,
            ..request()
        })
        .unwrap()
    };
    use SortDirectionDto::{Asc, Desc};
    let mut count = 0;
    for next in [0, 199, 200, 201, 1001] {
        if next > count {
            append(&host, next - count);
        }
        count = next;
        let first = window(0, None, Asc);
        assert_eq!(first.total_count, count);
        assert_eq!(first.rows.len(), count.min(200) as usize);
        assert_eq!(first.account_stats.as_ref().unwrap().tx_count, count);
        let archive = first.archive_index.as_ref().unwrap();
        assert_eq!(archive.total_count, count);
        assert_eq!(archive.snapshot_version, first.snapshot_version);
        let last = window(u32::MAX, None, Asc);
        assert_eq!(last.offset, count.saturating_sub(1) / 200 * 200);
        assert_eq!(last.rows.len() as u32, count - last.offset);
        assert_eq!(last.account_stats, first.account_stats);
        if count == 0 {
            assert_eq!(last.final_balance, Some(vec![]));
            continue;
        }
        let end = last.rows.last().unwrap();
        assert_eq!(end.running_balance, last.final_balance);
        assert_eq!(end.matched_posting_indices, [0]);
        assert_eq!(end.matched_net[0].amount.0, "1");
        let id = end.transaction.as_ref().unwrap().id.raw();
        let selected = window(0, Some(id), Asc).selected.unwrap();
        assert_eq!(selected.index, count - 1);
        assert_eq!(&selected.row, end);
        let desc = window(0, Some(id), Desc);
        assert_eq!(desc.selected.unwrap().index, 0);
        assert_eq!(&desc.rows[0], end);
        if count == 1001 {
            host.delete_transaction(last.snapshot_version, id).unwrap();
            let after = window(1000, Some(id), Asc);
            assert_eq!(
                (after.offset, after.total_count, after.rows.len()),
                (800, 1000, 200)
            );
            assert!(after.selected.is_none());
            assert!(after.snapshot_version > last.snapshot_version);
        }
    }
}

#[test]
fn archive_windows_match_individual_month_queries_and_preserve_selection() {
    let (_dir, host) = baseline_host();
    for sort_direction in [SortDirectionDto::Asc, SortDirectionDto::Desc] {
        let req = RegisterWindowRequest {
            sort_direction,
            selected_id: Some(4),
            limit: 1,
            expanded_months: ["2026-04", "2026-05", "2026-06"]
                .map(|m| month(m, 10))
                .to_vec(),
            ..request()
        };
        let result = host.read_register_window(req.clone()).unwrap();
        let index = host
            .get_register_archive_index(RegisterArchiveIndexRequestDto {
                filter: req.filter.clone(),
                sort_direction,
            })
            .unwrap();
        assert_eq!(result.archive_index.as_ref(), Some(&index));
        assert_eq!(result.snapshot_version, index.snapshot_version);
        assert_eq!(result.total_count, 5);
        let selected = result.selected.unwrap().row;
        assert_eq!(selected.balance_assertion.unwrap().id.raw(), 4);
        for (i, expanded) in result.months.iter().enumerate() {
            let m = 4 + i as u32;
            let expected = host
                .query_register(RegisterPageRequestDto {
                    filter: RegisterFilter {
                        date_from: Some(d(2026, m, 1)),
                        date_to: Some(ledger_core::month_end_date(2026, m as u8)),
                        ..req.filter.clone()
                    },
                    offset: 0,
                    limit: 10,
                    sort_direction,
                })
                .unwrap();
            assert_eq!(expanded.year_month, req.expanded_months[i].year_month);
            assert_eq!(expanded.page.snapshot_version, result.snapshot_version);
            assert_eq!(expanded.page.rows, expected.rows);
            assert_eq!(expanded.page.total_count, expected.total_count);
            assert_eq!(expanded.page.final_balance, expected.final_balance);
            assert!(expanded.page.account_stats.is_none());
        }
    }
    let mut req = request();
    req.filter.date_from = Some(d(2026, 5, 15));
    req.filter.date_to = Some(d(2026, 5, 15));
    req.limit = 0;
    req.include_account_stats = false;
    req.include_archive_index = false;
    req.expanded_months = vec![month("2026-05", 200)];
    let result = host.read_register_window(req).unwrap();
    assert_eq!(result.total_count, 1);
    assert!(
        result.rows.is_empty() && result.account_stats.is_none() && result.archive_index.is_none()
    );
    assert_eq!(result.months[0].page.rows.len(), 1);
}

#[test]
fn invalid_or_unbounded_requests_are_rejected_before_loading_rows() {
    let (_dir, host) = empty_host();
    let mut req = request();
    req.limit = 600;
    assert!(host.read_register_window(req.clone()).is_ok());
    req.selected_id = Some(JS_MAX_SAFE_INTEGER + 1);
    assert!(matches!(
        host.read_register_window(req),
        Err(AppError::InvalidRequest(_))
    ));
    for (body, reason) in invalid_windows() {
        let req = serde_json::from_value(body).unwrap();
        let err = host.read_register_window(req).unwrap_err();
        assert!(
            matches!(&err, AppError::InvalidRequest(s) if s.contains(reason)),
            "{err}"
        );
    }
}

#[test]
fn concurrent_writes_cannot_mix_summary_rows_archive_or_statistics() {
    let (_dir, host) = empty_host();
    let base = host.test_version();
    let check = |result: RegisterWindowResponse| {
        let n = result.total_count;
        assert_eq!(result.snapshot_version, base + u64::from(n));
        assert_eq!(result.rows.len(), n as usize);
        assert_eq!(result.account_stats.unwrap().tx_count, n);
        let index = result.archive_index.unwrap();
        assert_eq!(index.total_count, n);
        assert_eq!(index.snapshot_version, result.snapshot_version);
        let page = &result.months[0].page;
        assert_eq!(page.snapshot_version, result.snapshot_version);
        assert_eq!(result.rows, page.rows);
        assert_eq!(result.final_balance, page.final_balance);
        if n > 0 {
            assert_eq!(
                page.final_balance.as_ref().unwrap()[0].amount.0,
                n.to_string()
            );
        }
    };
    let read = || {
        host.read_register_window(RegisterWindowRequest {
            expanded_months: vec![month("2026-05", 200)],
            ..request()
        })
        .unwrap()
    };
    concurrent_reads(
        32,
        || (0..8).for_each(|_| append(&host, 1)),
        || check(read()),
    );
    let result = read();
    assert_eq!(result.total_count, 8);
    check(result);
}

#[test]
fn wire_defaults_and_selection_follow_filter_and_external_reload() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let (root, _) = baseline_roots(&dir);
    let host = open_host(&dir);
    let mut req: RegisterWindowRequest = serde_json::from_value(json!({
        "filter": {"payee":"A"}, "sortDirection":"desc", "limit":1,
        "selectedId":7, "expandedMonths":[{"yearMonth":"2026-05", "offset":200, "limit":200}]
    }))
    .unwrap();
    let first = host.read_register_window(req.clone()).unwrap();
    let wire = serde_json::to_value(&first).unwrap();
    assert_eq!(wire["selected"]["row"]["matchedPostingIndices"], json!([0]));
    assert_eq!(wire["rows"][0]["matchedNet"][0]["amount"], "10");
    assert_eq!(wire["months"][0]["page"]["offset"], 0);
    assert_eq!(wire["months"][0]["page"]["rows"], wire["rows"]);
    for key in ["archiveIndex", "finalBalance", "accountStats"] {
        assert!(wire.get(key).is_none());
    }
    let journal = root.join("journals/2026-05.toml");
    let text = std::fs::read_to_string(&journal).unwrap();
    std::fs::write(journal, text.replace("payee = \"A\"", "payee = \"Other\"")).unwrap();
    let actual = host.reload_workspace().unwrap().snapshot_version;
    assert!(actual > first.snapshot_version);
    let empty = host.read_register_window(req.clone()).unwrap();
    assert_eq!(empty.snapshot_version, actual);
    assert!(empty.rows.is_empty() && empty.selected.is_none());
    assert!(empty.months[0].page.rows.is_empty());
    req.filter.payee = Some("B".into());
    let other = host.read_register_window(req).unwrap();
    assert_eq!(other.snapshot_version, actual);
    assert_eq!(other.selected.unwrap().row.matched_posting_indices, [1]);
    assert_eq!(other.rows[0].matched_net[0].amount.0, "20");
}

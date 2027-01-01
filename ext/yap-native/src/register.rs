//! Typed in-process `Register` NSH module (`import { Register } from 'yap-native'`).
//!
//! Calls `ledger_app::WorkspaceHost` directly without `dispatch_sync` or JSON
//! text serialization. Enforces strict JS safe-integer bounds (`<= 2^53 - 1`),
//! exact decimal strings, strict unknown-field rejection on inputs, and exact
//! `undefined` vs `null` vs empty-array vs zero semantics.
//!
use crate::wire::{SafeI64, SafeU64, map_all, try_all};
use ledger_app::{
    dto as app,
    mapper::{format_iso_date, parse_strict_date},
};
use nsh_core::{
    element::{JsHost, JsIn, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

native_enums! {
    /// Sort direction for register queries.
    RegisterSortDirection(app::SortDirectionDto) { Desc, Asc }

    /// Scope controlling how `RegisterFilterInput.tag` matches transaction vs posting tags.
    #[derive(Default)]
    RegisterTagFilterScope(app::TagFilterScope) { #[default] Effective, Transaction, Posting }

    /// Transaction balancing mode.
    RegisterTxKind(app::TxKindDto) { Standard, Exchange }

    /// Clearing status of a transaction.
    RegisterTxStatus(app::TxStatusDto) { Cleared, Pending }

    /// Discriminator for rows returned by register queries.
    RegisterRowKind(app::RegisterRowKindDto) { Transaction, Balance }
}

wire_object! {
    /// Multi-dimensional filter criteria for typed register queries.
    #[derive(Default)]
    try_into RegisterFilterInput(r => app::RegisterFilter) {
        date_from as "dateFrom": Option<String> = None =>
            r.date_from.as_deref().map(|s| parse_strict_date(s, "dateFrom")).transpose()?,
        date_to as "dateTo": Option<String> = None =>
            r.date_to.as_deref().map(|s| parse_strict_date(s, "dateTo")).transpose()?,
        account_prefix as "accountPrefix": Option<String> = None,
        project: Option<String> = None,
        tag: Option<String> = None,
        tag_scope as "tagScope": RegisterTagFilterScope = RegisterTagFilterScope::default() =>
            r.tag_scope.into(),
        payee: Option<String> = None,
        link: Option<String> = None,
        status: Option<RegisterTxStatus> = None => r.status.map(Into::into),
        kind: Option<RegisterTxKind> = None => r.kind.map(Into::into),
        search: Option<String> = None,
        #[skip_none] tx_ids as "txIds": Option<Vec<SafeU64>> = None =>
            r.tx_ids.map(|ids| {
                ids.into_iter().map(|id| id.entity("txIds")).collect::<Result<_, _>>()
            }).transpose()?,
    }
}

native_objects! {
    /// Request payload for `Register.queryRegister`.
    try_into RegisterPageRequestInput(r => app::RegisterPageRequestDto) {
        filter: RegisterFilterInput = r.filter.try_into()?,
        offset: u32,
        limit: u32,
        sort_direction: RegisterSortDirection,
    }

    /// Exact decimal currency amount carried strictly as a string.
    from RegisterCurrencyAmount(dto: app::CurrencyAmountDto) {
        currency: String,
        amount: String,
    }

    /// Posting leg inside a register transaction.
    from RegisterPosting(p: app::RawPosting) {
        account: String,
        amount: String = p.amount.to_wire().0,
        currency: String,
        #[prop(nullable)] payee: Option<String>,
        tags: Vec<String>,
        links: Vec<String>,
        #[prop(nullable)] memo: Option<String>,
        auto_trading: bool,
    }

    /// Transaction record inside a register row.
    try_from RegisterTransaction(dto: app::RawTransaction) {
        id: SafeU64 = SafeU64::new(dto.id.into(), "transaction.id")?,
        date: String = format_iso_date(dto.date),
        kind: RegisterTxKind,
        status: RegisterTxStatus,
        #[prop(skip_none)] seq: Option<SafeI64> =
            dto.seq.map(|v| SafeI64::new(v, "transaction.seq")).transpose()?,
        #[prop(nullable)] project: Option<String>,
        tags: Vec<String>,
        memo: String,
        postings: Vec<RegisterPosting>,
    }

    /// End-of-day balance assertion result inside a register row.
    try_from RegisterBalanceAssertion(ba: app::BalanceAssertionResult) {
        id: SafeU64 = SafeU64::new(ba.id.into(), "balanceAssertion.id")?,
        date: String = format_iso_date(ba.date),
        account: String = ba.account_name,
        currency: String = ba.currency_code,
        expected: String = ba.expected.to_wire().0,
        actual: String = ba.actual.to_wire().0,
        difference: String = ba.difference.to_wire().0,
        passed: bool,
    }
}

wire_object! {
    /// A single transaction or balance-assertion row in a register page or window.
    try_from RegisterRow(dto: app::RegisterRowDto) {
        kind: RegisterRowKind => dto.kind.into(),
        transaction: Option<RegisterTransaction> =>
            dto.transaction.map(TryInto::try_into).transpose()?,
        balance_assertion as "balanceAssertion": Option<RegisterBalanceAssertion> =>
            dto.balance_assertion.map(TryInto::try_into).transpose()?,
        #[skip_none] running_balance as "runningBalance": Option<Vec<RegisterCurrencyAmount>> =>
            dto.running_balance.map(map_all),
        #[skip_none] matched_posting_indices as "matchedPostingIndices": Option<Vec<u32>> =>
            (!dto.matched_posting_indices.is_empty()).then_some(dto.matched_posting_indices),
        #[skip_none] matched_net as "matchedNet": Option<Vec<RegisterCurrencyAmount>> =>
            (!dto.matched_net.is_empty()).then(|| map_all(dto.matched_net)),
    }
}

native_objects! {
    /// Monthly net total in exact decimal string representation.
    from RegisterMonthNet(dto: app::RegisterMonthNetDto) {
        month: String,
        net: String,
    }

    /// Chronological end-of-day balance point for an account filter.
    from RegisterDayStats(dto: app::RegisterDayDto) {
        date: String,
        balance: String,
        #[prop(skip_none, ts = "boolean")] assertion_passed: Option<bool>,
        #[prop(skip_none, ts = "boolean")]
        assertion_only: Option<bool> = dto.assertion_only.then_some(true),
    }

    /// Ranked payee summary for an account filter.
    from RegisterPayeeStats(dto: app::RegisterPayeeDto) {
        payee: String,
        amount: String,
        count: u32,
    }

    /// Full-period per-currency statistics for an account filter.
    from RegisterCurrencyStats(dto: app::RegisterCurrencyStatsDto) {
        currency: String,
        posting_count: u32,
        net: String,
        inflow: String,
        outflow: String,
        refund: String,
        months: Vec<RegisterMonthNet>,
        monthly_average: String,
        eod: Vec<RegisterDayStats>,
        top_payees: Vec<RegisterPayeeStats>,
    }

    /// Full-period statistics for accountPrefix queries, independent of offset/limit.
    from RegisterAccountStats(dto: app::RegisterAccountStatsDto) {
        tx_count: u32,
        posting_count: u32,
        currencies: Vec<RegisterCurrencyStats>,
    }
}

wire_object! {
    /// Typed response returned by `Register.queryRegister`.
    try_from RegisterPageResponse(dto: app::RegisterPageResponseDto) {
        snapshot_version as "snapshotVersion": SafeU64 =>
            SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        total_count as "totalCount": u32,
        offset: u32,
        rows: Vec<RegisterRow> => try_all(dto.rows)?,
        #[skip_none] final_balance as "finalBalance": Option<Vec<RegisterCurrencyAmount>> =>
            dto.final_balance.map(map_all),
        #[skip_none] account_stats as "accountStats": Option<RegisterAccountStats> =>
            dto.account_stats.map(Into::into),
    }
}

wire_object! {
    /// Month slice range requested inside `RegisterWindowRequestInput.expandedMonths`.
    into RegisterMonthRangeInput(r => app::RegisterMonthRange) {
        year_month as "yearMonth": String,
        offset: u32 = 0,
        limit: u32,
    }
}

wire_object! {
    /// Request payload for `Register.readWindow`.
    try_into RegisterWindowRequestInput(r => app::RegisterWindowRequest) {
        filter: RegisterFilterInput => r.filter.try_into()?,
        sort_direction as "sortDirection": RegisterSortDirection => r.sort_direction.into(),
        offset: u32 = 0,
        limit: u32,
        #[skip_none] selected_id as "selectedId": Option<SafeU64> = None =>
            r.selected_id.map(|id| app::validate_safe_int(id.0, "selectedId")).transpose()?,
        expanded_months as "expandedMonths": Vec<RegisterMonthRangeInput> = Vec::new() =>
            map_all(r.expanded_months),
        include_archive_index as "includeArchiveIndex": bool = false,
        include_account_stats as "includeAccountStats": bool = false,
    }
}

native_objects! {
    /// Summary bucket for one calendar month inside `RegisterArchiveIndex`.
    from RegisterMonthBucket(dto: app::RegisterMonthBucketDto) {
        year: i32,
        month: u32 = u32::from(dto.month),
        year_month: String,
        tx_count: u32,
        balance_count: u32,
        day_count: u32,
        pending_count: u32,
        failed_assertion_count: u32,
    }

    /// Snapshot-consistent month archive index returned by `Register.readWindow`.
    try_from RegisterArchiveIndex(dto: app::RegisterArchiveIndexDto) {
        snapshot_version: SafeU64 =
            SafeU64::new(dto.snapshot_version, "archiveIndex.snapshotVersion")?,
        total_count: u32,
        years: Vec<i32>,
        months: Vec<RegisterMonthBucket>,
    }

    /// Resolved selected row and its zero-based position in the full filtered order.
    try_from RegisterWindowSelection(dto: app::RegisterWindowSelection) {
        index: u32,
        row: RegisterRow = dto.row.try_into()?,
    }

    /// One expanded month page returned inside `RegisterWindowResponse.months`.
    try_from RegisterMonthWindow(dto: app::RegisterMonthWindow) {
        year_month: String,
        page: RegisterPageResponse = dto.page.try_into()?,
    }
}

wire_object! {
    /// Single-snapshot response returned by `Register.readWindow`.
    try_from RegisterWindowResponse(dto: app::RegisterWindowResponse) {
        snapshot_version as "snapshotVersion": SafeU64 =>
            SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        total_count as "totalCount": u32,
        offset: u32,
        rows: Vec<RegisterRow> => try_all(dto.rows)?,
        #[skip_none] final_balance as "finalBalance": Option<Vec<RegisterCurrencyAmount>> =>
            dto.final_balance.map(map_all),
        #[skip_none] selected: Option<RegisterWindowSelection> =>
            dto.selected.map(TryInto::try_into).transpose()?,
        #[skip_none] archive_index as "archiveIndex": Option<RegisterArchiveIndex> =>
            dto.archive_index.map(TryInto::try_into).transpose()?,
        months: Vec<RegisterMonthWindow> => try_all(dto.months)?,
        #[skip_none] account_stats as "accountStats": Option<RegisterAccountStats> =>
            dto.account_stats.map(Into::into),
    }
}

host_methods! {
    /// Typed in-process register query module exported to TSX.
    Register(host);

    /// Query a single page of filtered register rows directly from the active workspace host.
    fn query_register(request: RegisterPageRequestInput) -> RegisterPageResponse
        => host.query_register(request.try_into()?);

    /// Read a snapshot-consistent register window (flat page, selection, archive index,
    /// expanded month pages, and account statistics) in one lock acquisition.
    fn read_window(request: RegisterWindowRequestInput) -> RegisterWindowResponse
        => host.read_register_window(request.try_into()?);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        tests::{TestBridge, enter_lkg, open_ledger},
        workspace::Workspace,
    };
    use ledger_app::dto::JS_MAX_SAFE_INTEGER;
    use nsh_core::element::{from_json, to_json};
    use serde_json::json;
    use std::fs;

    // Non-finite JS values are exercised by Native.test.tsx in real QuickJS.
    #[test]
    fn t05_safe_integer_boundaries() {
        let max = JS_MAX_SAFE_INTEGER as i64;
        for n in [0, max] {
            let value = SafeU64(n as u64);
            assert_eq!(from_json::<SafeU64>(&json!(n)).unwrap(), value);
            assert_eq!(to_json(&value).unwrap(), json!(n));
        }
        for n in [-max, max] {
            let value = SafeI64(n);
            assert_eq!(from_json::<SafeI64>(&json!(n)).unwrap(), value);
            assert_eq!(to_json(&value).unwrap(), json!(n));
        }
        for bad in [-1.0, 1.5, (max + 1) as f64, 1e20] {
            assert!(from_json::<SafeU64>(&json!(bad)).is_err(), "{bad}");
        }
        assert!(to_json(&SafeU64(JS_MAX_SAFE_INTEGER + 1)).is_err());
        assert!(from_json::<SafeI64>(&json!(1.25)).is_err());
        for n in [-max - 1, max + 1] {
            assert!(from_json::<SafeI64>(&json!(n)).is_err());
            assert!(to_json(&SafeI64(n)).is_err());
        }
    }

    #[test]
    fn t05_input_validation_distinguishes_omitted_null_empty_array_enums_and_unknown_keys() {
        let omitted = check_input! { RegisterPageRequestInput,
            { "filter": {}, "offset": 0, "limit": 10, "sortDirection": "asc" };
            sortDirection: "ASC";
            filter: { "tagScope": null } => "tagScope";
            filter: { "tagScope": "ALL" };
            filter: { "status": "posted" };
            filter: { "kind": "transfer" };
            offset: (-1);
            offset: 1.5;
            limit: 4_294_967_296_u64;
            filter: { "txIds": [JS_MAX_SAFE_INTEGER + 1] };
            filter: { "txIds": [-5] };
            extra: true => "unknown field `extra`";
            filter: { "bogusKey": "x" } => "unknown field `bogusKey`";
        };
        assert_eq!(omitted.filter.tag_scope, RegisterTagFilterScope::Effective);
        assert_eq!(omitted.filter.tx_ids, None);
        let parse = |filter| {
            from_json::<RegisterPageRequestInput>(&json!({
                "filter": filter, "offset": 0, "limit": 10, "sortDirection": "desc"
            }))
            .unwrap()
        };
        let nulls = parse(json!({ "txIds": null, "dateFrom": null }));
        assert_eq!(nulls.filter.tx_ids, None);
        let empty = parse(json!({ "txIds": [] }));
        assert_eq!(empty.filter.tx_ids, Some(Vec::new()));

        for date in ["", "2026-5-1", " 2026-05-01 ", "2026-02-30"] {
            let input = parse(json!({ "dateFrom": date }));
            assert!(
                app::RegisterPageRequestDto::try_from(input).is_err(),
                "accepted {date:?}"
            );
        }
    }

    // Compare every key, including optional fields absent from the wire, with
    // the same query on the current host. Re-resolve it after switching ledgers.
    fn page(filter: serde_json::Value, direction: &str, limit: u32) -> RegisterPageResponse {
        let input: RegisterPageRequestInput = from_json(&json!({
            "filter": filter, "offset": 0, "limit": limit, "sortDirection": direction
        }))
        .unwrap();
        let host = crate::ensure_host(None).unwrap();
        let direct = host
            .query_register(input.clone().try_into().unwrap())
            .unwrap();
        let typed = Register::query_register(input, System::default()).unwrap();
        assert_eq!(to_json(&typed).unwrap(), json!(direct));
        typed
    }

    #[test]
    fn t05_query_register_parity_with_host_nested_assertions_matched_net_and_stats() {
        let tmp = TestBridge::new();
        let (_, second) = tmp.baseline();

        // Includes nested USD transactions, same-day ordering and a balance assertion.
        assert_eq!(page(json!({}), "asc", 20).rows.len(), 5);
        let filtered = page(
            json!({"accountPrefix": "Expenses:Food", "payee": "A"}),
            "desc",
            10,
        );
        assert_eq!(filtered.rows.len(), 1);
        let row = &filtered.rows[0];
        assert_eq!(row.matched_posting_indices, Some(vec![0]));
        assert_eq!(
            to_json(&row.matched_net).unwrap(),
            json!([{"currency":"CNY","amount":"10"}])
        );
        assert!(filtered.account_stats.is_some());

        let no_ids = page(json!({"txIds": []}), "desc", 10);
        assert_eq!(no_ids.total_count, 0);
        assert!(no_ids.rows.is_empty());

        open_ledger(&second, &tmp.path().join("prefs-b.json"));
        let empty = page(json!({}), "desc", 10);
        assert_eq!(empty.total_count, 0);
        assert!(empty.rows.is_empty());
        assert_eq!(empty.final_balance, None);
        assert_eq!(empty.account_stats, None);
    }

    #[test]
    fn t05_query_register_preserves_negative_huge_multi_currency_amounts_and_lkg_reads() {
        let tmp = TestBridge::new();
        let root = tmp.path().join("huge");
        let pref = tmp.path().join("prefs.json");
        open_ledger(&root, &pref);

        // Write negative & high-precision huge amounts (beyond f64 precision) + multi-currency.
        let journals = root.join("journals");
        fs::create_dir_all(&journals).unwrap();
        fs::write(
            journals.join("2026-06.toml"),
            r#"schema_version = 1

[[tx]]
id = 9007199254740991
seq = -9007199254740991
date = 2026-06-01
status = "cleared"
memo = "Exact huge decimal"
postings = [
  { account = "Assets:Cash", amount = "-12345678901234567890.123456789", currency = "BTC" },
  { account = "Expenses:General", amount = "12345678901234567890.123456789", currency = "BTC" },
  { account = "Assets:Cash", amount = "98765432109876543.99", currency = "USD" },
  { account = "Income:Salary", amount = "-98765432109876543.99", currency = "USD" },
]
"#,
        )
        .unwrap();
        let reloaded = Workspace::reload(System::default()).unwrap();
        assert!(reloaded.health.is_valid);

        let result = page(json!({"accountPrefix":"Assets:Cash"}), "desc", 10);
        assert_eq!(result.total_count, 1);
        let tx = result.rows[0].transaction.as_ref().unwrap();
        assert_eq!(tx.id, SafeU64(JS_MAX_SAFE_INTEGER));
        assert_eq!(tx.seq, Some(SafeI64(-(JS_MAX_SAFE_INTEGER as i64))));
        assert_eq!(tx.postings[0].amount, "-12345678901234567890.123456789");
        assert_eq!(tx.postings[2].amount, "98765432109876543.99");
        let final_bal = result.final_balance.as_ref().unwrap();
        assert_eq!(final_bal.len(), 2);
        assert_eq!(final_bal[0].currency, "BTC");
        assert_eq!(final_bal[0].amount, "-12345678901234567890.123456789");
        assert_eq!(final_bal[1].currency, "USD");
        assert_eq!(final_bal[1].amount, "98765432109876543.99");

        enter_lkg(&root);
        let lkg_page = page(json!({}), "desc", 10);
        assert_eq!(lkg_page.total_count, 1);
        assert_eq!(
            lkg_page.rows[0].transaction.as_ref().unwrap().memo,
            "Exact huge decimal"
        );
    }

    #[test]
    fn t06_window_input_validation_enforces_exact_keys_defaults_and_non_null_fields() {
        // Minimal request defaults offset=0, selectedId=None, expandedMonths=[], flags=false.
        let minimal: RegisterWindowRequestInput = from_json(&json!({
            "filter": {},
            "sortDirection": "desc",
            "limit": 20,
        }))
        .unwrap();
        assert_eq!(minimal.offset, 0);
        assert_eq!(minimal.selected_id, None);
        assert!(minimal.expanded_months.is_empty());
        assert!(!minimal.include_archive_index);
        assert!(!minimal.include_account_stats);

        // Month range defaults offset=0 when omitted.
        let with_month: RegisterWindowRequestInput = from_json(&json!({
            "filter": {},
            "sortDirection": "asc",
            "limit": 0,
            "selectedId": null,
            "expandedMonths": [{ "yearMonth": "2026-05", "limit": 10 }],
            "includeArchiveIndex": true,
            "includeAccountStats": true,
        }))
        .unwrap();
        assert_eq!(with_month.expanded_months[0].offset, 0);
        assert_eq!(with_month.expanded_months[0].limit, 10);
        assert_eq!(with_month.selected_id, None);

        check_input! { RegisterWindowRequestInput,
            { "filter": {}, "sortDirection": "asc", "limit": 10 };
            offset: null;
            expandedMonths: null;
            includeArchiveIndex: null;
            includeAccountStats: null;
            expandedMonths: [{ "yearMonth": "2026-05", "offset": null, "limit": 10 }];
            selectedId: (JS_MAX_SAFE_INTEGER + 1);
            surprise: 1 => "unknown field `surprise`";
            expandedMonths: [{ "yearMonth": "2026-05", "limit": 10, "extra": true }]
                => "unknown field `extra`";
        };
    }

    #[test]
    fn t06_read_window_returns_single_snapshot_flat_selected_archive_months_and_stats() {
        let tmp = TestBridge::new();
        tmp.baseline();

        let req_json = json!({
            "filter": { "accountPrefix": "Assets:Cash" },
            "sortDirection": "asc",
            "offset": 0,
            "limit": 2,
            "selectedId": 7,
            "expandedMonths": [
                { "yearMonth": "2026-04", "offset": 0, "limit": 10 },
                { "yearMonth": "2026-05", "offset": 0, "limit": 10 }
            ],
            "includeArchiveIndex": true,
            "includeAccountStats": true,
        });
        let parsed: RegisterWindowRequestInput = from_json(&req_json).unwrap();
        let expected_dto = parsed.clone().try_into().unwrap();
        let host = crate::ensure_host(None).unwrap();
        let direct = host.read_register_window(expected_dto).unwrap();

        let typed = Register::read_window(parsed, System::default()).unwrap();

        // Single-snapshot consistency across flat window, archiveIndex, and every month page.
        assert_eq!(typed.snapshot_version, SafeU64(direct.snapshot_version));
        let archive = typed
            .archive_index
            .as_ref()
            .expect("archiveIndex requested");
        assert_eq!(archive.snapshot_version, typed.snapshot_version);
        assert_eq!(archive.years, vec![2026]);
        assert_eq!(archive.months.len(), 2);
        assert_eq!(archive.months[0].year_month, "2026-04");
        assert_eq!(archive.months[0].month, 4);
        assert_eq!(archive.months[1].year_month, "2026-05");
        assert_eq!(archive.months[1].month, 5);

        assert_eq!(typed.months.len(), 2);
        for m in &typed.months {
            assert_eq!(m.page.snapshot_version, typed.snapshot_version);
        }

        // Selected row #7 is outside the first 2 rows, resolved with its exact index in full order.
        let selected = typed.selected.as_ref().expect("selectedId 7 must resolve");
        assert_eq!(selected.row.transaction.as_ref().unwrap().id, SafeU64(7));
        assert!(selected.index >= 2);

        // Final balance & accountStats populated consistently.
        assert!(typed.final_balance.is_some());
        assert!(typed.account_stats.is_some());

        // Wire parity with serde_json output of `WorkspaceHost::read_register_window`.
        assert_eq!(to_json(&typed).unwrap(), json!(direct));

        // `limit: 0` omits flat rows while still delivering totalCount, archiveIndex, months, and stats.
        let zero_flat = invoke!(Register::read_window, {
            "filter": { "accountPrefix": "Assets:Cash" },
            "sortDirection": "desc",
            "limit": 0,
            "expandedMonths": [{ "yearMonth": "2026-05", "limit": 10 }],
            "includeArchiveIndex": true,
            "includeAccountStats": true,
        });
        assert!(zero_flat.rows.is_empty());
        assert_eq!(zero_flat.total_count, direct.total_count);
        assert!(zero_flat.archive_index.is_some());
        assert_eq!(zero_flat.months.len(), 1);
        assert!(zero_flat.account_stats.is_some());
    }

    #[test]
    fn t06_read_window_rejects_invalid_or_unbounded_requests_and_supports_lkg() {
        let tmp = TestBridge::new();
        let (first, _) = tmp.baseline();

        for (body, reason) in crate::tests::invalid_windows() {
            let request = from_json(&body).unwrap();
            let err = Register::read_window(request, System::default()).unwrap_err();
            assert!(
                err.contains("invalid register window:") && err.contains(reason),
                "{body}: {err}"
            );
        }

        enter_lkg(&first);
        let lkg_window = invoke!(Register::read_window, {
            "filter": {},
            "sortDirection": "asc",
            "limit": 10,
            "includeArchiveIndex": true,
        });
        assert_eq!(lkg_window.total_count, 5);
        assert!(lkg_window.archive_index.is_some());
    }
}

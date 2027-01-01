//! Typed in-process `Transactions` and `History` NSH modules (`ext/yap-native`).
//!
//! Calls `ledger_app::WorkspaceHost` mutation, balance-assertion, auto-balance,
//! and undo/redo methods directly without `dispatch_sync` or JSON strings.

use ledger_app::{dto as app, mapper::parse_strict_date};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, System, module},
};

use crate::{
    register::{RegisterPosting, RegisterTxKind, RegisterTxStatus},
    wire::{SafeI64, SafeU64, map_all, try_all},
    workspace::WorkspaceSummary,
};

// Shared Mutation Result DTOs (reused by Budgets & Projects in T11)

native_objects! {
    /// Result returned by single-entity mutations.
    try_from MutationResult(dto: app::MutationResultDto) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        #[prop(nullable)]
        entity_id: Option<SafeU64> =
            dto.entity_id.map(|id| SafeU64::new(id, "entityId")).transpose()?,
        summary: WorkspaceSummary = dto.summary.try_into()?,
    }

    /// Result returned by batch mutations (transactions or budget allocations).
    try_from BatchMutationResult(dto: app::BatchMutationResultDto) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        entity_ids: Vec<SafeU64> = SafeU64::list(dto.entity_ids, "entityIds")?,
        #[prop(nullable)] updated_source_id: Option<SafeU64> =
            dto.updated_source_id.map(|id| SafeU64::new(id, "updatedSourceId")).transpose()?,
        summary: WorkspaceSummary = dto.summary.try_into()?,
    }

    /// Result returned by `History.undo` and `History.redo`.
    try_from UndoRedoResult(dto: app::UndoRedoResultDto) {
        applied: bool,
        #[prop(nullable)] conflict_reason: Option<String>,
        summary: WorkspaceSummary = dto.summary.try_into()?,
    }
}

// Transaction, Refund, Assertion, and Auto-Balance Inputs

wire_object! {
    /// Posting input leg for creating/updating transactions or previewing exchanges.
    try_into PostingInput(r => app::RawPosting) {
        account: String,
        amount: String =>
            r.amount.parse().map_err(|e| format!("invalid posting amount '{}': {e}", r.amount))?,
        currency: String,
        payee: Option<String> = None,
        tags: Vec<String> = Vec::new(),
        links: Vec<String> = Vec::new(),
        memo: Option<String> = None,
        auto_trading as "autoTrading": bool = false,
    }
}

wire_object! {
    /// Transaction input payload for `Transactions.upsert`, `Transactions.createBatch`, and `Budgets.previewImpact`.
    try_into TransactionInput(r => app::RawTransaction) {
        id: Option<SafeU64> = None => SafeU64::entity_or_new(r.id, "transaction.id")?,
        date: String => parse_strict_date(&r.date, "transaction.date")?,
        kind: RegisterTxKind = RegisterTxKind::Standard => r.kind.into(),
        status: RegisterTxStatus = RegisterTxStatus::Cleared => r.status.into(),
        #[skip_none] seq: Option<SafeI64> = None => r.seq.map(|v| v.0),
        project: Option<String> = None,
        tags: Vec<String> = Vec::new(),
        memo: String = String::new(),
        postings: Vec<PostingInput> => try_all(r.postings)?,
    }
}

native_objects! {
    /// Refund pairing metadata referencing business posting indices (excluding auto-trading legs).
    into RefundRequestInput(r => app::RefundRequest) {
        source_id: SafeU64 = r.source_id.0,
        source_posting_index: u32,
        refund_posting_index: u32,
    }

    /// Batch transaction creation payload (supports optional atomic refund or source transaction update).
    try_into CreateTransactionsBatchInput(r => app::CreateTransactionsBatchInputDto) {
        refund: Option<RefundRequestInput>,
        source_tx_update: Option<TransactionInput> =
            r.source_tx_update.map(TryInto::try_into).transpose()?,
        transactions: Vec<TransactionInput> = try_all(r.transactions)?,
        description: Option<String>,
    }

    /// Input payload for `Transactions.createBalanceAssertion`.
    try_into BalanceAssertionInput(r => app::RawBalanceAssertion) {
        id: Option<SafeU64> = SafeU64::entity_or_new(r.id, "balanceAssertion.id")?,
        date: String = parse_strict_date(&r.date, "balanceAssertion.date")?,
        account: String,
        amount: String =
            r.amount.parse().map_err(|e| format!("invalid balance assertion amount '{}': {e}", r.amount))?,
        currency: String,
    }

    /// Posting text row for `Transactions.autoBalancePostings` draft balancing.
    into AutoBalancePostingInput(r => app::AutoBalancePostingInputDto) {
        amount: String,
        currency: String,
    }
}

// Select the untagged branch by key presence. Both shapes then use the
// same exact fields and null handling as the other transaction inputs.
wire_object! {
    /// Exchange preflight input.
    input ExchangePreflight {
        exchange_preflight as "exchangePreflight": Vec<PostingInput>,
    }
}

wire_object! {
    /// Auto-balance draft input.
    into BalanceDraft(r => app::AutoBalanceDraftDto) {
        postings: Vec<AutoBalancePostingInput> => map_all(r.postings),
        target_index as "targetIndex": u32,
        kind: RegisterTxKind => r.kind.into(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoBalanceRequestInput {
    Exchange(ExchangePreflight),
    Draft(BalanceDraft),
}

impl JsValue for AutoBalanceRequestInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("AutoBalanceRequestInput", |types| {
                let posting = PostingInput::ts_type(types);
                let ab_posting = AutoBalancePostingInput::ts_type(types);
                let kind = RegisterTxKind::ts_type(types);
                format!(
                    "/** Request payload for `Transactions.autoBalancePostings` (draft auto-balance or exchange preflight). */\n\
                     export type AutoBalanceRequestInput =\n\
                     \x20 | {{ exchangePreflight: {posting}[] }}\n\
                     \x20 | {{ postings: {ab_posting}[]; targetIndex: number; kind: {kind} }};"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object"));
        }
        if value.keys()?.iter().any(|key| key == "exchangePreflight") {
            ExchangePreflight::from_js(value).map(Self::Exchange)
        } else {
            BalanceDraft::from_js(value).map(Self::Draft)
        }
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        match self {
            Self::Exchange(input) => input.to_js(host),
            Self::Draft(input) => input.to_js(host),
        }
    }
}

impl AutoBalanceRequestInput {
    fn into_dto(self) -> Result<app::AutoBalanceRequestDto, String> {
        Ok(match self {
            Self::Exchange(input) => app::AutoBalanceRequestDto::Exchange {
                exchange_preflight: try_all(input.exchange_preflight)?,
            },
            Self::Draft(input) => app::AutoBalanceRequestDto::Draft(input.into()),
        })
    }
}

/// Discriminated result returned by `Transactions.autoBalancePostings`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(tag = "kind", exact)]
pub enum AutoBalanceOutcome {
    #[prop(rename = "exchange-preview")]
    ExchangePreview {
        postings: Vec<RegisterPosting>,
    },
    Filled {
        currency: String,
        amount: String,
    },
    #[prop(rename = "switch-exchange")]
    SwitchExchange,
    Noop,
    Error {
        message: String,
    },
}

impl From<app::AutoBalanceOutcomeDto> for AutoBalanceOutcome {
    fn from(dto: app::AutoBalanceOutcomeDto) -> Self {
        match dto {
            app::AutoBalanceOutcomeDto::ExchangePreview { postings } => Self::ExchangePreview {
                postings: postings.into_iter().map(Into::into).collect(),
            },
            app::AutoBalanceOutcomeDto::Filled { currency, amount } => Self::Filled {
                currency,
                amount: amount.0,
            },
            app::AutoBalanceOutcomeDto::SwitchExchange => Self::SwitchExchange,
            app::AutoBalanceOutcomeDto::Noop => Self::Noop,
            app::AutoBalanceOutcomeDto::Error { message } => Self::Error { message },
        }
    }
}

// Transactions & History Modules

native_objects! {
    writes {
        /// Request payload for `Transactions.upsert`.
        UpsertTransactionRequestInput { input: TransactionInput }
        /// Request payload for `Transactions.createBatch`.
        CreateTransactionsBatchRequestInput { input: CreateTransactionsBatchInput }
        /// Request payload for `Transactions.delete`.
        DeleteTransactionRequestInput { id: SafeU64 }
    }
}

native_objects! {
    requests {
        /// Request payload for `Transactions.deleteBalanceAssertion`.
        pub struct DeleteBalanceAssertionRequestInput {
            pub id: SafeU64,
            pub expected_version: Option<SafeU64>,
        }
    }
}

host_methods! {
    /// Typed in-process transaction, balance-assertion, and auto-balance module.
    Transactions(host);

    /// Create or update a single transaction with `expectedVersion` write-lock validation.
    fn upsert(request: UpsertTransactionRequestInput) -> MutationResult
        => host.upsert_transaction(request.expected_version.0, request.input.try_into()?);

    /// Create a batch of transactions (including refund links or source transaction update) atomically.
    fn create_batch(request: CreateTransactionsBatchRequestInput) -> BatchMutationResult
        => host.create_transactions_batch(request.expected_version.0, request.input.try_into()?);

    /// Delete a transaction by ID with `expectedVersion` write-lock validation.
    fn delete(request: DeleteTransactionRequestInput) -> MutationResult
        => host.delete_transaction(request.expected_version.0, request.id.0);

    /// Create an end-of-day balance assertion, optionally guarded by `expectedVersion`.
    fn create_balance_assertion(
        input: BalanceAssertionInput,
        expected_version: Option<SafeU64>,
    ) -> MutationResult
        => host.create_balance_assertion_checked(input.try_into()?, expected_version.map(|v| v.0));

    /// Delete a balance assertion by ID, optionally guarded by `expectedVersion`.
    fn delete_balance_assertion(request: DeleteBalanceAssertionRequestInput) -> MutationResult
        => host.delete_balance_assertion_checked(request.id.0, request.expected_version.map(|v| v.0));

    /// Auto-balance a transaction draft or preflight multi-currency exchange trading legs.
    fn auto_balance_postings(request: AutoBalanceRequestInput) -> AutoBalanceOutcome
        => host.auto_balance_postings(request.into_dto()?);
}

host_methods! {
    /// Typed in-process undo/redo history module.
    History(host);

    /// Undo the most recent committed workspace mutation.
    fn undo() -> UndoRedoResult
        => host.undo_last_action();

    /// Redo the most recently undone workspace mutation.
    fn redo() -> UndoRedoResult
        => host.redo_last_action();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        tests::{TestBridge, assert_stale, switch_and_check},
        workspace::Workspace,
    };
    use ledger_app::dto::JS_MAX_SAFE_INTEGER;
    use nsh_core::element::{from_json, to_json};
    use serde_json::json;

    #[test]
    fn t10_input_validation_rejects_unknown_keys_unsafe_ids_and_malformed_dates() {
        check_input! { UpsertTransactionRequestInput,
            { "expectedVersion": 1, "input": { "date": "2026-05-14", "postings": [] } };
            expectedVersion: (JS_MAX_SAFE_INTEGER + 1);
            input: { "date": "2026-05-14", "postings": [], "unknown": true }
                => "unknown field `unknown`";
        };
        check_input! { PostingInput,
            { "account": "Assets:Cash", "amount": "-10", "currency": "CNY" };
            tags: null;
            links: null;
            autoTrading: null;
        };
        check_input! { AutoBalanceRequestInput, { "exchangePreflight": [] };
            extra: 1 => "unknown field `extra`";
            postings: [] => "unknown field `postings`";
            exchangePreflight: null => "exchangePreflight";
        };
        check_input! { AutoBalanceRequestInput,
            { "postings": [], "targetIndex": 0, "kind": "standard" };
            targetIndex: null => "targetIndex";
            extra: 1 => "unknown field `extra`";
        };
        let bad_date: BalanceAssertionInput = from_json(&json!({
            "date": "2026-5-1",
            "account": "Assets:Cash",
            "amount": "10",
            "currency": "CNY",
        }))
        .unwrap();
        assert!(app::RawBalanceAssertion::try_from(bad_date).is_err());
    }

    #[test]
    fn t10_transactions_history_and_workspace_lifecycle_round_trip() {
        let tmp = TestBridge::new();
        let (_, second) = tmp.baseline();
        assert!(Workspace::take_restore_warning().is_none());
        let reloaded = Workspace::reload(System::default()).unwrap();
        assert_eq!(reloaded.tx_count, 4);
        let v0 = reloaded.snapshot_version.0;

        // Transactions.autoBalancePostings (both draft fill & exchange preflight).
        let filled = invoke!(Transactions::auto_balance_postings, {
            "postings": [
                { "amount": "-25.50", "currency": "CNY" },
                { "amount": "", "currency": "CNY" }
            ],
            "targetIndex": 1,
            "kind": "standard",
        });
        assert_eq!(
            to_json(&filled).unwrap(),
            json!({ "kind": "filled", "currency": "CNY", "amount": "25.50" })
        );

        let ex = invoke!(Transactions::auto_balance_postings, {
            "exchangePreflight": [
                { "account": "Assets:Cash", "amount": "-70", "currency": "CNY" },
                { "account": "Assets:Cash", "amount": "10", "currency": "USD" }
            ]
        });
        assert!(
            matches!(ex, AutoBalanceOutcome::ExchangePreview { ref postings } if postings.len() == 4)
        );

        // Create, attempt a stale edit, then link a refund to the original posting.
        let coffee = |date: &str, memo: &str, expense: &str, cash: &str| {
            json!({
                "id": null, "date": date, "memo": memo,
                "postings": [
                    { "account": "Expenses:Food", "amount": expense, "currency": "CNY" },
                    { "account": "Assets:Cash", "amount": cash, "currency": "CNY" }
                ]
            })
        };
        let mut input = coffee("2026-05-18", "Typed coffee", "18.00", "-18.00");
        input["kind"] = json!("standard");
        input["status"] = json!("cleared");
        let upsert = |input: &serde_json::Value| try_invoke!(Transactions::upsert, { "expectedVersion": v0, "input": input });
        let created = upsert(&input).unwrap();
        let tx_id = created.entity_id.unwrap().0;
        let v1 = created.snapshot_version.0;
        assert!(v1 > v0);
        assert_eq!(created.summary.tx_count, 5);

        input["id"] = json!(tx_id);
        input["memo"] = json!("Should fail");
        assert_stale(v1, upsert(&input));

        let refund_batch = invoke!(Transactions::create_batch, {
            "expectedVersion": v1,
            "input": {
                "refund": { "sourceId": tx_id, "sourcePostingIndex": 0, "refundPostingIndex": 0 },
                "transactions": [coffee("2026-05-19", "Refund coffee", "-18.00", "18.00")]
            }
        });
        assert_eq!(refund_batch.entity_ids.len(), 1);
        assert_eq!(refund_batch.updated_source_id, Some(SafeU64(tx_id)));
        let v2 = refund_batch.snapshot_version.0;
        assert!(v2 > v1);

        // History.undo + History.redo.
        let undone = History::undo(System::default()).unwrap();
        assert!(undone.applied);
        assert_eq!(undone.summary.tx_count, 5);
        let redone = History::redo(System::default()).unwrap();
        assert!(redone.applied);
        assert_eq!(redone.summary.tx_count, 6);

        // Balance assertions accept an optional expectedVersion. Replayed
        // writes must leave both the version and the assertion count intact.
        let add = |expected| {
            try_invoke!(Transactions::create_balance_assertion, {
            "date": "2026-05-20", "account": "Assets:Cash", "amount": "0", "currency": "CNY"
        }, expected)
        };
        let remove = |id: u64, expected: u64| {
            try_invoke!(Transactions::delete_balance_assertion, {
                "id": id, "expectedVersion": expected
            })
        };
        let before = redone.summary.snapshot_version.0;
        assert_stale(before, add(Some(SafeU64(before - 1))));
        let ba = add(Some(SafeU64(before))).unwrap();
        let id = ba.entity_id.unwrap().0;
        let after = ba.snapshot_version.0;
        assert!(after > before);
        assert_stale(after, remove(id, before));
        let summary = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            summary.balance_assertion_count,
            ba.summary.balance_assertion_count
        );
        assert!(remove(id, after).unwrap().snapshot_version.0 > after);

        let unchecked = add(None).unwrap();
        let id = unchecked.entity_id.unwrap().0;
        let deleted_ba = invoke!(Transactions::delete_balance_assertion, { "id": id });
        let deleted = invoke!(Transactions::delete, {
            "expectedVersion": deleted_ba.snapshot_version.0, "id": refund_batch.entity_ids[0].0
        });
        assert_eq!(deleted.summary.tx_count, 5);

        switch_and_check(&second);
        Workspace::reset();
        tmp.check_restore_warning();
    }
}

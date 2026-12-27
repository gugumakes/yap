//! Typed in-process `Transactions` and `History` NSH modules (`ext/yap-native`).
//!
//! Calls `ledger_app::WorkspaceHost` mutation, balance-assertion, auto-balance,
//! and undo/redo methods directly without `dispatch_sync` or JSON strings.

use ledger_app::{
    dto::{
        AutoBalanceDraftDto, AutoBalanceOutcomeDto, AutoBalancePostingInputDto,
        AutoBalanceRequestDto, BatchMutationResultDto, CreateTransactionsBatchInputDto,
        MutationResultDto, RawBalanceAssertion, RawPosting, RawTransaction, RefundRequest,
        UndoRedoResultDto, validate_safe_int,
    },
    mapper::{format_iso_date, parse_iso_date},
};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, System, module},
};

use crate::{
    ensure_host,
    register::{
        RegisterPosting, RegisterTxKind, RegisterTxStatus, SafeI64, SafeU64,
        read_defaulted_non_null_field, read_nullable_field, read_required_field,
        reject_unknown_keys,
    },
    workspace::WorkspaceSummary,
};

macro_rules! parse_strict_date {
    ($raw:expr, $field:expr) => {{
        let raw: &str = $raw;
        let parsed = parse_iso_date(raw, $field)?;
        if raw.len() != 10 || format_iso_date(parsed) != raw {
            return Err(format!("invalid {} date '{raw}': expected YYYY-MM-DD", $field));
        }
        parsed
    }};
}

// ---------------------------------------------------------------------------
// Shared Mutation Result DTOs (reused by Budgets & Projects in T11)
// ---------------------------------------------------------------------------

/// Result returned by single-entity mutations.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct MutationResult {
    pub snapshot_version: SafeU64,
    #[prop(nullable)]
    pub entity_id: Option<SafeU64>,
    pub summary: WorkspaceSummary,
}

impl TryFrom<MutationResultDto> for MutationResult {
    type Error = String;

    fn try_from(dto: MutationResultDto) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            entity_id: dto
                .entity_id
                .map(|id| SafeU64::new(id, "entityId"))
                .transpose()?,
            summary: dto.summary.try_into()?,
        })
    }
}

/// Result returned by batch mutations (transactions or budget allocations).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BatchMutationResult {
    pub snapshot_version: SafeU64,
    pub entity_ids: Vec<SafeU64>,
    #[prop(nullable)]
    pub updated_source_id: Option<SafeU64>,
    pub summary: WorkspaceSummary,
}

impl TryFrom<BatchMutationResultDto> for BatchMutationResult {
    type Error = String;

    fn try_from(dto: BatchMutationResultDto) -> Result<Self, Self::Error> {
        let entity_ids = dto
            .entity_ids
            .into_iter()
            .map(|id| SafeU64::new(id, "entityIds"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            entity_ids,
            updated_source_id: dto
                .updated_source_id
                .map(|id| SafeU64::new(id, "updatedSourceId"))
                .transpose()?,
            summary: dto.summary.try_into()?,
        })
    }
}

/// Result returned by `History.undo` and `History.redo`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct UndoRedoResult {
    pub applied: bool,
    #[prop(nullable)]
    pub conflict_reason: Option<String>,
    pub summary: WorkspaceSummary,
}

impl TryFrom<UndoRedoResultDto> for UndoRedoResult {
    type Error = String;

    fn try_from(dto: UndoRedoResultDto) -> Result<Self, Self::Error> {
        Ok(Self {
            applied: dto.applied,
            conflict_reason: dto.conflict_reason,
            summary: dto.summary.try_into()?,
        })
    }
}

// ---------------------------------------------------------------------------
// Transaction, Refund, Assertion, and Auto-Balance Inputs
// ---------------------------------------------------------------------------

/// Posting input leg for creating/updating transactions or previewing exchanges.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostingInput {
    pub account: String,
    pub amount: String,
    pub currency: String,
    pub payee: Option<String>,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    pub memo: Option<String>,
    pub auto_trading: bool,
}

const POSTING_INPUT_KEYS: &[&str] = &[
    "account",
    "amount",
    "currency",
    "payee",
    "tags",
    "links",
    "memo",
    "autoTrading",
];

impl JsValue for PostingInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("PostingInput", |_| {
                "/** Posting input leg for creating/updating transactions or previewing exchanges. */\n\
                 export interface PostingInput {\n\
                 \x20 account: string;\n\
                 \x20 amount: string;\n\
                 \x20 currency: string;\n\
                 \x20 payee?: string | null;\n\
                 \x20 tags?: string[];\n\
                 \x20 links?: string[];\n\
                 \x20 memo?: string | null;\n\
                 \x20 autoTrading?: boolean;\n\
                 }"
                .to_owned()
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object"));
        }
        reject_unknown_keys(value, POSTING_INPUT_KEYS)?;
        Ok(Self {
            account: read_required_field(value, "account")?,
            amount: read_required_field(value, "amount")?,
            currency: read_required_field(value, "currency")?,
            payee: read_nullable_field(value, "payee")?,
            tags: read_defaulted_non_null_field(value, "tags", Vec::new)?,
            links: read_defaulted_non_null_field(value, "links", Vec::new)?,
            memo: read_nullable_field(value, "memo")?,
            auto_trading: read_defaulted_non_null_field(value, "autoTrading", || false)?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "account", self.account.to_js(host)?.into_raw())?;
        host.set_field(obj, "amount", self.amount.to_js(host)?.into_raw())?;
        host.set_field(obj, "currency", self.currency.to_js(host)?.into_raw())?;
        host.set_field(obj, "payee", self.payee.to_js(host)?.into_raw())?;
        host.set_field(obj, "tags", self.tags.to_js(host)?.into_raw())?;
        host.set_field(obj, "links", self.links.to_js(host)?.into_raw())?;
        host.set_field(obj, "memo", self.memo.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "autoTrading",
            self.auto_trading.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

impl PostingInput {
    pub(crate) fn into_raw(self) -> Result<RawPosting, String> {
        let amount = self
            .amount
            .parse()
            .map_err(|e| format!("invalid posting amount '{}': {e}", self.amount))?;
        Ok(RawPosting {
            account: self.account,
            amount,
            currency: self.currency,
            payee: self.payee,
            tags: self.tags,
            links: self.links,
            memo: self.memo,
            auto_trading: self.auto_trading,
        })
    }
}

/// Transaction input payload for `Transactions.upsert`, `Transactions.createBatch`, and `Budgets.previewImpact`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionInput {
    pub id: Option<SafeU64>,
    pub date: String,
    pub kind: RegisterTxKind,
    pub status: RegisterTxStatus,
    pub seq: Option<SafeI64>,
    pub project: Option<String>,
    pub tags: Vec<String>,
    pub memo: String,
    pub postings: Vec<PostingInput>,
}

const TRANSACTION_INPUT_KEYS: &[&str] = &[
    "id", "date", "kind", "status", "seq", "project", "tags", "memo", "postings",
];

impl JsValue for TransactionInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("TransactionInput", |types| {
                let kind = RegisterTxKind::ts_type(types);
                let status = RegisterTxStatus::ts_type(types);
                let posting = PostingInput::ts_type(types);
                format!(
                    "/** Transaction input payload for `Transactions.upsert`, `Transactions.createBatch`, and `Budgets.previewImpact`. */\n\
                     export interface TransactionInput {{\n\
                     \x20 id?: number | null;\n\
                     \x20 date: string;\n\
                     \x20 kind?: {kind};\n\
                     \x20 status?: {status};\n\
                     \x20 seq?: number | null;\n\
                     \x20 project?: string | null;\n\
                     \x20 tags?: string[];\n\
                     \x20 memo?: string;\n\
                     \x20 postings: {posting}[];\n\
                     }}"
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
        reject_unknown_keys(value, TRANSACTION_INPUT_KEYS)?;
        Ok(Self {
            id: read_nullable_field(value, "id")?,
            date: read_required_field(value, "date")?,
            kind: read_defaulted_non_null_field(value, "kind", || RegisterTxKind::Standard)?,
            status: read_defaulted_non_null_field(value, "status", || RegisterTxStatus::Cleared)?,
            seq: read_nullable_field(value, "seq")?,
            project: read_nullable_field(value, "project")?,
            tags: read_defaulted_non_null_field(value, "tags", Vec::new)?,
            memo: read_defaulted_non_null_field(value, "memo", String::new)?,
            postings: read_required_field(value, "postings")?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "id", self.id.to_js(host)?.into_raw())?;
        host.set_field(obj, "date", self.date.to_js(host)?.into_raw())?;
        host.set_field(obj, "kind", self.kind.to_js(host)?.into_raw())?;
        host.set_field(obj, "status", self.status.to_js(host)?.into_raw())?;
        if let Some(seq) = self.seq {
            host.set_field(obj, "seq", seq.to_js(host)?.into_raw())?;
        }
        host.set_field(obj, "project", self.project.to_js(host)?.into_raw())?;
        host.set_field(obj, "tags", self.tags.to_js(host)?.into_raw())?;
        host.set_field(obj, "memo", self.memo.to_js(host)?.into_raw())?;
        host.set_field(obj, "postings", self.postings.to_js(host)?.into_raw())?;
        Ok(owned)
    }
}

impl TransactionInput {
    pub(crate) fn into_raw(self) -> Result<RawTransaction, String> {
        let id_raw = self.id.map(|SafeU64(v)| v).unwrap_or(0);
        validate_safe_int(id_raw, "transaction.id")?;
        let id = id_raw.try_into().map_err(|e: _| format!("{e}"))?;
        let date = parse_strict_date!(&self.date, "transaction.date");
        let postings = self
            .postings
            .into_iter()
            .map(PostingInput::into_raw)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(RawTransaction {
            id,
            date,
            kind: self.kind.into(),
            status: self.status.into(),
            seq: self.seq.map(|SafeI64(v)| v),
            project: self.project,
            tags: self.tags,
            memo: self.memo,
            postings,
        })
    }
}

/// Request payload for `Transactions.upsert`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct UpsertTransactionRequestInput {
    pub expected_version: SafeU64,
    pub input: TransactionInput,
}

/// Refund pairing metadata referencing business posting indices (excluding auto-trading legs).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct RefundRequestInput {
    pub source_id: SafeU64,
    pub source_posting_index: u32,
    pub refund_posting_index: u32,
}

impl From<RefundRequestInput> for RefundRequest {
    fn from(r: RefundRequestInput) -> Self {
        Self {
            source_id: r.source_id.0,
            source_posting_index: r.source_posting_index,
            refund_posting_index: r.refund_posting_index,
        }
    }
}

/// Batch transaction creation payload (supports optional atomic refund or source transaction update).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct CreateTransactionsBatchInput {
    pub refund: Option<RefundRequestInput>,
    pub source_tx_update: Option<TransactionInput>,
    pub transactions: Vec<TransactionInput>,
    pub description: Option<String>,
}

/// Request payload for `Transactions.createBatch`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct CreateTransactionsBatchRequestInput {
    pub expected_version: SafeU64,
    pub input: CreateTransactionsBatchInput,
}

/// Request payload for `Transactions.delete`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct DeleteTransactionRequestInput {
    pub expected_version: SafeU64,
    pub id: SafeU64,
}

/// Input payload for `Transactions.createBalanceAssertion`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BalanceAssertionInput {
    pub id: Option<SafeU64>,
    pub date: String,
    pub account: String,
    pub amount: String,
    pub currency: String,
}

impl BalanceAssertionInput {
    fn into_raw(self) -> Result<RawBalanceAssertion, String> {
        let id_raw = self.id.map(|SafeU64(v)| v).unwrap_or(0);
        validate_safe_int(id_raw, "balanceAssertion.id")?;
        let id = id_raw.try_into().map_err(|e: _| format!("{e}"))?;
        let date = parse_strict_date!(&self.date, "balanceAssertion.date");
        let amount = self
            .amount
            .parse()
            .map_err(|e| format!("invalid balance assertion amount '{}': {e}", self.amount))?;
        Ok(RawBalanceAssertion {
            id,
            date,
            account: self.account,
            amount,
            currency: self.currency,
        })
    }
}

/// Request payload for `Transactions.deleteBalanceAssertion`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct DeleteBalanceAssertionRequestInput {
    pub id: SafeU64,
    pub expected_version: Option<SafeU64>,
}

/// Posting text row for `Transactions.autoBalancePostings` draft balancing.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct AutoBalancePostingInput {
    pub amount: String,
    pub currency: String,
}

/// Untagged request union for `Transactions.autoBalancePostings` (draft auto-balance or exchange preflight).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoBalanceRequestInput {
    ExchangePreflight {
        exchange_preflight: Vec<PostingInput>,
    },
    Draft {
        postings: Vec<AutoBalancePostingInput>,
        target_index: u32,
        kind: RegisterTxKind,
    },
}

const AUTO_BALANCE_EXCHANGE_KEYS: &[&str] = &["exchangePreflight"];
const AUTO_BALANCE_DRAFT_KEYS: &[&str] = &["postings", "targetIndex", "kind"];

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
        let keys = value.keys()?;
        if keys.iter().any(|k| k == "exchangePreflight") {
            reject_unknown_keys(value, AUTO_BALANCE_EXCHANGE_KEYS)?;
            Ok(Self::ExchangePreflight {
                exchange_preflight: read_required_field(value, "exchangePreflight")?,
            })
        } else {
            reject_unknown_keys(value, AUTO_BALANCE_DRAFT_KEYS)?;
            Ok(Self::Draft {
                postings: read_required_field(value, "postings")?,
                target_index: read_required_field(value, "targetIndex")?,
                kind: read_required_field(value, "kind")?,
            })
        }
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        match self {
            Self::ExchangePreflight { exchange_preflight } => {
                host.set_field(
                    obj,
                    "exchangePreflight",
                    exchange_preflight.to_js(host)?.into_raw(),
                )?;
            }
            Self::Draft {
                postings,
                target_index,
                kind,
            } => {
                host.set_field(obj, "postings", postings.to_js(host)?.into_raw())?;
                host.set_field(obj, "targetIndex", target_index.to_js(host)?.into_raw())?;
                host.set_field(obj, "kind", kind.to_js(host)?.into_raw())?;
            }
        }
        Ok(owned)
    }
}

impl AutoBalanceRequestInput {
    fn into_dto(self) -> Result<AutoBalanceRequestDto, String> {
        match self {
            Self::ExchangePreflight { exchange_preflight } => Ok(AutoBalanceRequestDto::Exchange {
                exchange_preflight: exchange_preflight
                    .into_iter()
                    .map(PostingInput::into_raw)
                    .collect::<Result<Vec<_>, _>>()?,
            }),
            Self::Draft {
                postings,
                target_index,
                kind,
            } => Ok(AutoBalanceRequestDto::Draft(AutoBalanceDraftDto {
                postings: postings
                    .into_iter()
                    .map(|p| AutoBalancePostingInputDto {
                        amount: p.amount,
                        currency: p.currency,
                    })
                    .collect(),
                target_index,
                kind: kind.into(),
            })),
        }
    }
}

/// Discriminated result returned by `Transactions.autoBalancePostings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoBalanceOutcome {
    ExchangePreview { postings: Vec<RegisterPosting> },
    Filled { currency: String, amount: String },
    SwitchExchange,
    Noop,
    Error { message: String },
}

impl From<AutoBalanceOutcomeDto> for AutoBalanceOutcome {
    fn from(dto: AutoBalanceOutcomeDto) -> Self {
        match dto {
            AutoBalanceOutcomeDto::ExchangePreview { postings } => Self::ExchangePreview {
                postings: postings.into_iter().map(Into::into).collect(),
            },
            AutoBalanceOutcomeDto::Filled { currency, amount } => Self::Filled {
                currency,
                amount: amount.0,
            },
            AutoBalanceOutcomeDto::SwitchExchange => Self::SwitchExchange,
            AutoBalanceOutcomeDto::Noop => Self::Noop,
            AutoBalanceOutcomeDto::Error { message } => Self::Error { message },
        }
    }
}

impl JsValue for AutoBalanceOutcome {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("AutoBalanceOutcome", |types| {
                let posting = RegisterPosting::ts_type(types);
                format!(
                    "/** Discriminated result returned by `Transactions.autoBalancePostings`. */\n\
                     export type AutoBalanceOutcome =\n\
                     \x20 | {{ kind: \"exchange-preview\"; postings: {posting}[] }}\n\
                     \x20 | {{ kind: \"filled\"; currency: string; amount: string }}\n\
                     \x20 | {{ kind: \"switch-exchange\" }}\n\
                     \x20 | {{ kind: \"noop\" }}\n\
                     \x20 | {{ kind: \"error\"; message: string }};"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("AutoBalanceOutcome is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        match self {
            Self::ExchangePreview { postings } => {
                host.set_field(
                    obj,
                    "kind",
                    "exchange-preview".to_owned().to_js(host)?.into_raw(),
                )?;
                host.set_field(obj, "postings", postings.to_js(host)?.into_raw())?;
            }
            Self::Filled { currency, amount } => {
                host.set_field(obj, "kind", "filled".to_owned().to_js(host)?.into_raw())?;
                host.set_field(obj, "currency", currency.to_js(host)?.into_raw())?;
                host.set_field(obj, "amount", amount.to_js(host)?.into_raw())?;
            }
            Self::SwitchExchange => {
                host.set_field(
                    obj,
                    "kind",
                    "switch-exchange".to_owned().to_js(host)?.into_raw(),
                )?;
            }
            Self::Noop => {
                host.set_field(obj, "kind", "noop".to_owned().to_js(host)?.into_raw())?;
            }
            Self::Error { message } => {
                host.set_field(obj, "kind", "error".to_owned().to_js(host)?.into_raw())?;
                host.set_field(obj, "message", message.to_js(host)?.into_raw())?;
            }
        }
        Ok(owned)
    }
}

// ---------------------------------------------------------------------------
// Transactions & History Modules
// ---------------------------------------------------------------------------

/// Typed in-process transaction, balance-assertion, and auto-balance module.
#[module]
pub struct Transactions;

#[module]
impl Transactions {
    /// Create or update a single transaction with `expectedVersion` write-lock validation.
    pub fn upsert(
        request: UpsertTransactionRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let raw = request.input.into_raw()?;
        let result = host.upsert_transaction(request.expected_version.0, raw)?;
        MutationResult::try_from(result)
    }

    /// Create a batch of transactions (including refund links or source transaction update) atomically.
    pub fn create_batch(
        request: CreateTransactionsBatchRequestInput,
        sys: System,
    ) -> Result<BatchMutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = CreateTransactionsBatchInputDto {
            refund: request.input.refund.map(Into::into),
            source_tx_update: request
                .input
                .source_tx_update
                .map(TransactionInput::into_raw)
                .transpose()?,
            transactions: request
                .input
                .transactions
                .into_iter()
                .map(TransactionInput::into_raw)
                .collect::<Result<Vec<_>, _>>()?,
            description: request.input.description,
        };
        let result = host.create_transactions_batch(request.expected_version.0, dto)?;
        BatchMutationResult::try_from(result)
    }

    /// Delete a transaction by ID with `expectedVersion` write-lock validation.
    pub fn delete(
        request: DeleteTransactionRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let result = host.delete_transaction(request.expected_version.0, request.id.0)?;
        MutationResult::try_from(result)
    }

    /// Create an end-of-day balance assertion, optionally guarded by `expectedVersion`.
    pub fn create_balance_assertion(
        input: BalanceAssertionInput,
        expected_version: Option<SafeU64>,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let raw = input.into_raw()?;
        let result =
            host.create_balance_assertion_checked(raw, expected_version.map(|SafeU64(v)| v))?;
        MutationResult::try_from(result)
    }

    /// Delete a balance assertion by ID, optionally guarded by `expectedVersion`.
    pub fn delete_balance_assertion(
        request: DeleteBalanceAssertionRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let result = host.delete_balance_assertion_checked(
            request.id.0,
            request.expected_version.map(|SafeU64(v)| v),
        )?;
        MutationResult::try_from(result)
    }

    /// Auto-balance a transaction draft or preflight multi-currency exchange trading legs.
    pub fn auto_balance_postings(
        request: AutoBalanceRequestInput,
        sys: System,
    ) -> Result<AutoBalanceOutcome, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = request.into_dto()?;
        Ok(host.auto_balance_postings(dto)?.into())
    }
}

/// Typed in-process undo/redo history module.
#[module]
pub struct History;

#[module]
impl History {
    /// Undo the most recent committed workspace mutation.
    pub fn undo(sys: System) -> Result<UndoRedoResult, String> {
        let host = ensure_host(sys.data_dir)?;
        UndoRedoResult::try_from(host.undo_last_action()?)
    }

    /// Redo the most recently undone workspace mutation.
    pub fn redo(sys: System) -> Result<UndoRedoResult, String> {
        let host = ensure_host(sys.data_dir)?;
        UndoRedoResult::try_from(host.redo_last_action()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        LedgerBridge, WorkspaceSwitchOutcome,
        tests::{futures_block_on, lock_bridge},
        workspace::Workspace,
    };
    use ledger_app::dto::JS_MAX_SAFE_INTEGER;
    use nsh_core::element::{from_json, to_json};
    use serde_json::json;
    use std::fs;

    include!("../../../tests/fixtures/nsh.rs");

    #[test]
    fn t10_input_validation_rejects_unknown_keys_unsafe_ids_and_malformed_dates() {
        assert!(
            from_json::<UpsertTransactionRequestInput>(&json!({
                "expectedVersion": JS_MAX_SAFE_INTEGER + 1,
                "input": { "date": "2026-05-14", "postings": [] },
            }))
            .is_err()
        );
        assert!(
            from_json::<UpsertTransactionRequestInput>(&json!({
                "expectedVersion": 1,
                "input": { "date": "2026-05-14", "postings": [], "unknown": true },
            }))
            .unwrap_err()
            .0
            .contains("unknown field `unknown`")
        );
        assert!(
            from_json::<PostingInput>(&json!({
                "account": "Assets:Cash",
                "amount": "-10",
                "currency": "CNY",
                "tags": null,
            }))
            .is_err()
        );
        assert!(
            from_json::<AutoBalanceRequestInput>(&json!({
                "exchangePreflight": [],
                "extra": 1,
            }))
            .unwrap_err()
            .0
            .contains("unknown field `extra`")
        );
        let bad_date: BalanceAssertionInput = from_json(&json!({
            "date": "2026-5-1",
            "account": "Assets:Cash",
            "amount": "10",
            "currency": "CNY",
        }))
        .unwrap();
        assert!(bad_date.into_raw().is_err());
    }

    #[test]
    fn t10_transactions_history_and_workspace_lifecycle_round_trip() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, second) = baseline_roots(&tmp);
        let pref = tmp.path().join("prefs.json");

        // 1. Workspace.openAt + Workspace.reload + restore warning.
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        assert!(Workspace::take_restore_warning().is_none());
        let reloaded = Workspace::reload(System::default()).unwrap();
        assert_eq!(reloaded.tx_count, 4);
        let v0 = reloaded.snapshot_version.0;

        // 2. Transactions.autoBalancePostings (both draft fill & exchange preflight).
        let filled = Transactions::auto_balance_postings(
            from_json(&json!({
                "postings": [
                    { "amount": "-25.50", "currency": "CNY" },
                    { "amount": "", "currency": "CNY" }
                ],
                "targetIndex": 1,
                "kind": "standard",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(
            to_json(&filled).unwrap(),
            json!({ "kind": "filled", "currency": "CNY", "amount": "25.50" })
        );

        let ex = Transactions::auto_balance_postings(
            from_json(&json!({
                "exchangePreflight": [
                    { "account": "Assets:Cash", "amount": "-70", "currency": "CNY" },
                    { "account": "Assets:Cash", "amount": "10", "currency": "USD" }
                ]
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert!(matches!(ex, AutoBalanceOutcome::ExchangePreview { ref postings } if postings.len() == 4));

        // 3. Create transaction + stale-version conflict rejection + edit + delete.
        let created = Transactions::upsert(
            from_json(&json!({
                "expectedVersion": v0,
                "input": {
                    "id": null,
                    "date": "2026-05-18",
                    "kind": "standard",
                    "status": "cleared",
                    "memo": "Typed coffee",
                    "postings": [
                        { "account": "Expenses:Food", "amount": "18.00", "currency": "CNY" },
                        { "account": "Assets:Cash", "amount": "-18.00", "currency": "CNY" }
                    ]
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let tx_id = created.entity_id.expect("created entity id").0;
        let v1 = created.snapshot_version.0;
        assert!(v1 > v0);
        assert_eq!(created.summary.tx_count, 5);

        // Stale version rejected without mutating ledger.
        let stale_err = Transactions::upsert(
            from_json(&json!({
                "expectedVersion": v0,
                "input": {
                    "id": tx_id,
                    "date": "2026-05-18",
                    "memo": "Should fail",
                    "postings": [
                        { "account": "Expenses:Food", "amount": "18.00", "currency": "CNY" },
                        { "account": "Assets:Cash", "amount": "-18.00", "currency": "CNY" }
                    ]
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_err.contains("STALE_SNAPSHOT"));

        // 4. Refund batch linking back to created transaction.
        let refund_batch = Transactions::create_batch(
            from_json(&json!({
                "expectedVersion": v1,
                "input": {
                    "refund": {
                        "sourceId": tx_id,
                        "sourcePostingIndex": 0,
                        "refundPostingIndex": 0
                    },
                    "transactions": [{
                        "id": null,
                        "date": "2026-05-19",
                        "memo": "Refund coffee",
                        "postings": [
                            { "account": "Expenses:Food", "amount": "-18.00", "currency": "CNY" },
                            { "account": "Assets:Cash", "amount": "18.00", "currency": "CNY" }
                        ]
                    }]
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(refund_batch.entity_ids.len(), 1);
        assert_eq!(refund_batch.updated_source_id, Some(SafeU64(tx_id)));
        let v2 = refund_batch.snapshot_version.0;
        assert!(v2 > v1);

        // 5. History.undo + History.redo.
        let undone = History::undo(System::default()).unwrap();
        assert!(undone.applied);
        assert_eq!(undone.summary.tx_count, 5);
        let redone = History::redo(System::default()).unwrap();
        assert!(redone.applied);
        assert_eq!(redone.summary.tx_count, 6);

        // 6. Balance assertion create + delete (unchecked + stale/checked expectedVersion).
        let v_before_ba = redone.summary.snapshot_version.0;
        let stale_ba_err = Transactions::create_balance_assertion(
            from_json(&json!({
                "date": "2026-05-20",
                "account": "Assets:Cash",
                "amount": "0",
                "currency": "CNY"
            }))
            .unwrap(),
            Some(SafeU64(v_before_ba.saturating_sub(1))),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_ba_err.contains("STALE_SNAPSHOT"));
        assert_eq!(
            Workspace::get_summary(System::default())
                .unwrap()
                .snapshot_version
                .0,
            v_before_ba
        );

        let ba = Transactions::create_balance_assertion(
            from_json(&json!({
                "date": "2026-05-20",
                "account": "Assets:Cash",
                "amount": "0",
                "currency": "CNY"
            }))
            .unwrap(),
            Some(SafeU64(v_before_ba)),
            System::default(),
        )
        .unwrap();
        let ba_id = ba.entity_id.expect("assertion id").0;
        let v_with_ba = ba.snapshot_version.0;
        assert!(v_with_ba > v_before_ba);

        let stale_ba_del_err = Transactions::delete_balance_assertion(
            from_json(&json!({ "id": ba_id, "expectedVersion": v_before_ba })).unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_ba_del_err.contains("STALE_SNAPSHOT"));
        assert_eq!(
            Workspace::get_summary(System::default())
                .unwrap()
                .balance_assertion_count,
            ba.summary.balance_assertion_count
        );

        let ba_del = Transactions::delete_balance_assertion(
            from_json(&json!({ "id": ba_id, "expectedVersion": v_with_ba })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v_after_ba = ba_del.snapshot_version.0;
        assert!(v_after_ba > v_with_ba);

        // Omitting expectedVersion remains backward-compatible.
        let ba_compat = Transactions::create_balance_assertion(
            from_json(&json!({
                "date": "2026-05-20",
                "account": "Assets:Cash",
                "amount": "0",
                "currency": "CNY"
            }))
            .unwrap(),
            None,
            System::default(),
        )
        .unwrap();
        let ba_compat_del = Transactions::delete_balance_assertion(
            from_json(&json!({ "id": ba_compat.entity_id.expect("assertion id").0 })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v_after_ba = ba_compat_del.snapshot_version.0;

        // 7. Delete transaction.
        let deleted = Transactions::delete(
            from_json(&json!({
                "expectedVersion": v_after_ba,
                "id": refund_batch.entity_ids[0].0,
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(deleted.summary.tx_count, 5);

        // 8. Workspace.switchOutcome + restore warning on invalid pref.
        let switched =
            crate::start_switch_workspace_outcome(Some(second.display().to_string()), None)
                .unwrap();
        assert_eq!(
            futures_block_on(switched).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );
        Workspace::reset();

        let cfg_dir = tmp.path().join("cfg");
        let data_dir = tmp.path().join("data");
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::write(cfg_dir.join("last-workspace.json"), "not json").unwrap();
        crate::init_with_explicit_override(data_dir, Some(cfg_dir), None).unwrap();
        let warning = Workspace::take_restore_warning();
        assert!(warning.is_some());
        assert!(Workspace::take_restore_warning().is_none());

        Workspace::reset();
        LedgerBridge::reset();
    }
}

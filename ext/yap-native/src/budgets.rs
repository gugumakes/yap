//! Typed in-process `Budgets` (15 methods) and `Projects` (6 methods) NSH modules.
//!
//! Calls `ledger_app::WorkspaceHost` directly without `dispatch_sync` or JSON
//! strings. Enforces strict unknown-key rejection, `null` vs `undefined` on
//! defaulted inputs, `SafeU64` safe-integer bounds, and exact decimal strings.

use std::collections::BTreeMap;

use ledger_app::{
    dto::{
        AccountOnBudgetUpdateDto, BudgetAllocationDto, BudgetAllocationFilterDto, BudgetCadence,
        BudgetCashActivityRequest, BudgetCashActivityResponse as BudgetCashActivityResponseDto,
        BudgetCashFlowRequest, BudgetCashFlowResponse as BudgetCashFlowResponseDto,
        BudgetCashMovementDto, BudgetCashPointDto, BudgetCashSeriesDto, BudgetImpact,
        BudgetPreview as BudgetPreviewDto, CloseProjectInputDto, ImpactPayload,
        PreviewCloseProjectInputDto, RawBudgetAllocation, RawBudgetEnvelope, RawProject,
        RawProjectBudgetCap, ResolutionFilter, ResolutionPage as ResolutionPageDto,
        ResolutionRequest, validate_safe_int,
    },
    mapper::{format_iso_date, parse_iso_date},
};
use ledger_core::{
    EntityId, ExactDecimal,
    budget::{
        AutoAllocateRule, BudgetLeg as CoreBudgetLeg, PartKind as CorePartKind,
        RawBudgetResolution as CoreRawBudgetResolution, ResolutionChange,
        ResolutionItem as CoreResolutionItem, ResolutionPart as CoreResolutionPart,
        ValueSource as CoreValueSource,
    },
};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

use crate::{
    ensure_host,
    reads::{
        BudgetEnvelopeEvaluation, BudgetOverview, BudgetOverviewRequestInput, ProjectStatus,
    },
    register::{
        SafeU64, read_defaulted_non_null_field, read_nullable_field, read_required_field,
        reject_unknown_keys,
    },
    transactions::{BatchMutationResult, MutationResult, TransactionInput},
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

fn parse_exact_decimal(raw: &str, field: &str) -> Result<ExactDecimal, String> {
    raw.parse()
        .map_err(|e| format!("invalid {field} decimal '{raw}': {e}"))
}

fn to_entity_id(value: u64, field: &str) -> Result<EntityId, String> {
    validate_safe_int(value, field)?;
    EntityId::try_from(value).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Cash Flow & Cash Activity DTOs
// ---------------------------------------------------------------------------

/// Request payload for `Budgets.getCashFlow`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetCashFlowRequestInput {
    pub as_of_date: String,
    pub expected_version: SafeU64,
    pub horizon: u32,
}

/// One dated 3-series cash point inside `BudgetCashSeries`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetCashPoint {
    pub date: String,
    #[prop(ts = "[string, string, string]")]
    pub values: Vec<String>,
}

impl From<BudgetCashPointDto> for BudgetCashPoint {
    fn from(dto: BudgetCashPointDto) -> Self {
        Self {
            date: dto.date,
            values: dto.values.into_iter().collect(),
        }
    }
}

/// Per-currency cash flow series inside `BudgetCashFlowResponse`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetCashSeries {
    pub currency: String,
    pub opening: String,
    pub points: Vec<BudgetCashPoint>,
}

impl From<BudgetCashSeriesDto> for BudgetCashSeries {
    fn from(dto: BudgetCashSeriesDto) -> Self {
        Self {
            currency: dto.currency,
            opening: dto.opening,
            points: dto.points.into_iter().map(Into::into).collect(),
        }
    }
}

/// Response returned by `Budgets.getCashFlow`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetCashFlowResponse {
    pub snapshot_version: SafeU64,
    pub as_of_date: String,
    pub series: Vec<BudgetCashSeries>,
}

impl TryFrom<BudgetCashFlowResponseDto> for BudgetCashFlowResponse {
    type Error = String;

    fn try_from(dto: BudgetCashFlowResponseDto) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            as_of_date: dto.as_of_date,
            series: dto.series.into_iter().map(Into::into).collect(),
        })
    }
}

/// Request payload for `Budgets.getCashActivity`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetCashActivityRequestInput {
    pub as_of_date: String,
    pub expected_version: SafeU64,
    pub horizon: u32,
    pub currency: String,
    pub offset: u32,
    pub limit: u32,
}

/// Single cash movement row inside `BudgetCashActivityResponse`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetCashMovement {
    pub date: String,
    #[prop(nullable)]
    pub transaction_id: Option<SafeU64>,
    pub name: String,
    pub amount: String,
    pub series: u32,
}

impl TryFrom<BudgetCashMovementDto> for BudgetCashMovement {
    type Error = String;

    fn try_from(dto: BudgetCashMovementDto) -> Result<Self, Self::Error> {
        Ok(Self {
            date: dto.date,
            transaction_id: dto
                .transaction_id
                .map(|id| SafeU64::new(id, "cashMovement.transactionId"))
                .transpose()?,
            name: dto.name,
            amount: dto.amount,
            series: dto.series,
        })
    }
}

/// Response returned by `Budgets.getCashActivity`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetCashActivityResponse {
    pub snapshot_version: SafeU64,
    pub as_of_date: String,
    pub total: u32,
    pub rows: Vec<BudgetCashMovement>,
}

impl TryFrom<BudgetCashActivityResponseDto> for BudgetCashActivityResponse {
    type Error = String;

    fn try_from(dto: BudgetCashActivityResponseDto) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            as_of_date: dto.as_of_date,
            total: dto.total,
            rows: dto
                .rows
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

// ---------------------------------------------------------------------------
// Budget Resolution & Impact Preview DTOs
// ---------------------------------------------------------------------------

/// Attribution kind of one budget resolution part.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum BudgetPartKind {
    #[default]
    Expense,
    Unbudgeted,
    Excluded,
    Refund,
    Inflow,
}

impl From<BudgetPartKind> for CorePartKind {
    fn from(value: BudgetPartKind) -> Self {
        match value {
            BudgetPartKind::Expense => Self::Expense,
            BudgetPartKind::Unbudgeted => Self::Unbudgeted,
            BudgetPartKind::Excluded => Self::Excluded,
            BudgetPartKind::Refund => Self::Refund,
            BudgetPartKind::Inflow => Self::Inflow,
        }
    }
}

impl From<CorePartKind> for BudgetPartKind {
    fn from(value: CorePartKind) -> Self {
        match value {
            CorePartKind::Expense => Self::Expense,
            CorePartKind::Unbudgeted => Self::Unbudgeted,
            CorePartKind::Excluded => Self::Excluded,
            CorePartKind::Refund => Self::Refund,
            CorePartKind::Inflow => Self::Inflow,
        }
    }
}

/// Source used to value a budget resolution part.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum BudgetValueSource {
    Payment,
    Expense,
    Manual,
    #[default]
    Pending,
}

impl From<BudgetValueSource> for CoreValueSource {
    fn from(value: BudgetValueSource) -> Self {
        match value {
            BudgetValueSource::Payment => Self::Payment,
            BudgetValueSource::Expense => Self::Expense,
            BudgetValueSource::Manual => Self::Manual,
            BudgetValueSource::Pending => Self::Pending,
        }
    }
}

impl From<CoreValueSource> for BudgetValueSource {
    fn from(value: CoreValueSource) -> Self {
        match value {
            CoreValueSource::Payment => Self::Payment,
            CoreValueSource::Expense => Self::Expense,
            CoreValueSource::Manual => Self::Manual,
            CoreValueSource::Pending => Self::Pending,
        }
    }
}

/// Single attribution part inside a budget resolution (shared by input & output).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetResolutionPart {
    #[prop(nullable)]
    pub id: Option<SafeU64>,
    pub kind: BudgetPartKind,
    #[prop(nullable)]
    pub envelope_id: Option<SafeU64>,
    #[prop(nullable)]
    pub payment_index: Option<u32>,
    #[prop(nullable)]
    pub expense_index: Option<u32>,
    #[prop(nullable)]
    pub paid_currency: Option<String>,
    #[prop(nullable)]
    pub paid_amount: Option<String>,
    #[prop(nullable)]
    pub expense_currency: Option<String>,
    #[prop(nullable)]
    pub expense_amount: Option<String>,
    #[prop(nullable)]
    pub target_currency: Option<String>,
    #[prop(nullable)]
    pub target_amount: Option<String>,
    pub value_source: BudgetValueSource,
    pub settled: bool,
    #[prop(nullable)]
    pub original_transaction_id: Option<SafeU64>,
    #[prop(nullable)]
    pub original_part_id: Option<SafeU64>,
    #[prop(nullable)]
    pub reversed_paid_amount: Option<String>,
}

impl BudgetResolutionPart {
    fn into_core(self) -> Result<CoreResolutionPart, String> {
        Ok(CoreResolutionPart {
            id: self
                .id
                .map(|SafeU64(v)| to_entity_id(v, "resolutionPart.id"))
                .transpose()?,
            kind: self.kind.into(),
            envelope_id: self
                .envelope_id
                .map(|SafeU64(v)| to_entity_id(v, "resolutionPart.envelopeId"))
                .transpose()?,
            payment_index: self.payment_index.map(|i| i as usize),
            expense_index: self.expense_index.map(|i| i as usize),
            paid_currency: self.paid_currency,
            paid_amount: self
                .paid_amount
                .as_deref()
                .map(|s| parse_exact_decimal(s, "resolutionPart.paidAmount"))
                .transpose()?,
            expense_currency: self.expense_currency,
            expense_amount: self
                .expense_amount
                .as_deref()
                .map(|s| parse_exact_decimal(s, "resolutionPart.expenseAmount"))
                .transpose()?,
            target_currency: self.target_currency,
            target_amount: self
                .target_amount
                .as_deref()
                .map(|s| parse_exact_decimal(s, "resolutionPart.targetAmount"))
                .transpose()?,
            value_source: self.value_source.into(),
            settled: self.settled,
            original_transaction_id: self
                .original_transaction_id
                .map(|SafeU64(v)| to_entity_id(v, "resolutionPart.originalTransactionId"))
                .transpose()?,
            original_part_id: self
                .original_part_id
                .map(|SafeU64(v)| to_entity_id(v, "resolutionPart.originalPartId"))
                .transpose()?,
            reversed_paid_amount: self
                .reversed_paid_amount
                .as_deref()
                .map(|s| parse_exact_decimal(s, "resolutionPart.reversedPaidAmount"))
                .transpose()?,
        })
    }
}

impl TryFrom<CoreResolutionPart> for BudgetResolutionPart {
    type Error = String;

    fn try_from(p: CoreResolutionPart) -> Result<Self, Self::Error> {
        let to_u32 = |opt: Option<usize>, field: &str| {
            opt.map(|i| u32::try_from(i).map_err(|_| format!("{field} exceeds u32")))
                .transpose()
        };
        Ok(Self {
            id: p
                .id
                .map(|id| SafeU64::new(id.raw(), "resolutionPart.id"))
                .transpose()?,
            kind: p.kind.into(),
            envelope_id: p
                .envelope_id
                .map(|id| SafeU64::new(id.raw(), "resolutionPart.envelopeId"))
                .transpose()?,
            payment_index: to_u32(p.payment_index, "resolutionPart.paymentIndex")?,
            expense_index: to_u32(p.expense_index, "resolutionPart.expenseIndex")?,
            paid_currency: p.paid_currency,
            paid_amount: p.paid_amount.map(|v| v.to_wire().0),
            expense_currency: p.expense_currency,
            expense_amount: p.expense_amount.map(|v| v.to_wire().0),
            target_currency: p.target_currency,
            target_amount: p.target_amount.map(|v| v.to_wire().0),
            value_source: p.value_source.into(),
            settled: p.settled,
            original_transaction_id: p
                .original_transaction_id
                .map(|id| SafeU64::new(id.raw(), "resolutionPart.originalTransactionId"))
                .transpose()?,
            original_part_id: p
                .original_part_id
                .map(|id| SafeU64::new(id.raw(), "resolutionPart.originalPartId"))
                .transpose()?,
            reversed_paid_amount: p.reversed_paid_amount.map(|v| v.to_wire().0),
        })
    }
}

/// Payment or expense leg exposed on a `BudgetResolutionItem`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetLeg {
    pub index: u32,
    pub account: String,
    pub currency: String,
    pub amount: String,
    pub candidates: Vec<SafeU64>,
    pub links: Vec<String>,
}

impl TryFrom<CoreBudgetLeg> for BudgetLeg {
    type Error = String;

    fn try_from(leg: CoreBudgetLeg) -> Result<Self, Self::Error> {
        let index = u32::try_from(leg.index).map_err(|_| "budgetLeg.index exceeds u32")?;
        let candidates = leg
            .candidates
            .into_iter()
            .map(|id| SafeU64::new(id.raw(), "budgetLeg.candidates"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            index,
            account: leg.account,
            currency: leg.currency,
            amount: leg.amount.to_wire().0,
            candidates,
            links: leg.links,
        })
    }
}

/// Persisted resolution history revision entry.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetResolutionRecord {
    pub id: SafeU64,
    pub date: String,
    pub transaction_id: SafeU64,
    pub source_hash: String,
    pub parts: Vec<BudgetResolutionPart>,
}

impl TryFrom<CoreRawBudgetResolution> for BudgetResolutionRecord {
    type Error = String;

    fn try_from(rec: CoreRawBudgetResolution) -> Result<Self, Self::Error> {
        Ok(Self {
            id: SafeU64::new(rec.id.raw(), "resolution.id")?,
            date: format_iso_date(rec.date),
            transaction_id: SafeU64::new(rec.transaction_id.raw(), "resolution.transactionId")?,
            source_hash: rec.source_hash,
            parts: rec
                .parts
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// One transaction's resolution state inside `BudgetResolutionPage`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetResolutionItem {
    pub transaction_id: SafeU64,
    pub date: String,
    pub source_hash: String,
    pub payments: Vec<BudgetLeg>,
    pub expenses: Vec<BudgetLeg>,
    pub parts: Vec<BudgetResolutionPart>,
    pub statuses: Vec<String>,
    pub history: Vec<BudgetResolutionRecord>,
    #[prop(nullable)]
    pub conflict: Option<String>,
    pub refunded: BTreeMap<String, String>,
}

impl TryFrom<CoreResolutionItem> for BudgetResolutionItem {
    type Error = String;

    fn try_from(item: CoreResolutionItem) -> Result<Self, Self::Error> {
        let refunded = item
            .refunded
            .into_iter()
            .map(|(id, amount)| {
                let id = SafeU64::new(id.raw(), "resolutionItem.refunded")?;
                Ok((id.0.to_string(), amount.to_wire().0))
            })
            .collect::<Result<BTreeMap<_, _>, String>>()?;
        Ok(Self {
            transaction_id: SafeU64::new(item.transaction_id.raw(), "resolutionItem.transactionId")?,
            date: format_iso_date(item.date),
            source_hash: item.source_hash,
            payments: item
                .payments
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            expenses: item
                .expenses
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            parts: item
                .parts
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            statuses: item.statuses,
            history: item
                .history
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
            conflict: item.conflict,
            refunded,
        })
    }
}

/// Filter input for `Budgets.getResolutionItems`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetResolutionFilterInput {
    pub pending: Option<bool>,
    pub history_envelope_ids: Option<Vec<SafeU64>>,
    pub refund_for: Option<SafeU64>,
    pub as_of_date: String,
    pub envelope_id: Option<SafeU64>,
    pub transaction_id: Option<SafeU64>,
    pub status: Option<String>,
    pub offset: Option<u32>,
    pub limit: Option<u32>,
}

/// Paginated resolution items returned by `Budgets.getResolutionItems`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetResolutionPage {
    pub memos: BTreeMap<String, String>,
    pub matched_total: u32,
    pub pending_count: u32,
    pub snapshot_version: SafeU64,
    pub as_of_date: String,
    pub total: u32,
    pub items: Vec<BudgetResolutionItem>,
}

impl TryFrom<ResolutionPageDto> for BudgetResolutionPage {
    type Error = String;

    fn try_from(dto: ResolutionPageDto) -> Result<Self, Self::Error> {
        let memos = dto
            .memos
            .into_iter()
            .map(|(id, memo)| {
                let id = SafeU64::new(id, "resolutionPage.memos")?;
                Ok((id.0.to_string(), memo))
            })
            .collect::<Result<BTreeMap<_, _>, String>>()?;
        Ok(Self {
            memos,
            matched_total: u32::try_from(dto.matched_total)
                .map_err(|_| "matchedTotal exceeds u32")?,
            pending_count: u32::try_from(dto.pending_count)
                .map_err(|_| "pendingCount exceeds u32")?,
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            as_of_date: dto.as_of_date,
            total: u32::try_from(dto.total).map_err(|_| "total exceeds u32")?,
            items: dto
                .items
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// Single resolution revision change inside `BudgetResolutionRequestInput`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetResolutionChangeInput {
    pub transaction_id: SafeU64,
    pub effective_date: String,
    pub source_hash: String,
    pub parts: Vec<BudgetResolutionPart>,
}

/// Request payload for `Budgets.previewResolution` and `Budgets.applyResolution`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetResolutionRequestInput {
    pub expected_version: SafeU64,
    pub as_of_date: String,
    pub changes: Vec<BudgetResolutionChangeInput>,
}

impl BudgetResolutionRequestInput {
    fn into_core(self) -> Result<ResolutionRequest, String> {
        let as_of_date = parse_strict_date!(&self.as_of_date, "asOfDate");
        let changes = self
            .changes
            .into_iter()
            .map(|c| {
                let transaction_id = to_entity_id(c.transaction_id.0, "change.transactionId")?;
                let effective_date = parse_strict_date!(&c.effective_date, "change.effectiveDate");
                let parts = c
                    .parts
                    .into_iter()
                    .map(BudgetResolutionPart::into_core)
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(ResolutionChange {
                    transaction_id,
                    effective_date,
                    source_hash: c.source_hash,
                    parts,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(ResolutionRequest {
            expected_version: self.expected_version.0,
            as_of_date,
            changes,
        })
    }
}

/// Before/after preview returned by `Budgets.previewResolution` and `Budgets.previewImpact`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetPreview {
    pub snapshot_version: SafeU64,
    pub as_of_date: String,
    pub before: BudgetOverview,
    pub after: BudgetOverview,
    pub affected: Vec<SafeU64>,
}

impl TryFrom<BudgetPreviewDto> for BudgetPreview {
    type Error = String;

    fn try_from(dto: BudgetPreviewDto) -> Result<Self, Self::Error> {
        let affected = dto
            .affected
            .into_iter()
            .map(|id| SafeU64::new(id, "budgetPreview.affected"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            as_of_date: dto.as_of_date,
            before: dto.before.try_into()?,
            after: dto.after.try_into()?,
            affected,
        })
    }
}

// ---------------------------------------------------------------------------
// Envelope, Allocation, Account-on-Budget, and Impact Inputs
// ---------------------------------------------------------------------------

/// Input for one account's on-budget toggle.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct AccountOnBudgetUpdateInput {
    pub name: String,
    pub on_budget: bool,
}

impl From<AccountOnBudgetUpdateInput> for AccountOnBudgetUpdateDto {
    fn from(u: AccountOnBudgetUpdateInput) -> Self {
        Self {
            name: u.name,
            on_budget: u.on_budget,
        }
    }
}

/// Automatic funding rule input for a periodic budget envelope.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct AutoAllocateRuleInput {
    pub from: String,
    pub target: Option<String>,
}

impl AutoAllocateRuleInput {
    fn into_core(self) -> Result<AutoAllocateRule, String> {
        let from = parse_strict_date!(&self.from, "autoAllocateRule.from");
        let target = self
            .target
            .as_deref()
            .map(|s| parse_exact_decimal(s, "autoAllocateRule.target"))
            .transpose()?;
        Ok(AutoAllocateRule { from, target })
    }
}

/// Tagged cadence schedule input for creating/updating a budget envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BudgetCadenceInput {
    Total {
        start: Option<String>,
        end: Option<String>,
    },
    Days {
        count: u32,
        anchor: String,
    },
    Weeks {
        count: u32,
        anchor: String,
    },
    Months {
        count: u32,
        anchor: String,
    },
    Years {
        count: u32,
        anchor: String,
    },
}

const CADENCE_TOTAL_KEYS: &[&str] = &["kind", "start", "end"];
const CADENCE_PERIODIC_KEYS: &[&str] = &["kind", "count", "anchor"];

impl JsValue for BudgetCadenceInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("BudgetCadenceInput", |_| {
                "/** Tagged cadence schedule input for creating/updating a budget envelope. */\n\
                 export type BudgetCadenceInput =\n\
                 \x20 | { kind: \"total\"; start?: string | null; end?: string | null }\n\
                 \x20 | { kind: \"days\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"weeks\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"months\"; count: number; anchor: string }\n\
                 \x20 | { kind: \"years\"; count: number; anchor: string };"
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
        let kind: String = read_required_field(value, "kind")?;
        match kind.as_str() {
            "total" => {
                reject_unknown_keys(value, CADENCE_TOTAL_KEYS)?;
                Ok(Self::Total {
                    start: read_nullable_field(value, "start")?,
                    end: read_nullable_field(value, "end")?,
                })
            }
            "days" | "weeks" | "months" | "years" => {
                reject_unknown_keys(value, CADENCE_PERIODIC_KEYS)?;
                let count = read_required_field(value, "count")?;
                let anchor = read_required_field(value, "anchor")?;
                Ok(match kind.as_str() {
                    "days" => Self::Days { count, anchor },
                    "weeks" => Self::Weeks { count, anchor },
                    "months" => Self::Months { count, anchor },
                    "years" => Self::Years { count, anchor },
                    _ => unreachable!(),
                })
            }
            _ => Err(PropError(format!(
                "`kind`: expected one of \"total\" | \"days\" | \"weeks\" | \"months\" | \"years\", got {kind:?}"
            ))),
        }
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        match self {
            Self::Total { start, end } => {
                host.set_field(obj, "kind", "total".to_owned().to_js(host)?.into_raw())?;
                if let Some(s) = start {
                    host.set_field(obj, "start", s.to_js(host)?.into_raw())?;
                }
                if let Some(e) = end {
                    host.set_field(obj, "end", e.to_js(host)?.into_raw())?;
                }
            }
            Self::Days { count, anchor }
            | Self::Weeks { count, anchor }
            | Self::Months { count, anchor }
            | Self::Years { count, anchor } => {
                let kind = match self {
                    Self::Days { .. } => "days",
                    Self::Weeks { .. } => "weeks",
                    Self::Months { .. } => "months",
                    Self::Years { .. } => "years",
                    Self::Total { .. } => unreachable!(),
                };
                host.set_field(obj, "kind", kind.to_owned().to_js(host)?.into_raw())?;
                host.set_field(obj, "count", count.to_js(host)?.into_raw())?;
                host.set_field(obj, "anchor", anchor.to_js(host)?.into_raw())?;
            }
        }
        Ok(owned)
    }
}

impl BudgetCadenceInput {
    fn into_core(self) -> Result<BudgetCadence, String> {
        Ok(match self {
            Self::Total { start, end } => BudgetCadence::Total {
                start: start
                    .as_deref()
                    .map(|s| Ok::<_, String>(parse_strict_date!(s, "cadence.start")))
                    .transpose()?,
                end: end
                    .as_deref()
                    .map(|s| Ok::<_, String>(parse_strict_date!(s, "cadence.end")))
                    .transpose()?,
            },
            Self::Days { count, anchor } => BudgetCadence::Days {
                count,
                anchor: parse_strict_date!(&anchor, "cadence.anchor"),
            },
            Self::Weeks { count, anchor } => BudgetCadence::Weeks {
                count,
                anchor: parse_strict_date!(&anchor, "cadence.anchor"),
            },
            Self::Months { count, anchor } => BudgetCadence::Months {
                count,
                anchor: parse_strict_date!(&anchor, "cadence.anchor"),
            },
            Self::Years { count, anchor } => BudgetCadence::Years {
                count,
                anchor: parse_strict_date!(&anchor, "cadence.anchor"),
            },
        })
    }
}

/// Envelope input payload for `Budgets.upsertEnvelope` and `Budgets.previewImpact`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetEnvelopeInput {
    pub id: Option<SafeU64>,
    pub name: String,
    pub project: Option<String>,
    pub currency: String,
    pub categories: Vec<String>,
    pub match_all_outflows: bool,
    pub cadence: BudgetCadenceInput,
    pub target: String,
    pub archived: bool,
    pub auto_allocate_rules: Vec<AutoAllocateRuleInput>,
    pub archived_at: Option<String>,
}

const ENVELOPE_INPUT_KEYS: &[&str] = &[
    "id",
    "name",
    "project",
    "currency",
    "categories",
    "matchAllOutflows",
    "cadence",
    "target",
    "archived",
    "autoAllocateRules",
    "archivedAt",
];

impl JsValue for BudgetEnvelopeInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("BudgetEnvelopeInput", |types| {
                let cadence = BudgetCadenceInput::ts_type(types);
                let rule = AutoAllocateRuleInput::ts_type(types);
                format!(
                    "/** Envelope input payload for `Budgets.upsertEnvelope` and `Budgets.previewImpact`. */\n\
                     export interface BudgetEnvelopeInput {{\n\
                     \x20 id?: number | null;\n\
                     \x20 name: string;\n\
                     \x20 project?: string | null;\n\
                     \x20 currency: string;\n\
                     \x20 categories?: string[];\n\
                     \x20 matchAllOutflows?: boolean;\n\
                     \x20 cadence: {cadence};\n\
                     \x20 target: string;\n\
                     \x20 archived?: boolean;\n\
                     \x20 autoAllocateRules?: {rule}[];\n\
                     \x20 archivedAt?: string | null;\n\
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
        reject_unknown_keys(value, ENVELOPE_INPUT_KEYS)?;
        Ok(Self {
            id: read_nullable_field(value, "id")?,
            name: read_required_field(value, "name")?,
            project: read_nullable_field(value, "project")?,
            currency: read_required_field(value, "currency")?,
            categories: read_defaulted_non_null_field(value, "categories", Vec::new)?,
            match_all_outflows: read_defaulted_non_null_field(
                value,
                "matchAllOutflows",
                || false,
            )?,
            cadence: read_required_field(value, "cadence")?,
            target: read_required_field(value, "target")?,
            archived: read_defaulted_non_null_field(value, "archived", || false)?,
            auto_allocate_rules: read_defaulted_non_null_field(
                value,
                "autoAllocateRules",
                Vec::new,
            )?,
            archived_at: read_nullable_field(value, "archivedAt")?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "id", self.id.to_js(host)?.into_raw())?;
        host.set_field(obj, "name", self.name.to_js(host)?.into_raw())?;
        host.set_field(obj, "project", self.project.to_js(host)?.into_raw())?;
        host.set_field(obj, "currency", self.currency.to_js(host)?.into_raw())?;
        host.set_field(obj, "categories", self.categories.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "matchAllOutflows",
            self.match_all_outflows.to_js(host)?.into_raw(),
        )?;
        host.set_field(obj, "cadence", self.cadence.to_js(host)?.into_raw())?;
        host.set_field(obj, "target", self.target.to_js(host)?.into_raw())?;
        host.set_field(obj, "archived", self.archived.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "autoAllocateRules",
            self.auto_allocate_rules.to_js(host)?.into_raw(),
        )?;
        if let Some(ref at) = self.archived_at {
            host.set_field(obj, "archivedAt", at.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

impl BudgetEnvelopeInput {
    fn into_raw(self) -> Result<RawBudgetEnvelope, String> {
        let id = to_entity_id(self.id.map(|SafeU64(v)| v).unwrap_or(0), "envelope.id")?;
        let cadence = self.cadence.into_core()?;
        let target = parse_exact_decimal(&self.target, "envelope.target")?;
        let auto_allocate_rules = self
            .auto_allocate_rules
            .into_iter()
            .map(AutoAllocateRuleInput::into_core)
            .collect::<Result<Vec<_>, _>>()?;
        let archived_at = self
            .archived_at
            .as_deref()
            .map(|s| Ok::<_, String>(parse_strict_date!(s, "envelope.archivedAt")))
            .transpose()?;
        Ok(RawBudgetEnvelope {
            id,
            name: self.name,
            project: self.project,
            currency: self.currency,
            categories: self.categories,
            match_all_outflows: self.match_all_outflows,
            cadence,
            target,
            archived: self.archived,
            auto_allocate_rules,
            archived_at,
        })
    }
}

/// Allocation input payload for `Budgets.upsertAllocation`, `createAllocationsBatch`, and `previewImpact`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetAllocationInput {
    pub id: Option<SafeU64>,
    pub date: String,
    pub currency: String,
    pub from_envelope: Option<SafeU64>,
    pub to_envelope: Option<SafeU64>,
    pub amount: String,
    pub memo: Option<String>,
}

impl BudgetAllocationInput {
    fn into_raw(self) -> Result<RawBudgetAllocation, String> {
        let id = to_entity_id(self.id.map(|SafeU64(v)| v).unwrap_or(0), "allocation.id")?;
        let date = parse_strict_date!(&self.date, "allocation.date");
        let from_envelope = self
            .from_envelope
            .map(|SafeU64(v)| to_entity_id(v, "allocation.fromEnvelope"))
            .transpose()?;
        let to_envelope = self
            .to_envelope
            .map(|SafeU64(v)| to_entity_id(v, "allocation.toEnvelope"))
            .transpose()?;
        let amount = parse_exact_decimal(&self.amount, "allocation.amount")?;
        Ok(RawBudgetAllocation {
            id,
            date,
            currency: self.currency,
            from_envelope,
            to_envelope,
            amount,
            memo: self.memo,
        })
    }
}

/// Filter input for `Budgets.getAllocations`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BudgetAllocationFilterInput {
    pub envelope_id: Option<SafeU64>,
    pub project: Option<String>,
    pub general_only: bool,
    pub currency: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
}

const ALLOCATION_FILTER_KEYS: &[&str] = &[
    "envelopeId",
    "project",
    "generalOnly",
    "currency",
    "dateFrom",
    "dateTo",
];

impl JsValue for BudgetAllocationFilterInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("BudgetAllocationFilterInput", |_| {
                "/** Filter input for `Budgets.getAllocations`. */\n\
                 export interface BudgetAllocationFilterInput {\n\
                 \x20 envelopeId?: number | null;\n\
                 \x20 project?: string | null;\n\
                 \x20 generalOnly?: boolean;\n\
                 \x20 currency?: string | null;\n\
                 \x20 dateFrom?: string | null;\n\
                 \x20 dateTo?: string | null;\n\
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
        reject_unknown_keys(value, ALLOCATION_FILTER_KEYS)?;
        Ok(Self {
            envelope_id: read_nullable_field(value, "envelopeId")?,
            project: read_nullable_field(value, "project")?,
            general_only: read_defaulted_non_null_field(value, "generalOnly", || false)?,
            currency: read_nullable_field(value, "currency")?,
            date_from: read_nullable_field(value, "dateFrom")?,
            date_to: read_nullable_field(value, "dateTo")?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "envelopeId", self.envelope_id.to_js(host)?.into_raw())?;
        host.set_field(obj, "project", self.project.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "generalOnly",
            self.general_only.to_js(host)?.into_raw(),
        )?;
        host.set_field(obj, "currency", self.currency.to_js(host)?.into_raw())?;
        host.set_field(obj, "dateFrom", self.date_from.to_js(host)?.into_raw())?;
        host.set_field(obj, "dateTo", self.date_to.to_js(host)?.into_raw())?;
        Ok(owned)
    }
}

/// Budget allocation row returned by `Budgets.getAllocations`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct BudgetAllocation {
    pub id: SafeU64,
    pub date: String,
    pub currency: String,
    #[prop(nullable)]
    pub from_envelope: Option<SafeU64>,
    #[prop(nullable)]
    pub from_envelope_name: Option<String>,
    #[prop(nullable)]
    pub to_envelope: Option<SafeU64>,
    #[prop(nullable)]
    pub to_envelope_name: Option<String>,
    pub amount: String,
    #[prop(nullable)]
    pub memo: Option<String>,
}

impl TryFrom<BudgetAllocationDto> for BudgetAllocation {
    type Error = String;

    fn try_from(dto: BudgetAllocationDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: SafeU64::new(dto.id, "allocation.id")?,
            date: dto.date,
            currency: dto.currency,
            from_envelope: dto
                .from_envelope
                .map(|id| SafeU64::new(id, "allocation.fromEnvelope"))
                .transpose()?,
            from_envelope_name: dto.from_envelope_name,
            to_envelope: dto
                .to_envelope
                .map(|id| SafeU64::new(id, "allocation.toEnvelope"))
                .transpose()?,
            to_envelope_name: dto.to_envelope_name,
            amount: dto.amount.0,
            memo: dto.memo,
        })
    }
}

/// Impact preview payload union fields for `Budgets.previewImpact`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetImpactPayloadInput {
    pub delete_id: Option<SafeU64>,
    pub allocation: Option<BudgetAllocationInput>,
    pub envelope: Option<BudgetEnvelopeInput>,
    pub transaction: Option<TransactionInput>,
    pub start_date: Option<String>,
    pub updates: Option<Vec<AccountOnBudgetUpdateInput>>,
}

/// Request payload for `Budgets.previewImpact`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct BudgetImpactInput {
    pub expected_version: SafeU64,
    pub as_of_date: String,
    pub kind: String,
    pub payload: BudgetImpactPayloadInput,
}

/// Request payload for `Budgets.setAccountsOnBudget`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct SetAccountsOnBudgetRequestInput {
    pub expected_version: SafeU64,
    pub updates: Vec<AccountOnBudgetUpdateInput>,
    pub budget_start_date: Option<String>,
}

/// Request payload for `Budgets.setStartDate`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct SetBudgetStartDateRequestInput {
    pub expected_version: SafeU64,
    pub start_date: Option<String>,
}

/// Request payload for `Budgets.upsertEnvelope`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct UpsertBudgetEnvelopeRequestInput {
    pub expected_version: SafeU64,
    pub input: BudgetEnvelopeInput,
}

/// Request payload for `Budgets.deleteEnvelope`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct DeleteBudgetEnvelopeRequestInput {
    pub expected_version: SafeU64,
    pub id: SafeU64,
}

/// Request payload for `Budgets.upsertAllocation`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct UpsertBudgetAllocationRequestInput {
    pub expected_version: SafeU64,
    pub input: BudgetAllocationInput,
}

/// Request payload for `Budgets.deleteAllocation`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct DeleteBudgetAllocationRequestInput {
    pub expected_version: SafeU64,
    pub id: SafeU64,
}

/// Request payload for `Budgets.createAllocationsBatch`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct CreateBudgetAllocationsBatchRequestInput {
    pub expected_version: SafeU64,
    pub allocations: Vec<BudgetAllocationInput>,
    pub description: Option<String>,
}

// ---------------------------------------------------------------------------
// Projects Inputs
// ---------------------------------------------------------------------------

/// Input payload for `Projects.upsert` and `Projects.upsertWithCaps`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectInput {
    pub name: String,
    pub status: ProjectStatus,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub description: Option<String>,
}

const PROJECT_INPUT_KEYS: &[&str] = &["name", "status", "startDate", "endDate", "description"];

impl JsValue for ProjectInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("ProjectInput", |types| {
                let status = ProjectStatus::ts_type(types);
                format!(
                    "/** Input payload for `Projects.upsert` and `Projects.upsertWithCaps`. */\n\
                     export interface ProjectInput {{\n\
                     \x20 name: string;\n\
                     \x20 status?: {status};\n\
                     \x20 startDate?: string | null;\n\
                     \x20 endDate?: string | null;\n\
                     \x20 description?: string | null;\n\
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
        reject_unknown_keys(value, PROJECT_INPUT_KEYS)?;
        Ok(Self {
            name: read_required_field(value, "name")?,
            status: read_defaulted_non_null_field(value, "status", || ProjectStatus::Active)?,
            start_date: read_nullable_field(value, "startDate")?,
            end_date: read_nullable_field(value, "endDate")?,
            description: read_nullable_field(value, "description")?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "name", self.name.to_js(host)?.into_raw())?;
        host.set_field(obj, "status", self.status.to_js(host)?.into_raw())?;
        host.set_field(obj, "startDate", self.start_date.to_js(host)?.into_raw())?;
        host.set_field(obj, "endDate", self.end_date.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "description",
            self.description.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

impl ProjectInput {
    fn into_raw(self) -> Result<RawProject, String> {
        Ok(RawProject {
            name: self.name,
            status: match self.status {
                ProjectStatus::Active => ledger_app::dto::ProjectStatusDto::Active,
                ProjectStatus::Completed => ledger_app::dto::ProjectStatusDto::Completed,
                ProjectStatus::Archived => ledger_app::dto::ProjectStatusDto::Archived,
            },
            start_date: self
                .start_date
                .as_deref()
                .map(|s| Ok::<_, String>(parse_strict_date!(s, "project.startDate")))
                .transpose()?,
            end_date: self
                .end_date
                .as_deref()
                .map(|s| Ok::<_, String>(parse_strict_date!(s, "project.endDate")))
                .transpose()?,
            description: self.description,
        })
    }
}

/// Project budget cap input for `Projects.upsertBudgetCap` and `Projects.upsertWithCaps`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct ProjectBudgetCapInput {
    pub project: String,
    pub currency: String,
    pub target: String,
}

impl ProjectBudgetCapInput {
    fn into_raw(self) -> Result<RawProjectBudgetCap, String> {
        Ok(RawProjectBudgetCap {
            project: self.project,
            currency: self.currency,
            target: parse_exact_decimal(&self.target, "projectCap.target")?,
        })
    }
}

/// Input payload for `Projects.upsertWithCaps`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpsertProjectWithCapsInput {
    pub project: ProjectInput,
    pub caps: Vec<ProjectBudgetCapInput>,
}

const UPSERT_PROJECT_CAPS_KEYS: &[&str] = &["project", "caps"];

impl JsValue for UpsertProjectWithCapsInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("UpsertProjectWithCapsInput", |types| {
                let project = ProjectInput::ts_type(types);
                let cap = ProjectBudgetCapInput::ts_type(types);
                format!(
                    "/** Input payload for `Projects.upsertWithCaps`. */\n\
                     export interface UpsertProjectWithCapsInput {{\n\
                     \x20 project: {project};\n\
                     \x20 caps?: {cap}[];\n\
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
        reject_unknown_keys(value, UPSERT_PROJECT_CAPS_KEYS)?;
        Ok(Self {
            project: read_required_field(value, "project")?,
            caps: read_defaulted_non_null_field(value, "caps", Vec::new)?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "project", self.project.to_js(host)?.into_raw())?;
        host.set_field(obj, "caps", self.caps.to_js(host)?.into_raw())?;
        Ok(owned)
    }
}

/// Input payload for `Projects.previewClose`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct PreviewCloseProjectInput {
    pub name: String,
    pub close_date: String,
    pub end_date: Option<String>,
}

/// Project closure details for `Projects.close`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloseProjectInput {
    pub name: String,
    pub status: ProjectStatus,
    pub end_date: Option<String>,
    pub close_date: String,
    pub sweep_remaining_balances: bool,
}

const CLOSE_PROJECT_KEYS: &[&str] = &[
    "name",
    "status",
    "endDate",
    "closeDate",
    "sweepRemainingBalances",
];

impl JsValue for CloseProjectInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("CloseProjectInput", |types| {
                let status = ProjectStatus::ts_type(types);
                format!(
                    "/** Project closure details for `Projects.close`. */\n\
                     export interface CloseProjectInput {{\n\
                     \x20 name: string;\n\
                     \x20 status: {status};\n\
                     \x20 endDate?: string | null;\n\
                     \x20 closeDate: string;\n\
                     \x20 sweepRemainingBalances?: boolean;\n\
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
        reject_unknown_keys(value, CLOSE_PROJECT_KEYS)?;
        Ok(Self {
            name: read_required_field(value, "name")?,
            status: read_required_field(value, "status")?,
            end_date: read_nullable_field(value, "endDate")?,
            close_date: read_required_field(value, "closeDate")?,
            sweep_remaining_balances: read_defaulted_non_null_field(
                value,
                "sweepRemainingBalances",
                || false,
            )?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "name", self.name.to_js(host)?.into_raw())?;
        host.set_field(obj, "status", self.status.to_js(host)?.into_raw())?;
        host.set_field(obj, "endDate", self.end_date.to_js(host)?.into_raw())?;
        host.set_field(obj, "closeDate", self.close_date.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "sweepRemainingBalances",
            self.sweep_remaining_balances.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

/// Request payload for `Projects.close`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct CloseProjectRequestInput {
    pub expected_version: SafeU64,
    pub input: CloseProjectInput,
}

/// Request payload for `Projects.deleteBudgetCap`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct DeleteProjectBudgetCapRequestInput {
    pub project: String,
    pub currency: String,
    pub expected_version: Option<SafeU64>,
}

/// Snapshot-versioned close-project preview response returned by `Projects.readPreviewClose`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct VersionedProjectClosePreview {
    pub snapshot_version: SafeU64,
    pub data: Vec<BudgetEnvelopeEvaluation>,
}

// ---------------------------------------------------------------------------
// Budgets & Projects Modules
// ---------------------------------------------------------------------------

/// Typed in-process budgets module (queries, resolution, impact preview, settings, envelopes, and allocations).
#[module]
pub struct Budgets;

#[module]
impl Budgets {
    /// Read the snapshot-versioned budget overview as of an optional ISO date.
    pub fn read_overview(
        request: Option<BudgetOverviewRequestInput>,
        sys: System,
    ) -> Result<BudgetOverview, String> {
        let host = ensure_host(sys.data_dir)?;
        let as_of_date = request.and_then(|r| r.as_of_date);
        let dto = host
            .read_budget_overview(as_of_date)
            .map_err(|e| e.to_string())?;
        BudgetOverview::try_from(dto)
    }

    /// Read multi-currency cash-flow projection series for a snapshot version and horizon.
    pub fn get_cash_flow(
        input: BudgetCashFlowRequestInput,
        sys: System,
    ) -> Result<BudgetCashFlowResponse, String> {
        let host = ensure_host(sys.data_dir)?;
        let result = host.get_budget_cash_flow(BudgetCashFlowRequest {
            as_of_date: input.as_of_date,
            expected_version: input.expected_version.0,
            horizon: input.horizon,
        })?;
        BudgetCashFlowResponse::try_from(result)
    }

    /// Read paginated cash movements underlying one currency's cash-flow projection.
    pub fn get_cash_activity(
        input: BudgetCashActivityRequestInput,
        sys: System,
    ) -> Result<BudgetCashActivityResponse, String> {
        let host = ensure_host(sys.data_dir)?;
        let result = host.get_budget_cash_activity(BudgetCashActivityRequest {
            as_of_date: input.as_of_date,
            expected_version: input.expected_version.0,
            horizon: input.horizon,
            currency: input.currency,
            offset: input.offset,
            limit: input.limit,
        })?;
        BudgetCashActivityResponse::try_from(result)
    }

    /// Query paginated budget settlement/resolution items.
    pub fn get_resolution_items(
        input: BudgetResolutionFilterInput,
        sys: System,
    ) -> Result<BudgetResolutionPage, String> {
        let host = ensure_host(sys.data_dir)?;
        let filter = ResolutionFilter {
            pending: input.pending,
            history_envelope_ids: input
                .history_envelope_ids
                .map(|ids| ids.into_iter().map(|SafeU64(v)| v).collect()),
            refund_for: input.refund_for.map(|SafeU64(v)| v),
            as_of_date: input.as_of_date,
            envelope_id: input.envelope_id.map(|SafeU64(v)| v),
            transaction_id: input.transaction_id.map(|SafeU64(v)| v),
            status: input.status,
            offset: input.offset.map(|v| v as usize),
            limit: input.limit.map(|v| v as usize),
        };
        BudgetResolutionPage::try_from(host.get_budget_resolution_items(filter)?)
    }

    /// Preview budget settlement resolution changes without persisting.
    pub fn preview_resolution(
        input: BudgetResolutionRequestInput,
        sys: System,
    ) -> Result<BudgetPreview, String> {
        let host = ensure_host(sys.data_dir)?;
        BudgetPreview::try_from(host.preview_budget_resolution(input.into_core()?)?)
    }

    /// Apply budget settlement resolution changes atomically with `expectedVersion` validation.
    pub fn apply_resolution(
        input: BudgetResolutionRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(host.apply_budget_resolution(input.into_core()?)?)
    }

    /// Preview the settlement impact of a pending budget, account, or transaction change.
    pub fn preview_impact(input: BudgetImpactInput, sys: System) -> Result<BudgetPreview, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = BudgetImpact {
            expected_version: input.expected_version.0,
            as_of_date: input.as_of_date,
            kind: input.kind,
            payload: ImpactPayload {
                delete_id: input.payload.delete_id.map(|SafeU64(v)| v),
                allocation: input
                    .payload
                    .allocation
                    .map(BudgetAllocationInput::into_raw)
                    .transpose()?,
                envelope: input
                    .payload
                    .envelope
                    .map(BudgetEnvelopeInput::into_raw)
                    .transpose()?,
                transaction: input
                    .payload
                    .transaction
                    .map(TransactionInput::into_raw)
                    .transpose()?,
                start_date: input.payload.start_date,
                updates: input
                    .payload
                    .updates
                    .map(|items| items.into_iter().map(Into::into).collect()),
            },
        };
        BudgetPreview::try_from(host.preview_budget_impact(dto)?)
    }

    /// Query filtered budget allocation history.
    pub fn get_allocations(
        filter: Option<BudgetAllocationFilterInput>,
        sys: System,
    ) -> Result<Vec<BudgetAllocation>, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = filter.map(|f| BudgetAllocationFilterDto {
            envelope_id: f.envelope_id.map(|SafeU64(v)| v),
            project: f.project,
            general_only: f.general_only,
            currency: f.currency,
            date_from: f.date_from,
            date_to: f.date_to,
        });
        host.get_budget_allocations(dto)?
            .into_iter()
            .map(TryInto::try_into)
            .collect()
    }

    /// Update on-budget flags for one or more accounts (and optional budget start date).
    pub fn set_accounts_on_budget(
        request: SetAccountsOnBudgetRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let updates = request.updates.into_iter().map(Into::into).collect();
        MutationResult::try_from(host.set_accounts_on_budget(
            request.expected_version.0,
            updates,
            request.budget_start_date,
        )?)
    }

    /// Set or clear the global budget start date.
    pub fn set_start_date(
        request: SetBudgetStartDateRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(
            host.set_budget_start_date(request.expected_version.0, request.start_date)?,
        )
    }

    /// Create or update a budget envelope with `expectedVersion` validation.
    pub fn upsert_envelope(
        request: UpsertBudgetEnvelopeRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let raw = request.input.into_raw()?;
        MutationResult::try_from(host.upsert_budget_envelope(request.expected_version.0, raw)?)
    }

    /// Delete a budget envelope with `expectedVersion` validation.
    pub fn delete_envelope(
        request: DeleteBudgetEnvelopeRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(
            host.delete_budget_envelope(request.expected_version.0, request.id.0)?,
        )
    }

    /// Create or update a single budget allocation with `expectedVersion` validation.
    pub fn upsert_allocation(
        request: UpsertBudgetAllocationRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let raw = request.input.into_raw()?;
        MutationResult::try_from(host.upsert_budget_allocation(request.expected_version.0, raw)?)
    }

    /// Delete a single budget allocation with `expectedVersion` validation.
    pub fn delete_allocation(
        request: DeleteBudgetAllocationRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(
            host.delete_budget_allocation(request.expected_version.0, request.id.0)?,
        )
    }

    /// Create multiple budget allocations atomically with `expectedVersion` validation.
    pub fn create_allocations_batch(
        request: CreateBudgetAllocationsBatchRequestInput,
        sys: System,
    ) -> Result<BatchMutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let allocations = request
            .allocations
            .into_iter()
            .map(BudgetAllocationInput::into_raw)
            .collect::<Result<Vec<_>, _>>()?;
        BatchMutationResult::try_from(host.create_budget_allocations_batch(
            request.expected_version.0,
            allocations,
            request.description,
        )?)
    }
}

/// Typed in-process projects & project budget caps module.
#[module]
pub struct Projects;

#[module]
impl Projects {
    /// Create or update project metadata, optionally guarded by `expectedVersion`.
    pub fn upsert(
        input: ProjectInput,
        expected_version: Option<SafeU64>,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(
            host.upsert_project_checked(input.into_raw()?, expected_version.map(|SafeU64(v)| v))?,
        )
    }

    /// Create or update a project alongside its currency budget caps atomically,
    /// optionally guarded by `expectedVersion`.
    pub fn upsert_with_caps(
        input: UpsertProjectWithCapsInput,
        expected_version: Option<SafeU64>,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = ledger_app::dto::UpsertProjectWithCapsInputDto {
            project: input.project.into_raw()?,
            caps: input
                .caps
                .into_iter()
                .map(ProjectBudgetCapInput::into_raw)
                .collect::<Result<Vec<_>, _>>()?,
        };
        MutationResult::try_from(
            host.upsert_project_with_caps_checked(dto, expected_version.map(|SafeU64(v)| v))?,
        )
    }

    /// Preview envelope balances that would be swept when closing a project.
    pub fn preview_close(
        input: PreviewCloseProjectInput,
        sys: System,
    ) -> Result<Vec<BudgetEnvelopeEvaluation>, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = PreviewCloseProjectInputDto {
            name: input.name,
            close_date: input.close_date,
            end_date: input.end_date,
        };
        host.preview_close_project(dto)?
            .into_iter()
            .map(TryInto::try_into)
            .collect()
    }

    /// Preview envelope balances that would be swept when closing a project,
    /// bound to the exact snapshot version read.
    pub fn read_preview_close(
        input: PreviewCloseProjectInput,
        sys: System,
    ) -> Result<VersionedProjectClosePreview, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = PreviewCloseProjectInputDto {
            name: input.name,
            close_date: input.close_date,
            end_date: input.end_date,
        };
        let read = host
            .read_preview_close_project(dto)
            .map_err(|e| e.to_string())?;
        let data = read
            .data
            .into_iter()
            .map(TryInto::try_into)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(VersionedProjectClosePreview {
            snapshot_version: SafeU64::new(read.snapshot_version, "snapshotVersion")?,
            data,
        })
    }

    /// Close or archive a project (optionally sweeping remaining envelope balances).
    pub fn close(request: CloseProjectRequestInput, sys: System) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        let dto = CloseProjectInputDto {
            name: request.input.name,
            status: match request.input.status {
                ProjectStatus::Active => ledger_app::dto::ProjectStatusDto::Active,
                ProjectStatus::Completed => ledger_app::dto::ProjectStatusDto::Completed,
                ProjectStatus::Archived => ledger_app::dto::ProjectStatusDto::Archived,
            },
            end_date: request.input.end_date,
            close_date: request.input.close_date,
            sweep_remaining_balances: request.input.sweep_remaining_balances,
        };
        MutationResult::try_from(host.close_project(request.expected_version.0, dto)?)
    }

    /// Create or update a single project currency budget cap, optionally guarded by `expectedVersion`.
    pub fn upsert_budget_cap(
        input: ProjectBudgetCapInput,
        expected_version: Option<SafeU64>,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(host.upsert_project_budget_cap_checked(
            input.into_raw()?,
            expected_version.map(|SafeU64(v)| v),
        )?)
    }

    /// Delete a project currency budget cap, optionally guarded by `expectedVersion`.
    pub fn delete_budget_cap(
        request: DeleteProjectBudgetCapRequestInput,
        sys: System,
    ) -> Result<MutationResult, String> {
        let host = ensure_host(sys.data_dir)?;
        MutationResult::try_from(host.delete_project_budget_cap_checked(
            request.project,
            request.currency,
            request.expected_version.map(|SafeU64(v)| v),
        )?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{LedgerBridge, tests::lock_bridge, workspace::Workspace};
    use nsh_core::element::from_json;
    use serde_json::json;

    include!("../../../tests/fixtures/nsh.rs");

    #[test]
    fn t11_input_validation_rejects_unknown_keys_bad_cadence_and_null_defaults() {
        assert!(
            from_json::<BudgetCashFlowRequestInput>(&json!({
                "asOfDate": "2026-05-20",
                "expectedVersion": 1,
                "horizon": 30,
                "extra": true,
            }))
            .unwrap_err()
            .0
            .contains("unknown field `extra`")
        );
        assert!(
            from_json::<BudgetCadenceInput>(&json!({
                "kind": "quarters",
                "count": 1,
                "anchor": "2026-01-01",
            }))
            .is_err()
        );
        assert!(
            from_json::<BudgetAllocationFilterInput>(&json!({ "generalOnly": null })).is_err()
        );
        assert!(
            from_json::<CloseProjectInput>(&json!({
                "name": "Trip",
                "status": "completed",
                "closeDate": "2026-05-20",
                "sweepRemainingBalances": null,
            }))
            .is_err()
        );
        assert!(
            from_json::<UpsertProjectWithCapsInput>(&json!({
                "project": { "name": "Trip" },
                "caps": null,
            }))
            .is_err()
        );
    }

    #[test]
    fn t11_budgets_and_projects_crud_queries_previews_and_stale_version_protection() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, _) = baseline_roots(&tmp);
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();

        // 1. Read overview, cash flow, cash activity, allocations, and resolution items.
        let overview = Budgets::read_overview(
            Some(from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap()),
            System::default(),
        )
        .unwrap();
        let v0 = overview.snapshot_version.0;
        assert!(!overview.envelopes.is_empty());

        let cf = Budgets::get_cash_flow(
            from_json(&json!({
                "asOfDate": "2026-05-20",
                "expectedVersion": v0,
                "horizon": 30,
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(cf.snapshot_version.0, v0);

        let activity = Budgets::get_cash_activity(
            from_json(&json!({
                "asOfDate": "2026-05-20",
                "expectedVersion": v0,
                "horizon": 30,
                "currency": "CNY",
                "offset": 0,
                "limit": 20,
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(activity.snapshot_version.0, v0);

        let allocs = Budgets::get_allocations(None, System::default()).unwrap();
        assert_eq!(allocs.len(), 1);
        assert_eq!(allocs[0].to_envelope_name.as_deref(), Some("Meals"));

        let res_page = Budgets::get_resolution_items(
            from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(res_page.snapshot_version.0, v0);

        // 2. Empty resolution batch is rejected with INVALID_SPLIT; impact preview works.
        let empty_preview_err = Budgets::preview_resolution(
            from_json(&json!({
                "expectedVersion": v0,
                "asOfDate": "2026-05-20",
                "changes": [],
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(empty_preview_err.contains("INVALID_SPLIT"));

        let empty_apply_err = Budgets::apply_resolution(
            from_json(&json!({
                "expectedVersion": v0,
                "asOfDate": "2026-05-20",
                "changes": [],
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(empty_apply_err.contains("INVALID_SPLIT"));

        let impact = Budgets::preview_impact(
            from_json(&json!({
                "expectedVersion": v0,
                "asOfDate": "2026-05-20",
                "kind": "startDate",
                "payload": { "startDate": "2026-05-01" },
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(impact.snapshot_version.0, v0);

        // 3. Budget settings + envelope + allocation + batch CRUD + stale version check.
        let r_start = Budgets::set_start_date(
            from_json(&json!({
                "expectedVersion": v0,
                "startDate": "2026-04-01",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let v1 = r_start.snapshot_version.0;
        assert!(v1 > v0);

        // Stale expectedVersion rejected on setAccountsOnBudget.
        let stale = Budgets::set_accounts_on_budget(
            from_json(&json!({
                "expectedVersion": v0,
                "updates": [{ "name": "Assets:Cash", "onBudget": true }],
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(stale.contains("STALE_SNAPSHOT"));

        let r_acct = Budgets::set_accounts_on_budget(
            from_json(&json!({
                "expectedVersion": v1,
                "updates": [{ "name": "Assets:Cash", "onBudget": true }],
                "budgetStartDate": "2026-04-01",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let v2 = r_acct.snapshot_version.0;

        let r_env = Budgets::upsert_envelope(
            from_json(&json!({
                "expectedVersion": v2,
                "input": {
                    "id": null,
                    "name": "Coffee",
                    "project": null,
                    "currency": "CNY",
                    "categories": ["Expenses:Food"],
                    "matchAllOutflows": false,
                    "cadence": { "kind": "months", "count": 1, "anchor": "2026-05-01" },
                    "target": "100.00",
                    "archived": false
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let env_id = r_env.entity_id.expect("new envelope id").0;
        let v3 = r_env.snapshot_version.0;

        let r_alloc = Budgets::upsert_allocation(
            from_json(&json!({
                "expectedVersion": v3,
                "input": {
                    "id": null,
                    "date": "2026-05-15",
                    "currency": "CNY",
                    "fromEnvelope": null,
                    "toEnvelope": env_id,
                    "amount": "25.00",
                    "memo": "Coffee fund"
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let alloc_id = r_alloc.entity_id.expect("new allocation id").0;
        let v4 = r_alloc.snapshot_version.0;

        let r_batch = Budgets::create_allocations_batch(
            from_json(&json!({
                "expectedVersion": v4,
                "allocations": [{
                    "id": null,
                    "date": "2026-05-16",
                    "currency": "CNY",
                    "fromEnvelope": null,
                    "toEnvelope": env_id,
                    "amount": "15.00",
                    "memo": "Top up"
                }],
                "description": "Batch fund"
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(r_batch.entity_ids.len(), 1);
        let v5 = r_batch.snapshot_version.0;

        let r_del_alloc = Budgets::delete_allocation(
            from_json(&json!({ "expectedVersion": v5, "id": alloc_id })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v6 = r_del_alloc.snapshot_version.0;

        let r_del_alloc2 = Budgets::delete_allocation(
            from_json(&json!({ "expectedVersion": v6, "id": r_batch.entity_ids[0].0 })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v7 = r_del_alloc2.snapshot_version.0;

        // Overlapping `Meals` + `Coffee` envelopes on `Expenses:Food` produce a real
        // resolution item that we can preview and apply end-to-end.
        let ambig_page = Budgets::get_resolution_items(
            from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v_before_del_env = if let Some((item, expense_leg, payment_leg, target_env)) =
            ambig_page.items.iter().find_map(|item| {
                if item.payments.len() != 1 || item.expenses.len() != 1 {
                    return None;
                }
                let payment_leg = item.payments.first()?;
                let expense_leg = item.expenses.first()?;
                if payment_leg.currency != expense_leg.currency
                    || expense_leg.candidates.is_empty()
                {
                    return None;
                }
                let target_env = expense_leg.candidates[0].0;
                Some((item, expense_leg, payment_leg, target_env))
            }) {
            let paid_mag = payment_leg.amount.trim_start_matches('-');
            let expense_mag = expense_leg.amount.trim_start_matches('-');
            let change = json!({
                "transactionId": item.transaction_id.0,
                "effectiveDate": item.date,
                "sourceHash": item.source_hash,
                "parts": [{
                    "kind": "expense",
                    "envelopeId": target_env,
                    "paymentIndex": payment_leg.index,
                    "expenseIndex": expense_leg.index,
                    "paidCurrency": payment_leg.currency,
                    "paidAmount": paid_mag,
                    "expenseCurrency": expense_leg.currency,
                    "expenseAmount": expense_mag,
                    "targetCurrency": expense_leg.currency,
                    "targetAmount": expense_mag,
                    "valueSource": "payment",
                    "settled": false
                }]
            });
            let preview = Budgets::preview_resolution(
                from_json(&json!({
                    "expectedVersion": v7,
                    "asOfDate": "2026-05-20",
                    "changes": [change.clone()],
                }))
                .unwrap(),
                System::default(),
            )
            .unwrap();
            assert_eq!(preview.snapshot_version.0, v7);
            let applied = Budgets::apply_resolution(
                from_json(&json!({
                    "expectedVersion": v7,
                    "asOfDate": "2026-05-20",
                    "changes": [change],
                }))
                .unwrap(),
                System::default(),
            )
            .unwrap();
            assert!(applied.snapshot_version.0 > v7);
            applied.snapshot_version.0
        } else {
            v7
        };

        let r_del_env = Budgets::delete_envelope(
            from_json(&json!({ "expectedVersion": v_before_del_env, "id": env_id })).unwrap(),
            System::default(),
        )
        .unwrap();
        let v8 = r_del_env.snapshot_version.0;

        // 4. Projects CRUD, caps, previewClose, readPreviewClose, and close.
        let r_proj = Projects::upsert(
            from_json(&json!({
                "name": "Renovation",
                "status": "active",
                "startDate": "2026-05-01",
                "description": "Kitchen refresh"
            }))
            .unwrap(),
            None,
            System::default(),
        )
        .unwrap();
        assert!(r_proj.snapshot_version.0 > v8);

        let r_cap = Projects::upsert_budget_cap(
            from_json(&json!({
                "project": "Renovation",
                "currency": "CNY",
                "target": "5000.00"
            }))
            .unwrap(),
            None,
            System::default(),
        )
        .unwrap();
        let r_del_cap = Projects::delete_budget_cap(
            from_json(&json!({ "project": "Renovation", "currency": "CNY" })).unwrap(),
            System::default(),
        )
        .unwrap();
        assert!(r_del_cap.snapshot_version.0 > r_cap.snapshot_version.0);

        let r_with_caps = Projects::upsert_with_caps(
            from_json(&json!({
                "project": {
                    "name": "Renovation",
                    "status": "active",
                    "startDate": "2026-05-01",
                    "description": "Updated"
                },
                "caps": [{ "project": "Renovation", "currency": "CNY", "target": "6000.00" }]
            }))
            .unwrap(),
            None,
            System::default(),
        )
        .unwrap();
        let v_before_close = r_with_caps.snapshot_version.0;

        let close_preview = Projects::preview_close(
            from_json(&json!({
                "name": "Renovation",
                "closeDate": "2026-05-20",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert!(close_preview.is_empty());

        let versioned_preview = Projects::read_preview_close(
            from_json(&json!({
                "name": "Renovation",
                "closeDate": "2026-05-20",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(versioned_preview.snapshot_version.0, v_before_close);
        assert!(versioned_preview.data.is_empty());

        let r_closed = Projects::close(
            from_json(&json!({
                "expectedVersion": v_before_close,
                "input": {
                    "name": "Renovation",
                    "status": "completed",
                    "closeDate": "2026-05-20",
                    "sweepRemainingBalances": false
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert!(r_closed.snapshot_version.0 > v_before_close);

        Workspace::reset();
        LedgerBridge::reset();
    }

    #[test]
    fn t11_projects_checked_writes_reject_stale_version_and_read_preview_close_binds_snapshot() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, _) = baseline_roots(&tmp);
        let pref = tmp.path().join("prefs.json");
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        let v0 = Workspace::get_snapshot_version(System::default())
            .unwrap()
            .0;

        // 1. Stale expectedVersion rejected on Projects.upsert without mutating workspace.
        let stale_upsert = Projects::upsert(
            from_json(&json!({
                "name": "SummerTrip",
                "status": "active",
                "startDate": "2026-05-01",
                "description": "Stale"
            }))
            .unwrap(),
            Some(SafeU64(v0.saturating_sub(1))),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_upsert.contains("STALE_SNAPSHOT"));
        assert_eq!(
            Workspace::get_snapshot_version(System::default())
                .unwrap()
                .0,
            v0
        );

        let r_proj = Projects::upsert(
            from_json(&json!({
                "name": "SummerTrip",
                "status": "active",
                "startDate": "2026-05-01",
                "description": "Original"
            }))
            .unwrap(),
            Some(SafeU64(v0)),
            System::default(),
        )
        .unwrap();
        let v1 = r_proj.snapshot_version.0;
        assert!(v1 > v0);

        // 2. Stale expectedVersion rejected on Projects.upsertBudgetCap; current version succeeds.
        let stale_cap = Projects::upsert_budget_cap(
            from_json(&json!({
                "project": "SummerTrip",
                "currency": "CNY",
                "target": "999.00"
            }))
            .unwrap(),
            Some(SafeU64(v0)),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_cap.contains("STALE_SNAPSHOT"));
        assert_eq!(
            Workspace::get_snapshot_version(System::default())
                .unwrap()
                .0,
            v1
        );

        let r_cap = Projects::upsert_budget_cap(
            from_json(&json!({
                "project": "SummerTrip",
                "currency": "CNY",
                "target": "1200.00"
            }))
            .unwrap(),
            Some(SafeU64(v1)),
            System::default(),
        )
        .unwrap();
        let v2 = r_cap.snapshot_version.0;
        assert!(v2 > v1);

        // 3. Stale expectedVersion rejected on Projects.upsertWithCaps; caps remain untouched.
        let stale_with_caps = Projects::upsert_with_caps(
            from_json(&json!({
                "project": {
                    "name": "SummerTrip",
                    "status": "active",
                    "startDate": "2026-05-01",
                    "description": "Should not overwrite"
                },
                "caps": [{ "project": "SummerTrip", "currency": "CNY", "target": "1.00" }]
            }))
            .unwrap(),
            Some(SafeU64(v1)),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_with_caps.contains("STALE_SNAPSHOT"));
        let overview_after_stale = Budgets::read_overview(
            Some(from_json(&json!({ "asOfDate": "2026-05-20" })).unwrap()),
            System::default(),
        )
        .unwrap();
        let trip_summary = overview_after_stale
            .projects
            .iter()
            .find(|p| p.name == "SummerTrip")
            .expect("SummerTrip project summary");
        assert_eq!(
            trip_summary.currencies[0].cap_target.as_deref(),
            Some("1200.00")
        );

        let r_with_caps = Projects::upsert_with_caps(
            from_json(&json!({
                "project": {
                    "name": "SummerTrip",
                    "status": "active",
                    "startDate": "2026-05-01",
                    "description": "Updated"
                },
                "caps": [{ "project": "SummerTrip", "currency": "CNY", "target": "1500.00" }]
            }))
            .unwrap(),
            Some(SafeU64(v2)),
            System::default(),
        )
        .unwrap();
        let v3 = r_with_caps.snapshot_version.0;
        assert!(v3 > v2);

        // 4. Stale expectedVersion rejected on Projects.deleteBudgetCap; cap stays intact.
        let stale_del_cap = Projects::delete_budget_cap(
            from_json(&json!({
                "project": "SummerTrip",
                "currency": "CNY",
                "expectedVersion": v2
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap_err();
        assert!(stale_del_cap.contains("STALE_SNAPSHOT"));
        assert_eq!(
            Workspace::get_snapshot_version(System::default())
                .unwrap()
                .0,
            v3
        );

        let r_del_cap = Projects::delete_budget_cap(
            from_json(&json!({
                "project": "SummerTrip",
                "currency": "CNY",
                "expectedVersion": v3
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let v4 = r_del_cap.snapshot_version.0;
        assert!(v4 > v3);

        // 5. Add a funded project envelope and verify Projects.readPreviewClose returns
        //    both the matching snapshotVersion and the non-empty envelope evaluation.
        let r_env = Budgets::upsert_envelope(
            from_json(&json!({
                "expectedVersion": v4,
                "input": {
                    "id": null,
                    "name": "SummerTrip Flights",
                    "project": "SummerTrip",
                    "currency": "CNY",
                    "categories": ["Expenses:Food"],
                    "matchAllOutflows": false,
                    "cadence": { "kind": "total", "start": "2026-05-01", "end": null },
                    "target": "800.00",
                    "archived": false
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let env_id = r_env.entity_id.expect("project envelope id").0;
        let v5 = r_env.snapshot_version.0;

        let r_alloc = Budgets::upsert_allocation(
            from_json(&json!({
                "expectedVersion": v5,
                "input": {
                    "id": null,
                    "date": "2026-05-15",
                    "currency": "CNY",
                    "fromEnvelope": null,
                    "toEnvelope": env_id,
                    "amount": "200.00",
                    "memo": "Flight deposit"
                }
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        let v6 = r_alloc.snapshot_version.0;

        let versioned = Projects::read_preview_close(
            from_json(&json!({
                "name": "SummerTrip",
                "closeDate": "2026-05-20"
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(versioned.snapshot_version.0, v6);
        assert_eq!(versioned.data.len(), 1);
        assert_eq!(versioned.data[0].name, "SummerTrip Flights");
        assert_eq!(versioned.data[0].period_assigned, "200.00");
        assert_eq!(versioned.data[0].sweepable, "200.00");

        Workspace::reset();
        LedgerBridge::reset();
    }
}

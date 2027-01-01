//! Typed in-process `Budgets` (17 methods) and `Projects` (6 methods) NSH modules.
//!
//! Calls `ledger_app::WorkspaceHost` directly without `dispatch_sync` or JSON
//! strings. Enforces strict unknown-key rejection, `null` vs `undefined` on
//! defaulted inputs, `SafeU64` safe-integer bounds, and exact decimal strings.

use std::collections::BTreeMap;

use crate::wire::{map_all, try_all};
use ledger_app::{
    dto as app,
    mapper::{format_iso_date, parse_strict_date},
};
use ledger_core::{EntityId, ExactDecimal, budget};
use nsh_core::{
    element::{JsHost, JsIn, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

use crate::{
    reads::{BudgetEnvelopeEvaluation, BudgetOverview, BudgetOverviewRequestInput, ProjectStatus},
    transactions::{BatchMutationResult, MutationResult, TransactionInput},
    wire::SafeU64,
};

fn parse_exact_decimal(raw: &str, field: &str) -> Result<ExactDecimal, String> {
    raw.parse()
        .map_err(|e| format!("invalid {field} decimal '{raw}': {e}"))
}

fn optional_id(id: Option<SafeU64>, field: &str) -> Result<Option<EntityId>, String> {
    id.map(|id| id.entity(field)).transpose()
}

fn optional_amount(value: Option<String>, field: &str) -> Result<Option<ExactDecimal>, String> {
    value
        .map(|raw| parse_exact_decimal(&raw, field))
        .transpose()
}

fn safe_part_id(id: Option<EntityId>, field: &str) -> Result<Option<SafeU64>, String> {
    id.map(|id| SafeU64::new(id.raw(), field)).transpose()
}

fn part_index(i: Option<usize>, field: &str) -> Result<Option<u32>, String> {
    i.map(|n| u32::try_from(n).map_err(|_| format!("{field} exceeds u32")))
        .transpose()
}

native_enums! {
    BudgetPeriodScope(app::PeriodScope) { Period, History, All }
    BudgetMovementKind(app::MovementKind) { Payment, Automatic, Memo, From, To, Estimate }
}

native_objects! {
    into BudgetEstimateInput(r => app::BudgetEstimate) {
        date: String,
        amount: String,
        estimate: u32,
    }

    into EnvelopeDetailRequestInput(r => app::EnvelopeDetailRequest) {
        expected_version: SafeU64 = r.expected_version.0,
        as_of_date: String,
        envelope_id: SafeU64 = r.envelope_id.0,
        selected: String,
        display_scale: u32,
        scope: BudgetPeriodScope,
        estimates: Vec<BudgetEstimateInput>,
        target_offset: Option<u32>,
    }

    try_from EnvelopeMovement(r: app::EnvelopeMovement) {
        date: String,
        amount: String,
        kind: BudgetMovementKind,
        name: String,
        #[prop(skip_none)] transaction_id: Option<SafeU64> =
            r.transaction_id.map(|id| SafeU64::new(id, "transactionId")).transpose()?,
        #[prop(skip_none)] estimate: Option<u32>,
        pending: bool,
        #[prop(nullable)] balance: Option<String>,
    }

    from PeriodTarget(r: app::PeriodTarget) {
        start: String,
        end: String,
        net: String,
        #[prop(nullable)] used: Option<String>,
        #[prop(nullable)] gap: Option<String>,
    }

    from EnvelopeTimeline(r: app::EnvelopeTimeline) {
        start: String,
        #[prop(nullable)] previous: Option<String>,
        #[prop(nullable)] next: Option<String>,
        carry: String,
        net: String,
        total: u32,
        offset: u32,
        targets: Vec<PeriodTarget>,
    }

    from PeriodAverages(r: app::PeriodAverages) {
        #[prop(nullable)] spent: Option<String>,
        assigned: String,
        #[prop(nullable)] difference: Option<String>,
    }

    try_from EnvelopeDetail(r: app::EnvelopeDetail) {
        #[prop(nullable)] averages: Option<PeriodAverages>,
        from: String,
        to: String,
        rows: Vec<EnvelopeMovement> = try_all(r.rows)?,
        days: Vec<BudgetCashPoint>,
        #[prop(nullable)] timeline: Option<EnvelopeTimeline>,
        current: bool,
        complete: bool,
        gap: String,
        #[prop(nullable)] first_gap: Option<String>,
        scheduled: String,
        expected: String,
        #[prop(nullable)] remaining: Option<String>,
        #[prop(nullable)] spent: Option<String>,
        assigned: String,
        target: String,
        #[prop(nullable)] to_target: Option<String>,
        #[prop(nullable)] after_payments: Option<String>,
        #[prop(nullable)] closing: Option<String>,
        transaction_ids: Vec<SafeU64> = SafeU64::list(r.transaction_ids, "transactionIds")?,
    }

    into PaymentBalanceRequestInput(r => app::PaymentBalanceRequest) {
        expected_version: SafeU64 = r.expected_version.0,
        as_of_date: String,
        envelope_id: SafeU64 = r.envelope_id.0,
        transaction_id: SafeU64 = r.transaction_id.0,
    }

    from PaymentBalance(r: app::PaymentBalance) {
        before: String,
        after: String,
    }

    from PaymentBalanceResponse(r: Option<app::PaymentBalance>) {
        #[prop(nullable)] balance: Option<PaymentBalance> = r.map(Into::into),
    }
}

// Cash Flow & Cash Activity DTOs

native_objects! {
    /// Request payload for `Budgets.getCashFlow`.
    into BudgetCashFlowRequestInput(r => app::BudgetCashFlowRequest) {
        as_of_date: String,
        expected_version: SafeU64 = r.expected_version.0,
        horizon: u32,
    }

    /// One dated 3-series cash point inside `BudgetCashSeries`.
    from BudgetCashPoint(dto: app::BudgetCashPointDto) {
        date: String,
        #[prop(ts = "[string, string, string]")]
        values: Vec<String> = dto.values.into_iter().collect(),
    }

    /// Per-currency cash flow series inside `BudgetCashFlowResponse`.
    from BudgetCashSeries(dto: app::BudgetCashSeriesDto) {
        currency: String,
        opening: String,
        points: Vec<BudgetCashPoint>,
    }

    /// Response returned by `Budgets.getCashFlow`.
    try_from BudgetCashFlowResponse(dto: app::BudgetCashFlowResponse) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        as_of_date: String,
        series: Vec<BudgetCashSeries>,
    }

    /// Request payload for `Budgets.getCashActivity`.
    into BudgetCashActivityRequestInput(r => app::BudgetCashActivityRequest) {
        as_of_date: String,
        expected_version: SafeU64 = r.expected_version.0,
        horizon: u32,
        currency: String,
        offset: u32,
        limit: u32,
    }

    /// Single cash movement row inside `BudgetCashActivityResponse`.
    try_from BudgetCashMovement(dto: app::BudgetCashMovementDto) {
        date: String,
        #[prop(nullable)]
        transaction_id: Option<SafeU64> =
            dto.transaction_id.map(|id| SafeU64::new(id, "cashMovement.transactionId")).transpose()?,
        name: String,
        amount: String,
        series: u32,
    }

    /// Response returned by `Budgets.getCashActivity`.
    try_from BudgetCashActivityResponse(dto: app::BudgetCashActivityResponse) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        as_of_date: String,
        total: u32,
        rows: Vec<BudgetCashMovement> = try_all(dto.rows)?,
    }
}

// Budget Resolution & Impact Preview DTOs

native_enums! {
    /// Attribution kind of one budget resolution part.
    #[derive(Default)]
    BudgetPartKind(budget::PartKind) { #[default] Expense, Unbudgeted, Excluded, Refund, Inflow }

    /// Source used to value a budget resolution part.
    #[derive(Default)]
    BudgetValueSource(budget::ValueSource) { Payment, Expense, Manual, #[default] Pending }
}

native_objects! {
    /// Single attribution part inside a budget resolution (shared by input & output).
    #[prop(exact)]
    try_from BudgetResolutionPart(p: budget::ResolutionPart) {
        #[prop(nullable)] id: Option<SafeU64> = safe_part_id(p.id, "resolutionPart.id")?,
        kind: BudgetPartKind,
        #[prop(nullable)] envelope_id: Option<SafeU64> =
            safe_part_id(p.envelope_id, "resolutionPart.envelopeId")?,
        #[prop(nullable)] payment_index: Option<u32> =
            part_index(p.payment_index, "resolutionPart.paymentIndex")?,
        #[prop(nullable)] expense_index: Option<u32> =
            part_index(p.expense_index, "resolutionPart.expenseIndex")?,
        #[prop(nullable)] paid_currency: Option<String>,
        #[prop(nullable)] paid_amount: Option<String> = p.paid_amount.map(|v| v.to_wire().0),
        #[prop(nullable)] expense_currency: Option<String>,
        #[prop(nullable)] expense_amount: Option<String> = p.expense_amount.map(|v| v.to_wire().0),
        #[prop(nullable)] target_currency: Option<String>,
        #[prop(nullable)] target_amount: Option<String> = p.target_amount.map(|v| v.to_wire().0),
        value_source: BudgetValueSource,
        settled: bool,
        #[prop(nullable)] original_transaction_id: Option<SafeU64> =
            safe_part_id(p.original_transaction_id, "resolutionPart.originalTransactionId")?,
        #[prop(nullable)] original_part_id: Option<SafeU64> =
            safe_part_id(p.original_part_id, "resolutionPart.originalPartId")?,
        #[prop(nullable)] reversed_paid_amount: Option<String> =
            p.reversed_paid_amount.map(|v| v.to_wire().0),
    }
}

impl TryFrom<BudgetResolutionPart> for budget::ResolutionPart {
    type Error = String;

    fn try_from(p: BudgetResolutionPart) -> Result<Self, String> {
        Ok(Self {
            id: optional_id(p.id, "resolutionPart.id")?,
            kind: p.kind.into(),
            envelope_id: optional_id(p.envelope_id, "resolutionPart.envelopeId")?,
            payment_index: p.payment_index.map(|i| i as usize),
            expense_index: p.expense_index.map(|i| i as usize),
            paid_currency: p.paid_currency,
            paid_amount: optional_amount(p.paid_amount, "resolutionPart.paidAmount")?,
            expense_currency: p.expense_currency,
            expense_amount: optional_amount(p.expense_amount, "resolutionPart.expenseAmount")?,
            target_currency: p.target_currency,
            target_amount: optional_amount(p.target_amount, "resolutionPart.targetAmount")?,
            value_source: p.value_source.into(),
            settled: p.settled,
            original_transaction_id: optional_id(
                p.original_transaction_id,
                "resolutionPart.originalTransactionId",
            )?,
            original_part_id: optional_id(p.original_part_id, "resolutionPart.originalPartId")?,
            reversed_paid_amount: optional_amount(
                p.reversed_paid_amount,
                "resolutionPart.reversedPaidAmount",
            )?,
        })
    }
}

native_objects! {
    /// Payment or expense leg exposed on a `BudgetResolutionItem`.
    try_from BudgetLeg(dto: budget::BudgetLeg) {
        index: u32 = u32::try_from(dto.index).map_err(|_| "budgetLeg.index exceeds u32")?,
        account: String,
        currency: String,
        amount: String = dto.amount.to_wire().0,
        candidates: Vec<SafeU64> = SafeU64::list(dto.candidates, "budgetLeg.candidates")?,
        links: Vec<String>,
    }

    /// Persisted resolution history revision entry.
    try_from BudgetResolutionRecord(rec: budget::RawBudgetResolution) {
        id: SafeU64 = SafeU64::new(rec.id.raw(), "resolution.id")?,
        date: String = format_iso_date(rec.date),
        transaction_id: SafeU64 =
            SafeU64::new(rec.transaction_id.raw(), "resolution.transactionId")?,
        source_hash: String,
        parts: Vec<BudgetResolutionPart> = try_all(rec.parts)?,
    }

    /// One transaction's resolution state inside `BudgetResolutionPage`.
    try_from BudgetResolutionItem(dto: budget::ResolutionItem) {
        transaction_id: SafeU64 =
            SafeU64::new(dto.transaction_id.raw(), "resolutionItem.transactionId")?,
        date: String = format_iso_date(dto.date),
        source_hash: String,
        payments: Vec<BudgetLeg> = try_all(dto.payments)?,
        expenses: Vec<BudgetLeg> = try_all(dto.expenses)?,
        parts: Vec<BudgetResolutionPart> = try_all(dto.parts)?,
        statuses: Vec<String>,
        history: Vec<BudgetResolutionRecord> = try_all(dto.history)?,
        #[prop(nullable)] conflict: Option<String>,
        refunded: BTreeMap<String, String> =
            dto.refunded.into_iter().map(|(id, amount)| {
                let id = SafeU64::new(id.raw(), "resolutionItem.refunded")?;
                Ok((id.0.to_string(), amount.to_wire().0))
            }).collect::<Result<_, String>>()?,
    }

    /// Filter input for `Budgets.getResolutionItems`.
    into BudgetResolutionFilterInput(r => app::ResolutionFilter) {
        pending: Option<bool>,
        history_envelope_ids: Option<Vec<SafeU64>> =
            r.history_envelope_ids.map(|ids| ids.into_iter().map(|v| v.0).collect()),
        refund_for: Option<SafeU64> = r.refund_for.map(|v| v.0),
        as_of_date: String,
        envelope_id: Option<SafeU64> = r.envelope_id.map(|v| v.0),
        transaction_id: Option<SafeU64> = r.transaction_id.map(|v| v.0),
        status: Option<String>,
        offset: Option<u32> = r.offset.map(|v| v as usize),
        limit: Option<u32> = r.limit.map(|v| v as usize),
    }

    /// Paginated resolution items returned by `Budgets.getResolutionItems`.
    try_from BudgetResolutionPage(dto: app::ResolutionPage) {
        memos: BTreeMap<String, String> =
            dto.memos.into_iter().map(|(id, memo)| {
                let id = SafeU64::new(id, "resolutionPage.memos")?;
                Ok((id.0.to_string(), memo))
            }).collect::<Result<_, String>>()?,
        matched_total: u32 =
            u32::try_from(dto.matched_total).map_err(|_| "matchedTotal exceeds u32")?,
        pending_count: u32 =
            u32::try_from(dto.pending_count).map_err(|_| "pendingCount exceeds u32")?,
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        as_of_date: String,
        total: u32 = u32::try_from(dto.total).map_err(|_| "total exceeds u32")?,
        items: Vec<BudgetResolutionItem> = try_all(dto.items)?,
    }

    /// Single resolution revision change inside `BudgetResolutionRequestInput`.
    try_into BudgetResolutionChangeInput(r => budget::ResolutionChange) {
        transaction_id: SafeU64 = r.transaction_id.entity("change.transactionId")?,
        effective_date: String = parse_strict_date(&r.effective_date, "change.effectiveDate")?,
        source_hash: String,
        parts: Vec<BudgetResolutionPart> = try_all(r.parts)?,
    }

    /// Request payload for `Budgets.previewResolution` and `Budgets.applyResolution`.
    try_into BudgetResolutionRequestInput(r => app::ResolutionRequest) {
        expected_version: SafeU64 = r.expected_version.0,
        as_of_date: String = parse_strict_date(&r.as_of_date, "asOfDate")?,
        changes: Vec<BudgetResolutionChangeInput> = try_all(r.changes)?,
    }

    /// Before/after preview returned by `Budgets.previewResolution` and `Budgets.previewImpact`.
    try_from BudgetPreview(dto: app::BudgetPreview) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        as_of_date: String,
        before: BudgetOverview = dto.before.try_into()?,
        after: BudgetOverview = dto.after.try_into()?,
        affected: Vec<SafeU64> = SafeU64::list(dto.affected, "budgetPreview.affected")?,
    }
}

// Envelope, Allocation, Account-on-Budget, and Impact Inputs

native_objects! {
    /// Input for one account's on-budget toggle.
    into AccountOnBudgetUpdateInput(r => app::AccountOnBudgetUpdateDto) {
        name: String,
        on_budget: bool,
    }

    /// Automatic funding rule input for a periodic budget envelope.
    try_into AutoAllocateRuleInput(r => budget::AutoAllocateRule) {
        from: String = parse_strict_date(&r.from, "autoAllocateRule.from")?,
        target: Option<String> = optional_amount(r.target, "autoAllocateRule.target")?,
    }
}

// The recurring variants have the same fields in both directions. Total
// accepts nullable dates on input, but omits unavailable dates on output.
macro_rules! budget_cadences {
    ($($unit:ident),+) => {
        /// Tagged cadence schedule input for creating/updating a budget envelope.
        #[derive(Debug, Clone, PartialEq, Eq, JsObject)]
        #[prop(tag = "kind", exact)]
        pub enum BudgetCadenceInput {
            Total {
                #[prop(skip_none)] start: Option<String>,
                #[prop(skip_none)] end: Option<String>,
            },
            $($unit { count: u32, anchor: String },)+
        }

        /// Tagged cadence schedule of a budget envelope.
        #[derive(Debug, Clone, PartialEq, Eq, JsObject)]
        #[prop(tag = "kind")]
        pub enum BudgetCadenceOutput {
            Total {
                #[prop(skip_none, ts = "string")] start: Option<String>,
                #[prop(skip_none, ts = "string")] end: Option<String>,
            },
            $($unit { count: u32, anchor: String },)+
        }

        impl TryFrom<BudgetCadenceInput> for app::BudgetCadence {
            type Error = String;

            fn try_from(value: BudgetCadenceInput) -> Result<Self, String> {
                match value {
                    BudgetCadenceInput::Total { start, end } => Ok(Self::Total {
                        start: start.map(|s| parse_strict_date(&s, "cadence.start")).transpose()?,
                        end: end.map(|s| parse_strict_date(&s, "cadence.end")).transpose()?,
                    }),
                    $(BudgetCadenceInput::$unit { count, anchor } => Ok(Self::$unit {
                        count,
                        anchor: parse_strict_date(&anchor, "cadence.anchor")?,
                    }),)+
                }
            }
        }

        impl From<app::BudgetCadence> for BudgetCadenceOutput {
            fn from(value: app::BudgetCadence) -> Self {
                match value {
                    app::BudgetCadence::Total { start, end } => Self::Total {
                        start: start.map(format_iso_date),
                        end: end.map(format_iso_date),
                    },
                    $(app::BudgetCadence::$unit { count, anchor } => Self::$unit {
                        count,
                        anchor: format_iso_date(anchor),
                    },)+
                }
            }
        }
    };
}
budget_cadences!(Days, Weeks, Months, Years);

wire_object! {
    /// Envelope input payload for `Budgets.upsertEnvelope` and `Budgets.previewImpact`.
    try_into BudgetEnvelopeInput(r => app::RawBudgetEnvelope) {
        id: Option<SafeU64> = None => SafeU64::entity_or_new(r.id, "envelope.id")?,
        name: String,
        project: Option<String> = None,
        currency: String,
        categories: Vec<String> = Vec::new(),
        match_all_outflows as "matchAllOutflows": bool = false,
        cadence: BudgetCadenceInput => r.cadence.try_into()?,
        target: String => parse_exact_decimal(&r.target, "envelope.target")?,
        archived: bool = false,
        auto_allocate_rules as "autoAllocateRules": Vec<AutoAllocateRuleInput> = Vec::new() =>
            try_all(r.auto_allocate_rules)?,
        #[skip_none] archived_at as "archivedAt": Option<String> = None =>
            r.archived_at.as_deref().map(|date| parse_strict_date(date, "envelope.archivedAt")).transpose()?,
    }
}

native_objects! {
    /// Allocation input payload for `Budgets.upsertAllocation`, `createAllocationsBatch`, and `previewImpact`.
    try_into BudgetAllocationInput(r => app::RawBudgetAllocation) {
        id: Option<SafeU64> = SafeU64::entity_or_new(r.id, "allocation.id")?,
        date: String = parse_strict_date(&r.date, "allocation.date")?,
        currency: String,
        from_envelope: Option<SafeU64> = optional_id(r.from_envelope, "allocation.fromEnvelope")?,
        to_envelope: Option<SafeU64> = optional_id(r.to_envelope, "allocation.toEnvelope")?,
        amount: String = parse_exact_decimal(&r.amount, "allocation.amount")?,
        memo: Option<String>,
    }
}

wire_object! {
    /// Filter input for `Budgets.getAllocations`.
    #[derive(Default)]
    try_into BudgetAllocationFilterInput(r => app::BudgetAllocationFilterDto) {
        envelope_id as "envelopeId": Option<SafeU64> = None => r.envelope_id.map(|id| id.0),
        project: Option<String> = None,
        general_only as "generalOnly": bool = false,
        currency: Option<String> = None,
        date_from as "dateFrom": Option<String> = None,
        date_to as "dateTo": Option<String> = None,
    }
}

native_objects! {
    /// Budget allocation row returned by `Budgets.getAllocations`.
    try_from BudgetAllocation(dto: app::BudgetAllocationDto) {
        id: SafeU64 = SafeU64::new(dto.id, "allocation.id")?,
        date: String,
        currency: String,
        #[prop(nullable)]
        from_envelope: Option<SafeU64> =
            dto.from_envelope.map(|id| SafeU64::new(id, "allocation.fromEnvelope")).transpose()?,
        #[prop(nullable)] from_envelope_name: Option<String>,
        #[prop(nullable)]
        to_envelope: Option<SafeU64> =
            dto.to_envelope.map(|id| SafeU64::new(id, "allocation.toEnvelope")).transpose()?,
        #[prop(nullable)] to_envelope_name: Option<String>,
        amount: String,
        #[prop(nullable)] memo: Option<String>,
    }

    /// Impact preview payload union fields for `Budgets.previewImpact`.
    #[derive(Default)]
    try_into BudgetImpactPayloadInput(r => app::ImpactPayload) {
        delete_id: Option<SafeU64> = r.delete_id.map(|v| v.0),
        allocation: Option<BudgetAllocationInput> =
            r.allocation.map(TryInto::try_into).transpose()?,
        envelope: Option<BudgetEnvelopeInput> = r.envelope.map(TryInto::try_into).transpose()?,
        transaction: Option<TransactionInput> = r.transaction.map(TryInto::try_into).transpose()?,
        start_date: Option<String>,
        updates: Option<Vec<AccountOnBudgetUpdateInput>> = r.updates.map(map_all),
    }

    /// Request payload for `Budgets.previewImpact`.
    try_into BudgetImpactInput(r => app::BudgetImpact) {
        expected_version: SafeU64 = r.expected_version.0,
        as_of_date: String,
        kind: String,
        payload: BudgetImpactPayloadInput = r.payload.try_into()?,
    }
}

// Projects Inputs

wire_object! {
    /// Input payload for `Projects.upsert` and `Projects.upsertWithCaps`.
    try_into ProjectInput(r => app::RawProject) {
        name: String,
        status: ProjectStatus = ProjectStatus::Active => r.status.into(),
        start_date as "startDate": Option<String> = None =>
            r.start_date.as_deref().map(|date| parse_strict_date(date, "project.startDate")).transpose()?,
        end_date as "endDate": Option<String> = None =>
            r.end_date.as_deref().map(|date| parse_strict_date(date, "project.endDate")).transpose()?,
        description: Option<String> = None,
    }
}

native_objects! {
    /// Project budget cap input for `Projects.upsertBudgetCap` and `Projects.upsertWithCaps`.
    try_into ProjectBudgetCapInput(r => app::RawProjectBudgetCap) {
        project: String,
        currency: String,
        target: String = parse_exact_decimal(&r.target, "projectCap.target")?,
    }
}

wire_object! {
    /// Input payload for `Projects.upsertWithCaps`.
    try_into UpsertProjectWithCapsInput(r => app::UpsertProjectWithCapsInputDto) {
        project: ProjectInput => r.project.try_into()?,
        caps: Vec<ProjectBudgetCapInput> = Vec::new() => try_all(r.caps)?,
    }
}

native_objects! {
    /// Input payload for `Projects.previewClose`.
    into PreviewCloseProjectInput(r => app::PreviewCloseProjectInputDto) {
        name: String,
        close_date: String,
        end_date: Option<String>,
    }
}

wire_object! {
    /// Project closure details for `Projects.close`.
    try_into CloseProjectInput(r => app::CloseProjectInputDto) {
        name: String,
        status: ProjectStatus => r.status.into(),
        end_date as "endDate": Option<String> = None,
        close_date as "closeDate": String,
        sweep_remaining_balances as "sweepRemainingBalances": bool = false,
    }
}

native_objects! {
    /// Snapshot-versioned close-project preview response returned by `Projects.readPreviewClose`.
    try_from VersionedProjectClosePreview(dto: app::VersionedRead<Vec<app::BudgetEnvelopeEvaluationDto>>) {
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        data: Vec<BudgetEnvelopeEvaluation> = try_all(dto.data)?,
    }
}

native_objects! {
    writes {
        /// Request payload for `Budgets.setAccountsOnBudget`.
        SetAccountsOnBudgetRequestInput {
            updates: Vec<AccountOnBudgetUpdateInput>,
            budget_start_date: Option<String>,
        }
        /// Request payload for `Budgets.setStartDate`.
        SetBudgetStartDateRequestInput { start_date: Option<String> }
        /// Request payload for `Budgets.upsertEnvelope`.
        UpsertBudgetEnvelopeRequestInput { input: BudgetEnvelopeInput }
        /// Request payload for `Budgets.deleteEnvelope`.
        DeleteBudgetEnvelopeRequestInput { id: SafeU64 }
        /// Request payload for `Budgets.upsertAllocation`.
        UpsertBudgetAllocationRequestInput { input: BudgetAllocationInput }
        /// Request payload for `Budgets.deleteAllocation`.
        DeleteBudgetAllocationRequestInput { id: SafeU64 }
        /// Request payload for `Budgets.createAllocationsBatch`.
        CreateBudgetAllocationsBatchRequestInput {
            allocations: Vec<BudgetAllocationInput>,
            description: Option<String>,
        }
        /// Request payload for `Projects.close`.
        CloseProjectRequestInput { input: CloseProjectInput }
    }
}

native_objects! {
    requests {
        /// Request payload for `Projects.deleteBudgetCap`.
        pub struct DeleteProjectBudgetCapRequestInput {
            pub project: String,
            pub currency: String,
            pub expected_version: Option<SafeU64>,
        }
    }
}

// Budgets & Projects Modules

host_methods! {
    /// Typed in-process budgets module (queries, resolution, impact preview, settings, envelopes, and allocations).
    Budgets(host);

    /// Read the snapshot-versioned budget overview as of an optional ISO date.
    fn read_overview(request: Option<BudgetOverviewRequestInput>) -> BudgetOverview
        => host.read_budget_overview(request.and_then(|r| r.as_of_date));

    /// Read one envelope's activity, funding projection and target page.
    fn read_envelope_detail(input: EnvelopeDetailRequestInput) -> EnvelopeDetail
        => host.read_envelope_detail(input.into());

    /// Read balances immediately before and after a payment.
    fn read_payment_balance(input: PaymentBalanceRequestInput) -> PaymentBalanceResponse
        => host.read_payment_balance(input.into());

    /// Read multi-currency cash-flow projection series for a snapshot version and horizon.
    fn get_cash_flow(input: BudgetCashFlowRequestInput) -> BudgetCashFlowResponse
        => host.get_budget_cash_flow(input.into());

    /// Read paginated cash movements underlying one currency's cash-flow projection.
    fn get_cash_activity(input: BudgetCashActivityRequestInput) -> BudgetCashActivityResponse
        => host.get_budget_cash_activity(input.into());

    /// Query paginated budget settlement/resolution items.
    fn get_resolution_items(input: BudgetResolutionFilterInput) -> BudgetResolutionPage
        => host.get_budget_resolution_items(input.into());

    /// Preview budget settlement resolution changes without persisting.
    fn preview_resolution(input: BudgetResolutionRequestInput) -> BudgetPreview
        => host.preview_budget_resolution(input.try_into()?);

    /// Apply budget settlement resolution changes atomically with `expectedVersion` validation.
    fn apply_resolution(input: BudgetResolutionRequestInput) -> MutationResult
        => host.apply_budget_resolution(input.try_into()?);

    /// Preview the settlement impact of a pending budget, account, or transaction change.
    fn preview_impact(input: BudgetImpactInput) -> BudgetPreview
        => host.preview_budget_impact(input.try_into()?);

    /// Query filtered budget allocation history.
    fn get_allocations(filter: Option<BudgetAllocationFilterInput>) -> Vec<BudgetAllocation>
        => host.get_budget_allocations(filter.map(TryInto::try_into).transpose()?);

    /// Update on-budget flags for one or more accounts (and optional budget start date).
    fn set_accounts_on_budget(request: SetAccountsOnBudgetRequestInput) -> MutationResult
        => host.set_accounts_on_budget(
            request.expected_version.0,
            map_all(request.updates),
            request.budget_start_date,
        );

    /// Set or clear the global budget start date.
    fn set_start_date(request: SetBudgetStartDateRequestInput) -> MutationResult
        => host.set_budget_start_date(request.expected_version.0, request.start_date);

    /// Create or update a budget envelope with `expectedVersion` validation.
    fn upsert_envelope(request: UpsertBudgetEnvelopeRequestInput) -> MutationResult
        => host.upsert_budget_envelope(request.expected_version.0, request.input.try_into()?);

    /// Delete a budget envelope with `expectedVersion` validation.
    fn delete_envelope(request: DeleteBudgetEnvelopeRequestInput) -> MutationResult
        => host.delete_budget_envelope(request.expected_version.0, request.id.0);

    /// Create or update a single budget allocation with `expectedVersion` validation.
    fn upsert_allocation(request: UpsertBudgetAllocationRequestInput) -> MutationResult
        => host.upsert_budget_allocation(request.expected_version.0, request.input.try_into()?);

    /// Delete a single budget allocation with `expectedVersion` validation.
    fn delete_allocation(request: DeleteBudgetAllocationRequestInput) -> MutationResult
        => host.delete_budget_allocation(request.expected_version.0, request.id.0);

    /// Create multiple budget allocations atomically with `expectedVersion` validation.
    fn create_allocations_batch(request: CreateBudgetAllocationsBatchRequestInput) -> BatchMutationResult
        => host.create_budget_allocations_batch(
            request.expected_version.0,
            try_all(request.allocations)?,
            request.description,
        );
}

host_methods! {
    /// Typed in-process projects & project budget caps module.
    Projects(host);

    /// Create or update project metadata, optionally guarded by `expectedVersion`.
    fn upsert(input: ProjectInput, expected_version: Option<SafeU64>) -> MutationResult
        => host.upsert_project_checked(input.try_into()?, expected_version.map(|v| v.0));

    /// Create or update a project alongside its currency budget caps atomically,
    /// optionally guarded by `expectedVersion`.
    fn upsert_with_caps(
        input: UpsertProjectWithCapsInput,
        expected_version: Option<SafeU64>,
    ) -> MutationResult
        => host.upsert_project_with_caps_checked(input.try_into()?, expected_version.map(|v| v.0));

    /// Preview envelope balances that would be swept when closing a project.
    fn preview_close(input: PreviewCloseProjectInput) -> Vec<BudgetEnvelopeEvaluation>
        => host.preview_close_project(input.into());

    /// Preview envelope balances that would be swept when closing a project,
    /// bound to the exact snapshot version read.
    fn read_preview_close(input: PreviewCloseProjectInput) -> VersionedProjectClosePreview
        => host.read_preview_close_project(input.into());

    /// Close or archive a project (optionally sweeping remaining envelope balances).
    fn close(request: CloseProjectRequestInput) -> MutationResult
        => host.close_project(request.expected_version.0, request.input.try_into()?);

    /// Create or update a single project currency budget cap, optionally guarded by `expectedVersion`.
    fn upsert_budget_cap(
        input: ProjectBudgetCapInput,
        expected_version: Option<SafeU64>,
    ) -> MutationResult
        => host.upsert_project_budget_cap_checked(input.try_into()?, expected_version.map(|v| v.0));

    /// Delete a project currency budget cap, optionally guarded by `expectedVersion`.
    fn delete_budget_cap(request: DeleteProjectBudgetCapRequestInput) -> MutationResult
        => host.delete_project_budget_cap_checked(
            request.project,
            request.currency,
            request.expected_version.map(|v| v.0),
        );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{TestBridge, assert_stale, version};
    use serde_json::{Value, json};

    fn project(name: &str, description: &str) -> Value {
        json!({ "name": name, "status": "active", "startDate": "2026-05-01", "description": description })
    }

    fn cap(name: &str, target: &str) -> Value {
        json!({ "project": name, "currency": "CNY", "target": target })
    }

    fn project_with_cap(name: &str, description: &str, target: &str) -> Value {
        json!({ "project": project(name, description), "caps": [cap(name, target)] })
    }

    fn allocation(id: u64, date: &str, amount: &str, memo: &str) -> Value {
        json!({
            "id": null, "date": date, "currency": "CNY",
            "fromEnvelope": null, "toEnvelope": id, "amount": amount, "memo": memo
        })
    }

    fn envelope(
        version: u64,
        name: &str,
        project: Option<&str>,
        target: &str,
        cadence: Value,
    ) -> (u64, u64) {
        let result = invoke!(Budgets::upsert_envelope, {
            "expectedVersion": version,
            "input": {
                "id": null, "name": name, "project": project, "currency": "CNY",
                "categories": ["Expenses:Food"], "matchAllOutflows": false,
                "cadence": cadence, "target": target, "archived": false
            }
        });
        (
            result.entity_id.expect("new envelope id").0,
            result.snapshot_version.0,
        )
    }

    #[test]
    fn t11_input_validation_rejects_unknown_keys_bad_cadence_and_null_defaults() {
        check_input! { BudgetCashFlowRequestInput,
            { "asOfDate": "2026-05-20", "expectedVersion": 1, "horizon": 30 };
            extra: true => "unknown field `extra`";
        };
        check_input! { BudgetCadenceInput,
            { "kind": "months", "count": 1, "anchor": "2026-01-01" };
            kind: "quarters";
        };
        check_input!(BudgetAllocationFilterInput, {}; generalOnly: null);
        check_input! { CloseProjectInput,
            { "name": "Trip", "status": "completed", "closeDate": "2026-05-20" };
            sweepRemainingBalances: null;
        };
        check_input!(UpsertProjectWithCapsInput, { "project": { "name": "Trip" } }; caps: null);
    }

    #[test]
    fn t11_budgets_and_projects_crud_queries_previews_and_stale_version_protection() {
        let tmp = TestBridge::new();
        tmp.baseline();

        // 1. Read overview, cash flow, cash activity, allocations, and resolution items.
        let overview = invoke!(Budgets::read_overview, { "asOfDate": "2026-05-20" });
        let v0 = overview.snapshot_version.0;
        assert!(!overview.envelopes.is_empty());

        let cf = invoke!(Budgets::get_cash_flow, {
            "asOfDate": "2026-05-20",
            "expectedVersion": v0,
            "horizon": 30,
        });
        assert_eq!(cf.snapshot_version.0, v0);

        let activity = invoke!(Budgets::get_cash_activity, {
            "asOfDate": "2026-05-20",
            "expectedVersion": v0,
            "horizon": 30,
            "currency": "CNY",
            "offset": 0,
            "limit": 20,
        });
        assert_eq!(activity.snapshot_version.0, v0);

        let allocs = Budgets::get_allocations(None, System::default()).unwrap();
        assert_eq!(allocs.len(), 1);
        assert_eq!(allocs[0].to_envelope_name.as_deref(), Some("Meals"));

        let res_page = invoke!(Budgets::get_resolution_items, { "asOfDate": "2026-05-20" });
        assert_eq!(res_page.snapshot_version.0, v0);

        // 2. Empty resolution batch is rejected with INVALID_SPLIT; impact preview works.
        let empty = json!({ "expectedVersion": v0, "asOfDate": "2026-05-20", "changes": [] });
        let preview_err = try_invoke!(Budgets::preview_resolution, empty).unwrap_err();
        let apply_err = try_invoke!(Budgets::apply_resolution, empty).unwrap_err();
        assert!(preview_err.contains("INVALID_SPLIT"));
        assert!(apply_err.contains("INVALID_SPLIT"));

        let impact = invoke!(Budgets::preview_impact, {
            "expectedVersion": v0,
            "asOfDate": "2026-05-20",
            "kind": "startDate",
            "payload": { "startDate": "2026-05-01" },
        });
        assert_eq!(impact.snapshot_version.0, v0);

        // 3. Budget settings + envelope + allocation + batch CRUD + stale version check.
        let r_start = invoke!(Budgets::set_start_date, {
            "expectedVersion": v0,
            "startDate": "2026-04-01",
        });
        let v1 = r_start.snapshot_version.0;
        assert!(v1 > v0);

        // Stale expectedVersion rejected on setAccountsOnBudget.
        let updates = json!([{ "name": "Assets:Cash", "onBudget": true }]);
        let stale = try_invoke!(Budgets::set_accounts_on_budget, { "expectedVersion": v0, "updates": updates });
        assert_stale(v1, stale);

        let r_acct = invoke!(Budgets::set_accounts_on_budget, {
            "expectedVersion": v1,
            "updates": updates,
            "budgetStartDate": "2026-04-01",
        });
        let v2 = r_acct.snapshot_version.0;

        let cadence = json!({ "kind": "months", "count": 1, "anchor": "2026-05-01" });
        let (env_id, v3) = envelope(v2, "Coffee", None, "100.00", cadence);
        let input = allocation(env_id, "2026-05-15", "25.00", "Coffee fund");
        let alloc = invoke!(Budgets::upsert_allocation, { "expectedVersion": v3, "input": input });
        let alloc_id = alloc.entity_id.expect("new allocation id").0;
        let batch = invoke!(Budgets::create_allocations_batch, {
            "expectedVersion": alloc.snapshot_version.0,
            "allocations": [allocation(env_id, "2026-05-16", "15.00", "Top up")],
            "description": "Batch fund"
        });
        assert_eq!(batch.entity_ids.len(), 1);
        let mut version = batch.snapshot_version.0;
        for id in [alloc_id, batch.entity_ids[0].0] {
            let result =
                invoke!(Budgets::delete_allocation, { "expectedVersion": version, "id": id });
            version = result.snapshot_version.0;
        }

        let removed = invoke!(Budgets::delete_envelope, {
            "expectedVersion": version, "id": env_id
        });
        let v8 = removed.snapshot_version.0;

        // A project can also be created without an explicit version.
        let name = "Renovation";
        let input = project(name, "Kitchen refresh");
        let r_proj = invoke!(Projects::upsert, input, None);
        assert!(r_proj.snapshot_version.0 > v8);

        let input = cap(name, "5000.00");
        let r_cap = invoke!(Projects::upsert_budget_cap, input, None);
        let removed = invoke!(Projects::delete_budget_cap, { "project": name, "currency": "CNY" });
        assert!(removed.snapshot_version.0 > r_cap.snapshot_version.0);
        let input = project_with_cap(name, "Updated", "6000.00");
        let saved = invoke!(Projects::upsert_with_caps, input, None);
        let v_before_close = saved.snapshot_version.0;
        let close = json!({ "name": name, "closeDate": "2026-05-20" });
        assert!(invoke!(Projects::preview_close, close).is_empty());
        let versioned_preview = invoke!(Projects::read_preview_close, close);
        assert_eq!(versioned_preview.snapshot_version.0, v_before_close);
        assert!(versioned_preview.data.is_empty());

        let r_closed = invoke!(Projects::close, {
            "expectedVersion": v_before_close,
            "input": {
                "name": "Renovation",
                "status": "completed",
                "closeDate": "2026-05-20",
                "sweepRemainingBalances": false
            }
        });
        assert!(r_closed.snapshot_version.0 > v_before_close);
    }

    #[test]
    fn resolution_applies_to_the_previewed_payment() {
        let tmp = TestBridge::new();
        tmp.baseline();
        // The baseline Trip receipt is split across two expense legs. Use
        // a single expense with no project to exercise the Coffee envelope.
        let cadence = json!({ "kind": "months", "count": 1, "anchor": "2026-05-01" });
        let (target_env, before) = envelope(version(), "Coffee", None, "100.00", cadence);
        let receipt = invoke!(crate::transactions::Transactions::upsert, {
            "expectedVersion": before,
            "input": { "date": "2026-05-14", "postings": [
                { "account": "Assets:Cash", "amount": "-10.50", "currency": "CNY" },
                { "account": "Expenses:Food", "amount": "10.50", "currency": "CNY" }
            ]}
        });
        let version = receipt.snapshot_version.0;
        let id = receipt.entity_id.unwrap().0;
        let page = invoke!(Budgets::get_resolution_items, { "asOfDate": "2026-05-20", "transactionId": id });
        let item = &page.items[0];
        assert_eq!(item.transaction_id.0, id);
        let expense_leg = &item.expenses[0];
        let payment_leg = &item.payments[0];
        assert!(expense_leg.candidates.contains(&SafeU64(target_env)));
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
        let split =
            json!({ "expectedVersion": version, "asOfDate": "2026-05-20", "changes": [change] });
        let preview = invoke!(Budgets::preview_resolution, split);
        assert_eq!(preview.snapshot_version.0, version);
        let applied = invoke!(Budgets::apply_resolution, split);
        assert!(applied.snapshot_version.0 > version);
        let replay = try_invoke!(Budgets::apply_resolution, split).unwrap_err();
        assert!(replay.contains("STALE_SNAPSHOT"));
    }

    #[test]
    fn t11_projects_checked_writes_reject_stale_version_and_read_preview_close_binds_snapshot() {
        let tmp = TestBridge::new();
        tmp.baseline();

        let name = "SummerTrip";
        let v0 = version();
        let upsert = |version, description| {
            let input = project(name, description);
            try_invoke!(Projects::upsert, input, Some(SafeU64(version)))
        };
        assert_stale(v0, upsert(v0.saturating_sub(1), "Stale"));
        let v1 = upsert(v0, "Original").unwrap().snapshot_version.0;
        assert!(v1 > v0);

        let set_cap = |version, target| {
            let input = cap(name, target);
            try_invoke!(Projects::upsert_budget_cap, input, Some(SafeU64(version)))
        };
        assert_stale(v1, set_cap(v0, "999.00"));
        let v2 = set_cap(v1, "1200.00").unwrap().snapshot_version.0;
        assert!(v2 > v1);

        let save = |version, description, target| {
            let input = project_with_cap(name, description, target);
            try_invoke!(Projects::upsert_with_caps, input, Some(SafeU64(version)))
        };
        assert_stale(v2, save(v1, "Should not overwrite", "1.00"));
        let overview_after_stale = invoke!(Budgets::read_overview, { "asOfDate": "2026-05-20" });
        let trip_summary = overview_after_stale
            .projects
            .iter()
            .find(|p| p.name == name)
            .expect("SummerTrip project summary");
        assert_eq!(
            trip_summary.currencies[0].cap_target.as_deref(),
            Some("1200.00")
        );

        let v3 = save(v2, "Updated", "1500.00").unwrap().snapshot_version.0;
        assert!(v3 > v2);
        let remove = |version: u64| {
            try_invoke!(Projects::delete_budget_cap, {
                "project": name, "currency": "CNY", "expectedVersion": version
            })
        };
        assert_stale(v3, remove(v2));
        let v4 = remove(v3).unwrap().snapshot_version.0;
        assert!(v4 > v3);

        // A funded project must return a non-empty preview for the same snapshot.
        let cadence = json!({ "kind": "total", "start": "2026-05-01", "end": null });
        let (id, v5) = envelope(v4, "SummerTrip Flights", Some(name), "800.00", cadence);
        let input = allocation(id, "2026-05-15", "200.00", "Flight deposit");
        let alloc = invoke!(Budgets::upsert_allocation, { "expectedVersion": v5, "input": input });
        let v6 = alloc.snapshot_version.0;
        let versioned = invoke!(Projects::read_preview_close, {
            "name": "SummerTrip",
            "closeDate": "2026-05-20"
        });
        assert_eq!(versioned.snapshot_version.0, v6);
        assert_eq!(versioned.data.len(), 1);
        assert_eq!(versioned.data[0].name, "SummerTrip Flights");
        assert_eq!(versioned.data[0].period_assigned, "200.00");
        assert_eq!(versioned.data[0].sweepable, "200.00");
    }
}

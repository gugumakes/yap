//! Typed in-process reads. Estimates are ephemeral inputs, never ledger entries.
use super::{BudgetCashPointDto, EntityIdDto, IsoDate};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PeriodScope {
    Period,
    History,
    All,
}

pub struct BudgetEstimate {
    pub date: IsoDate,
    pub amount: String,
    pub estimate: u32,
}

pub struct EnvelopeDetailRequest {
    pub expected_version: u64,
    pub as_of_date: IsoDate,
    pub envelope_id: EntityIdDto,
    pub selected: IsoDate,
    pub display_scale: u32,
    pub scope: PeriodScope,
    pub estimates: Vec<BudgetEstimate>,
    pub target_offset: Option<u32>,
}

#[derive(Clone, Copy)]
pub enum MovementKind {
    Payment,
    Automatic,
    Memo,
    From,
    To,
    Estimate,
}

pub struct EnvelopeMovement {
    pub date: IsoDate,
    pub amount: String,
    pub kind: MovementKind,
    pub name: String,
    pub transaction_id: Option<EntityIdDto>,
    pub estimate: Option<u32>,
    pub pending: bool,
    pub balance: Option<String>,
}

pub struct PeriodTarget {
    pub start: IsoDate,
    pub end: IsoDate,
    pub net: String,
    pub used: Option<String>,
    pub gap: Option<String>,
}

pub struct EnvelopeTimeline {
    pub start: IsoDate,
    pub previous: Option<IsoDate>,
    pub next: Option<IsoDate>,
    pub carry: String,
    pub net: String,
    pub total: u32,
    pub offset: u32,
    pub targets: Vec<PeriodTarget>,
}

pub struct PeriodAverages {
    pub spent: Option<String>,
    pub assigned: String,
    pub difference: Option<String>,
}

pub struct EnvelopeDetail {
    pub averages: Option<PeriodAverages>,
    pub from: IsoDate,
    pub to: IsoDate,
    pub rows: Vec<EnvelopeMovement>,
    pub days: Vec<BudgetCashPointDto>,
    pub timeline: Option<EnvelopeTimeline>,
    pub current: bool,
    pub complete: bool,
    pub gap: String,
    pub first_gap: Option<IsoDate>,
    pub scheduled: String,
    pub expected: String,
    pub remaining: Option<String>,
    pub spent: Option<String>,
    pub assigned: String,
    pub target: String,
    pub to_target: Option<String>,
    pub after_payments: Option<String>,
    pub closing: Option<String>,
    pub transaction_ids: Vec<EntityIdDto>,
}

pub struct PaymentBalanceRequest {
    pub expected_version: u64,
    pub as_of_date: IsoDate,
    pub envelope_id: EntityIdDto,
    pub transaction_id: EntityIdDto,
}

pub struct PaymentBalance {
    pub before: String,
    pub after: String,
}

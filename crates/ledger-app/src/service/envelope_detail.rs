//! Read a single envelope against one workspace version. Settlement cutoffs and
//! automatic grant horizons differ: an open end must never project grants to 9999.
use chrono::NaiveDate as Date;
use ledger_core::budget::{PartKind, ResolutionItem, ResolutionPart};
use ledger_core::{
    is_valid_persisted_date, BudgetCadence, EntityId, ExactDecimal as Amount, Ledger, RawBudgetAllocation,
};

use super::{with_readable_ledger, DashboardCache};
use crate::dto::{
    BudgetEnvelopeEvaluationDto as Envelope, BudgetOverviewDto, EnvelopeDetail, EnvelopeDetailRequest,
    MovementKind, PaymentBalance, PaymentBalanceRequest, PeriodScope,
};
use crate::mapper::{allocation_window, budget_envelope, parse_strict_date};
use crate::WorkspaceHost;

mod forecast;

type Read<T> = Result<T, Box<dyn std::error::Error>>;
const ZERO: Amount = Amount::ZERO;
const MIN: Date = Date::from_ymd_opt(1, 1, 1).unwrap();
const MAX: Date = Date::from_ymd_opt(9999, 12, 31).unwrap();

fn date(raw: &str) -> Read<Date> {
    let d = parse_strict_date(raw, "budget")?;
    if !is_valid_persisted_date(d) {
        return Err("invalid budget date".into());
    }
    Ok(d)
}

fn optional_date(raw: &Option<String>) -> Read<Option<Date>> {
    raw.as_deref().map(date).transpose()
}

struct Query<'a> {
    ledger: &'a Ledger,
    cache: &'a DashboardCache,
    overview: &'a BudgetOverviewDto,
    env: &'a Envelope,
    id: EntityId,
    as_of: Date,
}

impl WorkspaceHost {
    fn with_envelope<T>(
        &self,
        expected: u64,
        as_of: &str,
        id: u64,
        read: impl FnOnce(Query<'_>) -> Read<T>,
    ) -> Result<T, String> {
        let state = self.current()?;
        with_readable_ledger(&state.manager, |version, ledger, cfg| {
            if version != expected {
                return Err("STALE_SNAPSHOT refresh before loading envelope".into());
            }
            let as_of = date(as_of).map_err(|e| e.to_string())?;
            let cache = &state.dashboard_cache;
            let cached = cache.budget(version, ledger, as_of, &cfg.display_currency)?;
            let overview = &cached.overview;
            let env = overview.envelopes.iter().find(|e| e.id == id).ok_or("unknown budget envelope")?;
            let id = EntityId::new(id).map_err(|e| e.to_string())?;
            read(Query { ledger, cache, overview, env, id, as_of }).map_err(|e| e.to_string())
        })
    }

    pub fn read_envelope_detail(&self, input: EnvelopeDetailRequest) -> Result<EnvelopeDetail, String> {
        self.with_envelope(input.expected_version, &input.as_of_date, input.envelope_id, |q| q.detail(&input))
    }

    pub fn read_payment_balance(
        &self,
        input: PaymentBalanceRequest,
    ) -> Result<Option<PaymentBalance>, String> {
        self.with_envelope(input.expected_version, &input.as_of_date, input.envelope_id, |q| {
            q.payment_balance(input.transaction_id)
        })
    }
}

struct Event<'a> {
    date: Date,
    amount: Amount,
    kind: MovementKind,
    name: &'a str,
    transaction_id: Option<u64>,
    estimate: Option<u32>,
    pending: bool,
}

impl Event<'_> {
    fn new(date: Date, amount: Amount, kind: MovementKind) -> Self {
        Self { date, amount, kind, name: "", transaction_id: None, estimate: None, pending: false }
    }

    fn grants(env: &Envelope, lower: Date, upper: Date) -> impl Iterator<Item = Self> + '_ {
        env.auto_allocations
            .iter()
            .filter(move |g| lower <= g.date && g.date <= upper)
            .map(|g| Self::new(g.date, g.amount, MovementKind::Automatic))
    }

    fn spending(&self) -> bool {
        matches!(self.kind, MovementKind::Payment | MovementKind::Estimate)
    }
}

// A refund only reduces spending after it has been linked successfully.
fn parts(item: &ResolutionItem, id: EntityId) -> impl Iterator<Item = &ResolutionPart> {
    item.parts.iter().zip(&item.statuses).filter_map(move |(p, status)| {
        (p.envelope_id == Some(id)
            && (p.kind == PartKind::Expense || (p.kind == PartKind::Refund && status == "refund")))
            .then_some(p)
    })
}

fn signed(amount: Amount, negative: bool) -> Read<Amount> {
    Ok(if negative { amount.checked_neg()? } else { amount })
}

impl Query<'_> {
    fn allocations(&self, from: Date, to: Date) -> impl Iterator<Item = &RawBudgetAllocation> {
        allocation_window(self.ledger, from, to)
            .iter()
            .rev()
            .filter(|a| a.to_envelope == Some(self.id) || a.from_envelope == Some(self.id))
    }

    // Reverse the selected snapshot's settlements in (date, transaction id)
    // order. All allocations, including grants, precede payments on their day.
    fn payment_balance(&self, tx: u64) -> Read<Option<PaymentBalance>> {
        let Some(activity) = &self.env.cumulative_activity else {
            return Ok(None);
        };
        let history =
            self.cache.resolution_history(self.overview.snapshot_version, self.ledger, self.as_of)?;
        let mut balance = self.env.cumulative_assigned.to_exact()?.checked_sub(activity.to_exact()?)?;
        for item in history.for_envelope(self.id) {
            if item.conflict.is_some() {
                return Ok(None);
            }
            let selected = item.transaction_id.raw() == tx;
            if selected {
                for a in self.allocations(item.date, self.as_of).take_while(|a| a.date > item.date) {
                    balance = balance.checked_sub(signed(a.amount, a.from_envelope == Some(self.id))?)?;
                }
                for grant in Event::grants(self.env, item.date.succ_opt().unwrap(), self.as_of) {
                    balance = balance.checked_sub(grant.amount)?;
                }
            }
            let after = balance;
            let mut matched = false;
            for p in parts(item, self.id) {
                let Some(amount) = p.target_amount else {
                    return Ok(None);
                };
                matched = true;
                balance = balance.checked_add(signed(amount, p.kind == PartKind::Refund)?)?;
            }
            if selected {
                return Ok(
                    matched.then(|| PaymentBalance { before: balance.to_string(), after: after.to_string() })
                );
            }
        }
        Ok(None)
    }

    fn detail(&self, input: &EnvelopeDetailRequest) -> Read<EnvelopeDetail> {
        let env = self.env;
        let as_of = self.as_of;
        let version = self.overview.snapshot_version;
        let periodic = !matches!(env.cadence, BudgetCadence::Total { .. });
        let start = self.ledger.budget_start_date().unwrap_or(MIN);
        let (from, to) = if periodic {
            (start, MAX)
        } else {
            (
                start.max(optional_date(&env.period_start)?.unwrap_or(MIN)),
                optional_date(&env.period_end)?.unwrap_or(MAX),
            )
        };
        let mut events = Vec::new();
        events.extend(Event::grants(env, from, as_of.min(to)));
        for a in self.allocations(from, to) {
            let into = a.to_envelope == Some(self.id);
            let other = if into { a.from_envelope } else { a.to_envelope };
            let (kind, name) = if let Some(memo) = a.memo.as_deref().filter(|m| !m.is_empty()) {
                (MovementKind::Memo, memo)
            } else {
                let name =
                    other.and_then(|id| budget_envelope(self.ledger, id)).map_or("", |e| e.name.as_str());
                let kind = if into { MovementKind::From } else { MovementKind::To };
                (kind, name)
            };
            events.push(Event { name, ..Event::new(a.date, signed(a.amount, !into)?, kind) });
        }

        // Preserve historical attribution even when a later confirmation
        // changes a payment that was already visible on the selected date.
        let history = |cutoff| self.cache.resolution_history(version, self.ledger, cutoff);
        let past = (from <= as_of).then(|| history(as_of)).transpose()?;
        let future = (to > as_of && input.scope != PeriodScope::History).then(|| history(to)).transpose()?;
        for (history, future) in [(&past, false), (&future, true)] {
            let Some(history) = history else { continue };
            for item in history.for_envelope(self.id) {
                if item.date < from || (future && item.date <= as_of) {
                    break;
                }
                if item.conflict.is_some() || item.date > to {
                    continue;
                }
                for p in parts(item, self.id) {
                    if p.target_amount.is_none() && !periodic {
                        continue;
                    }
                    let amount = signed(p.target_amount.unwrap_or(ZERO), p.kind == PartKind::Refund)?;
                    events.push(Event {
                        name: item
                            .expenses
                            .iter()
                            .find(|e| Some(e.index) == p.expense_index)
                            .map_or(env.name.as_str(), |e| e.account.as_str()),
                        transaction_id: Some(item.transaction_id.raw()),
                        pending: p.target_amount.is_none(),
                        ..Event::new(item.date, amount, MovementKind::Payment)
                    });
                }
            }
        }

        for e in &input.estimates {
            let day = date(&e.date)?;
            let amount = Amount::parse(&e.amount)?;
            if day <= as_of || !amount.is_positive() || e.estimate == 0 {
                return Err("invalid expected expense".into());
            }
            events.push(Event {
                estimate: Some(e.estimate),
                ..Event::new(day, amount, MovementKind::Estimate)
            });
        }
        let periods = forecast::Periods::new(self, input, start, &events)?;
        if let Some(p) = &periods {
            let end = p.end(p.last);
            if end > as_of && !env.auto_allocate_rules.is_empty() {
                let projection =
                    self.cache.budget(version, self.ledger, end, &self.overview.display_currency)?;
                let projected = projection
                    .overview
                    .envelopes
                    .iter()
                    .find(|e| e.id == env.id)
                    .ok_or("unknown projected envelope")?;
                events.extend(Event::grants(projected, as_of.succ_opt().unwrap(), end));
            }
        }
        events.sort_by_key(|e| e.date);
        forecast::build(env, as_of, events, periods, input)
    }
}

#[cfg(test)]
mod tests;

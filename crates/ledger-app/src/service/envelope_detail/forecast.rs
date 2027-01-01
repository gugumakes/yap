//! Period selection, cumulative balances and funding forecasts. Only the
//! visible period, chart points and one page of targets cross the UI boundary.
use std::collections::{BTreeSet, HashSet};

use chrono::Days;
use ledger_core::{budget::periodic_start_for_index, periodic_index_and_bounds};

use super::*;
use crate::dto::{BudgetCashPointDto, EnvelopeMovement, EnvelopeTimeline, PeriodAverages, PeriodTarget};

const PAGE: u32 = 12;

pub(super) struct Periods<'a> {
    cadence: &'a BudgetCadence,
    as_of: Date,
    scope: PeriodScope,
    start: Date,
    first: i64,
    current: i64,
    picked: i64,
    pub(super) last: i64,
}

impl<'a> Periods<'a> {
    pub(super) fn new(
        q: &'a Query<'_>,
        input: &EnvelopeDetailRequest,
        budget_start: Date,
        events: &[Event<'_>],
    ) -> Read<Option<Self>> {
        let cadence = &q.env.cadence;
        let Some(anchor) = periodic_start_for_index(cadence, 0) else { return Ok(None) };
        let as_of = q.as_of;
        let selected = date(&input.selected)?;
        let at = |day| periodic_index_and_bounds(cadence, day).ok_or("invalid period");
        let current = at(as_of)?.0;
        let earliest = events.iter().map(|e| e.date).fold(anchor.min(as_of), Date::min);
        let mut start = at(earliest)?.1;
        if budget_start <= as_of {
            start = start.max(budget_start);
        }
        let first = at(start)?.0;
        let picked = at(selected.max(start))?.0;
        let scope = input.scope;
        let last = if scope == PeriodScope::History {
            current
        } else {
            let project_end = q
                .overview
                .projects
                .iter()
                .find(|p| Some(&p.name) == q.env.project.as_ref())
                .and_then(|p| p.end_date.as_deref())
                .map(date)
                .transpose()?;
            let horizon =
                project_end.or_else(|| periodic_start_for_index(cadence, current + 1)).unwrap_or(as_of);
            let latest = events.iter().map(|e| e.date).fold(horizon.max(as_of).max(selected), Date::max);
            at(latest)?.0
        };
        Ok(Some(Self { cadence, as_of, scope, start, first, current, picked, last }))
    }

    fn begin(&self, k: i64) -> Date {
        if k == self.first {
            self.start
        } else {
            periodic_start_for_index(self.cadence, k).expect("index within persisted period range")
        }
    }

    pub(super) fn end(&self, k: i64) -> Date {
        if self.scope == PeriodScope::History && k == self.current {
            return self.as_of;
        }
        periodic_start_for_index(self.cadence, k + 1).and_then(|d| d.pred_opt()).unwrap_or(MAX)
    }

    fn bounds(&self) -> (Date, Date) {
        if self.scope == PeriodScope::Period {
            (self.begin(self.picked), self.end(self.picked))
        } else {
            (self.start, self.end(self.last))
        }
    }

    fn timeline(
        &self,
        events: &[Event<'_>],
        target: Amount,
        offset: Option<u32>,
    ) -> Read<(EnvelopeTimeline, Amount, Option<String>)> {
        // Prefix sums keep target pagination independent of the number of empty
        // periods (a daily cadence can cover millions of calendar days).
        let mut totals = Vec::with_capacity(events.len() + 1);
        let mut sum = Totals::default();
        totals.push(sum);
        for e in events {
            sum.apply(e)?;
            totals.push(sum);
        }
        let summary = |k| -> Read<_> {
            let start = self.begin(k);
            let end = self.end(k);
            let cutoff =
                if k == self.current && self.scope == PeriodScope::Period { self.as_of } else { end };
            let before = totals[events.partition_point(|e| e.date < start)];
            let after = totals[events.partition_point(|e| e.date <= cutoff)];
            let carry = before.balance()?;
            let net = after.assigned.checked_sub(before.assigned)?;
            let used = after.spent.checked_sub(before.spent)?;
            let funded = net.checked_add(carry.max(ZERO))?;
            let gap = target.checked_sub(funded)?.max(ZERO);
            Ok((
                carry,
                PeriodTarget {
                    start: start.to_string(),
                    end: end.to_string(),
                    net: net.to_string(),
                    used: (before.pending == after.pending).then(|| used.to_string()),
                    gap: (before.pending == 0).then(|| gap.to_string()),
                },
            ))
        };
        let (carry, picked) = summary(self.picked)?;
        let total = (self.last - self.first + 1) as u32;
        let default = ((self.picked - self.first) as u32).saturating_sub(3).min(total.saturating_sub(PAGE));
        let offset = offset.filter(|&i| i < total).unwrap_or(default);
        let targets = (offset..total.min(offset + PAGE))
            .map(|i| summary(self.first + i64::from(i)).map(|(_, row)| row))
            .collect::<Read<_>>()?;
        Ok((
            EnvelopeTimeline {
                start: self.start.to_string(),
                previous: (self.picked > self.first).then(|| self.begin(self.picked - 1).to_string()),
                next: periodic_start_for_index(self.cadence, self.picked + 1).map(|d| d.to_string()),
                carry: carry.to_string(),
                net: picked.net,
                total,
                offset,
                targets,
            },
            carry,
            picked.gap,
        ))
    }
}

#[derive(Clone, Copy, Default)]
struct Totals {
    spent: Amount,
    assigned: Amount,
    pending: usize,
}

impl Totals {
    fn apply(&mut self, e: &Event<'_>) -> Read<()> {
        let value = if e.spending() { &mut self.spent } else { &mut self.assigned };
        *value = value.checked_add(e.amount)?;
        self.pending += usize::from(e.pending);
        Ok(())
    }

    fn balance(&self) -> Read<Amount> {
        Ok(self.assigned.checked_sub(self.spent)?)
    }
}

fn scaled_target(target: Amount, count: i64) -> Read<Amount> {
    Ok(Amount::new(target.mantissa().checked_mul(count.into()).ok_or("target overflow")?, target.scale())?)
}

// Divide before scaling up to keep large mantissas representable. Round
// once, half to even, at the currency precision chosen by the display.
fn average(value: Amount, count: u32, scale: u32) -> Read<String> {
    if scale > u32::from(ledger_core::MAX_SCALE) {
        return Err("invalid display scale".into());
    }
    let source = u32::from(value.scale());
    let divisor = i128::from(count) * 10_i128.pow(source.saturating_sub(scale));
    let factor = 10_i128.pow(scale.saturating_sub(source));
    let remainder = (value.mantissa() % divisor) * factor;
    let mut units = (value.mantissa() / divisor)
        .checked_mul(factor)
        .and_then(|base| base.checked_add(remainder / divisor))
        .ok_or("average overflow")?;
    let twice = (remainder % divisor).abs() * 2;
    if twice > divisor || (twice == divisor && units % 2 != 0) {
        units = units.checked_add(remainder.signum()).ok_or("average overflow")?;
    }
    Ok(Amount::new(units, scale as u8)?.to_string())
}

pub(super) fn build(
    env: &Envelope,
    as_of: Date,
    events: Vec<Event<'_>>,
    periods: Option<Periods<'_>>,
    input: &EnvelopeDetailRequest,
) -> Read<EnvelopeDetail> {
    let target = env.target.to_exact()?;
    let aggregate = periods.as_ref().is_some_and(|p| p.scope != PeriodScope::Period);
    let current = !aggregate && periods.as_ref().is_none_or(|p| p.picked == p.current);
    let mut totals = Totals::default();
    let mut to_target = None;
    let mut timeline = None;
    let mut dates = BTreeSet::new();
    let (from, to, opening) = if let Some(p) = &periods {
        let (info, carry, gap) = p.timeline(&events, target, input.target_offset)?;
        timeline = Some(info);
        if aggregate {
            // Sample long ranges, retaining every posting date at full precision.
            let step = ((p.last - p.first) / 4000) + 1;
            for k in ((p.first + step)..=p.last).step_by(step as usize) {
                dates.insert(p.begin(k));
            }
        } else {
            totals.spent = carry.checked_neg()?.max(ZERO);
            totals.assigned = carry.max(ZERO);
            to_target = gap;
        }
        let (from, to) = p.bounds();
        (from, to, ZERO)
    } else {
        let from = optional_date(&env.period_start)?
            .or_else(|| events.first().map(|e| e.date))
            .unwrap_or((as_of - Days::new(90)).max(MIN))
            .min(as_of);
        let to = optional_date(&env.period_end)?
            .unwrap_or_else(|| (as_of + Days::new(90)).min(MAX).max(events.last().map_or(as_of, |e| e.date)))
            .max(as_of);
        let prior_assigned =
            env.cumulative_assigned.to_exact()?.checked_sub(env.period_assigned.to_exact()?)?;
        let prior_spent = env
            .cumulative_activity
            .as_ref()
            .map(|v| v.to_exact())
            .transpose()?
            .unwrap_or(ZERO)
            .checked_sub(env.confirmed_spent.to_exact()?)?;
        (from, to, prior_assigned.checked_sub(prior_spent)?)
    };
    if current {
        let funded = if periods.is_some() { &env.period_assigned } else { &env.cumulative_assigned };
        to_target = Some(target.checked_sub(funded.to_exact()?)?.max(ZERO).to_string());
    }

    let known = env.available.is_some() && !events.iter().any(|e| e.pending && e.date <= to);
    let mut scheduled = ZERO;
    let mut expected = ZERO;
    let mut ids = if current { env.period_activity_tx_ids.clone() } else { Vec::new() };
    let mut seen = HashSet::new();
    dates.extend([from, to]);
    if (from..=to).contains(&as_of) {
        dates.insert(as_of);
    }
    let rows = &events[events.partition_point(|e| e.date < from)..events.partition_point(|e| e.date <= to)];
    for event in rows {
        if event.spending() && event.date > as_of {
            let value = if event.estimate.is_some() { &mut expected } else { &mut scheduled };
            *value = value.checked_add(event.amount)?;
        }
        if !current && event.date <= as_of {
            if let Some(id) = event.transaction_id.filter(|id| seen.insert(*id)) {
                ids.push(id);
            }
        }
        dates.insert(event.date);
    }
    let complete = known && (!current || scheduled == env.scheduled_in_period.to_exact()?);
    let mut days = Vec::with_capacity(dates.len());
    let mut gap = ZERO;
    let mut first_gap = None;
    let mut closing = ZERO;
    let mut goal = target;
    let mut output = Vec::with_capacity(rows.len());
    let mut groups = rows.chunk_by(|a, b| a.date == b.date).peekable();
    for day in dates {
        if let Some(p) = periods.as_ref().filter(|_| aggregate) {
            let (k, ..) = periodic_index_and_bounds(p.cadence, day).ok_or("invalid target date")?;
            goal = scaled_target(target, k - p.first + 1)?;
        }
        let entries = groups.next_if(|g| g[0].date == day).unwrap_or_default();
        for e in entries {
            totals.apply(e)?;
        }
        closing = totals.balance()?.checked_add(opening)?;
        output.extend(entries.iter().map(|e| EnvelopeMovement {
            date: day.to_string(),
            amount: e.amount.to_string(),
            kind: e.kind,
            name: e.name.to_owned(),
            transaction_id: e.transaction_id,
            estimate: e.estimate,
            pending: e.pending,
            balance: complete.then(|| closing.to_string()),
        }));
        if day >= as_of && closing.is_negative() {
            first_gap.get_or_insert_with(|| day.to_string());
            gap = gap.max(closing.checked_neg()?);
        }
        days.push(BudgetCashPointDto {
            date: day.to_string(),
            values: [totals.spent.to_string(), totals.assigned.to_string(), goal.to_string()],
        });
    }
    let allowance = if periods.is_some() && !aggregate && !goal.is_zero() {
        closing.min(goal.checked_sub(totals.spent)?)
    } else {
        closing
    }
    .max(ZERO);
    let (remaining, spent, assigned) = if current {
        (
            env.available.as_ref().map(ToString::to_string),
            env.period_activity.as_ref().map(ToString::to_string),
            env.period_assigned.to_string(),
        )
    } else {
        (
            known.then(|| if aggregate { closing } else { allowance }.to_string()),
            known.then(|| totals.spent.to_string()),
            totals.assigned.to_string(),
        )
    };
    let averages = if let Some(t) = timeline.as_ref().filter(|_| aggregate) {
        let mean = |value| average(value, t.total, input.display_scale);
        Some(PeriodAverages {
            spent: known.then(|| mean(totals.spent)).transpose()?,
            assigned: mean(totals.assigned)?,
            difference: known.then(|| goal.checked_sub(totals.spent)).transpose()?.map(|v| v.to_string()),
        })
    } else {
        None
    };
    Ok(EnvelopeDetail {
        averages,
        from: from.to_string(),
        to: to.to_string(),
        rows: output,
        days,
        timeline,
        current,
        complete,
        gap: gap.to_string(),
        first_gap,
        scheduled: scheduled.to_string(),
        expected: expected.to_string(),
        remaining,
        spent,
        assigned,
        target: goal.to_string(),
        to_target,
        after_payments: complete.then(|| allowance.to_string()),
        closing: complete.then(|| closing.to_string()),
        transaction_ids: ids,
    })
}

#[cfg(test)]
#[test]
fn averages_round_once_at_currency_precision() {
    for (raw, scale, expected) in [
        ("1.01", 2, "0.50"),
        ("-1.0300", 2, "-0.52"),
        ("5", 0, "2"),
        ("1", 6, "0.500000"),
        ("0.010000000000000001", 2, "0.01"),
    ] {
        assert_eq!(average(Amount::parse(raw).unwrap(), 2, scale).unwrap(), expected);
    }
}

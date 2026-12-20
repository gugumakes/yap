//! Derive automatic grants in a single chronological pass over ledger facts.
//! No generated grant enters the ledger, allocation history or undo stack.
use super::*;
use ExactDecimal as Money;

struct Opening {
    index: usize,
    target: Money,
    through: NaiveDate,
}

fn opening_on_or_after(cadence: &BudgetCadence, from: NaiveDate) -> Option<NaiveDate> {
    let (k, start, _) = periodic_index_and_bounds(cadence, from)?;
    periodic_start_for_index(cadence, k + i64::from(start < from))
}

// Schedule only the next opening in each enabled rule interval. A mid-period
// rule waits until the next opening. Only the budget or project start can
// shorten the first period.
fn schedule(
    calendar: &mut BTreeMap<NaiveDate, Day>,
    index: usize,
    env: &RawBudgetEnvelope,
    start: Option<NaiveDate>,
    end: NaiveDate,
) -> bool {
    let Some(anchor) = periodic_start_for_index(&env.cadence, 0) else {
        return false;
    };
    let first = start.unwrap_or(anchor).max(anchor);
    let last = if env.archived {
        let Some(cutoff) = env.archived_at else {
            return false;
        };
        end.min(cutoff)
    } else {
        end
    };
    let mut scheduled = false;
    let rules = &env.auto_allocate_rules;
    for (i, rule) in rules.iter().enumerate() {
        let Some(target) = rule.target.filter(|t| t.is_positive()) else {
            continue;
        };
        let date = if rule.from <= first {
            first
        } else if let Some(date) = opening_on_or_after(&env.cadence, rule.from) {
            date
        } else {
            continue;
        };
        let through = rules
            .get(i + 1)
            .and_then(|r| r.from.pred_opt())
            .map_or(last, |until| until.min(last));
        if date <= through {
            calendar.entry(date).or_default().openings.push(Opening {
                index,
                target,
                through,
            });
            scheduled = true;
        }
    }
    scheduled
}

#[derive(Default)]
struct Day {
    openings: Vec<Opening>,
    activities: Vec<(usize, Money, bool)>,
    manual: Vec<(usize, Money)>,
}

#[derive(Default)]
struct Pool {
    cash: Money,
    reserved: Money,
}

#[derive(Default)]
struct Balance {
    carry: Money,
    actual: Money,
}

impl Balance {
    fn adjust(
        &mut self,
        pool: &mut Pool,
        delta: Money,
        affects_reserve: bool,
    ) -> Result<(), DecimalError> {
        self.carry = self.carry.checked_add(delta)?;
        if affects_reserve {
            let old = self.actual.max(Money::ZERO);
            self.actual = self.actual.checked_add(delta)?;
            pool.reserved = pool
                .reserved
                .checked_sub(old)?
                .checked_add(self.actual.max(Money::ZERO))?;
        }
        Ok(())
    }
}

pub(super) fn replay(
    ledger: &BudgetView<'_>,
    as_of: NaiveDate,
    envelopes: &[RawBudgetEnvelope],
    projects: &HashMap<&str, &Project>,
    periods: &[(Option<NaiveDate>, Option<NaiveDate>)],
    accounts: &HashSet<AccountId>,
    events: &mut [EnvelopeDatedEvents],
) -> Result<(), DecimalError> {
    if envelopes.iter().all(|e| e.auto_allocate_rules.is_empty()) {
        return Ok(());
    }
    let mut calendar = BTreeMap::<NaiveDate, Day>::new();
    let mut pools = HashMap::<&str, Pool>::new();
    for (i, env) in envelopes.iter().enumerate() {
        let project = env.project.as_deref().and_then(|name| projects.get(name));
        let start = ledger
            .start_date
            .max(project.and_then(|p| p.start_date));
        let end = as_of.min(project.and_then(|p| p.end_date).unwrap_or(as_of));
        if schedule(&mut calendar, i, env, start, end) {
            pools.entry(&env.currency).or_default();
        }
    }
    if pools.is_empty() {
        return Ok(());
    }

    // All reserves in each participating currency count, including Total and
    // manual-only envelopes. Reuse already matched payments and refunds.
    for (i, ev) in events.iter().enumerate() {
        if !pools.contains_key(envelopes[i].currency.as_str()) {
            continue;
        }
        for a in &ev.activities {
            calendar
                .entry(a.date)
                .or_default()
                .activities
                .push((i, a.amount, a.reduces_reserve));
        }
        for &(date, amount) in &ev.allocs {
            calendar.entry(date).or_default().manual.push((i, amount));
        }
    }

    // Ignore other scheduled openings when jumping to the next fact. Two
    // staggered cadences must not keep each other awake for idle centuries.
    let mut fact_dates = calendar
        .iter()
        .filter(|(_, day)| !day.activities.is_empty() || !day.manual.is_empty())
        .map(|(&date, _)| date)
        .collect::<Vec<_>>()
        .into_iter()
        .peekable();
    let mut balances: Vec<_> = envelopes.iter().map(|_| Balance::default()).collect();
    let mut transactions = ledger.cash_transactions_through(as_of).peekable();
    while let Some((date, mut day)) = calendar.pop_first() {
        // Cash includes pre-budget balances, transfers and today's postings.
        while let Some(tx) = transactions.next_if(|t| t.date <= date) {
            for p in tx
                .postings
                .iter()
                .filter(|p| accounts.contains(&p.account_id))
            {
                let currency = ledger.symbols.currency_code(p.currency_id).unwrap();
                if let Some(pool) = pools.get_mut(currency) {
                    pool.cash = pool.cash.checked_add(p.amount.sum())?;
                }
            }
        }

        // Freeze requests at yesterday's carry before applying today's spend.
        day.openings.sort_unstable_by_key(|o| envelopes[o.index].id);
        let requests = day
            .openings
            .iter()
            .map(|o| {
                o.target
                    .checked_sub(balances[o.index].carry.max(Money::ZERO))
                    .map(|value| value.max(Money::ZERO))
            })
            .collect::<Result<Vec<_>, _>>()?;
        for (i, amount, reduces_reserve) in day.activities {
            let pool = pools.get_mut(envelopes[i].currency.as_str()).unwrap();
            balances[i].adjust(pool, amount.checked_neg()?, reduces_reserve)?;
        }

        // A grant consumes its full share of today's pool even if some of it
        // covers prior debt. Never recycle a same-day manual release.
        let mut remaining = HashMap::new();
        for (opening, request) in day.openings.iter().zip(requests) {
            let i = opening.index;
            let currency = envelopes[i].currency.as_str();
            let pool = pools.get_mut(currency).unwrap();
            let ready = remaining
                .entry(currency)
                .or_insert(pool.cash.checked_sub(pool.reserved)?.max(Money::ZERO));
            let amount = request.min(*ready);
            *ready = ready.checked_sub(amount)?;
            if amount.is_positive() {
                balances[i].adjust(pool, amount, true)?;
                events[i]
                    .auto_allocations
                    .push(AutoAllocation { date, amount });
            }
            if periods[i].0.is_some_and(|start| date >= start) {
                events[i].auto_allocation_shortfall = request.checked_sub(amount)?.max(Money::ZERO);
            }
        }

        for (i, amount) in day.manual {
            let pool = pools.get_mut(envelopes[i].currency.as_str()).unwrap();
            balances[i].adjust(pool, amount, true)?;
            if amount.is_positive() && events[i].auto_allocation_shortfall.is_positive() {
                let shortfall = &mut events[i].auto_allocation_shortfall;
                *shortfall = shortfall.checked_sub(amount)?.max(Money::ZERO);
            }
        }

        // Until a new fact arrives, carry can only increase and ready cash
        // can only decrease. Skip idle periods, keeping the current opening
        // to report its shortfall even if it received nothing.
        fact_dates.next_if_eq(&date);
        let next_fact = fact_dates
            .peek()
            .copied()
            .unwrap_or(as_of)
            .min(transactions.peek().map_or(as_of, |tx| tx.date));
        for opening in day.openings {
            if date >= opening.through {
                continue;
            }
            let i = opening.index;
            let env = &envelopes[i];
            let pool = &pools[env.currency.as_str()];
            let from = if pool.cash <= pool.reserved || balances[i].carry >= opening.target {
                periods[i]
                    .0
                    .filter(|&d| d > date)
                    .map_or(next_fact, |d| d.min(next_fact))
            } else {
                date.succ_opt().unwrap()
            };
            if let Some(next) = opening_on_or_after(&env.cadence, from) {
                if next <= opening.through {
                    calendar.entry(next).or_default().openings.push(opening);
                }
            }
        }
    }
    Ok(())
}

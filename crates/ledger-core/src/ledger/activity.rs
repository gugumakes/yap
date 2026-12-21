//! Read-only activity queries shared by overlapping dashboard periods.
use super::*;

type Leg = (AccountId, CurrencyId);

/// Posting slots are append-only. Include old scales in the precision bound:
/// a numeric checkpoint patch can retain trailing zeroes from a removed posting.
/// Only live postings count towards the arithmetic overflow guard.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ActivityIndex {
    large_postings: u32,
    scales: HashMap<Leg, u32>,
    mixed_precision: bool,
}

impl ActivityIndex {
    fn large(amount: ExactDecimal) -> bool {
        // At most u32::MAX posting slots exist. If every posting satisfies this
        // bound even at MAX_SCALE, every subset sum and every aligned operand
        // fits in i128. Otherwise a difference could hide an intermediate overflow.
        const LIMIT: u128 = i128::MAX as u128 / u32::MAX as u128 / 10u128.pow(MAX_SCALE as u32);
        amount.mantissa().unsigned_abs() > LIMIT * 10u128.pow(amount.scale() as u32)
    }

    pub(crate) fn add(&mut self, p: &Posting) {
        let amount = p.amount.sum();
        self.large_postings += u32::from(Self::large(amount));
        let scales = self
            .scales
            .entry((p.account_id, p.currency_id))
            .or_default();
        *scales |= 1 << amount.scale();
        self.mixed_precision |= !scales.is_power_of_two();
    }

    pub(crate) fn remove(&mut self, p: &Posting) {
        self.large_postings -= u32::from(Self::large(p.amount.sum()));
    }

    fn mixed_max(&self, key: Leg) -> Option<u8> {
        let scales = *self.scales.get(&key)?;
        (!scales.is_power_of_two()).then(|| scales.ilog2() as u8)
    }
}

/// Shares boundary balances across a period and its chart months, for one immutable ledger.
pub struct ActivityQuery<'a> {
    ledger: &'a Ledger,
    boundaries: BTreeMap<NaiveDate, Boundary>,
}

struct Boundary {
    balances: Arc<BalanceMap>,
    reversed: bool,
}

impl Ledger {
    pub fn activity_query(&self) -> ActivityQuery<'_> {
        ActivityQuery {
            ledger: self,
            boundaries: BTreeMap::new(),
        }
    }

    fn scan_activity(
        &self,
        from: NaiveDate,
        to: NaiveDate,
    ) -> Result<AccountBalances, DecimalError> {
        let mut out = AccountBalances::new();
        for tx in self.live_transactions_in_date_range(from, to) {
            for p in &tx.postings {
                out.entry(p.account_id)
                    .or_default()
                    .add_amount(p.currency_id, p.amount.sum())?;
            }
        }
        out.retain(|_, bal| !bal.is_empty());
        Ok(out)
    }
}

impl ActivityQuery<'_> {
    /// Cost in live transactions and whether to rewind from this month's end.
    fn boundary_cost(&self, date: NaiveDate, allow_reverse: bool) -> (u32, bool) {
        let month = YearMonth::from_date(date);
        if self.boundaries.contains_key(&date)
            || date == month.end_date()
            || !self.ledger.checkpoints.contains_key(&month)
        {
            return (0, false);
        }
        let before = self
            .ledger
            .count_transactions_in_range(Some(month.start_date()), date)
            .0;
        if !allow_reverse {
            return (before, false);
        }
        let after = self
            .ledger
            .count_transactions_in_range(date.succ_opt(), month.end_date())
            .0;
        (before.min(after), after < before)
    }

    fn boundary(
        &mut self,
        date: NaiveDate,
        reverse: bool,
    ) -> Result<Arc<BalanceMap>, DecimalError> {
        if let Some(map) = self.boundaries.get(&date) {
            return Ok(Arc::clone(&map.balances));
        }
        let map = if reverse {
            self.rewind(date)?
        } else {
            self.ledger.all_balances_at(date)?
        };
        self.boundaries.insert(
            date,
            Boundary {
                balances: Arc::clone(&map),
                reversed: reverse,
            },
        );
        Ok(map)
    }

    fn rewind(&self, date: NaiveDate) -> Result<Arc<BalanceMap>, DecimalError> {
        let checkpoint = &self.ledger.checkpoints[&YearMonth::from_date(date)];
        let mut map = Arc::clone(&checkpoint.balances);
        let start = date.succ_opt().expect("date precedes month end");
        for tx in self
            .ledger
            .live_transactions_in_date_range(start, checkpoint.end_date)
            .rev()
        {
            for p in tx.postings.iter().rev() {
                let balances = Arc::make_mut(&mut map);
                let balance = Arc::make_mut(balances.entry(p.account_id).or_default());
                balance.sub_amount(p.currency_id, p.amount.sum())?;
                if balance.is_empty() {
                    balances.remove(&p.account_id);
                }
            }
        }
        Ok(map)
    }

    /// Reuse a period endpoint as a dashboard stock balance without another replay.
    pub fn cached_balances_at(&self, date: NaiveDate) -> Option<Arc<BalanceMap>> {
        let boundary = self.boundaries.get(&date)?;
        // A rewound opening snapshot can contain future trailing zeroes.
        if boundary.reversed && self.ledger.indexes.activity.mixed_precision {
            return None;
        }
        Some(Arc::clone(&boundary.balances))
    }

    pub fn period_activity(
        &mut self,
        from: NaiveDate,
        to: NaiveDate,
    ) -> Result<AccountBalances, DecimalError> {
        if from > to {
            return Ok(AccountBalances::new());
        }
        if self.ledger.indexes.activity.large_postings != 0 {
            return self.ledger.scan_activity(from, to);
        }
        let (left, reverse_left) = from
            .pred_opt()
            .map_or((0, false), |day| self.boundary_cost(day, true));
        // Preserve the canonical scale of the closing stock used by the dashboard.
        let (right, reverse_right) =
            self.boundary_cost(to, !self.ledger.indexes.activity.mixed_precision);
        // For a narrow range, reading its own rows can be cheaper than reconstructing two snapshots.
        if (to - from).num_days() < 31
            && self.ledger.count_transactions_in_range(Some(from), to).0
                < left.saturating_add(right)
        {
            return self.ledger.scan_activity(from, to);
        }
        let opening = match from.pred_opt() {
            Some(day) => self.boundary(day, reverse_left)?,
            None => Arc::default(),
        };
        let closing = self.boundary(to, reverse_right)?;
        let mut out = AccountBalances::new();
        if Arc::ptr_eq(&opening, &closing) {
            return Ok(out);
        }
        for (&id, end) in closing.iter() {
            if let Some(start) = opening.get(&id) {
                if Arc::ptr_eq(start, end) {
                    continue;
                }
                let mut change = (**end).clone();
                for (currency, amount) in start.iter() {
                    change.sub_amount(currency, amount)?;
                }
                if !change.is_empty() {
                    out.insert(id, change);
                }
            } else {
                out.insert(id, (**end).clone());
            }
        }
        for (&id, start) in opening.iter() {
            if !closing.contains_key(&id) {
                out.insert(id, start.negate()?);
            }
        }
        if self.ledger.indexes.activity.mixed_precision {
            self.restore_scales(&mut out, from, to)?;
        }
        Ok(out)
    }

    /// AccountBalance drops zero entries. A nonzero result has the greatest
    /// posting scale since the last zero *within this period*, which may differ
    /// from either checkpoint. For ambiguous legs rewind just until that zero
    /// or until the highest possible scale has been seen.
    fn restore_scales(
        &self,
        out: &mut AccountBalances,
        from: NaiveDate,
        to: NaiveDate,
    ) -> Result<(), DecimalError> {
        let mut pending = HashMap::new();
        for (&id, balance) in out.iter() {
            for (currency, amount) in balance.iter() {
                let key = (id, currency);
                let Some(max) = self.ledger.indexes.activity.mixed_max(key) else {
                    continue;
                };
                let scale = amount.normalize().scale();
                if scale < max {
                    pending.insert(key, (amount, scale, max));
                }
            }
        }
        if pending.is_empty() {
            return Ok(());
        }
        for tx in self.ledger.live_transactions_in_date_range(from, to).rev() {
            for p in tx.postings.iter().rev() {
                let key = (p.account_id, p.currency_id);
                let Some((remaining, scale, max)) = pending.get_mut(&key) else {
                    continue;
                };
                let amount = p.amount.sum();
                if amount.is_zero() {
                    continue;
                }
                *remaining = remaining.checked_sub(amount)?;
                *scale = (*scale).max(amount.scale());
                if remaining.is_zero() || scale == max {
                    let balance = out.get_mut(&p.account_id).expect("known account");
                    let current = balance.get(p.currency_id);
                    if current.scale() != *scale {
                        let corrected = current
                            .normalize()
                            .checked_add(ExactDecimal::new(0, *scale)?)?;
                        balance.sub_amount(p.currency_id, current)?;
                        balance.add_amount(p.currency_id, corrected)?;
                    }
                    pending.remove(&key);
                    if pending.is_empty() {
                        return Ok(());
                    }
                }
            }
        }
        debug_assert!(pending.is_empty());
        Ok(())
    }
}

#[cfg(test)]
mod tests;

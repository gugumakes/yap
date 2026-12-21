use std::collections::BTreeMap;

use chrono::{Datelike, NaiveDate};

use super::YearMonth;
use crate::model::TransactionStatus;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Counts {
    total: u32,
    pending: u32,
}

impl Counts {
    fn add(&mut self, other: Self) {
        self.total += other.total;
        self.pending += other.pending;
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Month {
    counts: Counts,
    days: [Counts; 31],
}

/// Only occupied months are stored. Partial months need at most 31 counter reads.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Calendar(BTreeMap<YearMonth, Month>);

impl Calendar {
    pub(super) fn add(&mut self, date: NaiveDate, status: TransactionStatus) {
        let month = self.0.entry(YearMonth::from_date(date)).or_default();
        let change = Counts {
            total: 1,
            pending: u32::from(status == TransactionStatus::Pending),
        };
        month.counts.add(change);
        month.days[date.day0() as usize].add(change);
    }

    pub(super) fn remove(&mut self, date: NaiveDate, status: TransactionStatus) {
        let key = YearMonth::from_date(date);
        let month = self.0.get_mut(&key).expect("live transaction has a month");
        for counts in [&mut month.counts, &mut month.days[date.day0() as usize]] {
            counts.total -= 1;
            counts.pending -= u32::from(status == TransactionStatus::Pending);
        }
        if month.counts.total == 0 {
            self.0.remove(&key);
        }
    }

    pub(super) fn months(&self) -> impl DoubleEndedIterator<Item = YearMonth> + '_ {
        self.0.keys().copied()
    }

    pub(super) fn contains(&self, month: YearMonth) -> bool {
        self.0.contains_key(&month)
    }

    pub(crate) fn count(&self, from: Option<NaiveDate>, to: NaiveDate) -> (u32, u32) {
        let from = from.unwrap_or(NaiveDate::MIN);
        if from > to {
            return (0, 0);
        }
        let first = YearMonth::from_date(from);
        let last = YearMonth::from_date(to);
        let mut result = Counts::default();
        for (&key, month) in self.0.range(first..=last) {
            let start = if key == first {
                from.day0() as usize
            } else {
                0
            };
            let end = if key == last { to.day() as usize } else { 31 };
            if start == 0 && end == 31 {
                result.add(month.counts);
            } else {
                for &day in &month.days[start..end] {
                    result.add(day);
                }
            }
        }
        (result.total, result.pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TransactionStatus::{Cleared, Pending};

    #[test]
    fn inclusive_boundaries_leap_day_empty_months_and_removal() {
        let date = |m, d| NaiveDate::from_ymd_opt(2024, m, d).unwrap();
        let mut counts = Calendar::default();
        counts.add(date(1, 31), Pending);
        counts.add(date(2, 29), Pending);
        counts.add(date(2, 29), Cleared);
        counts.add(date(4, 1), Cleared);
        assert_eq!(counts.count(None, NaiveDate::MAX), (4, 2));
        assert_eq!(counts.count(Some(date(2, 29)), date(2, 29)), (2, 1));
        assert_eq!(counts.count(Some(date(1, 31)), date(3, 5)), (3, 2));
        assert_eq!(counts.count(Some(date(3, 1)), date(2, 29)), (0, 0));
        assert_eq!(counts.count(Some(date(3, 1)), date(3, 31)), (0, 0));
        counts.remove(date(2, 29), Pending);
        assert_eq!(counts.count(Some(date(2, 1)), date(4, 1)), (2, 0));
        counts.remove(date(2, 29), Cleared);
        assert_eq!(counts.months().map(|m| m.month).collect::<Vec<_>>(), [1, 4]);
    }
}

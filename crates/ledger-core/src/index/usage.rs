//! One summary per live catalog item. Deletions can invalidate a boundary,
//! in which case we use the existing posting/transaction bitmap to recover it.
use std::collections::{HashMap, HashSet};

use chrono::NaiveDate;
use roaring::RoaringBitmap;

use super::InvertedIndexes;
use crate::id::{AccountId, CurrencyId, EntityId, PayeeId, ProjectId, TagId};
use crate::model::{Posting, PostingLoc, Transaction};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Item {
    Account(AccountId),
    Project(ProjectId),
    Payee(PayeeId),
    Tag(TagId),
}

/// Accounts, payees and effective tags count postings; projects count transactions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsageSummary {
    pub count: u32,
    pub first: NaiveDate,
    pub last: NaiveDate,
    first_invalid: bool,
    last_invalid: bool,
}

type Recency = (NaiveDate, i64, EntityId);

#[derive(Clone, Debug, PartialEq)]
struct CurrencyUsage {
    count: u32,
    latest: Recency,
    invalid: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Usage {
    items: HashMap<Item, UsageSummary>,
    by_account: HashMap<AccountId, HashMap<CurrencyId, CurrencyUsage>>,
    currencies: HashMap<CurrencyId, u32>,
    dirty: HashSet<Item>,
}

// Tag lists may contain repeats. Count each transaction tag once per posting,
// then only additional posting tags, without allocating a set per posting.
fn visit(tx: &Transaction, mut record: impl FnMut(Item, u32)) {
    if let Some(id) = tx.project_id {
        record(Item::Project(id), 1);
    }
    for (i, &id) in tx.tag_ids.iter().enumerate() {
        if !tx.tag_ids[..i].contains(&id) {
            record(Item::Tag(id), tx.postings.len() as u32);
        }
    }
    for p in &tx.postings {
        record(Item::Account(p.account_id), 1);
        if let Some(id) = p.payee_id {
            record(Item::Payee(id), 1);
        }
        for (i, &id) in p.tag_ids.iter().enumerate() {
            if !tx.tag_ids.contains(&id) && !p.tag_ids[..i].contains(&id) {
                record(Item::Tag(id), 1);
            }
        }
    }
}

impl UsageSummary {
    fn new(date: NaiveDate) -> Self {
        Self {
            count: 0,
            first: date,
            last: date,
            first_invalid: false,
            last_invalid: false,
        }
    }

    fn add(&mut self, date: NaiveDate, count: u32) {
        self.count += count;
        if date <= self.first {
            self.first = date;
            self.first_invalid = false;
        }
        if date >= self.last {
            self.last = date;
            self.last_invalid = false;
        }
    }

    fn repair(
        &mut self,
        bitmap: &RoaringBitmap,
        deleted: &RoaringBitmap,
        split: u32,
        date: impl Fn(u32) -> NaiveDate,
    ) {
        if !self.first_invalid && !self.last_invalid {
            return;
        }
        // The prefix is chronological. Only its two live endpoints and the
        // appended, possibly backdated suffix can set a boundary.
        let live = |i: &u32| !deleted.contains(*i);
        let mut prefix = bitmap.range(..split).filter(live);
        self.first = NaiveDate::MAX;
        self.last = NaiveDate::MIN;
        for i in prefix
            .next()
            .into_iter()
            .chain(prefix.next_back())
            .chain(bitmap.range(split..).filter(live))
        {
            self.add(date(i), 0);
        }
    }
}

impl Usage {
    fn record_currency(&mut self, tx: &Transaction, p: &Posting) {
        if p.auto_trading {
            return;
        }
        let recency = (tx.date, tx.seq.unwrap_or(0), tx.id);
        let stats = self
            .by_account
            .entry(p.account_id)
            .or_default()
            .entry(p.currency_id)
            .or_insert(CurrencyUsage {
                count: 0,
                latest: recency,
                invalid: false,
            });
        stats.count += 1;
        if recency >= stats.latest {
            stats.latest = recency;
            stats.invalid = false;
        }
    }

    pub(super) fn add(&mut self, tx: &Transaction) {
        visit(tx, |item, count| {
            self.items
                .entry(item)
                .or_insert_with(|| UsageSummary::new(tx.date))
                .add(tx.date, count);
        });
        for p in &tx.postings {
            *self.currencies.entry(p.currency_id).or_default() += 1;
            self.record_currency(tx, p);
        }
    }

    pub(super) fn remove(&mut self, tx: &Transaction) {
        visit(tx, |item, count| {
            let stats = self.items.get_mut(&item).unwrap();
            stats.count -= count;
            if stats.count == 0 {
                self.items.remove(&item);
                return;
            }
            stats.first_invalid |= tx.date == stats.first;
            stats.last_invalid |= tx.date == stats.last;
            if stats.first_invalid || stats.last_invalid {
                self.dirty.insert(item);
            }
        });
        for p in &tx.postings {
            let count = self.currencies.get_mut(&p.currency_id).unwrap();
            *count -= 1;
            if *count == 0 {
                self.currencies.remove(&p.currency_id);
            }
            if p.auto_trading {
                continue;
            }
            let account = self.by_account.get_mut(&p.account_id).unwrap();
            let stats = account.get_mut(&p.currency_id).unwrap();
            stats.count -= 1;
            if stats.count == 0 {
                account.remove(&p.currency_id);
                if account.is_empty() {
                    self.by_account.remove(&p.account_id);
                }
            } else if stats.latest == (tx.date, tx.seq.unwrap_or(0), tx.id) {
                stats.invalid = true;
                self.dirty.insert(Item::Account(p.account_id));
            }
        }
    }
}

impl InvertedIndexes {
    /// Resolve invalidated boundaries once per affected item after all removals
    /// and insertions. Same-date replacements usually already restored them.
    pub fn repair_usage(
        &mut self,
        txs: &[Transaction],
        locs: &[PostingLoc],
        sorted_tx_count: usize,
    ) {
        if self.usage.dirty.is_empty() {
            return;
        }
        let split = self
            .posting_ranges
            .get(sorted_tx_count)
            .map_or(locs.len() as u32, |r| r.start);
        for item in std::mem::take(&mut self.usage.dirty) {
            let Some(stats) = self.usage.items.get_mut(&item) else {
                continue;
            };
            let bitmap = match item {
                Item::Project(id) => {
                    stats.repair(
                        &self.tx_by_project[&id],
                        &self.deleted_txs,
                        sorted_tx_count as u32,
                        |i| txs[i as usize].date,
                    );
                    continue;
                }
                Item::Account(id) => &self.postings_by_account[&id],
                Item::Tag(id) => &self.postings_by_tag[&id],
                Item::Payee(id) => &self.postings_by_payee[&id],
            };
            stats.repair(bitmap, &self.deleted_postings, split, |i| {
                txs[locs[i as usize].tx_idx.as_usize()].date
            });

            let Item::Account(id) = item else { continue };
            let Some(currencies) = self.usage.by_account.get_mut(&id) else {
                continue;
            };
            let mut pending = currencies.values().filter(|s| s.invalid).count();
            if pending == 0 {
                continue;
            }
            // Finish the latest day in the sorted prefix (sequence wins over
            // ID), then compare the matching suffix, including backdated edits.
            let mut stop_before = NaiveDate::MAX;
            for slots in [bitmap.range(..split), bitmap.range(split..)] {
                for i in slots.rev() {
                    if self.deleted_postings.contains(i) {
                        continue;
                    }
                    let loc = locs[i as usize];
                    let tx = &txs[loc.tx_idx.as_usize()];
                    if i < split && pending == 0 && tx.date < stop_before {
                        break;
                    }
                    let p = &tx.postings[loc.index_in_tx as usize];
                    if p.auto_trading {
                        continue;
                    }
                    let currency = currencies.get_mut(&p.currency_id).unwrap();
                    let recency = (tx.date, tx.seq.unwrap_or(0), tx.id);
                    if currency.invalid {
                        pending -= 1;
                        currency.invalid = false;
                        currency.latest = recency;
                        stop_before = tx.date;
                    } else {
                        currency.latest = currency.latest.max(recency);
                    }
                }
            }
        }
    }

    pub fn account_usage(&self, id: AccountId) -> Option<UsageSummary> {
        self.usage.items.get(&Item::Account(id)).copied()
    }

    pub fn project_usage(&self, id: ProjectId) -> Option<UsageSummary> {
        self.usage.items.get(&Item::Project(id)).copied()
    }

    pub fn first_account_date(&self, id: AccountId) -> Option<NaiveDate> {
        self.account_usage(id).map(|s| s.first)
    }

    pub fn first_project_date(&self, id: ProjectId) -> Option<NaiveDate> {
        self.project_usage(id).map(|s| s.first)
    }

    pub fn payee_usage(&self, id: PayeeId) -> Option<UsageSummary> {
        self.usage.items.get(&Item::Payee(id)).copied()
    }

    pub fn tag_usage(&self, id: TagId) -> Option<UsageSummary> {
        self.usage.items.get(&Item::Tag(id)).copied()
    }

    /// Live posting currencies, including automatic trading postings.
    pub fn posting_currencies(&self) -> impl Iterator<Item = CurrencyId> + '_ {
        self.usage.currencies.keys().copied()
    }

    /// Account autofill priority: date, usage count, sequence, transaction ID.
    pub fn account_currency_ranks(
        &self,
        id: AccountId,
    ) -> impl Iterator<Item = (CurrencyId, (NaiveDate, u32, i64, EntityId))> + '_ {
        self.usage
            .by_account
            .get(&id)
            .into_iter()
            .flatten()
            .map(|(&cid, s)| {
                let (date, seq, tx_id) = s.latest;
                (cid, (date, s.count, seq, tx_id))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Ledger, LedgerDelta, RawTransaction};
    use serde_json::json;

    fn tx(id: u64, date: &str, currency: &str, seq: i64) -> RawTransaction {
        serde_json::from_value(json!({
            "id": id, "date": date, "project": "Trip", "tags": ["a", "a"], "seq": seq,
            "postings": [
                {"account":"Assets:Cash", "amount":"-1", "currency":currency,
                 "tags":["a","b","b"], "payee":"Cafe"},
                {"account":"Expenses:Food", "amount":"1", "currency":currency, "payee":"Cafe"}
            ]
        }))
        .unwrap()
    }

    fn check(ledger: &Ledger) {
        let live: Vec<_> = ledger.live_transactions().cloned().collect();
        let (rebuilt, _) = InvertedIndexes::build(&live);
        let idx = ledger.indexes();
        assert_eq!(idx.usage, rebuilt.usage);
        for (&id, bm) in &idx.postings_by_tag {
            assert_eq!(
                idx.tag_usage(id).map_or(0, |s| u64::from(s.count)),
                idx.live_posting_count(bm)
            );
        }
    }

    #[test]
    fn date_repair_reads_two_sorted_endpoints_and_live_suffix_only() {
        let mut bitmap = RoaringBitmap::new();
        bitmap.insert_range(0..300_003);
        let deleted = RoaringBitmap::from([0, 299_999, 300_001]);
        let first = NaiveDate::from_ymd_opt(2026, 1, 15).unwrap();
        let last = NaiveDate::from_ymd_opt(2026, 3, 5).unwrap();
        let mut stats = UsageSummary {
            count: 300_000,
            first: NaiveDate::MIN,
            last: NaiveDate::MAX,
            first_invalid: true,
            last_invalid: true,
        };
        stats.repair(&bitmap, &deleted, 300_000, |slot| match slot {
            1 | 299_998 => NaiveDate::from_ymd_opt(2026, 2, 1).unwrap(),
            300_000 => last,
            300_002 => first,
            _ => panic!("read unexpected transaction {slot}"),
        });
        assert_eq!(
            (stats.count, stats.first, stats.last),
            (300_000, first, last)
        );
    }

    #[test]
    fn backdated_edits_deletions_and_undo_match_live_usage() {
        let mut ledger = Ledger::build(
            serde_json::from_value(json!({
                "accounts":[
                    {"name":"Assets:Cash","rootType":"assets","openDate":"2020-01-01"},
                    {"name":"Expenses:Food","rootType":"expenses","openDate":"2020-01-01"}
                ],
                "projects":[{"name":"Trip"}],
                "transactions":[tx(1,"2026-03-01","CNY",5), tx(2,"2030-01-01","CNY",0)],
                "budget_resolutions":[]
            }))
            .unwrap(),
        )
        .unwrap();
        let account = ledger.symbols.get_account("Assets:Cash").unwrap();
        let project = ledger.symbols.get_project("Trip").unwrap();
        let payee = ledger.symbols.get_payee("Cafe").unwrap();
        let tag = ledger.symbols.get_tag("a").unwrap();
        ledger
            .apply_delta(LedgerDelta::InsertTransaction(tx(
                3,
                "2026-01-15",
                "USD",
                1,
            )))
            .unwrap();
        let idx = ledger.indexes();
        assert_eq!(
            idx.first_account_date(account),
            Some("2026-01-15".parse().unwrap())
        );
        assert_eq!(
            idx.first_project_date(project),
            idx.first_account_date(account)
        );
        assert_eq!(idx.project_usage(project).unwrap().count, 3);
        assert_eq!(idx.payee_usage(payee).unwrap().count, 6);
        assert_eq!(idx.tag_usage(tag).unwrap().count, 6);
        assert_eq!(
            idx.tag_usage(tag).unwrap().last,
            "2030-01-01".parse::<NaiveDate>().unwrap()
        );
        check(&ledger);

        let edited = ledger
            .apply_delta(LedgerDelta::UpdateTransaction(tx(
                2,
                "2026-03-01",
                "CNY",
                4,
            )))
            .unwrap();
        let cny = ledger.symbols.get_currency("CNY").unwrap();
        let rank = ledger
            .indexes()
            .account_currency_ranks(account)
            .find(|(cid, _)| *cid == cny)
            .unwrap()
            .1;
        assert_eq!(
            rank,
            (
                "2026-03-01".parse().unwrap(),
                2,
                5,
                EntityId::new(1).unwrap()
            )
        );
        check(&ledger);
        ledger
            .toggle_tx_change(edited.added_tx_idx, edited.removed_tx_idx)
            .unwrap();
        check(&ledger);
        ledger
            .toggle_tx_change(edited.removed_tx_idx, edited.added_tx_idx)
            .unwrap();
        check(&ledger);

        for id in [3, 1, 2] {
            ledger
                .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(id).unwrap()))
                .unwrap();
            check(&ledger);
        }
        assert!(ledger.indexes().first_account_date(account).is_none());
        assert!(ledger.indexes().first_project_date(project).is_none());
        assert_eq!(ledger.indexes().posting_currencies().count(), 0);
    }
}

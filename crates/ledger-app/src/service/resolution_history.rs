//! A bounded per-workspace cache of full, non-projecting settlement histories.
//! Detail reads use two cutoffs (as-of and future); retain two more recent dates.
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::NaiveDate;
use ledger_core::budget::{budget_resolution_items, PartKind, ResolutionItem};
use ledger_core::{EntityId, Ledger};

use super::{with_readable_ledger, CachedCell, DashboardCache};
use crate::dto::{validate_safe_int, ResolutionFilter, ResolutionPage};
use crate::mapper::parse_iso_date;
use crate::AppState;

#[cfg(test)]
pub(super) mod tests;

type Entry = (NaiveDate, CachedCell<Arc<CachedResolutionHistory>>);

#[derive(Default)]
pub(super) struct ResolutionHistoryCache {
    version: u64,
    entries: Vec<Entry>,
}

impl ResolutionHistoryCache {
    fn advance(&mut self, version: u64) -> Vec<Entry> {
        if version <= self.version {
            return vec![];
        }
        self.version = version;
        std::mem::take(&mut self.entries)
    }
}

impl DashboardCache {
    fn histories(&self) -> std::sync::MutexGuard<'_, ResolutionHistoryCache> {
        self.resolution_histories.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn evict_stale_resolution_history(&self, version: u64) {
        let expired = self.histories().advance(version);
        drop(expired);
    }

    pub(crate) fn clear_resolution_history(&self) {
        let expired = std::mem::take(&mut self.histories().entries);
        drop(expired);
    }

    pub(super) fn resolution_history(
        &self,
        version: u64,
        ledger: &Ledger,
        date: NaiveDate,
    ) -> Result<Arc<CachedResolutionHistory>, String> {
        self.resolution_history_with(version, date, || {
            budget_resolution_items(ledger, date).map(CachedResolutionHistory::new).map_err(|e| e.to_string())
        })
    }

    fn resolution_history_with(
        &self,
        version: u64,
        date: NaiveDate,
        compute: impl FnOnce() -> Result<CachedResolutionHistory, String>,
    ) -> Result<Arc<CachedResolutionHistory>, String> {
        let mut cache = self.histories();
        if version < cache.version {
            drop(cache);
            return compute().map(Arc::new);
        }
        let mut expired = cache.advance(version);
        let entries = &mut cache.entries;
        let cell = match entries.iter().position(|e| e.0 == date) {
            Some(i) => entries.remove(i).1,
            None => {
                if entries.len() == 4 {
                    expired.push(entries.remove(0));
                }
                CachedCell::default()
            }
        };
        entries.push((date, cell.clone()));
        // Neither building nor destroying a large history holds the cache lock.
        drop(cache);
        drop(expired);
        cell.get_or_init(|| compute().map(Arc::new)).clone()
    }
}

#[derive(Default)]
struct Index {
    rows: Vec<usize>,
    pending: usize,
}

#[derive(Default)]
pub(super) struct CachedResolutionHistory {
    items: Vec<ResolutionItem>,
    by_tx: HashMap<u64, usize>,
    envelopes: HashMap<u64, Index>,
    refundable: Vec<usize>,
    pending: Vec<bool>,
    pending_count: usize,
}

fn links(item: &ResolutionItem) -> impl Iterator<Item = &String> {
    item.payments.iter().chain(&item.expenses).flat_map(|leg| &leg.links).filter(|s| s.starts_with("rf-"))
}

impl CachedResolutionHistory {
    fn new(items: Vec<ResolutionItem>) -> Self {
        let mut h = Self::default();
        for (i, item) in items.iter().enumerate() {
            h.by_tx.insert(item.transaction_id.raw(), i);
            let pending = item
                .statuses
                .iter()
                .any(|s| matches!(s.as_str(), "needsSplit" | "needsValue" | "needsReview"));
            h.pending.push(pending);
            h.pending_count += usize::from(pending);
            let revisions = item.history.iter().flat_map(|r| &r.parts);
            for id in item.parts.iter().chain(revisions).filter_map(|p| p.envelope_id) {
                let index = h.envelopes.entry(id.raw()).or_default();
                if index.rows.last() != Some(&i) {
                    index.rows.push(i);
                    index.pending += usize::from(pending);
                }
            }
            if item.conflict.is_none()
                && item.parts.iter().any(|p| {
                    p.kind == PartKind::Expense
                        && p.paid_amount.is_some()
                        && p.envelope_id.is_some()
                        && (p.id.is_some() || item.parts.len() == 1)
                })
            {
                h.refundable.push(i);
            }
        }
        h.items = items;
        h
    }

    fn rows(&self, id: u64) -> &[usize] {
        self.envelopes.get(&id).map_or(&[], |index| &index.rows)
    }

    pub(super) fn for_envelope(&self, id: EntityId) -> impl Iterator<Item = &ResolutionItem> {
        self.rows(id.raw()).iter().map(|&i| &self.items[i])
    }

    // History order is newest matching revision first, then original row order.
    fn revisions(&self, ids: &[u64]) -> Vec<usize> {
        let ids: HashSet<_> = ids.iter().copied().collect();
        let candidates: HashSet<_> = ids.iter().flat_map(|&id| self.rows(id).iter().copied()).collect();
        let mut keys: Vec<_> = candidates
            .into_iter()
            .filter_map(|i| {
                let revision = self.items[i].history.iter().rev().find(|r| {
                    r.parts.iter().filter_map(|p| p.envelope_id).any(|id| ids.contains(&id.raw()))
                })?;
                Some((Reverse((revision.date, revision.id)), i))
            })
            .collect();
        keys.sort_unstable();
        keys.into_iter().map(|(_, i)| i).collect()
    }

    fn candidates(
        &self,
        filter: &ResolutionFilter,
        matches: impl Fn(usize) -> bool,
    ) -> Result<Vec<usize>, String> {
        let ordered = filter.history_envelope_ids.as_deref().map(|ids| self.revisions(ids));
        let Some(id) = filter.refund_for else {
            return Ok(ordered.unwrap_or_default().into_iter().filter(|&i| matches(i)).collect());
        };
        let &index = self
            .by_tx
            .get(&id)
            .filter(|i| ordered.as_ref().is_none_or(|v| v.contains(i)))
            .ok_or("SOURCE_CHANGED missing refund")?;
        let refund = &self.items[index];
        let selected: HashSet<_> = refund.parts.iter().filter_map(|p| p.original_transaction_id).collect();
        let linked: HashSet<_> = links(refund).collect();
        let start = self.refundable.partition_point(|&i| self.items[i].date > refund.date);
        let eligible = &self.refundable[start..];
        let mut rows = match ordered {
            None => eligible.to_vec(),
            Some(mut rows) => {
                rows.retain(|i| eligible.binary_search(i).is_ok());
                rows
            }
        };
        rows.retain(|&i| i != index && matches(i));
        rows.sort_by_cached_key(|&i| {
            let item = &self.items[i];
            (!selected.contains(&item.transaction_id), !links(item).any(|s| linked.contains(s)))
        });
        Ok(rows)
    }

    fn page(&self, ledger: &Ledger, version: u64, f: ResolutionFilter) -> Result<ResolutionPage, String> {
        let offset = f.offset.unwrap_or(0);
        let limit = f.limit.unwrap_or(100).min(200);
        let mut page = ResolutionPage {
            snapshot_version: validate_safe_int(version, "snapshotVersion")?,
            as_of_date: f.as_of_date.clone(),
            ..Default::default()
        };
        let special = f.history_envelope_ids.is_some() || f.refund_for.is_some();
        let simple = !special && f.transaction_id.is_none() && f.status.is_none() && f.pending.is_none();
        if simple {
            // Both common paths slice a pre-counted index in O(page size).
            if let Some(id) = f.envelope_id {
                page.total = self.rows(id).len();
                page.pending_count = self.envelopes.get(&id).map_or(0, |e| e.pending);
                page.items =
                    self.rows(id).iter().skip(offset).take(limit).map(|&i| self.items[i].clone()).collect();
            } else {
                page.total = self.items.len();
                page.pending_count = self.pending_count;
                page.items = self.items.iter().skip(offset).take(limit).cloned().collect();
            }
            page.matched_total = page.total;
        } else {
            let status_matches =
                |i: usize| f.status.as_ref().is_none_or(|s| self.items[i].statuses.contains(s));
            let mut visit = |i: usize| {
                page.matched_total += 1;
                page.pending_count += usize::from(self.pending[i]);
                if f.pending.is_some_and(|p| p != self.pending[i]) {
                    return;
                }
                if page.total >= offset && page.items.len() < limit {
                    page.items.push(self.items[i].clone());
                }
                page.total += 1;
            };
            let in_envelope = |i| f.envelope_id.is_none_or(|id| self.rows(id).binary_search(&i).is_ok());
            if special {
                let matches = |i| {
                    in_envelope(i)
                        && status_matches(i)
                        && f.transaction_id.is_none_or(|id| self.by_tx.get(&id) == Some(&i))
                };
                self.candidates(&f, matches)?.into_iter().for_each(visit);
            } else if let Some(tx) = f.transaction_id {
                if let Some(&i) = self.by_tx.get(&tx).filter(|&&i| in_envelope(i) && status_matches(i)) {
                    visit(i);
                }
            } else if let Some(id) = f.envelope_id {
                self.rows(id).iter().copied().filter(|&i| status_matches(i)).for_each(visit);
            } else {
                (0..self.items.len()).filter(|&i| status_matches(i)).for_each(visit);
            }
        }
        page.memos = page
            .items
            .iter()
            .filter_map(|item| ledger.transaction_by_id(item.transaction_id))
            .map(|tx| (tx.id.raw(), tx.memo.clone()))
            .collect();
        Ok(page)
    }
}

pub(super) fn get_budget_resolution_items(
    state: &AppState,
    input: ResolutionFilter,
) -> Result<ResolutionPage, String> {
    with_readable_ledger(&state.manager, |version, ledger, _| {
        let date = parse_iso_date(&input.as_of_date, "asOfDate")?;
        state.dashboard_cache.resolution_history(version, ledger, date)?.page(ledger, version, input)
    })
}

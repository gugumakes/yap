//! Account tree with Euler tour `[enter, exit]` intervals, multi-dimensional inverted indexes,
//! monthly balance checkpoints (`Arc<BTreeMap<AccountId, Arc<AccountBalance>>>`), and `nucleo-matcher` fuzzy search.

mod calendar;
mod usage;

pub use usage::UsageSummary;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ops::{Bound, Range};
use std::sync::Arc;

use chrono::{Datelike, NaiveDate};
use nucleo_matcher::pattern::{AtomKind, CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config as MatcherConfig, Matcher, Utf32Str};
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};

use crate::decimal::DecimalError;
use crate::id::{AccountId, EntityId, LinkId, PayeeId, PostingIdx, ProjectId, TagId, TxIdx};
use crate::ledger::{KindOrder, SortKey};
use crate::model::{
    Account, AccountBalance, AccountType, PostingLoc, Project, SymbolTable, TagMeta, Transaction,
    TransactionKind, TransactionStatus,
};

/// Calendar year-month key for monthly balance checkpoints.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct YearMonth {
    pub year: i32,
    pub month: u8,
}

impl YearMonth {
    #[inline]
    pub const fn new(year: i32, month: u8) -> Self {
        Self { year, month }
    }

    #[inline]
    pub fn from_date(date: NaiveDate) -> Self {
        Self {
            year: date.year(),
            month: date.month() as u8,
        }
    }

    /// First calendar day of this month (e.g. `2026-02-01`).
    pub fn start_date(self) -> NaiveDate {
        NaiveDate::from_ymd_opt(self.year, self.month as u32, 1)
            .expect("valid calendar month start date")
    }

    /// Last calendar day of this month (e.g. `2026-02-28`, `2024-02-29`).
    pub fn end_date(self) -> NaiveDate {
        month_end_date(self.year, self.month)
    }
}

/// Compute the last calendar day of `(year, month)` safely (including `NaiveDate::MAX` year).
pub fn month_end_date(year: i32, month: u8) -> NaiveDate {
    let is_leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap {
                29
            } else {
                28
            }
        }
        _ => panic!("invalid calendar month {month} (expected 1..=12)"),
    };
    NaiveDate::from_ymd_opt(year, month as u32, days)
        .expect("valid calendar month end date")
}

/// Ordered per-account exact balance map sharing `Arc<AccountBalance>` for untouched accounts.
pub type BalanceMap = BTreeMap<AccountId, Arc<AccountBalance>>;

/// Monthly balance checkpoint sharing `Arc<BalanceMap>` across clones and `Arc<AccountBalance>`
/// across months for untouched accounts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MonthCheckpoint {
    pub year_month: YearMonth,
    pub end_date: NaiveDate,
    pub balances: Arc<BalanceMap>,
}

/// Node in the hierarchical account tree with Euler tour pre-order interval `[enter, exit]`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountTreeNode {
    pub index: usize,
    pub name: String,
    pub segment: String,
    pub root_type: AccountType,
    pub account_id: Option<AccountId>,
    pub parent: Option<usize>,
    pub children: Vec<usize>,
    pub depth: u32,
    /// Euler tour entry time (pre-order index).
    pub enter: u32,
    /// Euler tour exit time (max `enter` in this node's subtree).
    pub exit: u32,
}

impl AccountTreeNode {
    /// Returns `true` iff `other` lies in `self`'s subtree (inclusive of `self`).
    #[inline]
    pub const fn contains(&self, other: &AccountTreeNode) -> bool {
        self.enter <= other.enter && other.enter <= self.exit
    }
}

/// Hierarchical 5-root account tree with O(subtree) rollups via Euler `[enter, exit]` intervals.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AccountTree {
    nodes: Vec<AccountTreeNode>,
    roots: Vec<usize>,
    by_name: HashMap<String, usize>,
    by_account_id: HashMap<AccountId, usize>,
    /// Nodes ordered by Euler `enter` timestamp so `[enter..=exit]` is a contiguous slice!
    preorder: Vec<usize>,
}

impl AccountTree {
    /// Build a deterministic account tree from the current accounts table.
    pub fn build(accounts: &[Account]) -> Self {
        let mut tree = Self::default();

        // Always create the 5 canonical root nodes first.
        for root_type in AccountType::ALL {
            let root_name = root_type.root_prefix();
            let idx = tree.ensure_node(root_name, root_name, root_type, None, 0);
            tree.roots.push(idx);
        }

        // Insert every account and any missing intermediate parent segments.
        let mut sorted_accounts: Vec<&Account> = accounts.iter().collect();
        sorted_accounts.sort_by(|a, b| a.name.cmp(&b.name));

        for acc in sorted_accounts {
            let mut path = String::new();
            let mut parent_idx: Option<usize> = None;
            let segments: Vec<&str> = acc.name.split(':').collect();

            for (depth, seg) in segments.iter().enumerate() {
                if depth > 0 {
                    path.push(':');
                }
                path.push_str(seg);

                let idx = tree.ensure_node(&path, seg, acc.root_type, parent_idx, depth as u32);
                parent_idx = Some(idx);
            }

            if let Some(leaf_idx) = parent_idx {
                tree.nodes[leaf_idx].account_id = Some(acc.id);
                tree.by_account_id.insert(acc.id, leaf_idx);
            }
        }

        // Sort children lexicographically by segment for deterministic traversal.
        let names: Vec<String> = tree.nodes.iter().map(|n| n.segment.clone()).collect();
        for node in &mut tree.nodes {
            node.children.sort_by(|&a, &b| names[a].cmp(&names[b]));
        }

        // Compute Euler tour [enter, exit] intervals and flat preorder array.
        let mut timer: u32 = 0;
        let roots = tree.roots.clone();
        for root_idx in roots {
            tree.dfs_euler(root_idx, &mut timer);
        }

        tree
    }

    fn ensure_node(
        &mut self,
        full_name: &str,
        segment: &str,
        root_type: AccountType,
        parent: Option<usize>,
        depth: u32,
    ) -> usize {
        if let Some(&idx) = self.by_name.get(full_name) {
            return idx;
        }
        let idx = self.nodes.len();
        self.nodes.push(AccountTreeNode {
            index: idx,
            name: full_name.to_owned(),
            segment: segment.to_owned(),
            root_type,
            account_id: None,
            parent,
            children: Vec::new(),
            depth,
            enter: 0,
            exit: 0,
        });
        self.by_name.insert(full_name.to_owned(), idx);
        if let Some(p) = parent {
            self.nodes[p].children.push(idx);
        }
        idx
    }

    fn dfs_euler(&mut self, idx: usize, timer: &mut u32) {
        let enter = *timer;
        self.nodes[idx].enter = enter;
        self.preorder.push(idx);
        *timer += 1;

        let children = self.nodes[idx].children.clone();
        for child in children {
            self.dfs_euler(child, timer);
        }

        self.nodes[idx].exit = *timer - 1;
    }

    #[inline]
    pub fn nodes(&self) -> &[AccountTreeNode] {
        &self.nodes
    }

    #[inline]
    pub fn roots(&self) -> &[usize] {
        &self.roots
    }

    #[inline]
    pub fn preorder(&self) -> &[usize] {
        &self.preorder
    }

    #[inline]
    pub fn node_by_name(&self, name: &str) -> Option<&AccountTreeNode> {
        self.by_name.get(name).map(|&i| &self.nodes[i])
    }

    #[inline]
    pub fn node_by_account_id(&self, id: AccountId) -> Option<&AccountTreeNode> {
        self.by_account_id.get(&id).map(|&i| &self.nodes[i])
    }

    /// Return all concrete `AccountId`s within the subtree rooted at `name` in O(subtree) time.
    pub fn subtree_account_ids(&self, name: &str) -> Vec<AccountId> {
        let Some(node) = self.node_by_name(name) else {
            return Vec::new();
        };
        let slice = &self.preorder[node.enter as usize..=node.exit as usize];
        slice
            .iter()
            .filter_map(|&idx| self.nodes[idx].account_id)
            .collect()
    }

    /// Exact multi-currency rollup balance of a subtree using Euler `[enter, exit]`.
    pub fn rollup_balance(
        &self,
        name: &str,
        balances: &BalanceMap,
    ) -> Result<AccountBalance, DecimalError> {
        let Some(node) = self.node_by_name(name) else {
            return Ok(AccountBalance::empty());
        };
        let mut total = AccountBalance::empty();
        for &idx in &self.preorder[node.enter as usize..=node.exit as usize] {
            if let Some(acc_id) = self.nodes[idx].account_id {
                if let Some(bal) = balances.get(&acc_id) {
                    total.merge(bal)?;
                }
            }
        }
        Ok(total)
    }
}

/// Target category returned by lightweight fuzzy search (`Cmd+K`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FuzzyTargetKind {
    Account,
    Payee,
    Tag,
    Project,
    Transaction,
}

/// Ranked result item from [`fuzzy_search`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FuzzyMatch {
    pub kind: FuzzyTargetKind,
    pub label: String,
    pub score: i32,
    pub tx_id: Option<EntityId>,
}

/// Reusable `nucleo-matcher` fuzzy scorer with zero per-candidate heap allocation.
pub struct FuzzyMatcher {
    matcher: Matcher,
    pattern: Pattern,
    buf: Vec<char>,
}

impl FuzzyMatcher {
    /// Compile a case-insensitive, Unicode-normalized fuzzy pattern.
    pub fn new(query: &str) -> Self {
        let pattern = Pattern::new(
            query.trim(),
            CaseMatching::Ignore,
            Normalization::Smart,
            AtomKind::Fuzzy,
        );
        Self {
            matcher: Matcher::new(MatcherConfig::DEFAULT),
            pattern,
            buf: Vec::new(),
        }
    }

    /// Score `candidate` against the compiled pattern, returning `Some(score)` on match.
    #[inline]
    pub fn score(&mut self, candidate: &str) -> Option<i32> {
        let haystack = Utf32Str::new(candidate, &mut self.buf);
        self.pattern
            .score(haystack, &mut self.matcher)
            .map(|s| s.min(i32::MAX as u32) as i32)
    }

    /// Returns `true` iff `candidate` matches the compiled pattern.
    #[inline]
    pub fn matches(&mut self, candidate: &str) -> bool {
        self.score(candidate).is_some()
    }
}

/// Case-insensitive Unicode fuzzy matcher powered by `nucleo-matcher`.
///
/// For matching many candidates against the same query, prefer reusing [`FuzzyMatcher`].
pub fn fuzzy_score(query: &str, candidate: &str) -> Option<i32> {
    let q = query.trim();
    if q.is_empty() {
        return Some(0);
    }
    FuzzyMatcher::new(q).score(candidate)
}

/// On-demand fuzzy search over live ledger entities (accounts, payees, tags, projects, and memos)
/// without storing a duplicate memo index in `Ledger`.
#[allow(clippy::too_many_arguments)]
pub fn fuzzy_search(
    symbols: &SymbolTable,
    accounts: &[Account],
    projects: &[Project],
    tag_metas: &[TagMeta],
    indexes: &InvertedIndexes,
    transactions: &[Transaction],
    query: &str,
    limit: usize,
) -> Vec<FuzzyMatch> {
    let q = query.trim();
    if q.is_empty() || limit == 0 {
        return Vec::new();
    }

    let mut matcher = FuzzyMatcher::new(q);
    let mut matches = Vec::new();

    for acc in accounts {
        if let Some(score) = matcher.score(&acc.name) {
            matches.push(FuzzyMatch {
                kind: FuzzyTargetKind::Account,
                label: acc.name.clone(),
                score: score.saturating_add(20),
                tx_id: None,
            });
        }
    }

    for (&pid, bm) in &indexes.postings_by_payee {
        if !indexes.has_live_postings(bm) {
            continue;
        }
        if let Some(name) = symbols.payee_name(pid) {
            if let Some(score) = matcher.score(name) {
                matches.push(FuzzyMatch {
                    kind: FuzzyTargetKind::Payee,
                    label: name.to_owned(),
                    score: score.saturating_add(10),
                    tx_id: None,
                });
            }
        }
    }

    let mut active_tags: BTreeSet<&str> = tag_metas.iter().map(|t| t.name.as_str()).collect();
    for (&tid, bm) in &indexes.postings_by_tag {
        if indexes.has_live_postings(bm) {
            if let Some(name) = symbols.tag_name(tid) {
                active_tags.insert(name);
            }
        }
    }
    for (&tid, bm) in &indexes.tx_by_tag {
        if indexes.has_live_txs(bm) {
            if let Some(name) = symbols.tag_name(tid) {
                active_tags.insert(name);
            }
        }
    }
    for name in active_tags {
        if let Some(score) = matcher.score(name) {
            matches.push(FuzzyMatch {
                kind: FuzzyTargetKind::Tag,
                label: name.to_owned(),
                score: score.saturating_add(10),
                tx_id: None,
            });
        }
    }

    for proj in projects {
        if let Some(score) = matcher.score(&proj.name) {
            matches.push(FuzzyMatch {
                kind: FuzzyTargetKind::Project,
                label: proj.name.clone(),
                score: score.saturating_add(10),
                tx_id: None,
            });
        }
    }

    for &tx_idx in indexes.order.values() {
        let tx = &transactions[tx_idx.as_usize()];
        if tx.memo.is_empty() {
            continue;
        }
        if let Some(score) = matcher.score(&tx.memo) {
            matches.push(FuzzyMatch {
                kind: FuzzyTargetKind::Transaction,
                label: tx.memo.clone(),
                score,
                tx_id: Some(tx.id),
            });
        }
    }

    matches.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.tx_id.cmp(&b.tx_id))
    });
    matches.truncate(limit);
    matches
}

/// Multi-dimensional append-only inverted indexes with tombstone masking and live chronological order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct InvertedIndexes {
    pub(crate) activity: crate::ledger::ActivityIndex,
    usage: usage::Usage,
    /// Fast map from `EntityId` to the current LIVE dense `TxIdx`.
    pub tx_idx_by_id: HashMap<EntityId, TxIdx>,
    /// Canonical chronological order of LIVE transactions only: `O(log N)` insert/remove.
    pub order: BTreeMap<SortKey, TxIdx>,
    pub(crate) calendar: calendar::Calendar,

    /// Tombstoned transaction indices in the append-only `transactions` array.
    pub deleted_txs: RoaringBitmap,
    /// Tombstoned posting indices in the append-only `posting_locs` array.
    pub deleted_postings: RoaringBitmap,
    /// `tx_idx -> range of PostingIdx` inside `posting_locs` for O(1) tombstone/restore.
    pub posting_ranges: Vec<Range<u32>>,

    pub postings_by_account: HashMap<AccountId, RoaringBitmap>,
    pub postings_by_payee: HashMap<PayeeId, RoaringBitmap>,
    /// Effective tag union per posting: `tx.tag_ids ∪ posting.tag_ids`.
    pub postings_by_tag: HashMap<TagId, RoaringBitmap>,
    /// Transaction-level tags (`tx.tag_ids`).
    pub tx_by_tag: HashMap<TagId, RoaringBitmap>,
    /// Transaction-level project index (`tx.project_id`).
    pub tx_by_project: HashMap<ProjectId, RoaringBitmap>,
    pub tx_by_status: HashMap<TransactionStatus, RoaringBitmap>,
    pub tx_by_kind: HashMap<TransactionKind, RoaringBitmap>,
    /// Posting-level causal link index (`posting.link_ids`, e.g. `rf-412`, `inst-412`).
    pub postings_by_link: HashMap<LinkId, RoaringBitmap>,
}

impl InvertedIndexes {
    /// Build all inverted indexes and compact `PostingLoc` vector from transactions.
    pub fn build(transactions: &[Transaction]) -> (Self, Vec<PostingLoc>) {
        let mut idx = Self {
            posting_ranges: Vec::with_capacity(transactions.len()),
            ..Self::default()
        };
        let total_postings: usize = transactions.iter().map(|t| t.postings.len()).sum();
        let mut posting_locs = Vec::with_capacity(total_postings);

        for (t_i, tx) in transactions.iter().enumerate() {
            let tx_idx = TxIdx(u32::try_from(t_i).expect("transaction count exceeded u32::MAX"));
            idx.index_transaction(tx_idx, tx, &mut posting_locs);
        }

        (idx, posting_locs)
    }

    /// Index a single appended transaction (used by both full build and append-only mutations).
    pub fn index_transaction(
        &mut self,
        tx_idx: TxIdx,
        tx: &Transaction,
        posting_locs: &mut Vec<PostingLoc>,
    ) {
        debug_assert_eq!(self.posting_ranges.len(), tx_idx.as_usize());
        self.usage.add(tx);

        self.tx_idx_by_id.insert(tx.id, tx_idx);
        let sort_key = SortKey::new(tx.date, KindOrder::Transaction, tx.id);
        self.order.insert(sort_key, tx_idx);
        self.calendar.add(tx.date, tx.status);

        self.tx_by_status
            .entry(tx.status)
            .or_default()
            .insert(tx_idx.0);
        self.tx_by_kind.entry(tx.kind).or_default().insert(tx_idx.0);
        if let Some(proj_id) = tx.project_id {
            self.tx_by_project
                .entry(proj_id)
                .or_default()
                .insert(tx_idx.0);
        }

        for &tag_id in &tx.tag_ids {
            self.tx_by_tag.entry(tag_id).or_default().insert(tx_idx.0);
        }

        let start_posting = u32::try_from(posting_locs.len())
            .expect("posting count exceeded u32::MAX");

        for (p_i, p) in tx.postings.iter().enumerate() {
            self.activity.add(p);
            let posting_idx = PostingIdx(
                u32::try_from(posting_locs.len()).expect("posting count exceeded u32::MAX"),
            );
            let index_in_tx = u8::try_from(p_i)
                .expect("transaction posting count exceeded MAX_POSTINGS_PER_TX (256)");
            posting_locs.push(PostingLoc {
                tx_idx,
                index_in_tx,
            });

            self.postings_by_account
                .entry(p.account_id)
                .or_default()
                .insert(posting_idx.0);

            if let Some(payee_id) = p.payee_id {
                self.postings_by_payee
                    .entry(payee_id)
                    .or_default()
                    .insert(posting_idx.0);
            }

            // Effective tags on posting = tx.tag_ids ∪ posting.tag_ids.
            for &tag_id in &tx.tag_ids {
                self.postings_by_tag
                    .entry(tag_id)
                    .or_default()
                    .insert(posting_idx.0);
            }
            for &tag_id in &p.tag_ids {
                self.postings_by_tag
                    .entry(tag_id)
                    .or_default()
                    .insert(posting_idx.0);
            }
            for &link_id in &p.link_ids {
                self.postings_by_link
                    .entry(link_id)
                    .or_default()
                    .insert(posting_idx.0);
            }
        }

        let end_posting = u32::try_from(posting_locs.len())
            .expect("posting count exceeded u32::MAX");
        self.posting_ranges.push(start_posting..end_posting);
    }

    /// Tombstone an existing live transaction in O(log N) without rebuilding bitmaps.
    /// Call `repair_usage` after the batch to refresh invalidated date extrema.
    pub fn tombstone_tx(&mut self, tx_idx: TxIdx, tx: &Transaction) {
        if !self.deleted_txs.insert(tx_idx.0) {
            return;
        }
        self.usage.remove(tx);
        for p in &tx.postings {
            self.activity.remove(p);
        }
        if let Some(range) = self.posting_ranges.get(tx_idx.as_usize()).cloned() {
            self.deleted_postings.insert_range(range);
        }
        let key = SortKey::new(tx.date, KindOrder::Transaction, tx.id);
        self.order.remove(&key);
        self.calendar.remove(tx.date, tx.status);
        if self.tx_idx_by_id.get(&tx.id) == Some(&tx_idx) {
            self.tx_idx_by_id.remove(&tx.id);
        }
    }

    /// Restore a previously tombstoned transaction in O(log N) without rebuilding bitmaps.
    pub fn restore_tx(&mut self, tx_idx: TxIdx, tx: &Transaction) {
        if !self.deleted_txs.remove(tx_idx.0) {
            return;
        }
        self.usage.add(tx);
        for p in &tx.postings {
            self.activity.add(p);
        }
        if let Some(range) = self.posting_ranges.get(tx_idx.as_usize()).cloned() {
            self.deleted_postings.remove_range(range);
        }
        let key = SortKey::new(tx.date, KindOrder::Transaction, tx.id);
        self.order.insert(key, tx_idx);
        self.calendar.add(tx.date, tx.status);
        self.tx_idx_by_id.insert(tx.id, tx_idx);
    }

    #[inline]
    pub fn is_tx_deleted(&self, tx_idx: TxIdx) -> bool {
        self.deleted_txs.contains(tx_idx.0)
    }

    #[inline]
    pub fn is_posting_deleted(&self, posting_idx: PostingIdx) -> bool {
        self.deleted_postings.contains(posting_idx.0)
    }

    #[inline]
    pub fn live_tx_count(&self) -> usize {
        self.order.len()
    }

    /// Returns `true` iff `bm` contains at least one non-tombstoned `PostingIdx`.
    #[inline]
    pub fn has_live_postings(&self, bm: &RoaringBitmap) -> bool {
        !bm.is_subset(&self.deleted_postings)
    }

    /// Returns `true` iff `bm` contains at least one non-tombstoned `TxIdx`.
    #[inline]
    pub fn has_live_txs(&self, bm: &RoaringBitmap) -> bool {
        !bm.is_subset(&self.deleted_txs)
    }

    /// Count of non-tombstoned `PostingIdx` bits in `bm`.
    #[inline]
    pub fn live_posting_count(&self, bm: &RoaringBitmap) -> u64 {
        bm.difference_len(&self.deleted_postings)
    }

    /// Count of non-tombstoned `TxIdx` bits in `bm`.
    #[inline]
    pub fn live_tx_count_in(&self, bm: &RoaringBitmap) -> u64 {
        bm.difference_len(&self.deleted_txs)
    }

    /// Iterate live `TxIdx`s in canonical `SortKey` order within inclusive date bounds `[from, to]`.
    pub fn order_range_dates(
        &self,
        from: Option<NaiveDate>,
        to: Option<NaiveDate>,
    ) -> impl DoubleEndedIterator<Item = TxIdx> + '_ {
        let lower = match from {
            Some(d) => Bound::Included(SortKey::new(d, KindOrder::Transaction, EntityId::UNASSIGNED)),
            None => Bound::Unbounded,
        };
        let upper = match to {
            Some(d) => Bound::Excluded(SortKey::new(
                d,
                KindOrder::BalanceAssertion,
                EntityId::UNASSIGNED,
            )),
            None => Bound::Unbounded,
        };
        self.order.range((lower, upper)).map(|(_, &idx)| idx)
    }

    /// Iterate live `TxIdx`s in canonical `SortKey` order with `after_date < tx.date <= to`.
    pub fn order_range_after(
        &self,
        after_date: Option<NaiveDate>,
        to: NaiveDate,
    ) -> impl Iterator<Item = TxIdx> + '_ {
        let lower = match after_date {
            Some(d) => Bound::Excluded(SortKey::new(
                d,
                KindOrder::BalanceAssertion,
                EntityId::UNASSIGNED,
            )),
            None => Bound::Unbounded,
        };
        let upper = Bound::Excluded(SortKey::new(
            to,
            KindOrder::BalanceAssertion,
            EntityId::UNASSIGNED,
        ));
        self.order.range((lower, upper)).map(|(_, &idx)| idx)
    }

    /// Returns `true` iff at least one live transaction falls in calendar month `ym`.
    #[inline]
    pub fn has_live_tx_in_month(&self, ym: YearMonth) -> bool {
        self.calendar.contains(ym)
    }

    /// Chronological months containing at least one live transaction.
    pub fn live_months(&self) -> impl DoubleEndedIterator<Item = YearMonth> + '_ {
        self.calendar.months()
    }
}

/// Scope controlling how [`RegisterFilter::tag`] matches transaction vs posting tags.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum TagFilterScope {
    /// Match postings whose effective tags (`tx.tags ∪ posting.tags`) contain the tag.
    #[default]
    Effective,
    /// Match transactions carrying the tag at the transaction level.
    Transaction,
    /// Match postings carrying the tag directly at the posting level.
    Posting,
}

/// Multi-dimensional filter criteria for the virtualized transaction register (§6.2).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RegisterFilter {
    #[serde(default)]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub date_from: Option<NaiveDate>,
    #[serde(default)]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub date_to: Option<NaiveDate>,
    /// Account name or parent prefix (matches entire subtree via Euler `[enter, exit]`).
    #[serde(default)]
    pub account_prefix: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    /// Match transactions/postings carrying this tag under [`tag_scope`](Self::tag_scope).
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub tag_scope: TagFilterScope,
    /// Match transactions containing at least one posting with this posting-level payee.
    #[serde(default)]
    pub payee: Option<String>,
    /// Match transactions containing at least one posting carrying this posting-level link (`rf-*`, `inst-*`, etc.).
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub status: Option<TransactionStatus>,
    #[serde(default)]
    pub kind: Option<TransactionKind>,
    /// Fuzzy search within individual fields on transaction or balance assertion rows.
    #[serde(default)]
    pub search: Option<String>,
    /// Optional explicit transaction EntityId whitelist (e.g. exact budget activity drill-down).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tx_ids: Option<Vec<EntityId>>,
}

impl RegisterFilter {
    /// Returns `true` when any non-date slice predicate is active.
    pub fn has_slice_predicates(&self) -> bool {
        self.has_indexed_predicates()
            || self
                .search
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    }

    pub(crate) fn has_indexed_predicates(&self) -> bool {
        self.account_prefix.is_some()
            || self.project.is_some()
            || self.tag.is_some()
            || self.payee.is_some()
            || self.link.is_some()
            || self.status.is_some()
            || self.kind.is_some()
            || self.tx_ids.is_some()
    }

    pub(crate) fn search_matcher(&self) -> Option<FuzzyMatcher> {
        self.search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(FuzzyMatcher::new)
    }
}

/// Build monthly balance checkpoints incrementally from an optional previous checkpoint map.
///
/// Replays only `transactions[start_tx_idx..]` grouped by `YearMonth`, sharing `Arc<AccountBalance>`
/// pointers across months for every account that had no postings in a given month, and wrapping
/// each month's `BalanceMap` in an `Arc` so untouched checkpoints clone in O(1).
pub fn build_checkpoints_from(
    transactions: &[Transaction],
    start_tx_idx: usize,
    running: BalanceMap,
    out: &mut BTreeMap<YearMonth, MonthCheckpoint>,
) -> Result<(), DecimalError> {
    build_checkpoints(transactions.iter().skip(start_tx_idx), running, out)
}

pub(crate) fn build_checkpoints<'a>(
    transactions: impl Iterator<Item = &'a Transaction>,
    mut running: BalanceMap,
    out: &mut BTreeMap<YearMonth, MonthCheckpoint>,
) -> Result<(), DecimalError> {
    let mut transactions = transactions.peekable();
    while let Some(tx) = transactions.peek() {
        let ym = YearMonth::from_date(tx.date);
        // Batch all updates for accounts touched in this month before updating the running map.
        let mut month_touched: HashMap<AccountId, AccountBalance> = HashMap::new();

        while let Some(tx) = transactions.next_if(|tx| YearMonth::from_date(tx.date) == ym) {
            for p in &tx.postings {
                let entry = month_touched.entry(p.account_id).or_insert_with(|| {
                    running
                        .get(&p.account_id)
                        .map(|arc| (**arc).clone())
                        .unwrap_or_default()
                });
                entry.add_amount(p.currency_id, p.amount.sum())?;
            }
        }

        // Only touched accounts allocate a new Arc; untouched accounts share existing Arcs!
        for (acc_id, bal) in month_touched {
            if bal.is_empty() {
                running.remove(&acc_id);
            } else {
                running.insert(acc_id, Arc::new(bal));
            }
        }

        out.insert(
            ym,
            MonthCheckpoint {
                year_month: ym,
                end_date: ym.end_date(),
                balances: Arc::new(running.clone()),
            },
        );
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decimal::{ExactDecimal, PostingAmount};
    use crate::id::{CurrencyId, EntityId};
    use crate::model::{AccountType, Posting};

    #[test]
    fn month_end_date_handles_leap_years() {
        assert_eq!(
            month_end_date(2024, 2),
            NaiveDate::from_ymd_opt(2024, 2, 29).unwrap()
        );
        assert_eq!(
            month_end_date(2026, 2),
            NaiveDate::from_ymd_opt(2026, 2, 28).unwrap()
        );
        assert_eq!(
            month_end_date(2026, 12),
            NaiveDate::from_ymd_opt(2026, 12, 31).unwrap()
        );
    }

    #[test]
    fn account_tree_euler_rollup() {
        let d = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
        let accounts = vec![
            Account {
                id: AccountId(0),
                name: "Assets:Bank:CMB".into(),
                root_type: AccountType::Assets,
                open_date: d,
                close_date: None,
                allowed_currencies: None,
                on_budget: false,
                is_system_trading: false,
            },
            Account {
                id: AccountId(1),
                name: "Assets:Bank:USD".into(),
                root_type: AccountType::Assets,
                open_date: d,
                close_date: None,
                allowed_currencies: None,
                on_budget: false,
                is_system_trading: false,
            },
            Account {
                id: AccountId(2),
                name: "Assets:Cash".into(),
                root_type: AccountType::Assets,
                open_date: d,
                close_date: None,
                allowed_currencies: None,
                on_budget: false,
                is_system_trading: false,
            },
        ];

        let tree = AccountTree::build(&accounts);
        assert_eq!(
            tree.subtree_account_ids("Assets:Bank"),
            vec![AccountId(0), AccountId(1)]
        );
        assert_eq!(
            tree.subtree_account_ids("Assets"),
            vec![AccountId(0), AccountId(1), AccountId(2)]
        );

        let cny = CurrencyId(0);
        let usd = CurrencyId(1);
        let mut bals = BalanceMap::new();
        bals.insert(
            AccountId(0),
            Arc::new(AccountBalance::from_single(
                cny,
                ExactDecimal::parse("1000.00").unwrap(),
            )),
        );
        bals.insert(
            AccountId(1),
            Arc::new(AccountBalance::from_single(
                usd,
                ExactDecimal::parse("50.00").unwrap(),
            )),
        );
        bals.insert(
            AccountId(2),
            Arc::new(AccountBalance::from_single(
                cny,
                ExactDecimal::parse("200.00").unwrap(),
            )),
        );

        let assets_rollup = tree.rollup_balance("Assets", &bals).unwrap();
        assert_eq!(
            assets_rollup.get(cny),
            ExactDecimal::parse("1200.00").unwrap()
        );
        assert_eq!(assets_rollup.get(usd), ExactDecimal::parse("50.00").unwrap());
    }

    #[test]
    fn cow_checkpoints_share_arc_for_untouched_accounts() {
        let cny = CurrencyId(0);
        let txs = vec![
            Transaction {
                id: EntityId::new(1).unwrap(),
                date: NaiveDate::from_ymd_opt(2026, 1, 10).unwrap(),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project_id: None,
                tag_ids: vec![],
                memo: "jan".into(),
                postings: vec![
                    Posting {
                        account_id: AccountId(0),
                        amount: PostingAmount::parse("500.00").unwrap(),
                        currency_id: cny,
                        payee_id: None,
                        tag_ids: vec![],
                        link_ids: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    Posting {
                        account_id: AccountId(1),
                        amount: PostingAmount::parse("-500.00").unwrap(),
                        currency_id: cny,
                        payee_id: None,
                        tag_ids: vec![],
                        link_ids: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            },
            Transaction {
                id: EntityId::new(2).unwrap(),
                date: NaiveDate::from_ymd_opt(2026, 2, 10).unwrap(),
                kind: TransactionKind::Standard,
                status: TransactionStatus::Cleared,
                seq: None,
                project_id: None,
                tag_ids: vec![],
                memo: "feb".into(),
                postings: vec![
                    Posting {
                        account_id: AccountId(2),
                        amount: PostingAmount::parse("100.00").unwrap(),
                        currency_id: cny,
                        payee_id: None,
                        tag_ids: vec![],
                        link_ids: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                    Posting {
                        account_id: AccountId(1),
                        amount: PostingAmount::parse("-100.00").unwrap(),
                        currency_id: cny,
                        payee_id: None,
                        tag_ids: vec![],
                        link_ids: vec![],
                        memo: None,
                        auto_trading: false,
                    },
                ],
            },
        ];

        let mut cps = BTreeMap::new();
        build_checkpoints_from(&txs, 0, BalanceMap::new(), &mut cps).unwrap();

        let jan = &cps[&YearMonth::new(2026, 1)];
        let feb = &cps[&YearMonth::new(2026, 2)];

        // Cloning a checkpoint shares the whole BalanceMap Arc in O(1).
        let jan_clone = jan.clone();
        assert!(Arc::ptr_eq(&jan.balances, &jan_clone.balances));

        // AccountId(0) was NOT touched in Feb -> must share the exact same Arc pointer!
        assert!(Arc::ptr_eq(
            jan.balances.get(&AccountId(0)).unwrap(),
            feb.balances.get(&AccountId(0)).unwrap(),
        ));
        // AccountId(1) WAS touched in Feb -> new Arc with updated balance (-600.00)
        assert!(!Arc::ptr_eq(
            jan.balances.get(&AccountId(1)).unwrap(),
            feb.balances.get(&AccountId(1)).unwrap(),
        ));
        assert_eq!(
            feb.balances.get(&AccountId(1)).unwrap().get(cny),
            ExactDecimal::parse("-600.00").unwrap()
        );
    }

    #[test]
    fn fuzzy_matcher_handles_ascii_and_cjk() {
        assert!(fuzzy_score("cmb", "Assets:Bank:CMB").is_some());
        assert!(fuzzy_score("abcmb", "Assets:Bank:CMB").is_some());
        assert!(fuzzy_score("装修", "采购装修耗材与日常食材").is_some());
        assert!(fuzzy_score("xyz", "Assets:Bank:CMB").is_none());
    }
}

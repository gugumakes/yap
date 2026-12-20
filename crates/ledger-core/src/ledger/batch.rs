use super::*;
use crate::index::build_checkpoints;

/// Slots changed by a prepared batch, for replay within the current ledger generation.
#[derive(Debug, Clone)]
pub struct TransactionBatchSlots {
    pub removed: Vec<TxIdx>,
    pub added: Vec<TxIdx>,
}

pub(super) struct BatchTransactionPlan {
    pub removed: Vec<TxIdx>,
    pub added: Vec<(TxIdx, Option<Transaction>)>,
    pub trading: Option<Box<TradingAccountPlan>>,
    pub checkpoints: CheckpointPatch,
}

impl PreparedChange {
    pub fn transaction_batch_slots(&self) -> Option<TransactionBatchSlots> {
        let PlannedEdit::TransactionBatch(plan) = &self.change.as_ref()?.edit else {
            return None;
        };
        Some(TransactionBatchSlots {
            removed: plan.removed.clone(),
            added: plan.added.iter().map(|(slot, _)| *slot).collect(),
        })
    }
}

impl Ledger {
    /// Prepare a transaction batch against one snapshot. Remove and add the same ID to update it.
    pub fn prepare_transaction_batch<'a>(
        &self,
        remove: &[EntityId],
        add: impl IntoIterator<Item = &'a RawTransaction>,
    ) -> Result<PreparedChange, Vec<Diagnostic>> {
        let removed = remove
            .iter()
            .map(|id| self.live_slot(*id, "remove in batch"))
            .collect::<Result<Vec<_>, _>>()?;
        let removed = self.validate_batch_removals(removed)?;
        let mut symbols = self.symbols.clone();
        let mut added = Vec::new();
        let mut added_ids = HashSet::new();
        let mut new_postings = 0usize;
        for raw in add {
            self.validate_batch_addition(raw.id, raw.date, &removed, &mut added_ids)?;
            let tx = compile_transaction(
                raw,
                &mut symbols,
                &self.accounts,
                &self.account_by_id,
                &self.project_by_id,
            )?;
            new_postings = new_postings.checked_add(tx.postings.len()).ok_or_else(|| {
                vec![Diagnostic::error(
                    DiagnosticCode::ArithmeticOverflow,
                    "posting count overflow",
                )]
            })?;
            let first_slot = self.check_append_capacity(new_postings)?;
            let slot = first_slot
                .as_usize()
                .checked_add(added.len())
                .and_then(|idx| u32::try_from(idx).ok())
                .map(TxIdx)
                .ok_or_else(|| {
                    vec![Diagnostic::error(
                        DiagnosticCode::ArithmeticOverflow,
                        "transaction count exceeds u32::MAX",
                    )]
                })?;
            added.push((slot, Some(tx)));
        }
        let change = self.plan_transaction_batch(removed, added, &symbols)?;
        Ok(self.prepared(change, symbols))
    }

    /// Prepare a batch replay without allocating new transaction or posting slots.
    pub fn prepare_toggle_transaction_batch(
        &self,
        remove: &[TxIdx],
        restore: &[TxIdx],
    ) -> Result<PreparedChange, Vec<Diagnostic>> {
        let removed = self.validate_batch_removals(remove.to_vec())?;
        let mut added_ids = HashSet::with_capacity(restore.len());
        let mut added = Vec::with_capacity(restore.len());
        for &slot in restore {
            let tx = self.batch_slot(slot, "restore")?;
            if !self.indexes.is_tx_deleted(slot) {
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::DuplicateId,
                    format!("transaction slot {} is already live", slot.0),
                )
                .with_entity(tx.id)]);
            }
            if tx
                .project_id
                .is_some_and(|id| !self.project_by_id.contains_key(&id))
            {
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::UnknownProject,
                    format!(
                        "cannot restore transaction {} with an unregistered project",
                        tx.id
                    ),
                )
                .with_entity(tx.id)
                .with_date(tx.date)]);
            }
            self.validate_batch_addition(tx.id, tx.date, &removed, &mut added_ids)?;
            added.push((slot, None));
        }
        let change = self.plan_transaction_batch(removed, added, &self.symbols)?;
        Ok(self.prepared(change, self.symbols.clone()))
    }

    fn batch_slot(&self, slot: TxIdx, action: &str) -> Result<&Transaction, Vec<Diagnostic>> {
        self.transaction_slot(slot).ok_or_else(|| {
            vec![Diagnostic::error(
                DiagnosticCode::EntityNotFound,
                format!("transaction slot {} out of bounds for {action}", slot.0),
            )]
        })
    }

    fn validate_batch_removals(
        &self,
        mut slots: Vec<TxIdx>,
    ) -> Result<Vec<TxIdx>, Vec<Diagnostic>> {
        slots.sort_unstable();
        for &slot in &slots {
            let tx = self.batch_slot(slot, "tombstone")?;
            if self.indexes.is_tx_deleted(slot) {
                return Err(vec![Diagnostic::error(
                    DiagnosticCode::EntityNotFound,
                    format!("transaction slot {} is already tombstoned", slot.0),
                )
                .with_entity(tx.id)]);
            }
        }
        if let Some(pair) = slots.windows(2).find(|pair| pair[0] == pair[1]) {
            return Err(vec![Diagnostic::error(
                DiagnosticCode::DuplicateId,
                format!("transaction slot {} is removed twice in batch", pair[0].0),
            )]);
        }
        Ok(slots)
    }

    fn validate_batch_addition(
        &self,
        id: EntityId,
        date: NaiveDate,
        removed: &[TxIdx],
        added: &mut HashSet<EntityId>,
    ) -> Result<(), Vec<Diagnostic>> {
        if !added.insert(id) {
            return Err(vec![Diagnostic::error(
                DiagnosticCode::DuplicateId,
                format!("transaction {id} is added twice in batch"),
            )
            .with_entity(id)
            .with_date(date)]);
        }
        if self
            .indexes
            .tx_idx_by_id
            .get(&id)
            .is_some_and(|slot| removed.binary_search(slot).is_ok())
        {
            return Ok(());
        }
        self.require_unused_id(id, date)
    }

    fn plan_transaction_batch(
        &self,
        removed: Vec<TxIdx>,
        added: Vec<(TxIdx, Option<Transaction>)>,
        symbols: &SymbolTable,
    ) -> Result<Option<PlannedChange>, Vec<Diagnostic>> {
        let removed_txs = || {
            removed
                .iter()
                .map(|slot| &self.transactions[slot.as_usize()])
        };
        let mut added_txs: Vec<_> = added
            .iter()
            .map(|(slot, tx)| {
                tx.as_ref()
                    .unwrap_or_else(|| &self.transactions[slot.as_usize()])
            })
            .collect();
        added_txs.sort_unstable_by_key(|tx| (tx.date, tx.id));
        let Some(dirty_date) = removed_txs()
            .chain(added_txs.iter().copied())
            .map(|tx| tx.date)
            .min()
        else {
            return Ok(None);
        };
        let overlay = TransactionOverlay::new(&removed, &added_txs);
        let trading = plan_trading_account_changes(
            removed_txs(),
            added_txs.iter().copied(),
            &self.trading_refcounts,
            &self.balance_assertions,
            &self.accounts,
            &self.account_by_id,
        )?;
        let dirty_month = YearMonth::from_date(dirty_date);
        let checkpoints = self
            .patch_batch_checkpoints(overlay, dirty_month)
            .or_else(|_| self.replay_batch_checkpoints(overlay, dirty_month))
            .map_err(|e| {
                vec![Diagnostic::error(
                    DiagnosticCode::ArithmeticOverflow,
                    format!("overflow recomputing checkpoints: {e}"),
                )]
            })?;
        let (assertion_results, assertions_recomputed) = evaluate_assertions_with_overlay(
            &self.transactions,
            &self.indexes,
            &self.checkpoints,
            Some(&checkpoints),
            overlay,
            symbols,
            &self.balance_assertions,
            &self.balance_assertion_results,
            dirty_date,
        )?;
        Ok(Some(PlannedChange {
            stats: RecomputeStats {
                dirty_date,
                used_tail_fast_path: false,
                checkpoints_recomputed: checkpoints.changes.len(),
                assertions_recomputed,
                removed_tx_idx: None,
                added_tx_idx: None,
            },
            edit: PlannedEdit::TransactionBatch(Box::new(BatchTransactionPlan {
                removed,
                added,
                trading,
                checkpoints,
            })),
            assertion_results,
        }))
    }

    fn patch_batch_checkpoints(
        &self,
        overlay: TransactionOverlay<'_>,
        dirty: YearMonth,
    ) -> Result<CheckpointPatch, DecimalError> {
        let mut by_month = BTreeMap::<YearMonth, MonthDelta>::new();
        for &tx in overlay.added {
            let month = by_month.entry(YearMonth::from_date(tx.date)).or_default();
            month.has_addition = true;
            for p in &tx.postings {
                month
                    .balances
                    .entry(p.account_id)
                    .or_default()
                    .add_amount(p.currency_id, p.amount.sum())?;
            }
        }
        for slot in overlay.removed {
            let tx = &self.transactions[slot.as_usize()];
            let month = by_month.entry(YearMonth::from_date(tx.date)).or_default();
            for p in &tx.postings {
                month
                    .balances
                    .entry(p.account_id)
                    .or_default()
                    .sub_amount(p.currency_id, p.amount.sum())?;
            }
        }

        let months: BTreeSet<_> = self
            .checkpoints
            .range(dirty..)
            .map(|(&ym, _)| ym)
            .chain(by_month.keys().copied())
            .collect();
        let mut cumulative = BTreeMap::<AccountId, AccountBalance>::new();
        let mut changes = BTreeMap::new();
        for ym in months {
            if let Some(month) = by_month.remove(&ym) {
                for (account, delta) in month.balances {
                    let running = cumulative.entry(account).or_default();
                    for (currency, amount) in delta.iter() {
                        running.add_amount(currency, amount)?;
                    }
                    if running.is_empty() {
                        cumulative.remove(&account);
                    }
                }
                if !month.has_addition
                    && !self
                        .indexes
                        .order_range_dates(Some(ym.start_date()), Some(ym.end_date()))
                        .any(|slot| !overlay.is_removed(slot))
                {
                    changes.insert(ym, None);
                    continue;
                }
            }

            let existing = self.checkpoints.get(&ym);
            if existing.is_some() && cumulative.is_empty() {
                continue;
            }
            let base =
                existing.or_else(|| self.checkpoints.range(..ym).next_back().map(|(_, cp)| cp));
            let mut balances = base.map(|cp| Arc::clone(&cp.balances)).unwrap_or_default();
            for (&account, delta) in &cumulative {
                let mut balance = balances
                    .get(&account)
                    .map(|b| b.as_ref().clone())
                    .unwrap_or_default();
                for (currency, amount) in delta.iter() {
                    balance.add_amount(currency, amount)?;
                }
                if balance.is_empty() {
                    Arc::make_mut(&mut balances).remove(&account);
                } else {
                    Arc::make_mut(&mut balances).insert(account, Arc::new(balance));
                }
            }
            changes.insert(
                ym,
                Some(MonthCheckpoint {
                    year_month: ym,
                    end_date: ym.end_date(),
                    balances,
                }),
            );
        }
        Ok(CheckpointPatch { changes })
    }

    // A net delta may exceed the decimal domain even when the canonical ledger balances fit.
    pub(super) fn replay_batch_checkpoints(
        &self,
        overlay: TransactionOverlay<'_>,
        dirty: YearMonth,
    ) -> Result<CheckpointPatch, DecimalError> {
        let previous = self
            .checkpoints
            .range(..dirty)
            .next_back()
            .map(|(_, cp)| cp);
        let running = previous
            .map(|cp| cp.balances.as_ref().clone())
            .unwrap_or_default();
        let transactions = overlay.transactions_in_range(
            &self.transactions,
            &self.indexes,
            previous.map(|cp| cp.end_date),
            NaiveDate::MAX,
        );
        let mut rebuilt = BTreeMap::new();
        build_checkpoints(transactions, running, &mut rebuilt)?;
        let mut changes: BTreeMap<_, _> =
            rebuilt.into_iter().map(|(ym, cp)| (ym, Some(cp))).collect();
        for (&ym, _) in self.checkpoints.range(dirty..) {
            changes.entry(ym).or_insert(None);
        }
        Ok(CheckpointPatch { changes })
    }
}

#[derive(Default)]
struct MonthDelta {
    has_addition: bool,
    balances: BTreeMap<AccountId, AccountBalance>,
}

/// A read-only view over the live order, skipping removed slots and merging additions by date and ID.
#[derive(Clone, Copy, Default)]
pub(super) struct TransactionOverlay<'a> {
    removed: &'a [TxIdx],
    added: &'a [&'a Transaction],
}

impl<'a> TransactionOverlay<'a> {
    pub(super) fn new(removed: &'a [TxIdx], added: &'a [&'a Transaction]) -> Self {
        Self { removed, added }
    }

    fn is_removed(self, slot: TxIdx) -> bool {
        self.removed.binary_search(&slot).is_ok()
    }

    pub(super) fn transaction_by_id(
        self,
        ledger: &'a Ledger,
        id: EntityId,
    ) -> Option<&'a Transaction> {
        if let Some(tx) = self.added.iter().copied().find(|tx| tx.id == id) {
            return Some(tx);
        }
        let slot = *ledger.indexes.tx_idx_by_id.get(&id)?;
        (!self.is_removed(slot)).then(|| &ledger.transactions[slot.as_usize()])
    }

    pub(super) fn transactions_in_range(
        self,
        transactions: &'a [Transaction],
        indexes: &'a InvertedIndexes,
        after: Option<NaiveDate>,
        through: NaiveDate,
    ) -> impl Iterator<Item = &'a Transaction> {
        let mut live = indexes
            .order_range_after(after, through)
            .filter(move |&slot| !self.is_removed(slot))
            .map(|slot| &transactions[slot.as_usize()])
            .peekable();
        let start = self
            .added
            .partition_point(|tx| after.is_some_and(|date| tx.date <= date));
        let end = self.added.partition_point(|tx| tx.date <= through);
        let mut added = self.added[start..end].iter().copied().peekable();
        std::iter::from_fn(move || {
            if let Some(tx) = added.peek() {
                if live
                    .peek()
                    .is_none_or(|other| (tx.date, tx.id) < (other.date, other.id))
                {
                    return added.next();
                }
            }
            live.next()
        })
    }
}

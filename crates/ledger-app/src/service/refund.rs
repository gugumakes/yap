//! A refund may add one causal link to a source posting. Derive that update
//! from the ledger read at expectedVersion, never from a client-edited copy.
use super::*;
use crate::dto::{RawPosting, RefundRequest};

fn refund_link(source: &RawTransaction, index: usize) -> Result<String, String> {
    let target = source
        .postings
        .get(index)
        .ok_or("refund source posting not found")?;
    let used = |key: &str| {
        source
            .postings
            .iter()
            .enumerate()
            .any(|(i, p)| i != index && p.links.iter().any(|v| v == key))
    };
    if let Some(own) = target.links.iter().find(|key| key.starts_with("rf-")) {
        if own == "rf-" || used(own) {
            return Err("ambiguous refund link on source".into());
        }
        return Ok(own.clone());
    }
    let base = format!("rf-{}", source.id);
    let mut key = base.clone();
    let mut suffix = 2;
    while used(&key) {
        key = format!("{base}-{suffix}");
        suffix += 1;
    }
    Ok(key)
}

// Older clients submit sourceTxUpdate. Recognize a newly added refund link
// without interpreting installment, repeat, or ordinary edits as refunds.
fn legacy_request(
    source: &RawTransaction,
    update: &RawTransaction,
    transactions: &[RawTransaction],
) -> Result<Option<RefundRequest>, String> {
    let mut added = update
        .postings
        .iter()
        .filter(|p| !p.auto_trading)
        .enumerate()
        .flat_map(|(i, p)| {
            p.links
                .iter()
                .filter(move |key| {
                    key.starts_with("rf-")
                        && !source
                            .postings
                            .get(i)
                            .is_some_and(|old| old.links.contains(key))
                })
                .map(move |key| (i, key))
        });
    let Some((index, key)) = added.next() else {
        return Ok(None);
    };
    if added.next().is_some() || transactions.len() != 1 {
        return Err("ambiguous refund source update".into());
    }
    let refund_index = transactions[0]
        .postings
        .iter()
        .filter(|p| !p.auto_trading)
        .position(|p| p.links.contains(key))
        .ok_or("missing matching refund link")?;
    Ok(Some(RefundRequest {
        source_id: source.id.raw(),
        source_posting_index: index as u32,
        refund_posting_index: refund_index as u32,
    }))
}

fn validate_reversal(original: &RawPosting, reversal: &RawPosting) -> Result<(), String> {
    let source = original.amount.sum();
    let refund = reversal.amount.sum();
    if original.account != reversal.account
        || original.currency != reversal.currency
        || source.is_zero()
        || refund.is_zero()
        || source.is_negative() == refund.is_negative()
    {
        return Err("refund must reverse the selected posting in its account and currency".into());
    }
    Ok(())
}

pub(super) fn prepare(
    manager: &WorkspaceManager,
    version: u64,
    batch: &mut CreateTransactionsBatchInputDto,
) -> Result<(), String> {
    let id = if let Some(request) = &batch.refund {
        EntityId::new(request.source_id).map_err(|e| e.to_string())?
    } else if let Some(update) = batch.source_tx_update.as_ref().filter(|tx| {
        tx.postings
            .iter()
            .any(|p| p.links.iter().any(|key| key.starts_with("rf-")))
    }) {
        update.id
    } else {
        return Ok(());
    };
    let mut source = with_readable_ledger(manager, |actual, ledger, _| {
        if actual != version {
            return Err("STALE_SNAPSHOT refresh before saving".into());
        }
        let tx = ledger
            .transaction_by_id(id)
            .ok_or("SOURCE_CHANGED refund source not found")?;
        Ok(ledger.transaction_to_raw(tx))
    })?;
    source.postings.retain(|p| !p.auto_trading);
    let request = match batch.refund.take() {
        Some(request) => request,
        None => {
            let Some(request) = legacy_request(
                &source,
                batch
                    .source_tx_update
                    .as_ref()
                    .ok_or("missing refund source")?,
                &batch.transactions,
            )?
            else {
                return Ok(());
            };
            request
        }
    };
    let [tx] = batch.transactions.as_mut_slice() else {
        return Err("refund requires one new transaction".into());
    };
    let index = request.source_posting_index as usize;
    let link = refund_link(&source, index)?;
    let original = &mut source.postings[index];
    let target = request.refund_posting_index as usize;
    for (i, p) in tx.postings.iter().filter(|p| !p.auto_trading).enumerate() {
        if p.links
            .iter()
            .any(|key| key.starts_with("rf-") && (i != target || key != &link))
        {
            return Err("refund link does not match source".into());
        }
    }
    let posting = tx
        .postings
        .iter_mut()
        .filter(|p| !p.auto_trading)
        .nth(target)
        .ok_or("refund posting not found")?;
    validate_reversal(original, posting)?;
    if !posting.links.contains(&link) {
        posting.links.push(link.clone());
    }
    let update = !original.links.contains(&link);
    if update {
        original.links.push(link);
    }
    if batch
        .source_tx_update
        .as_ref()
        .is_some_and(|submitted| submitted != &source)
    {
        return Err("SOURCE_CHANGED refund may only attach its source link".into());
    }
    batch.source_tx_update = update.then_some(source);
    Ok(())
}

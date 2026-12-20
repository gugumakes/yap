//! A revision replaces the entire attribution of a transaction. Indexes refer
//! to business postings (including zero rows), never ledger slots.
use super::*;
use crate::model::Transaction;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum PartKind {
    #[default]
    Expense,
    Unbudgeted,
    Excluded,
    Refund,
    Inflow,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum ValueSource {
    Payment,
    Expense,
    Manual,
    #[default]
    Pending,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolutionPart {
    pub id: Option<EntityId>,
    pub kind: PartKind,
    pub envelope_id: Option<EntityId>,
    pub payment_index: Option<usize>,
    pub expense_index: Option<usize>,
    pub paid_currency: Option<String>,
    #[cfg_attr(feature="specta", specta(type = Option<WireDecimal>))]
    pub paid_amount: Option<ExactDecimal>,
    pub expense_currency: Option<String>,
    #[cfg_attr(feature="specta", specta(type = Option<WireDecimal>))]
    pub expense_amount: Option<ExactDecimal>,
    pub target_currency: Option<String>,
    #[cfg_attr(feature="specta", specta(type = Option<WireDecimal>))]
    pub target_amount: Option<ExactDecimal>,
    pub value_source: ValueSource,
    pub settled: bool,
    pub original_transaction_id: Option<EntityId>,
    pub original_part_id: Option<EntityId>,
    #[cfg_attr(feature="specta", specta(type = Option<WireDecimal>))]
    pub reversed_paid_amount: Option<ExactDecimal>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawBudgetResolution {
    pub id: EntityId,
    #[cfg_attr(feature="specta", specta(type = String))]
    pub date: NaiveDate,
    pub transaction_id: EntityId,
    pub source_hash: String,
    pub parts: Vec<ResolutionPart>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolutionChange {
    pub transaction_id: EntityId,
    #[cfg_attr(feature="specta", specta(type = String))]
    pub effective_date: NaiveDate,
    pub source_hash: String,
    pub parts: Vec<ResolutionPart>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolutionRequest {
    pub expected_version: u64,
    #[cfg_attr(feature="specta", specta(type = String))]
    pub as_of_date: NaiveDate,
    pub changes: Vec<ResolutionChange>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct BudgetLeg {
    pub index: usize,
    pub account: String,
    pub currency: String,
    #[cfg_attr(feature="specta", specta(type = WireDecimal))]
    pub amount: ExactDecimal,
    pub candidates: Vec<EntityId>,
    pub links: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct TrueBalance {
    pub currency: String,
    #[cfg_attr(feature="specta", specta(type = WireDecimal))]
    pub assigned: ExactDecimal,
    #[cfg_attr(feature="specta", specta(type = WireDecimal))]
    pub spent: ExactDecimal,
    #[cfg_attr(feature="specta", specta(type = WireDecimal))]
    pub available: ExactDecimal,
    #[cfg_attr(feature="specta", specta(type = WireDecimal))]
    pub overflow: ExactDecimal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ResolutionItem {
    pub transaction_id: EntityId,
    #[cfg_attr(feature="specta", specta(type = String))]
    pub date: NaiveDate,
    pub source_hash: String,
    pub payments: Vec<BudgetLeg>,
    pub expenses: Vec<BudgetLeg>,
    pub parts: Vec<ResolutionPart>,
    pub statuses: Vec<String>,
    pub history: Vec<RawBudgetResolution>,
    pub conflict: Option<String>,
    #[cfg_attr(feature="specta", specta(type = BTreeMap<EntityId, WireDecimal>))]
    pub refunded: BTreeMap<EntityId, ExactDecimal>,
}

pub fn source_hash(ledger: &Ledger, tx: &Transaction) -> String {
    source_hash_in_view(&BudgetView::new(ledger), tx)
}

pub(super) fn source_hash_in_view(ledger: &BudgetView<'_>, tx: &Transaction) -> String {
    let mut sha = Sha256::new();
    let mut field = |s: &str| {
        sha.update((s.len() as u32).to_be_bytes());
        sha.update(s.as_bytes());
    };
    field("yap-budget-source-v1");
    field(&tx.id.to_string());
    field(&tx.date.to_string());
    field(tx.kind.as_str());
    field(
        tx.project_id
            .and_then(|p| ledger.symbols.project_name(p))
            .unwrap_or_default(),
    );
    let posts = tx.postings.iter().filter(|p| !p.auto_trading);
    field(&posts.clone().count().to_string());
    for p in posts {
        let a = ledger.account(p.account_id).expect("compiled account");
        field(&a.name);
        field(ledger.symbols.currency_code(p.currency_id).unwrap());
        field(&p.amount.sum().normalize().to_string());
        field(if a.on_budget { "1" } else { "0" });
    }
    format!("{:x}", sha.finalize())
}

pub fn validate_resolutions(records: &[RawBudgetResolution]) -> Result<(), String> {
    let mut ids = HashSet::new();
    let mut owners = HashMap::new();
    for r in records {
        if !ids.insert(r.id)
            || r.id.is_unassigned()
            || r.transaction_id.is_unassigned()
            || !is_valid_persisted_date(r.date)
            || r.source_hash.len() != 64
            || !r
                .source_hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || r.parts.is_empty()
        {
            return Err(
                "INVALID_SPLIT invalid resolution id, date, source hash or empty parts".into(),
            );
        }
        let mut parts = HashSet::new();
        for p in &r.parts {
            let id = p.id.ok_or("INVALID_SPLIT missing part ID")?;
            if id.is_unassigned()
                || !parts.insert(id)
                || owners
                    .insert(id, r.transaction_id)
                    .is_some_and(|t| t != r.transaction_id)
                || [p.envelope_id, p.original_transaction_id, p.original_part_id]
                    .into_iter()
                    .flatten()
                    .any(EntityId::is_unassigned)
                || [
                    p.paid_amount,
                    p.expense_amount,
                    p.target_amount,
                    p.reversed_paid_amount,
                ]
                .into_iter()
                .flatten()
                .any(|v| !v.is_positive())
                || [&p.paid_currency, &p.expense_currency, &p.target_currency]
                    .into_iter()
                    .flatten()
                    .any(|s| !is_valid_currency_code(s))
                || p.paid_amount.is_some() != p.payment_index.is_some()
                || p.paid_currency.is_some() != p.payment_index.is_some()
                || p.expense_amount.is_some() != p.expense_index.is_some()
                || p.expense_currency.is_some() != p.expense_index.is_some()
                || (p.payment_index.is_none() && p.expense_index.is_none())
                || (p.kind == PartKind::Excluded && p.expense_index.is_some())
                || (p.kind == PartKind::Unbudgeted
                    && p.paid_currency == p.expense_currency
                    && p.paid_amount != p.expense_amount)
            {
                return Err("INVALID_SPLIT invalid part, ID, amount or currency".into());
            }
            if p.settled
                && (p.target_amount.is_none()
                    || p.paid_currency == p.target_currency
                    || p.kind != PartKind::Expense)
            {
                return Err("VALUE_REQUIRED only priced foreign payments can be settled".into());
            }
            if p.kind == PartKind::Expense
                && p.target_amount.is_some()
                && p.paid_currency != p.target_currency
                && !p.settled
            {
                return Err("INVALID_SPLIT priced foreign payments must be settled".into());
            }
            let refund = p.kind == PartKind::Refund;
            if refund != p.original_transaction_id.is_some()
                || refund != p.original_part_id.is_some()
                || refund != p.reversed_paid_amount.is_some()
            {
                return Err("INVALID_SPLIT invalid refund reference".into());
            }
            let budgeted = matches!(p.kind, PartKind::Expense | PartKind::Refund);
            if budgeted != p.envelope_id.is_some()
                || budgeted != p.target_currency.is_some()
                || (budgeted && (p.payment_index.is_none() || p.expense_index.is_none()))
                || (!budgeted && p.target_amount.is_some())
                || (p.target_amount.is_none() != (p.value_source == ValueSource::Pending))
            {
                return Err("INVALID_SPLIT inconsistent attribution or value source".into());
            }
        }
    }
    if ids.iter().any(|i| owners.contains_key(i)) {
        return Err("INVALID_SPLIT duplicate ID".into());
    }
    Ok(())
}

/// Build an append-only candidate without touching the workspace generator.
/// The caller holds the write lock for the actual commit. IDs are deterministic
/// within a snapshot and are not reserved by a preview.
pub fn prepare_resolutions(
    ledger: &Ledger,
    input: &ResolutionRequest,
    today: NaiveDate,
) -> Result<(Vec<RawBudgetResolution>, BudgetSnapshot), String> {
    let mut records = ledger.budget_resolutions().to_vec();
    let mut seen = HashSet::new();
    let mut next = records
        .iter()
        .flat_map(|r| std::iter::once(r.id).chain(r.parts.iter().filter_map(|p| p.id)))
        .max()
        .unwrap_or_default()
        .raw();
    let mut new_id = || loop {
        next += 1;
        let id = EntityId::new(next).map_err(|e| e.to_string())?;
        if !ledger.contains_entity_id(id)
            && !ledger.contains_budget_allocation_id(id)
            && !ledger.contains_budget_envelope_id(id)
        {
            break Ok::<_, String>(id);
        }
    };
    let mut date = input.as_of_date;
    if !is_valid_persisted_date(date) {
        return Err("INVALID_SPLIT invalid as-of date".into());
    }
    if input.changes.is_empty() {
        return Err("INVALID_SPLIT empty batch".into());
    }
    for change in &input.changes {
        let id = change.transaction_id;
        if !seen.insert(id) {
            return Err("INVALID_SPLIT duplicate transaction".into());
        }
        let tx = ledger
            .transaction_by_id(id)
            .ok_or("SOURCE_CHANGED missing transaction")?;
        let hash = source_hash(ledger, tx);
        if change.source_hash != hash || ledger.budget_start_date().is_some_and(|sd| tx.date < sd) {
            return Err("SOURCE_CHANGED refresh payment".into());
        }
        let effective = change.effective_date;
        date = date.max(effective);
        let last = records
            .iter()
            .filter(|r| r.transaction_id == id)
            .max_by_key(|r| (r.date, r.id));
        if effective < tx.date || effective > today || last.is_some_and(|r| r.date > effective) {
            return Err("INVALID_SPLIT invalid effective date".into());
        }
        let mut parts = change.parts.clone();
        for (i, p) in parts.iter_mut().enumerate() {
            if p.kind == PartKind::Refund && p.original_part_id.is_none() {
                if let Some(original) = p.original_transaction_id.filter(|t| seen.contains(t)) {
                    if let Some(source) = records
                        .iter()
                        .filter(|r| r.transaction_id == original)
                        .max_by_key(|r| (r.date, r.id))
                    {
                        if source.parts.len() == 1 {
                            p.original_part_id = source.parts[0].id
                        }
                    }
                }
            }
            if let Some(pid) = p.id {
                if !last.is_some_and(|r| r.parts.iter().any(|a| a.id == Some(pid))) {
                    return Err("INVALID_SPLIT unknown part ID".into());
                }
            } else {
                p.id = last
                    .and_then(|r| r.parts.get(i))
                    .filter(|a| {
                        let mut old = (*a).clone();
                        old.id = None;
                        old == *p
                    })
                    .and_then(|a| a.id);
                if p.id.is_none() {
                    p.id = Some(new_id()?)
                }
            }
        }
        if last.is_some_and(|r| r.source_hash == hash && r.parts == parts) {
            continue;
        }
        records.push(RawBudgetResolution {
            id: new_id()?,
            date: effective,
            transaction_id: id,
            source_hash: hash,
            parts,
        });
    }
    validate_resolutions(&records)?;
    let view = BudgetView::new(ledger);
    let result = evaluate_with_resolutions(&view, date, None, None, None, None, &records)
        .map_err(|e| e.to_string())?;
    // A backdated correction must not orphan refunds confirmed later.
    let latest = records.iter().map(|r| r.date).max().unwrap_or(date);
    let future = if latest > date {
        Some(
            evaluate_with_resolutions(&view, latest, None, None, None, None, &records)
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    for item in result
        .items
        .iter()
        .chain(future.iter().flat_map(|s| &s.items))
    {
        if let Some(err) = &item.conflict {
            if seen.contains(&item.transaction_id)
                || item.history.last().is_some_and(|r| {
                    r.parts
                        .iter()
                        .any(|p| p.original_transaction_id.is_some_and(|t| seen.contains(&t)))
                })
            {
                return Err(err.clone());
            }
        }
    }
    Ok((records, result))
}

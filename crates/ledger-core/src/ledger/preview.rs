//! A budget evaluation always sees one consistent set of postings, balances and names.
//! A preview borrows the live ledger and never commits its candidate edits.

use super::*;
use crate::budget::{evaluate_with_resolutions, BudgetSnapshot};

pub(crate) struct BudgetView<'a> {
    pub base: &'a Ledger,
    pub symbols: &'a SymbolTable,
    pub accounts: &'a [Account],
    pub start_date: Option<NaiveDate>,
    /// Only limits returned settlement details. All activity still affects totals.
    pub details_from: NaiveDate,
    account_by_id: &'a HashMap<AccountId, usize>,
    overlay: TransactionOverlay<'a>,
    patch: Option<&'a CheckpointPatch>,
}

impl<'a> BudgetView<'a> {
    pub fn new(base: &'a Ledger) -> Self {
        Self {
            base,
            symbols: &base.symbols,
            accounts: &base.accounts,
            start_date: base.budget_start_date,
            details_from: NaiveDate::MIN,
            account_by_id: &base.account_by_id,
            overlay: TransactionOverlay::default(),
            patch: None,
        }
    }

    pub fn account(&self, id: AccountId) -> Option<&Account> {
        self.account_by_id.get(&id).map(|&i| &self.accounts[i])
    }

    pub fn transaction_by_id(&self, id: EntityId) -> Option<&Transaction> {
        self.overlay.transaction_by_id(self.base, id)
    }

    // Automatic funding includes opening cash from before the budget start date.
    pub fn cash_transactions_through(&self, date: NaiveDate) -> impl Iterator<Item = &'a Transaction> {
        self.overlay.transactions_in_range(
            &self.base.transactions,
            &self.base.indexes,
            None,
            date,
        )
    }

    pub fn activity_transactions(&self) -> impl Iterator<Item = &'a Transaction> {
        // Future transactions may contribute scheduled spending in the current period.
        self.overlay.transactions_in_range(
            &self.base.transactions,
            &self.base.indexes,
            self.start_date.and_then(|d| d.pred_opt()),
            NaiveDate::MAX,
        )
    }

    pub fn all_balances_at(&self, date: NaiveDate) -> Result<Arc<BalanceMap>, DecimalError> {
        // The start date only bounds activity. Opening cash includes all earlier transactions.
        self.base
            .all_balances_with_overlay(date, self.patch, self.overlay)
    }

    fn evaluate(&self, date: NaiveDate, projects: &[Project]) -> Result<BudgetSnapshot, String> {
        evaluate_with_resolutions(
            self,
            date,
            Some(projects),
            None,
            None,
            None,
            self.base.budget_resolutions(),
        )
        .map_err(|e| e.to_string())
    }
}

fn first_error(diagnostics: Vec<Diagnostic>) -> String {
    diagnostics
        .into_iter()
        .next()
        .expect("non-empty validation errors")
        .message
}

impl Ledger {
    /// Preview account flags and the effective start date together. Only declared accounts
    /// participate; the final update wins when a name occurs more than once.
    pub fn preview_budget_scope(
        &self,
        as_of: NaiveDate,
        start_date: Option<NaiveDate>,
        updates: impl IntoIterator<Item = (String, bool)>,
    ) -> Result<BudgetSnapshot, String> {
        let mut accounts = Cow::Borrowed(self.accounts.as_slice());
        for (name, on_budget) in updates {
            let Some(id) = self.symbols.get_account(&name) else {
                continue;
            };
            if let Some(&idx) = self.account_by_id.get(&id) {
                if !accounts[idx].is_system_trading {
                    accounts.to_mut()[idx].on_budget = on_budget;
                }
            }
        }
        for acc in accounts.iter().filter(|a| a.on_budget) {
            validate_on_budget_type(&acc.name, acc.root_type).map_err(|d| d.message)?;
        }
        validate_budget_state(
            &accounts,
            &self.projects,
            start_date,
            &self.budget_project_caps,
            &self.budget_envelopes,
            &self.budget_allocations,
        )
        .map_err(first_error)?;
        BudgetView {
            accounts: &accounts,
            start_date,
            ..BudgetView::new(self)
        }
        .evaluate(as_of, &self.projects)
    }

    /// Preview an upsert or deletion. The caller supplies only new catalog declarations
    /// inferred by the workspace. Tags and links are interned by transaction compilation.
    pub fn preview_budget_transaction(
        &self,
        as_of: NaiveDate,
        transaction: Option<&RawTransaction>,
        delete_id: Option<u64>,
        new_accounts: &[RawAccount],
        new_projects: Vec<RawProject>,
    ) -> Result<BudgetSnapshot, String> {
        let id = match transaction {
            Some(tx) => tx.id,
            None => {
                let id = delete_id.ok_or("missing transaction")?;
                let Ok(id) = EntityId::new(id) else {
                    // Deleting a non-existent ID leaves the candidate unchanged.
                    return BudgetView::new(self).evaluate(as_of, &self.projects);
                };
                id
            }
        };
        let removed = self.indexes.tx_idx_by_id.get(&id).copied();
        let mut symbols = self.symbols.clone();
        let mut accounts = Cow::Borrowed(self.accounts.as_slice());
        let mut account_by_id = Cow::Borrowed(&self.account_by_id);
        let mut projects = Cow::Borrowed(self.projects.as_slice());
        let mut project_by_id = Cow::Borrowed(&self.project_by_id);
        let mut seen = HashSet::new();
        for raw in new_accounts {
            let mut errors = Vec::new();
            if !validate_raw_account(raw, &mut seen, &mut errors) {
                return Err(first_error(errors));
            }
            let acc = compile_account(raw, &mut symbols);
            if account_by_id.contains_key(&acc.id) {
                return Err(format!("duplicate account definition '{}'", acc.name));
            }
            account_by_id.to_mut().insert(acc.id, accounts.len());
            accounts.to_mut().push(acc);
        }
        for raw in new_projects {
            self.validate_project_upsert(&raw).map_err(|d| d.message)?;
            let id = symbols.intern_project(&raw.name);
            if project_by_id.contains_key(&id) {
                return Err(format!("duplicate project name '{}'", raw.name));
            }
            project_by_id.to_mut().insert(id, projects.len());
            projects.to_mut().push(raw.into_project(id));
        }
        let replacement = if let Some(raw) = transaction {
            if removed.is_none() {
                self.require_unused_id(raw.id, raw.date)
                    .map_err(first_error)?;
            }
            let tx = compile_transaction(
                raw,
                &mut symbols,
                &accounts,
                &account_by_id,
                &project_by_id,
            )
            .map_err(first_error)?;
            Some(tx)
        } else {
            None
        };
        if matches!(accounts, Cow::Owned(_)) || matches!(projects, Cow::Owned(_)) {
            validate_budget_state(
                &accounts,
                &projects,
                self.budget_start_date,
                &self.budget_project_caps,
                &self.budget_envelopes,
                &self.budget_allocations,
            )
            .map_err(first_error)?;
        }
        let previous = removed.map(|slot| &self.transactions[slot.as_usize()]);
        let added = replacement.as_ref();
        let Some(dirty) = previous.into_iter().chain(added).map(|tx| tx.date).min() else {
            return BudgetView::new(self).evaluate(as_of, &self.projects);
        };
        // Implicit trading accounts are excluded from budget legs and cash, but dropping
        // their final exchange must still fail if a balance assertion depends on them.
        plan_trading_account_changes(
            previous,
            added,
            &self.trading_refcounts,
            &self.balance_assertions,
            &self.accounts,
            &self.account_by_id,
        )
        .map_err(first_error)?;

        // A month-end delta can conceal an intermediate overflow. Replay once from the
        // preceding checkpoint in canonical order, including dates after the preview.
        let overlay = TransactionOverlay::new(removed.as_slice(), added.as_slice());
        let patch = self
            .replay_batch_checkpoints(overlay, YearMonth::from_date(dirty))
            .map_err(|e| format!("overflow building monthly balance checkpoints: {e}"))?;
        let first = self.balance_assertions.partition_point(|ba| ba.date < dirty);
        evaluate_assertions_with_overlay(
            &self.transactions,
            &self.indexes,
            &self.checkpoints,
            Some(&patch),
            overlay,
            &symbols,
            &self.balance_assertions[first..],
            &[],
            dirty,
        )
        .map_err(first_error)?;
        BudgetView {
            symbols: &symbols,
            accounts: &accounts,
            account_by_id: &account_by_id,
            overlay,
            patch: Some(&patch),
            ..BudgetView::new(self)
        }
        .evaluate(as_of, &projects)
    }
}

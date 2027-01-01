use std::sync::Arc;

use chrono::NaiveDate;
use ledger_core::budget::{RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap};
use ledger_core::ledger::TransactionBatchSlots;
use ledger_core::model::{
    RawAccount, RawBalanceAssertion, RawFxRate, RawProject, RawTagMeta, RawTransaction,
};
use ledger_core::{Diagnostic, Ledger};

use crate::writer::{JournalPatch, WritePlan, WriteReceipt};

pub use crate::writer::FileChange as FileUndoSpec;

/// Transaction history with same-generation slot replay and byte-exact journal patches.
#[derive(Debug, Clone)]
pub struct TxUndo {
    pub(crate) ledger_generation: u64,
    pub(crate) slots: Option<Arc<TransactionBatchSlots>>,
    pub(crate) records: Arc<TxRecords>,
}

#[derive(Debug)]
pub(crate) struct TxRecords {
    pub before: Option<RawTransaction>,
    pub after: Vec<RawTransaction>,
    pub catalog: NewTransactionCatalog,
    pub journals: Vec<Arc<JournalPatch>>,
}

#[derive(Debug, Default)]
pub(crate) struct NewTransactionCatalog {
    pub accounts: Vec<RawAccount>,
    pub projects: Vec<RawProject>,
    pub tags: Vec<RawTagMeta>,
}

impl NewTransactionCatalog {
    pub fn requires_rebuild(&self) -> bool {
        !self.accounts.is_empty() || !self.projects.is_empty()
    }
}

/// In-memory inverse specification for small non-transaction metadata edits.
#[derive(Debug, Clone)]
pub enum MetaUndoKind {
    BalanceAssertion {
        before: Option<RawBalanceAssertion>,
        after: Option<RawBalanceAssertion>,
    },
    Price {
        before: Option<RawFxRate>,
        after: Option<RawFxRate>,
    },
    PricesBatch {
        before: Vec<RawFxRate>,
        after: Vec<RawFxRate>,
    },
    AccountsOnBudget {
        before: Vec<(String, bool)>,
        after: Vec<(String, bool)>,
        start_date_delta: Option<(Option<NaiveDate>, Option<NaiveDate>)>,
    },
    BudgetStartDate {
        before: Option<NaiveDate>,
        after: Option<NaiveDate>,
    },
    BudgetEnvelope {
        before: Option<RawBudgetEnvelope>,
        after: Option<RawBudgetEnvelope>,
    },
    ProjectBudgetCap {
        before: Option<RawProjectBudgetCap>,
        after: Option<RawProjectBudgetCap>,
    },
    ProjectWithCaps {
        before_project: Option<RawProject>,
        after_project: RawProject,
        before_caps: Vec<RawProjectBudgetCap>,
        after_caps: Vec<RawProjectBudgetCap>,
    },
    BudgetResolutionsBatch {
        added: Vec<ledger_core::budget::RawBudgetResolution>,
    },
    BudgetAllocationsBatch {
        before: Vec<RawBudgetAllocation>,
        after: Vec<RawBudgetAllocation>,
    },
    ProjectClose {
        before_project: RawProject,
        after_project: RawProject,
        archived_envelopes: Option<Vec<(RawBudgetEnvelope, RawBudgetEnvelope)>>,
        added_allocations: Vec<RawBudgetAllocation>,
    },
    Catalog(CatalogEdit),
    /// Account edits require recompiling transactions against the new account rules.
    FullReload,
}

/// A keyed metadata change. Names survive a reload that reassigns interned IDs.
#[derive(Debug, Clone)]
pub enum CatalogEdit {
    Favourite {
        name: String,
        before: bool,
        after: bool,
    },
    Project {
        before: Option<RawProject>,
        after: RawProject,
    },
    Tag {
        before: Option<RawTagMeta>,
        after: RawTagMeta,
    },
}

impl CatalogEdit {
    pub(crate) fn apply(&self, ledger: &mut Ledger, undo: bool) -> Result<(), Diagnostic> {
        match self {
            Self::Favourite {
                name,
                before,
                after,
            } => ledger.set_account_favourite(name, if undo { *before } else { *after }),
            Self::Project { before, after } => {
                match if undo { before.as_ref() } else { Some(after) } {
                    Some(project) => ledger.upsert_project(project.clone()),
                    None => ledger.remove_project(&after.name),
                }
            }
            Self::Tag { before, after } => {
                match if undo { before.as_ref() } else { Some(after) } {
                    Some(tag) => ledger.upsert_tag_meta(tag.clone()),
                    None => ledger.remove_tag_meta(&after.name),
                }
                Ok(())
            }
        }
    }
}

/// Version-preconditioned Undo/Redo payload for non-transaction metadata operations.
#[derive(Debug, Clone)]
pub struct MetaUndo {
    pub kind: MetaUndoKind,
    pub files: Vec<FileUndoSpec>,
}

impl MetaUndo {
    /// Restore the original bytes only if all affected files still match the committed versions.
    pub fn to_undo_plan(&self) -> WritePlan {
        self.files.iter().fold(WritePlan::new(), |plan, f| {
            plan.set_file(
                &f.rel_path,
                f.before_content.clone(),
                Some(f.after_hash.clone()),
            )
        })
    }

    /// Restore the committed bytes only if all affected files still match the original versions.
    pub fn to_redo_plan(&self) -> WritePlan {
        self.files.iter().fold(WritePlan::new(), |plan, f| {
            plan.set_file(
                &f.rel_path,
                f.after_content.clone(),
                Some(f.before_hash.clone()),
            )
        })
    }
}

/// Undo/Redo operation payload distinguishing fast tombstone tx toggles from metadata edits.
#[derive(Debug, Clone)]
pub enum UndoOp {
    /// Covers single-transaction and batch writes.
    TxChange(TxUndo),
    /// Small non-tx edits (accounts, balance assertions, projects, tags, prices).
    MetaChange(Arc<MetaUndo>),
}

/// A committed workspace operation that can be safely undone or redone only if on-disk
/// file hashes still match the expected preconditions.
#[derive(Debug, Clone)]
pub struct UndoEntry {
    pub tx_id: String,
    pub description: String,
    pub op: UndoOp,
}

impl UndoEntry {
    pub fn tx_change(
        tx_id: impl Into<String>,
        description: impl Into<String>,
        tx_undo: TxUndo,
    ) -> Self {
        Self {
            tx_id: tx_id.into(),
            description: description.into(),
            op: UndoOp::TxChange(tx_undo),
        }
    }

    pub fn meta_change(
        description: impl Into<String>,
        kind: MetaUndoKind,
        receipt: WriteReceipt,
    ) -> Self {
        Self {
            tx_id: receipt.tx_id,
            description: description.into(),
            op: UndoOp::MetaChange(Arc::new(MetaUndo {
                kind,
                files: receipt.files,
            })),
        }
    }
}

/// Bounded Undo/Redo stack storing version-preconditioned inverse commands.
#[derive(Debug, Clone)]
pub struct UndoStack {
    undo: Vec<UndoEntry>,
    redo: Vec<UndoEntry>,
    max_depth: usize,
}

impl Default for UndoStack {
    fn default() -> Self {
        Self::new(100)
    }
}

impl UndoStack {
    pub fn new(max_depth: usize) -> Self {
        Self {
            undo: Vec::new(),
            redo: Vec::new(),
            max_depth: max_depth.max(1),
        }
    }

    pub fn push_committed(&mut self, entry: UndoEntry) {
        self.redo.clear();
        self.undo.push(entry);
        if self.undo.len() > self.max_depth {
            let overflow = self.undo.len() - self.max_depth;
            self.undo.drain(0..overflow);
        }
    }

    pub fn peek_undo(&self) -> Option<&UndoEntry> {
        self.undo.last()
    }

    pub fn peek_redo(&self) -> Option<&UndoEntry> {
        self.redo.last()
    }

    /// Move the original history entry after its disk write and state change succeed.
    pub fn finish_replay(&mut self, is_undo: bool, op: UndoOp) -> Option<&UndoEntry> {
        let (source, destination) = if is_undo {
            (&mut self.undo, &mut self.redo)
        } else {
            (&mut self.redo, &mut self.undo)
        };
        let mut entry = source.pop()?;
        entry.op = op;
        destination.push(entry);
        destination.last()
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo_len(&self) -> usize {
        self.undo.len()
    }

    pub fn redo_len(&self) -> usize {
        self.redo.len()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_history_and_plans_share_the_receipt_buffers() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("accounts.toml"), b"original").unwrap();
        let receipt = WritePlan::new()
            .write_file("accounts.toml", b"replacement".to_vec(), None)
            .apply(dir.path())
            .unwrap();
        let original = receipt.files[0].before_content.clone().unwrap();
        let replacement = receipt.files[0].after_content.clone().unwrap();
        let mut stack = UndoStack::default();
        stack.push_committed(UndoEntry::meta_change(
            "edit",
            MetaUndoKind::FullReload,
            receipt,
        ));

        let op = stack.peek_undo().unwrap().op.clone();
        let UndoOp::MetaChange(meta) = &op else {
            panic!("expected metadata")
        };
        let undo = meta.to_undo_plan();
        assert!(Arc::ptr_eq(
            &original,
            undo.ops[0].new_content.as_ref().unwrap()
        ));

        stack.finish_replay(true, op).unwrap();
        let UndoOp::MetaChange(meta) = &stack.peek_redo().unwrap().op else {
            panic!("expected metadata")
        };
        let redo = meta.to_redo_plan();
        assert!(Arc::ptr_eq(
            &replacement,
            redo.ops[0].new_content.as_ref().unwrap()
        ));
    }
}

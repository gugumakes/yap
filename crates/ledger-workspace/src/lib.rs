//! Local-first canonical TOML workspace persistence, direct atomic file writes,
//! multi-instance file locking, lock-coordinated quiescent Watcher, and version-preconditioned Undo/Redo.

pub mod atomic;
pub mod codec;
pub mod conflict;
pub mod error;
pub mod lock;
pub mod manager;
pub mod schema;
pub mod synth;
pub mod undo;
pub mod watcher;
pub mod writer;

pub use atomic::{
    atomic_write_file, atomic_write_file_with_check, ensure_dir_synced, ensure_private_dir_synced,
    sha256_bytes, sha256_file, sync_dir, sync_file,
};
pub use codec::{
    compute_managed_file_hashes, discover_canonical_budget_allocations,
    discover_canonical_budget_settlements, format_accounts_file, format_budget_allocations_file,
    format_budget_envelopes_file, format_budget_settlements_file, format_journal_file,
    format_prices_file, format_projects_file, format_tags_file, format_workspace_config,
    load_raw_workspace, parse_accounts_file, parse_budget_allocations_file,
    parse_budget_envelopes_file, parse_journal_file, parse_prices_file, parse_projects_file,
    parse_tags_file, parse_workspace_config, validate_balance_record_for_codec,
    validate_budget_allocation_for_codec, validate_budget_envelope_for_codec,
    validate_exact_decimal_str, validate_link_name, validate_posting_amount_str,
    validate_price_record_for_codec, validate_project_budget_cap_for_codec,
    validate_project_record_for_codec, validate_tag_name, validate_tx_record_for_codec,
    ACCOUNTS_TOML, BUDGET_ENVELOPES_TOML, PROJECTS_TOML, TAGS_TOML, WORKSPACE_TOML,
};
pub use conflict::{
    classify_sync_conflict_name, ensure_contained_existing_path, resolve_contained_path,
    scan_sync_conflicts, validate_managed_rel_path,
};
pub use error::{SyncConflictKind, SyncConflictWarning, WorkspaceError, WorkspaceResult};
pub use ledger_core::{Diagnostic, DiagnosticCode, DiagnosticSeverity};
pub use lock::WorkspaceFileLock;
pub use manager::{
    BatchMutationOutcome, MutationOutcome, OpenOptions, SubscriptionGuard, WorkspaceManager,
    WorkspaceState, WorkspaceStatus,
};
pub use schema::{
    budget_allocations_rel_path_for_date, budget_settlements_rel_path_for_date,
    journal_rel_path_for_date, parse_canonical_budget_allocations_year,
    parse_canonical_budget_settlements_year, parse_canonical_journal_month,
    parse_canonical_prices_year, prices_rel_path_for_date, AccountType, AccountsFile,
    BudgetAllocationsFile, BudgetCadence, BudgetEnvelopesFile, EntityId, JournalFile, LedgerData,
    PricesFile, ProjectStatus, ProjectsFile, RawAccount, RawBalanceAssertion, RawBudgetAllocation,
    RawBudgetEnvelope, RawFxRate, RawPosting, RawProject, RawProjectBudgetCap, RawTagMeta,
    RawTransaction, RawWorkspaceData, TagsFile, TransactionKind, TransactionStatus,
    WorkspaceConfig, CURRENT_SCHEMA_VERSION, MAX_SAFE_JS_INT,
};
pub use synth::{generate_synthetic_workspace, SyntheticWorkspaceStats};
pub use undo::{FileUndoSpec, MetaUndo, MetaUndoKind, TxUndo, UndoEntry, UndoOp, UndoStack};
pub use watcher::{WatcherReloadOutcome, WorkspaceEvent, WorkspaceWatcher};
pub use writer::{FileChange, FileWriteOp, WritePlan, WriteReceipt};

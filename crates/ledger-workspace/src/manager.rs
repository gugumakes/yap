use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use chrono::NaiveDate;
use ledger_core::id::{EntityId, IdGenerator, MAX_SAFE_JS_INT};
use ledger_core::index::YearMonth;
use ledger_core::ledger::{
    generate_exchange_trading_postings, Diagnostic, DiagnosticCode, DiagnosticSeverity, Ledger,
    LedgerDelta, PreparedChange,
};
use ledger_core::model::{
    is_reserved_trading_account_name, is_valid_currency_code, AccountType, ProjectStatus,
    RawAccount, RawBalanceAssertion, RawFxRate, RawProject, RawTagMeta, RawTransaction,
    TransactionKind,
};

use crate::atomic::ensure_dir_synced;
use crate::codec::{
    compute_managed_file_hashes, format_accounts_file, format_journal_file, format_journal_records,
    format_prices_file, format_projects_file, format_tags_file, format_workspace_config,
    load_raw_workspace, parse_prices_file, validate_balance_record_for_codec,
    validate_price_record_for_codec, validate_tag_name, validate_tx_record_for_codec,
    ACCOUNTS_TOML, PROJECTS_TOML, TAGS_TOML, WORKSPACE_TOML,
};
use crate::conflict::scan_sync_conflicts;
use crate::error::{WorkspaceError, WorkspaceResult};
use crate::lock::WorkspaceFileLock;
use crate::schema::{
    journal_rel_path_for_date, parse_canonical_journal_month, prices_rel_path_for_date,
    AccountsFile, JournalFile, LedgerData, PricesFile, ProjectsFile, RawWorkspaceData, TagsFile,
    WorkspaceConfig, CURRENT_SCHEMA_VERSION,
};
use crate::undo::{
    CatalogEdit, MetaUndo, MetaUndoKind, NewTransactionCatalog, TxRecords, TxUndo, UndoEntry,
    UndoOp, UndoStack,
};
use crate::watcher::{WatcherReloadOutcome, WorkspaceEvent, WorkspaceWatcher};
use crate::writer::{JournalPatch, WritePlan, WriteReceipt};

/// Options controlling how `WorkspaceManager::open_with_options` opens a workspace.
#[derive(Debug, Clone)]
pub struct OpenOptions {
    /// Whether to acquire the exclusive multi-instance `.ledger-state/app.lock`.
    /// Default: `true`. Set to `false` ONLY for strictly read-only CLI inspection
    /// (read-only mode rejects all mutations with `ReadOnlyMode`).
    pub acquire_lock: bool,
    /// Maximum depth of the in-memory Undo/Redo stack.
    pub max_undo_depth: usize,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            acquire_lock: true,
            max_undo_depth: 100,
        }
    }
}

/// Unified snapshot of workspace validity, diagnostics (errors + warnings), and sync-conflict state.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatus {
    pub is_valid: bool,
    pub using_lkg: bool,
    pub mutations_locked: bool,
    pub sync_conflict_files: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
}

impl WorkspaceStatus {
    pub fn warnings(&self) -> impl Iterator<Item = &Diagnostic> {
        self.diagnostics
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Warning)
    }

    pub fn errors(&self) -> impl Iterator<Item = &Diagnostic> {
        self.diagnostics
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Error)
    }
}

/// Live in-memory workspace state owned directly inside `WorkspaceManager`'s `RwLock`.
///
/// - When `status.is_valid == true`: `ledger` and `config` hold the active compiled workspace.
/// - When `status.is_valid == false`: mutations are locked, `status.diagnostics` includes parse /
///   validation errors from disk, and `ledger`/`config` retain the Last Known Good (LKG) state if
///   one was previously loaded (zero cloning or moving on reload failure).
#[derive(Debug)]
pub struct WorkspaceState {
    pub version: u64,
    pub ledger_generation: u64,
    pub status: WorkspaceStatus,
    pub ledger: Option<Ledger>,
    pub config: Option<WorkspaceConfig>,
    pub file_hashes: BTreeMap<String, String>,
}

impl WorkspaceState {
    fn refresh_ledger_diagnostics(&mut self) {
        self.status
            .diagnostics
            .retain(|d| d.severity == DiagnosticSeverity::Warning);
        if let Some(ledger) = &self.ledger {
            let mut next = ledger.diagnostics();
            next.append(&mut self.status.diagnostics);
            self.status.diagnostics = next;
        }
    }
}

/// Summary of a committed mutation or undo/redo operation.
#[derive(Debug, Clone)]
pub struct MutationOutcome {
    pub version: u64,
    pub tx_id: String,
    pub entity_id: Option<u64>,
}

/// Summary of a committed batch transaction mutation (with optional atomic source-tx update).
#[derive(Debug, Clone)]
pub struct BatchMutationOutcome {
    pub version: u64,
    pub tx_id: String,
    pub entity_ids: Vec<u64>,
    pub updated_source_id: Option<u64>,
}

impl BatchMutationOutcome {
    fn into_single(self, deleted_id: Option<u64>) -> MutationOutcome {
        MutationOutcome {
            version: self.version,
            tx_id: self.tx_id,
            entity_id: deleted_id
                .or(self.updated_source_id)
                .or_else(|| self.entity_ids.first().copied()),
        }
    }
}

type EventListener = Arc<dyn Fn(WorkspaceEvent) + Send + Sync>;

/// RAII subscription handle returned by `WorkspaceManager::subscribe`.
/// Holds only a `Weak` reference to the manager so it can never keep `.ledger-state/app.lock`
/// alive via a reference cycle, and automatically unsubscribes on `Drop`.
#[must_use = "dropping SubscriptionGuard unsubscribes the listener"]
pub struct SubscriptionGuard {
    inner: Weak<ManagerInner>,
    id: u64,
}

impl Drop for SubscriptionGuard {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            let mut listeners = inner.listeners.lock().expect("listeners poisoned");
            listeners.retain(|(id, _)| *id != self.id);
        }
    }
}

enum TransactionEdit {
    Update {
        tx: RawTransaction,
        allow_insert: bool,
    },
    Delete(EntityId),
}

// A single short-lived value. Keep the frequent incremental path on the stack.
#[allow(clippy::large_enum_variant)]
enum PreparedTransactionWrite {
    Incremental(PreparedChange),
    Rebuild(Box<Ledger>),
}

struct ManagerInner {
    root: PathBuf,
    read_only: bool,
    /// Serializes disk mutations and reloads through publication of the resulting state.
    io_lock: Mutex<()>,
    external_write_lock: RwLock<Option<String>>,
    state: RwLock<WorkspaceState>,
    undo_stack: Mutex<UndoStack>,
    id_gen: Mutex<IdGenerator>,
    last_emitted_status: Mutex<Option<WorkspaceStatus>>,
    next_listener_id: AtomicU64,
    listeners: Mutex<Vec<(u64, EventListener)>>,
    /// Kept alive for the lifetime of `WorkspaceManager` so OS lock stays held.
    _file_lock: Option<WorkspaceFileLock>,
}

/// High-level workspace controller coordinating:
/// - Exclusive multi-instance OS file lock (`.ledger-state/app.lock`)
/// - In-process mutex serializing mutations, Undo/Redo, and reloads
/// - Direct disk-first atomic file writes with SHA-256 precondition checks
/// - In-place append-only tombstone mutations (zero full-`Ledger` cloning!)
/// - Version-preconditioned O(1) tombstone Undo/Redo
/// - Quiescent `notify` Watcher with self-write filtering
#[derive(Clone)]
pub struct WorkspaceManager {
    inner: Arc<ManagerInner>,
}

impl WorkspaceManager {
    /// Initialize a brand-new empty canonical TOML workspace on disk.
    /// Creates `root` (syncing its parent directory), acquires `.ledger-state/app.lock` BEFORE
    /// writing any files, and keeps the lock held in the returned `WorkspaceManager`.
    pub fn init_empty(root: &Path, display_currency: &str) -> WorkspaceResult<Self> {
        Self::init_with_accounts_inner(root, display_currency, &[], false)
    }

    /// Open an existing workspace or initialize a new one with `seed_accounts`.
    pub fn open_or_init(
        root: &Path,
        display_currency: &str,
        seed_accounts: &[RawAccount],
    ) -> WorkspaceResult<Self> {
        Self::init_with_accounts_inner(root, display_currency, seed_accounts, true)
    }

    fn init_with_accounts_inner(
        root: &Path,
        display_currency: &str,
        seed_accounts: &[RawAccount],
        allow_existing: bool,
    ) -> WorkspaceResult<Self> {
        ensure_dir_synced(root)?;
        let file_lock = WorkspaceFileLock::acquire(root)?;

        let ws_path = crate::conflict::resolve_contained_path(root, WORKSPACE_TOML, None)?;
        let ws_exists = match std::fs::symlink_metadata(&ws_path) {
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(WorkspaceError::io(&ws_path, e)),
        };

        if ws_exists && allow_existing {
            return Self::finish_open_with_state(root, OpenOptions::default(), Some(file_lock));
        }

        let cfg = WorkspaceConfig::new(display_currency);
        let accounts = AccountsFile {
            schema_version: crate::schema::CURRENT_SCHEMA_VERSION,
            accounts: seed_accounts.to_vec(),
        };
        let projects = ProjectsFile::default();
        let tags = TagsFile::default();

        // Validate seed accounts against `ledger-core` BEFORE writing to disk!
        if !accounts.accounts.is_empty() {
            let ledger_data = LedgerData {
                accounts: accounts.accounts.clone(),
                ..Default::default()
            };
            Ledger::build(ledger_data)
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;
        }

        let plan = WritePlan::new()
            .write_file(
                WORKSPACE_TOML,
                format_workspace_config(&cfg).into_bytes(),
                Some(None),
            )
            .write_file(
                ACCOUNTS_TOML,
                format_accounts_file(&accounts).into_bytes(),
                Some(None),
            )
            .write_file(
                PROJECTS_TOML,
                format_projects_file(&projects).into_bytes(),
                Some(None),
            )
            .write_file(
                TAGS_TOML,
                format_tags_file(&tags).into_bytes(),
                Some(None),
            );

        plan.apply(root)?;
        Self::finish_open_with_state(root, OpenOptions::default(), Some(file_lock))
    }

    /// Open an existing workspace with default options (acquires `.ledger-state/app.lock`,
    /// scans sync conflicts, and loads/validates all managed files).
    pub fn open(root: &Path) -> WorkspaceResult<Self> {
        Self::open_with_options(root, OpenOptions::default())
    }

    /// Open an existing workspace with custom `OpenOptions`.
    pub fn open_with_options(root: &Path, options: OpenOptions) -> WorkspaceResult<Self> {
        let file_lock = if options.acquire_lock {
            Some(WorkspaceFileLock::acquire(root)?)
        } else {
            None
        };
        Self::finish_open_with_state(root, options, file_lock)
    }

    fn finish_open_with_state(
        root: &Path,
        options: OpenOptions,
        file_lock: Option<WorkspaceFileLock>,
    ) -> WorkspaceResult<Self> {
        let read_only = !options.acquire_lock;
        let initial_state = match load_workspace_from_disk(root, read_only) {
            DiskLoadResult::Valid {
                ledger,
                config,
                file_hashes,
                warnings,
            } => {
                let status = build_workspace_status(true, Some(&ledger), Vec::new(), &warnings);
                WorkspaceState {
                    version: 1,
                    ledger_generation: 1,
                    status,
                    ledger: Some(*ledger),
                    config: Some(config),
                    file_hashes,
                }
            }
            DiskLoadResult::Invalid {
                diagnostics,
                file_hashes,
                warnings,
            } => {
                let status = build_workspace_status(false, None, diagnostics, &warnings);
                WorkspaceState {
                    version: 1,
                    ledger_generation: 0,
                    status,
                    ledger: None,
                    config: None,
                    file_hashes,
                }
            }
        };

        let initial_status = initial_state.status.clone();
        let last_emitted_status = if initial_status.is_valid
            && initial_status.diagnostics.is_empty()
            && initial_status.sync_conflict_files.is_empty()
        {
            Some(initial_status)
        } else {
            None
        };

        Ok(Self {
            inner: Arc::new(ManagerInner {
                root: root.to_path_buf(),
                read_only,
                io_lock: Mutex::new(()),
                external_write_lock: RwLock::new(None),
                state: RwLock::new(initial_state),
                undo_stack: Mutex::new(UndoStack::new(options.max_undo_depth)),
                id_gen: Mutex::new(IdGenerator::new()),
                last_emitted_status: Mutex::new(last_emitted_status),
                next_listener_id: AtomicU64::new(1),
                listeners: Mutex::new(Vec::new()),
                _file_lock: file_lock,
            }),
        })
    }

    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    pub fn is_read_only(&self) -> bool {
        self.inner.read_only
    }

    /// Subscribe to `WorkspaceEvent` notifications (SnapshotPublished / ValidityChanged).
    pub fn subscribe<F>(&self, listener: F) -> SubscriptionGuard
    where
        F: Fn(WorkspaceEvent) + Send + Sync + 'static,
    {
        let id = self.inner.next_listener_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .listeners
            .lock()
            .expect("listeners poisoned")
            .push((id, Arc::new(listener)));
        SubscriptionGuard {
            inner: Arc::downgrade(&self.inner),
            id,
        }
    }

    /// Start a lock-coordinated quiescent filesystem watcher for this workspace.
    pub fn start_watcher(&self, quiescence: Duration) -> WorkspaceResult<WorkspaceWatcher> {
        let mgr = self.clone();
        WorkspaceWatcher::start(&self.inner.root, quiescence, move || {
            mgr.on_watcher_quiescent()
        })
    }

    /// Borrow the current `WorkspaceState` under a shared read lock without cloning `Ledger`.
    pub fn with_state<R>(&self, f: impl FnOnce(&WorkspaceState) -> R) -> R {
        let guard = self.inner.state.read().expect("state poisoned");
        f(&guard)
    }

    /// Borrow the active compiled `Ledger` (or LKG when invalid) under a shared read lock.
    pub fn with_ledger<R>(&self, f: impl FnOnce(&Ledger) -> R) -> Option<R> {
        let guard = self.inner.state.read().expect("state poisoned");
        guard.ledger.as_ref().map(f)
    }

    /// Return the current unified `WorkspaceStatus` (without cloning `Ledger`).
    pub fn status(&self) -> WorkspaceStatus {
        self.inner
            .state
            .read()
            .expect("state poisoned")
            .status
            .clone()
    }

    pub fn is_valid(&self) -> bool {
        self.inner
            .state
            .read()
            .expect("state poisoned")
            .status
            .is_valid
    }

    pub fn version(&self) -> u64 {
        self.inner.state.read().expect("state poisoned").version
    }

    pub fn can_undo(&self) -> bool {
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .can_redo()
    }

    pub fn undo_label(&self) -> Option<String> {
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .peek_undo()
            .map(|e| e.description.clone())
    }

    pub fn redo_label(&self) -> Option<String> {
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .peek_redo()
            .map(|e| e.description.clone())
    }

    /// Set or clear an external mutation lock (e.g. while Git Backup & Sync is paused on divergence).
    /// Serialized with `io_lock` so lock activation/release cannot race with in-flight disk mutations.
    pub fn set_external_write_lock(&self, reason: Option<String>) {
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        *self
            .inner
            .external_write_lock
            .write()
            .expect("external_write_lock poisoned") = reason;
    }

    /// Return the active external mutation lock reason, if any.
    pub fn external_write_lock(&self) -> Option<String> {
        self.inner
            .external_write_lock
            .read()
            .expect("external_write_lock poisoned")
            .clone()
    }

    /// Reload workspace files while the caller already holds `self.inner.io_lock`.
    fn reload_from_disk_locked(&self) -> (u64, WorkspaceStatus, Vec<WorkspaceEvent>) {
        let effective_read_only = self.inner.read_only
            || self
                .inner
                .external_write_lock
                .read()
                .expect("external_write_lock poisoned")
                .is_some();
        let loaded = load_workspace_from_disk(&self.inner.root, effective_read_only);

        let mut guard = self.inner.state.write().expect("state poisoned");
        let (next_version, now_valid, _diag_count, _conflict_count) =
            install_disk_load_result(&mut guard, loaded);
        let status = guard.status.clone();
        let events =
            self.take_transition_events(&guard, now_valid.then_some(next_version));
        (next_version, status, events)
    }

    /// Force a full lock-coordinated reload from disk, updating state and emitting events.
    pub fn reload_from_disk(&self) -> WorkspaceStatus {
        let io = self.inner.io_lock.lock().expect("io_lock poisoned");
        let (_version, status, events) = self.reload_from_disk_locked();
        drop(io);

        self.emit_all(events);
        status
    }

    /// Execute `f` while holding the workspace's exclusive in-process `io_lock`.
    pub fn with_io_lock<T>(&self, f: impl FnOnce() -> T) -> T {
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        f()
    }

    /// Execute `f` while holding `io_lock`, ALWAYS reload the workspace from disk afterwards
    /// (including when `f` returns `Err`, so partial disk changes or rollbacks never leave
    /// in-memory state out of sync with disk), invoke `on_reloaded(version, &status)` while still
    /// holding `io_lock` (before events are emitted), and emit transition events after releasing `io_lock`.
    pub fn with_io_lock_and_reload_hook<T, E>(
        &self,
        f: impl FnOnce() -> Result<T, E>,
        on_reloaded: impl FnOnce(u64, &WorkspaceStatus),
    ) -> (Result<T, E>, WorkspaceStatus) {
        let io = self.inner.io_lock.lock().expect("io_lock poisoned");
        let out = f();
        let (version, status, events) = self.reload_from_disk_locked();
        on_reloaded(version, &status);
        drop(io);

        self.emit_all(events);
        (out, status)
    }

    /// Execute `f` while holding `io_lock`, ALWAYS reload the workspace from disk afterwards
    /// (even on `Err`), and emit any resulting transition events after releasing `io_lock`.
    pub fn with_io_lock_and_reload<T, E>(
        &self,
        f: impl FnOnce() -> Result<T, E>,
    ) -> Result<(T, WorkspaceStatus), E> {
        let (res, status) = self.with_io_lock_and_reload_hook(f, |_, _| {});
        res.map(|out| (out, status))
    }

    /// Entry point called by `WorkspaceWatcher` once filesystem events reach quiescence.
    pub fn on_watcher_quiescent(&self) -> WatcherReloadOutcome {
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");

        let disk_conflict_files: Vec<String> = scan_sync_conflicts(&self.inner.root)
            .unwrap_or_default()
            .into_iter()
            .map(|sc| sc.rel_path)
            .collect();
        if let Ok(disk_hashes) = compute_managed_file_hashes(&self.inner.root) {
            let st = self.inner.state.read().expect("state poisoned");
            if st.status.is_valid
                && disk_hashes == st.file_hashes
                && disk_conflict_files == st.status.sync_conflict_files
            {
                return WatcherReloadOutcome::IgnoredSelfWrite;
            }
        }

        let effective_read_only = self.inner.read_only
            || self
                .inner
                .external_write_lock
                .read()
                .expect("external_write_lock poisoned")
                .is_some();
        let loaded = load_workspace_from_disk(&self.inner.root, effective_read_only);

        let mut guard = self.inner.state.write().expect("state poisoned");

        let (next_version, now_valid, diag_count, conflict_count) =
            install_disk_load_result(&mut guard, loaded);
        let events =
            self.take_transition_events(&guard, now_valid.then_some(next_version));
        drop(guard);

        self.emit_all(events);

        if now_valid {
            WatcherReloadOutcome::ReloadedValid {
                version: next_version,
                conflict_count,
            }
        } else {
            WatcherReloadOutcome::ReloadedInvalid {
                version: next_version,
                diagnostic_count: diag_count,
                conflict_count,
            }
        }
    }

    // ========================================================================
    // Disk-First Atomic In-Place Mutations (Zero Full-Ledger Cloning)
    // ========================================================================

    /// Create a brand-new transaction atomically under the workspace write lock.
    pub fn create_transaction(&self, tx: RawTransaction) -> WorkspaceResult<MutationOutcome> {
        self.write_transactions(None, vec![tx], None)
            .map(|outcome| outcome.into_single(None))
    }

    /// Update an existing transaction atomically under the workspace write lock.
    pub fn update_transaction(&self, tx: RawTransaction) -> WorkspaceResult<MutationOutcome> {
        self.write_transactions(
            Some(TransactionEdit::Update {
                tx,
                allow_insert: false,
            }),
            Vec::new(),
            None,
        )
        .map(|outcome| outcome.into_single(None))
    }

    /// Insert or update a transaction, including cross-month moves and exchange trading legs.
    pub fn upsert_transaction(&self, tx: RawTransaction) -> WorkspaceResult<MutationOutcome> {
        self.write_transactions(
            Some(TransactionEdit::Update {
                tx,
                allow_insert: true,
            }),
            Vec::new(),
            None,
        )
        .map(|outcome| outcome.into_single(None))
    }

    /// Delete an existing transaction by its immutable `EntityId`.
    pub fn delete_transaction(&self, id: u64) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let entity_id =
            EntityId::new(id).map_err(|e| WorkspaceError::ValidationFailed(e.to_string()))?;
        self.write_transactions(Some(TransactionEdit::Delete(entity_id)), Vec::new(), None)
            .map(|outcome| outcome.into_single(Some(id)))
    }

    /// Create one or more transactions and optionally update their source in one write and undo entry.
    pub fn create_transactions_batch(
        &self,
        source_update: Option<RawTransaction>,
        new_transactions: Vec<RawTransaction>,
        description: Option<String>,
    ) -> WorkspaceResult<BatchMutationOutcome> {
        if new_transactions.is_empty() {
            let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
            self.require_writable()?;
            return Err(WorkspaceError::ValidationFailed(
                "batch must contain at least one new transaction".to_string(),
            ));
        }
        self.write_transactions(
            source_update.map(|tx| TransactionEdit::Update {
                tx,
                allow_insert: false,
            }),
            new_transactions,
            description,
        )
    }

    fn write_transactions(
        &self,
        edit: Option<TransactionEdit>,
        mut transactions: Vec<RawTransaction>,
        description: Option<String>,
    ) -> WorkspaceResult<BatchMutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        let (before, updated_id, created_count, catalog, generation, prepared, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;
            let (existing, replacement) = match edit {
                Some(TransactionEdit::Update { tx, allow_insert }) => {
                    if let Some(existing) = ledger.transaction_by_id(tx.id) {
                        (Some(existing), Some(tx))
                    } else if allow_insert {
                        transactions.push(tx);
                        (None, None)
                    } else if tx.id.is_unassigned() && !transactions.is_empty() {
                        return Err(WorkspaceError::ValidationFailed(
                            "source_tx_update must specify an existing transaction id".to_string(),
                        ));
                    } else {
                        return Err(WorkspaceError::NotFound(format!("transaction {}", tx.id)));
                    }
                }
                Some(TransactionEdit::Delete(id)) => {
                    let existing = ledger
                        .transaction_by_id(id)
                        .ok_or_else(|| WorkspaceError::NotFound(format!("transaction {id}")))?;
                    (Some(existing), None)
                }
                None => (None, None),
            };

            let mut used_ids = BTreeSet::new();
            for tx in transactions.iter().filter(|tx| !tx.id.is_unassigned()) {
                if ledger.contains_entity_id(tx.id) || !used_ids.insert(tx.id) {
                    return Err(WorkspaceError::ValidationFailed(format!(
                        "transaction {} already exists",
                        tx.id
                    )));
                }
            }

            let created_count = transactions.len();
            let updated_id = replacement.as_ref().map(|tx| tx.id);
            let removed_id = existing.map(|tx| tx.id);
            transactions.extend(replacement);

            let mut shards = BTreeMap::<YearMonth, (String, Vec<usize>)>::new();
            let journal =
                |month: YearMonth| (journal_rel_path_for_date(month.start_date()), Vec::new());
            if let Some(tx) = existing {
                let month = YearMonth::from_date(tx.date);
                shards.entry(month).or_insert_with(|| journal(month));
            }
            for (idx, tx) in transactions.iter_mut().enumerate() {
                if tx.id.is_unassigned() {
                    let mut gen = self.inner.id_gen.lock().expect("id_gen poisoned");
                    loop {
                        let id = gen.next_now();
                        if !ledger.contains_entity_id(id) && used_ids.insert(id) {
                            tx.id = id;
                            break;
                        }
                    }
                }
                let month = YearMonth::from_date(tx.date);
                let (path, additions) = shards.entry(month).or_insert_with(|| journal(month));
                prepare_journal_transaction(tx, path)?;
                additions.push(idx);
            }
            let catalog = missing_transaction_catalog(ledger, &transactions)?;
            let prepared = if !catalog.requires_rebuild() {
                let change = ledger
                    .prepare_transaction_batch(removed_id.as_slice(), &transactions)
                    .map_err(|diags| {
                        WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                    })?;
                PreparedTransactionWrite::Incremental(change)
            } else {
                prepare_transaction_catalog_write(
                    ledger,
                    removed_id.as_slice(),
                    &transactions,
                    &catalog,
                    false,
                )?
            };

            let mut plan = write_new_transaction_catalog(&st.file_hashes, ledger, &catalog);
            for (month, (path, additions)) in shards {
                let (from, to) = (month.start_date(), month.end_date());
                let existing: Vec<_> = ledger
                    .live_transactions_in_date_range(from, to)
                    .filter(|tx| Some(tx.id) != removed_id)
                    .map(|tx| ledger.transaction_to_raw(tx))
                    .collect();
                let rows = existing
                    .iter()
                    .chain(additions.into_iter().map(|idx| &transactions[idx]));
                let balances = journal_balances(ledger, from, to);
                let bytes = format_journal_records(CURRENT_SCHEMA_VERSION, rows, &balances);
                let before_hash = st.file_hashes.get(&path).cloned();
                plan = plan.write_file(path, bytes.into_bytes(), Some(before_hash));
            }
            let before = existing.map(|tx| ledger.transaction_to_raw(tx));
            (
                before,
                updated_id,
                created_count,
                catalog,
                st.ledger_generation,
                prepared,
                plan,
            )
        };

        let slots = match &prepared {
            PreparedTransactionWrite::Incremental(change) => {
                change.transaction_batch_slots().map(Arc::new)
            }
            PreparedTransactionWrite::Rebuild(_) => None,
        };
        let receipt = plan.apply(&self.inner.root)?;
        let (version, events) = self.publish_transactions(prepared, &receipt, &catalog, false);

        let entity_ids: Vec<_> = transactions[..created_count]
            .iter()
            .map(|tx| tx.id.raw())
            .collect();
        let description = description.unwrap_or_else(|| match entity_ids.as_slice() {
            [id] => format!("Create transaction {id}"),
            [] => match updated_id {
                Some(id) => format!("Update transaction {id}"),
                None => format!(
                    "Delete transaction {}",
                    before.as_ref().expect("deleted transaction").id
                ),
            },
            ids => format!("Create {} transactions", ids.len()),
        });
        let tx_id = receipt.tx_id;
        let journals = receipt
            .files
            .into_iter()
            .map(|file| Arc::new(JournalPatch::from_change(file)))
            .collect();
        let history = TxUndo {
            ledger_generation: generation,
            slots,
            records: Arc::new(TxRecords {
                before,
                after: transactions,
                catalog,
                journals,
            }),
        };
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .push_committed(UndoEntry::tx_change(tx_id.clone(), description, history));

        self.emit_all(events);
        Ok(BatchMutationOutcome {
            version,
            tx_id,
            entity_ids,
            updated_source_id: updated_id.map(EntityId::raw),
        })
    }

    /// Insert or update an End-of-Day `BalanceAssertion`.
    pub fn upsert_balance_assertion(
        &self,
        mut bal: RawBalanceAssertion,
    ) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        let (is_update, before_bal, prepared, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let existing_ba = if bal.id.is_unassigned() {
                None
            } else {
                ledger.balance_assertions().iter().find(|b| b.id == bal.id)
            };
            let is_update = existing_ba.is_some();
            if bal.id.is_unassigned() {
                let mut gen = self.inner.id_gen.lock().expect("id_gen poisoned");
                loop {
                    let eid = gen.next_now();
                    let collides = ledger.transaction_by_id(eid).is_some()
                        || ledger.balance_assertions().iter().any(|b| b.id == eid);
                    if !collides {
                        bal.id = eid;
                        break;
                    }
                }
            }

            let target_rel = journal_rel_path_for_date(bal.date);
            validate_balance_record_for_codec(&bal, &target_rel)?;

            let delta = if is_update {
                LedgerDelta::UpdateBalanceAssertion(bal.clone())
            } else {
                LedgerDelta::InsertBalanceAssertion(bal.clone())
            };
            let prepared = ledger
                .prepare_delta(&delta)
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;

            let before_bal = existing_ba.map(|prev| ledger.balance_assertion_to_raw(prev));

            let mut plan = WritePlan::new();
            if let Some(ref prev) = before_bal {
                let old_rel = journal_rel_path_for_date(prev.date);
                if old_rel != target_rel {
                    let mut old_jf = build_journal_file_for_path(ledger, &old_rel);
                    old_jf.balances.retain(|b| b.id != bal.id);
                    plan = plan.write_file(
                        old_rel.clone(),
                        format_journal_file(&old_jf).into_bytes(),
                        Some(st.file_hashes.get(&old_rel).cloned()),
                    );
                }
            }

            let mut target_jf = build_journal_file_for_path(ledger, &target_rel);
            target_jf.balances.retain(|b| b.id != bal.id);
            target_jf.balances.push(bal.clone());
            plan = plan.write_file(
                target_rel.clone(),
                format_journal_file(&target_jf).into_bytes(),
                Some(st.file_hashes.get(&target_rel).cloned()),
            );

            (is_update, before_bal, prepared, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;

        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            st.ledger
                .as_mut()
                .expect("valid state has ledger")
                .commit_prepared(prepared)
                .expect("pre-validated balance assertion delta must commit cleanly");

            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let desc = if is_update {
            format!("Update balance assertion {}", bal.id)
        } else {
            format!("Create balance assertion {}", bal.id)
        };
        let kind = MetaUndoKind::BalanceAssertion {
            before: before_bal,
            after: Some(bal.clone()),
        };
        let tx_id = self.record_meta_change(desc, kind, receipt);

        self.emit_all(events);

        Ok(MutationOutcome {
            version: next_version,
            tx_id,
            entity_id: Some(bal.id.raw()),
        })
    }

    /// Delete an existing End-of-Day `BalanceAssertion` by ID.
    pub fn delete_balance_assertion(&self, id: u64) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        let eid = EntityId::new(id)
            .map_err(|e| WorkspaceError::ValidationFailed(e.to_string()))?;

        let (before_bal, prepared, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let existing = ledger
                .balance_assertions()
                .iter()
                .find(|b| b.id == eid)
                .ok_or_else(|| WorkspaceError::NotFound(format!("balance assertion {id}")))?;
            let rel_path = journal_rel_path_for_date(existing.date);
            let before_bal = ledger.balance_assertion_to_raw(existing);

            let prepared = ledger
                .prepare_delta(&LedgerDelta::DeleteBalanceAssertion(eid))
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;

            let mut jf = build_journal_file_for_path(ledger, &rel_path);
            jf.balances.retain(|b| b.id != eid);
            let plan = WritePlan::new().write_file(
                rel_path.clone(),
                format_journal_file(&jf).into_bytes(),
                Some(st.file_hashes.get(&rel_path).cloned()),
            );

            (before_bal, prepared, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;

        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            st.ledger
                .as_mut()
                .expect("valid state has ledger")
                .commit_prepared(prepared)
                .expect("pre-validated delete balance assertion must commit cleanly");
            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let kind = MetaUndoKind::BalanceAssertion {
            before: Some(before_bal),
            after: None,
        };
        let tx_id =
            self.record_meta_change(format!("Delete balance assertion {id}"), kind, receipt);

        self.emit_all(events);

        Ok(MutationOutcome {
            version: next_version,
            tx_id,
            entity_id: Some(id),
        })
    }

    /// Insert or update an account in `accounts.toml` (triggers full ledger validation & recompute).
    pub fn upsert_account(&self, account: RawAccount) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        if account.name.trim().is_empty() {
            return Err(WorkspaceError::SchemaValidation {
                file: ACCOUNTS_TOML.to_string(),
                message: "account name must not be empty".to_string(),
            });
        }
        if let Some(close) = account.close_date {
            if close < account.open_date {
                return Err(WorkspaceError::SchemaValidation {
                    file: ACCOUNTS_TOML.to_string(),
                    message: format!(
                        "account `{}` close date ({close}) is before open date ({})",
                        account.name, account.open_date
                    ),
                });
            }
        }
        if let Some(ref ccys) = account.allowed_currencies {
            for c in ccys {
                if !is_valid_currency_code(c) {
                    return Err(WorkspaceError::SchemaValidation {
                        file: ACCOUNTS_TOML.to_string(),
                        message: format!(
                            "account `{}` currency `{c}` must contain only uppercase ASCII letters [A-Z]",
                            account.name
                        ),
                    });
                }
            }
        }

        let (next_ledger, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let mut ledger_data = ledger.to_raw_data();
            ledger_data.accounts.retain(|a| a.name != account.name);
            ledger_data.accounts.push(account.clone());

            let accounts_file = AccountsFile {
                schema_version: CURRENT_SCHEMA_VERSION,
                accounts: ledger_data.accounts.clone(),
            };
            let next_ledger = Ledger::build(ledger_data)
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;

            let acc_bytes = format_accounts_file(&accounts_file).into_bytes();
            let plan = WritePlan::new().write_file(
                ACCOUNTS_TOML,
                acc_bytes,
                Some(st.file_hashes.get(ACCOUNTS_TOML).cloned()),
            );
            (next_ledger, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;
        let outcome = self.publish_rebuilt_meta_mutation(
            next_ledger,
            receipt,
            format!("Upsert account {}", account.name),
            None,
        );
        Ok(outcome)
    }

    /// Insert or update a project in `metadata/projects.toml`.
    pub fn upsert_project(&self, project: RawProject) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        if project.name.trim().is_empty() || project.name.trim() != project.name {
            return Err(WorkspaceError::SchemaValidation {
                file: PROJECTS_TOML.to_string(),
                message: format!("invalid project name `{}`", project.name),
            });
        }

        let description = format!("Upsert project {}", project.name);
        self.commit_catalog_edit(PROJECTS_TOML, description, |ledger| {
            let mut file = ProjectsFile {
                projects: ledger.raw_projects(),
                ..Default::default()
            };
            let before = file
                .projects
                .iter()
                .position(|r| r.name == project.name)
                .map(|index| file.projects.swap_remove(index));
            file.projects.push(project.clone());
            (
                format_projects_file(&file),
                CatalogEdit::Project {
                    before,
                    after: project,
                },
            )
        })
    }

    /// Insert or update a tag metadata record in `metadata/tags.toml`.
    pub fn upsert_tag(&self, tag: RawTagMeta) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        validate_tag_name(&tag.name, TAGS_TOML, "tag.name")?;

        let description = format!("Upsert tag {}", tag.name);
        self.commit_catalog_edit(TAGS_TOML, description, |ledger| {
            let mut file = TagsFile {
                tags: ledger.raw_tags(),
                ..Default::default()
            };
            let before = file
                .tags
                .iter()
                .position(|r| r.name == tag.name)
                .map(|index| file.tags.swap_remove(index));
            file.tags.push(tag.clone());
            (
                format_tags_file(&file),
                CatalogEdit::Tag { before, after: tag },
            )
        })
    }

    /// Insert or update a display-only FX price quote in `prices/YYYY.toml` without recomputing accounting balances.
    pub fn upsert_price(&self, price: RawFxRate) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        let rel_path = prices_rel_path_for_date(price.date);
        validate_price_record_for_codec(&price, &rel_path)?;

        let (before_rate, all_fx_raw, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let mut all_fx_raw = ledger.raw_fx_rates();
            let before_rate = all_fx_raw
                .iter()
                .find(|p| p.date == price.date && p.base == price.base && p.quote == price.quote)
                .cloned();
            all_fx_raw
                .retain(|p| !(p.date == price.date && p.base == price.base && p.quote == price.quote));
            all_fx_raw.push(price.clone());

            ledger
                .validate_fx_rates(&all_fx_raw)
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;

            let after_file = build_prices_file_for_path(&all_fx_raw, &rel_path);
            let prices_bytes = format_prices_file(&after_file).into_bytes();

            let plan = WritePlan::new().write_file(
                rel_path.clone(),
                prices_bytes,
                Some(st.file_hashes.get(&rel_path).cloned()),
            );

            (before_rate, all_fx_raw, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;

        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            st.ledger
                .as_mut()
                .expect("valid state has ledger")
                .update_fx_rates(&all_fx_raw)
                .expect("pre-validated FX rates must commit cleanly");
            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let kind = MetaUndoKind::Price {
            before: before_rate,
            after: Some(price.clone()),
        };
        let tx_id = self.record_meta_change(
            format!(
                "Upsert price {}/{} on {}",
                price.base, price.quote, price.date
            ),
            kind,
            receipt,
        );

        self.emit_all(events);

        Ok(MutationOutcome {
            version: next_version,
            tx_id,
            entity_id: None,
        })
    }

    /// Insert or update a batch of display-only FX price quotes in `prices/YYYY.toml` atomically
    /// as a single workspace mutation and Undo/Redo step.
    pub fn upsert_prices(
        &self,
        prices: Vec<RawFxRate>,
        description: Option<String>,
    ) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        if prices.is_empty() {
            return Err(WorkspaceError::ValidationFailed(
                "at least one FX price quote is required".to_string(),
            ));
        }

        // Deduplicate by (date, base, quote) with last-write-wins semantics and validate upfront.
        let mut deduped_map: BTreeMap<(NaiveDate, String, String), RawFxRate> = BTreeMap::new();
        for price in prices {
            let rel_path = prices_rel_path_for_date(price.date);
            validate_price_record_for_codec(&price, &rel_path)?;
            let key = (price.date, price.base.clone(), price.quote.clone());
            deduped_map.insert(key, price);
        }
        let deduped_prices: Vec<RawFxRate> = deduped_map.into_values().collect();

        let (before_rates, all_fx_raw, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let mut all_fx_raw = ledger.raw_fx_rates();
            let mut before_rates = Vec::new();
            let mut touched_paths = BTreeSet::new();

            for price in &deduped_prices {
                touched_paths.insert(prices_rel_path_for_date(price.date));
                if let Some(existing) = all_fx_raw
                    .iter()
                    .find(|p| p.date == price.date && p.base == price.base && p.quote == price.quote)
                {
                    before_rates.push(existing.clone());
                }
                all_fx_raw.retain(|p| {
                    !(p.date == price.date && p.base == price.base && p.quote == price.quote)
                });
                all_fx_raw.push(price.clone());
            }

            ledger
                .validate_fx_rates(&all_fx_raw)
                .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))?;

            let mut plan = WritePlan::new();
            for rel_path in touched_paths {
                let after_file =
                    build_prices_file_preserving_sources(&self.inner.root, &all_fx_raw, &rel_path);
                let prices_bytes = format_prices_file(&after_file).into_bytes();
                plan = plan.write_file(
                    rel_path.clone(),
                    prices_bytes,
                    Some(st.file_hashes.get(&rel_path).cloned()),
                );
            }

            (before_rates, all_fx_raw, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;

        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            st.ledger
                .as_mut()
                .expect("valid state has ledger")
                .update_fx_rates(&all_fx_raw)
                .expect("pre-validated FX rates must commit cleanly");
            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let label = description.unwrap_or_else(|| {
            if deduped_prices.len() == 1 {
                let p = &deduped_prices[0];
                format!("Upsert price {}/{} on {}", p.base, p.quote, p.date)
            } else {
                format!("Sync {} FX rates", deduped_prices.len())
            }
        });
        let kind = MetaUndoKind::PricesBatch {
            before: before_rates,
            after: deduped_prices,
        };
        let tx_id = self.record_meta_change(label, kind, receipt);

        self.emit_all(events);

        Ok(MutationOutcome {
            version: next_version,
            tx_id,
            entity_id: None,
        })
    }

    /// Delete an existing display-only FX price quote from `prices/YYYY.toml`.
    pub fn delete_price(
        &self,
        date: NaiveDate,
        base: &str,
        quote: &str,
    ) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        let rel_path = prices_rel_path_for_date(date);
        let (before_rate, all_fx_raw, plan) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;

            let mut all_fx_raw = ledger.raw_fx_rates();
            let before_rate = all_fx_raw
                .iter()
                .find(|p| p.date == date && p.base == base && p.quote == quote)
                .cloned()
                .ok_or_else(|| {
                    WorkspaceError::NotFound(format!("price {base}/{quote} on {date}"))
                })?;
            all_fx_raw.retain(|p| !(p.date == date && p.base == base && p.quote == quote));

            let after_file = build_prices_file_for_path(&all_fx_raw, &rel_path);
            let plan = WritePlan::new().write_file(
                rel_path.clone(),
                format_prices_file(&after_file).into_bytes(),
                Some(st.file_hashes.get(&rel_path).cloned()),
            );

            (before_rate, all_fx_raw, plan)
        };

        let receipt = plan.apply(&self.inner.root)?;

        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            st.ledger
                .as_mut()
                .expect("valid state has ledger")
                .update_fx_rates(&all_fx_raw)
                .expect("removing an FX rate must commit cleanly");
            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let kind = MetaUndoKind::Price {
            before: Some(before_rate),
            after: None,
        };
        let tx_id = self.record_meta_change(
            format!("Delete price {base}/{quote} on {date}"),
            kind,
            receipt,
        );

        self.emit_all(events);

        Ok(MutationOutcome {
            version: next_version,
            tx_id,
            entity_id: None,
        })
    }

    // ========================================================================
    // Version-Preconditioned O(1) Tombstone Undo / Redo
    // ========================================================================

    /// Execute version-preconditioned Undo through direct atomic writes.
    /// Refuses blind overwrite if any affected file was modified externally!
    pub fn undo(&self) -> WorkspaceResult<MutationOutcome> {
        self.apply_undo_or_redo(true)
    }

    /// Execute version-preconditioned Redo through direct atomic writes.
    /// Refuses blind overwrite if any affected file was modified externally!
    pub fn redo(&self) -> WorkspaceResult<MutationOutcome> {
        self.apply_undo_or_redo(false)
    }

    fn apply_undo_or_redo(&self, is_undo: bool) -> WorkspaceResult<MutationOutcome> {
        self.require_writable()?;
        let _io = self.inner.io_lock.lock().expect("io_lock poisoned");
        self.require_writable()?;

        {
            let st = self.inner.state.read().expect("state poisoned");
            let _ = require_valid_ref(&st)?;
        }

        let mut op = {
            let stack = self.inner.undo_stack.lock().expect("undo_stack poisoned");
            let entry = if is_undo {
                stack.peek_undo().ok_or(WorkspaceError::NothingToUndo)?
            } else {
                stack.peek_redo().ok_or(WorkspaceError::NothingToRedo)?
            };
            entry.op.clone()
        };

        let (outcome, events) = match &mut op {
            UndoOp::TxChange(tx) => self.apply_tx_undo_or_redo(tx, is_undo)?,
            UndoOp::MetaChange(meta) => self.apply_meta_undo_or_redo(meta, is_undo)?,
        };
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .finish_replay(is_undo, op)
            .expect("I/O mutex preserves the selected history entry");
        self.emit_all(events);
        Ok(outcome)
    }

    fn apply_tx_undo_or_redo(
        &self,
        history: &mut TxUndo,
        is_undo: bool,
    ) -> WorkspaceResult<(MutationOutcome, Vec<WorkspaceEvent>)> {
        let records = &history.records;
        let (prepared, rebind) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;
            let (prepared, rebind) = if let Some(slots) = history
                .slots
                .as_deref()
                .filter(|_| history.ledger_generation == st.ledger_generation)
            {
                let (remove, restore) = if is_undo {
                    (&slots.added, &slots.removed)
                } else {
                    (&slots.removed, &slots.added)
                };
                (
                    ledger
                        .prepare_toggle_transaction_batch(remove, restore)
                        .map(PreparedTransactionWrite::Incremental)
                        .map_err(|diags| {
                            WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                        })?,
                    None,
                )
            } else {
                let (remove, restore) = if is_undo {
                    (records.after.as_slice(), records.before.as_slice())
                } else {
                    (records.before.as_slice(), records.after.as_slice())
                };
                let removed_ids: Vec<_> = remove.iter().map(|tx| tx.id).collect();
                if !records.catalog.requires_rebuild() {
                    let change = ledger
                        .prepare_transaction_batch(&removed_ids, restore)
                        .map_err(|diags| {
                            WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                        })?;
                    (
                        PreparedTransactionWrite::Incremental(change),
                        Some(st.ledger_generation),
                    )
                } else {
                    (
                        prepare_transaction_catalog_write(
                            ledger,
                            &removed_ids,
                            restore,
                            &records.catalog,
                            is_undo,
                        )?,
                        None,
                    )
                }
            };
            (prepared, rebind)
        };

        let plan = records
            .journals
            .iter()
            .fold(WritePlan::new(), |plan, patch| {
                plan.patch_journal(patch, is_undo)
            });
        let receipt = apply_undo_write_plan(&self.inner.root, plan)?;
        if let (Some(generation), PreparedTransactionWrite::Incremental(change)) =
            (rebind, &prepared)
        {
            let mut slots = change.transaction_batch_slots().expect("nonempty replay");
            if is_undo {
                std::mem::swap(&mut slots.added, &mut slots.removed);
            }
            history.ledger_generation = generation;
            history.slots = Some(Arc::new(slots));
        }
        let (version, events) =
            self.publish_transactions(prepared, &receipt, &records.catalog, is_undo);
        Ok((
            MutationOutcome {
                version,
                tx_id: receipt.tx_id,
                entity_id: None,
            },
            events,
        ))
    }

    fn publish_transactions(
        &self,
        prepared: PreparedTransactionWrite,
        receipt: &WriteReceipt,
        catalog: &NewTransactionCatalog,
        is_undo: bool,
    ) -> (u64, Vec<WorkspaceEvent>) {
        let mut st = self.inner.state.write().expect("state poisoned");
        let old_ledger = match prepared {
            PreparedTransactionWrite::Incremental(change) => {
                let ledger = st.ledger.as_mut().expect("valid workspace has a ledger");
                ledger
                    .commit_prepared(change)
                    .expect("io_lock preserves the prepared batch snapshot");
                for tag in &catalog.tags {
                    if is_undo {
                        ledger.remove_tag_meta(&tag.name);
                    } else {
                        ledger.upsert_tag_meta(tag.clone());
                    }
                }
                None
            }
            PreparedTransactionWrite::Rebuild(next) => {
                st.ledger_generation += 1;
                st.ledger.replace(*next)
            }
        };
        apply_receipt_hashes(&mut st.file_hashes, receipt);
        st.version += 1;
        st.refresh_ledger_diagnostics();
        let result = (
            st.version,
            self.take_transition_events(&st, Some(st.version)),
        );
        drop(st);
        drop(old_ledger);
        result
    }

    fn apply_meta_undo_or_redo(
        &self,
        meta_undo: &MetaUndo,
        is_undo: bool,
    ) -> WorkspaceResult<(MutationOutcome, Vec<WorkspaceEvent>)> {
        // Pre-validate in-place metadata delta read-only BEFORE touching disk.
        let prepared_assertion =
            if let MetaUndoKind::BalanceAssertion { before, after } = &meta_undo.kind {
                let (remove_bal, restore_bal) = if is_undo {
                    (after.as_ref(), before.as_ref())
                } else {
                    (before.as_ref(), after.as_ref())
                };
                let delta = match (remove_bal, restore_bal) {
                    (Some(rem), None) => Some(LedgerDelta::DeleteBalanceAssertion(rem.id)),
                    (None, Some(add)) => Some(LedgerDelta::InsertBalanceAssertion(add.clone())),
                    (Some(_), Some(add)) => Some(LedgerDelta::UpdateBalanceAssertion(add.clone())),
                    (None, None) => None,
                };
                let st = self.inner.state.read().expect("state poisoned");
                let (ledger, _) = require_valid_ref(&st)?;
                delta
                    .as_ref()
                    .map(|d| ledger.prepare_delta(d))
                    .transpose()
                    .map_err(|diags| {
                        WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                    })?
            } else {
                None
            };

        if is_undo {
            if let MetaUndoKind::Catalog(CatalogEdit::Project {
                before: None,
                after,
            }) = &meta_undo.kind
            {
                let st = self.inner.state.read().expect("state poisoned");
                let (ledger, _) = require_valid_ref(&st)?;
                ledger
                    .validate_project_removal(&after.name)
                    .map_err(|d| WorkspaceError::ValidationFailed(d.message))?;
            }
        }

        let plan = if is_undo {
            meta_undo.to_undo_plan()
        } else {
            meta_undo.to_redo_plan()
        };

        let receipt = apply_undo_write_plan(&self.inner.root, plan)?;

        let (next_version, events) = match &meta_undo.kind {
            MetaUndoKind::Catalog(edit) => self.publish_catalog_edit(edit, is_undo, &receipt),
            MetaUndoKind::BalanceAssertion { .. } => {
                let mut st = self.inner.state.write().expect("state poisoned");
                assert!(
                    st.status.is_valid,
                    "io_lock guarantees workspace remained Valid"
                );

                if let Some(prepared) = prepared_assertion {
                    st.ledger
                        .as_mut()
                        .expect("valid state has ledger")
                        .commit_prepared(prepared)
                        .expect("io_lock preserves the prepared assertion snapshot");
                }

                apply_receipt_hashes(&mut st.file_hashes, &receipt);
                st.version += 1;
                st.refresh_ledger_diagnostics();
                let out_version = st.version;
                let events = self.take_transition_events(&st, Some(out_version));
                (out_version, events)
            }
            MetaUndoKind::Price { before, after } => {
                let mut st = self.inner.state.write().expect("state poisoned");
                assert!(
                    st.status.is_valid,
                    "io_lock guarantees workspace remained Valid"
                );

                let (remove_rate, restore_rate) = if is_undo {
                    (after.as_ref(), before.as_ref())
                } else {
                    (before.as_ref(), after.as_ref())
                };
                let mut all_fx_raw = st
                    .ledger
                    .as_ref()
                    .expect("valid state has ledger")
                    .raw_fx_rates();
                if let Some(rem) = remove_rate {
                    all_fx_raw.retain(|p| {
                        !(p.date == rem.date && p.base == rem.base && p.quote == rem.quote)
                    });
                }
                if let Some(add) = restore_rate {
                    all_fx_raw.retain(|p| {
                        !(p.date == add.date && p.base == add.base && p.quote == add.quote)
                    });
                    all_fx_raw.push(add.clone());
                }
                st.ledger
                    .as_mut()
                    .expect("valid state has ledger")
                    .update_fx_rates(&all_fx_raw)
                    .map_err(|diags| {
                        WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                    })?;

                apply_receipt_hashes(&mut st.file_hashes, &receipt);
                st.version += 1;
                st.refresh_ledger_diagnostics();
                let out_version = st.version;
                let events = self.take_transition_events(&st, Some(out_version));
                (out_version, events)
            }
            MetaUndoKind::PricesBatch { before, after } => {
                let mut st = self.inner.state.write().expect("state poisoned");
                assert!(
                    st.status.is_valid,
                    "io_lock guarantees workspace remained Valid"
                );

                let (remove_rates, restore_rates) = if is_undo {
                    (after.as_slice(), before.as_slice())
                } else {
                    (before.as_slice(), after.as_slice())
                };
                let mut all_fx_raw = st
                    .ledger
                    .as_ref()
                    .expect("valid state has ledger")
                    .raw_fx_rates();
                for rem in remove_rates {
                    all_fx_raw.retain(|p| {
                        !(p.date == rem.date && p.base == rem.base && p.quote == rem.quote)
                    });
                }
                for add in restore_rates {
                    all_fx_raw.retain(|p| {
                        !(p.date == add.date && p.base == add.base && p.quote == add.quote)
                    });
                    all_fx_raw.push(add.clone());
                }
                st.ledger
                    .as_mut()
                    .expect("valid state has ledger")
                    .update_fx_rates(&all_fx_raw)
                    .map_err(|diags| {
                        WorkspaceError::ValidationFailed(format_core_diagnostics(&diags))
                    })?;

                apply_receipt_hashes(&mut st.file_hashes, &receipt);
                st.version += 1;
                st.refresh_ledger_diagnostics();
                let out_version = st.version;
                let events = self.take_transition_events(&st, Some(out_version));
                (out_version, events)
            }
            MetaUndoKind::FullReload => {
                let loaded = load_workspace_from_disk(&self.inner.root, false);
                let mut guard = self.inner.state.write().expect("state poisoned");
                let (next_version, now_valid, _diag_count, _conflict_count) =
                    install_disk_load_result(&mut guard, loaded);
                let events = self.take_transition_events(&guard, now_valid.then_some(next_version));
                (next_version, events)
            }
        };

        Ok((
            MutationOutcome {
                version: next_version,
                tx_id: receipt.tx_id,
                entity_id: None,
            },
            events,
        ))
    }

    // ========================================================================
    // Internal Helpers
    // ========================================================================

    fn require_writable(&self) -> WorkspaceResult<()> {
        if self.inner.read_only {
            return Err(WorkspaceError::ReadOnlyMode);
        }
        if let Some(reason) = self
            .inner
            .external_write_lock
            .read()
            .expect("external_write_lock poisoned")
            .clone()
        {
            return Err(WorkspaceError::ExternalWriteLocked(reason));
        }
        Ok(())
    }

    // The caller holds io_lock throughout preparation, persistence and publication.
    fn commit_catalog_edit(
        &self,
        path: &str,
        description: String,
        prepare: impl FnOnce(&Ledger) -> (String, CatalogEdit),
    ) -> WorkspaceResult<MutationOutcome> {
        let (plan, edit) = {
            let st = self.inner.state.read().expect("state poisoned");
            let (ledger, _) = require_valid_ref(&st)?;
            let (contents, edit) = prepare(ledger);
            let plan = WritePlan::new().write_file(
                path,
                contents.into_bytes(),
                Some(st.file_hashes.get(path).cloned()),
            );
            (plan, edit)
        };
        let receipt = plan.apply(&self.inner.root)?;
        let (version, events) = self.publish_catalog_edit(&edit, false, &receipt);
        let tx_id = self.record_meta_change(description, MetaUndoKind::Catalog(edit), receipt);
        self.emit_all(events);
        Ok(MutationOutcome {
            version,
            tx_id,
            entity_id: None,
        })
    }

    fn publish_catalog_edit(
        &self,
        edit: &CatalogEdit,
        undo: bool,
        receipt: &WriteReceipt,
    ) -> (u64, Vec<WorkspaceEvent>) {
        let mut st = self.inner.state.write().expect("state poisoned");
        edit.apply(st.ledger.as_mut().expect("valid state has ledger"), undo)
            .expect("prevalidated catalog edit under exclusive io_lock");
        apply_receipt_hashes(&mut st.file_hashes, receipt);
        st.version += 1;
        (
            st.version,
            self.take_transition_events(&st, Some(st.version)),
        )
    }

    fn record_meta_change(
        &self,
        description: String,
        kind: MetaUndoKind,
        receipt: WriteReceipt,
    ) -> String {
        let tx_id = receipt.tx_id.clone();
        let entry = UndoEntry::meta_change(description, kind, receipt);
        self.inner
            .undo_stack
            .lock()
            .expect("undo_stack poisoned")
            .push_committed(entry);
        tx_id
    }

    fn publish_rebuilt_meta_mutation(
        &self,
        next_ledger: Ledger,
        receipt: WriteReceipt,
        undo_description: String,
        entity_id: Option<u64>,
    ) -> MutationOutcome {
        let (next_version, events) = {
            let mut st = self.inner.state.write().expect("state poisoned");
            assert!(
                st.status.is_valid,
                "io_lock guarantees workspace remained Valid"
            );

            apply_receipt_hashes(&mut st.file_hashes, &receipt);
            st.version += 1;
            st.ledger_generation += 1;
            st.ledger = Some(next_ledger);
            st.refresh_ledger_diagnostics();
            let out_version = st.version;
            let events = self.take_transition_events(&st, Some(out_version));
            (out_version, events)
        };

        let tx_id = self.record_meta_change(undo_description, MetaUndoKind::FullReload, receipt);

        self.emit_all(events);

        MutationOutcome {
            version: next_version,
            tx_id,
            entity_id,
        }
    }

    /// Compute the ordered `WorkspaceEvent`s for a state transition while still holding
    /// `self.inner.state.write()`, deduplicating `ValidityChanged` against the last emitted status.
    /// Call `emit_all` with the returned events AFTER dropping the state lock.
    fn take_transition_events(
        &self,
        state: &WorkspaceState,
        publish_snapshot_version: Option<u64>,
    ) -> Vec<WorkspaceEvent> {
        let mut events = Vec::with_capacity(2);
        if let Some(version) = publish_snapshot_version {
            events.push(WorkspaceEvent::SnapshotPublished { version });
        }
        let status = state.status.clone();
        let mut last = self
            .inner
            .last_emitted_status
            .lock()
            .expect("last_emitted_status poisoned");
        if last.as_ref() != Some(&status) {
            *last = Some(status.clone());
            events.push(WorkspaceEvent::ValidityChanged {
                version: state.version,
                status,
            });
        }
        events
    }

    fn emit_all(&self, events: Vec<WorkspaceEvent>) {
        if events.is_empty() {
            return;
        }
        let listeners: Vec<EventListener> = self
            .inner
            .listeners
            .lock()
            .expect("listeners poisoned")
            .iter()
            .map(|(_, cb)| Arc::clone(cb))
            .collect();
        for event in events {
            for l in &listeners {
                l(event.clone());
            }
        }
    }
}

fn build_workspace_status(
    is_valid: bool,
    ledger: Option<&Ledger>,
    mut load_diagnostics: Vec<Diagnostic>,
    warnings: &[Diagnostic],
) -> WorkspaceStatus {
    let using_lkg = !is_valid && ledger.is_some();
    if let Some(ledger) = ledger {
        load_diagnostics.extend(ledger.diagnostics());
    }
    load_diagnostics.extend(warnings.iter().cloned());
    let sync_conflict_files = warnings
        .iter()
        .filter(|d| d.code == DiagnosticCode::SyncConflict)
        .filter_map(|d| d.file.clone())
        .collect();
    WorkspaceStatus {
        is_valid,
        using_lkg,
        mutations_locked: !is_valid,
        sync_conflict_files,
        diagnostics: load_diagnostics,
    }
}

fn require_valid_ref(state: &WorkspaceState) -> WorkspaceResult<(&Ledger, &WorkspaceConfig)> {
    if !state.status.is_valid {
        return Err(WorkspaceError::WorkspaceInvalid {
            diagnostic_count: state.status.errors().count(),
        });
    }
    if state.version >= MAX_SAFE_JS_INT {
        return Err(WorkspaceError::SchemaValidation {
            file: WORKSPACE_TOML.to_string(),
            message: format!(
                "workspace snapshot version {} reached MAX_SAFE_JS_INT ({MAX_SAFE_JS_INT})",
                state.version
            ),
        });
    }
    let ledger = state
        .ledger
        .as_ref()
        .expect("valid WorkspaceState must have ledger");
    let config = state
        .config
        .as_ref()
        .expect("valid WorkspaceState must have config");
    Ok((ledger, config))
}

fn apply_receipt_hashes(state_hashes: &mut BTreeMap<String, String>, receipt: &WriteReceipt) {
    for file in &receipt.files {
        if let Some(h) = &file.after_hash {
            state_hashes.insert(file.rel_path.clone(), h.clone());
        } else {
            state_hashes.remove(&file.rel_path);
        }
    }
}

fn build_prices_file_for_path(all_fx_raw: &[RawFxRate], rel_path: &str) -> PricesFile {
    PricesFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        prices: all_fx_raw
            .iter()
            .filter(|p| prices_rel_path_for_date(p.date) == rel_path)
            .cloned()
            .collect(),
    }
}

fn build_prices_file_preserving_sources(
    root: &Path,
    all_fx_raw: &[RawFxRate],
    rel_path: &str,
) -> PricesFile {
    let mut existing_sources: BTreeMap<(NaiveDate, String, String), String> = BTreeMap::new();
    if let Ok(content) = std::fs::read_to_string(root.join(rel_path)) {
        if let Ok(existing) = parse_prices_file(&content, rel_path) {
            for pr in existing.prices {
                if let Some(src) = pr.source.filter(|s| !s.is_empty()) {
                    existing_sources.insert((pr.date, pr.base, pr.quote), src);
                }
            }
        }
    }

    let mut pf = build_prices_file_for_path(all_fx_raw, rel_path);
    for pr in &mut pf.prices {
        if pr.source.is_none() {
            if let Some(src) = existing_sources.get(&(pr.date, pr.base.clone(), pr.quote.clone())) {
                pr.source = Some(src.clone());
            }
        }
    }
    pf
}

fn missing_transaction_catalog(
    ledger: &Ledger,
    transactions: &[RawTransaction],
) -> WorkspaceResult<NewTransactionCatalog> {
    let mut accounts = BTreeMap::<&str, (AccountType, NaiveDate)>::new();
    let mut projects = BTreeSet::new();
    let mut tags = BTreeSet::new();
    for tx in transactions {
        if let Some(name) = tx.project.as_deref() {
            if ledger
                .symbols
                .get_project(name)
                .and_then(|id| ledger.project(id))
                .is_none()
            {
                if name.is_empty() || name.trim() != name {
                    return Err(WorkspaceError::SchemaValidation {
                        file: PROJECTS_TOML.to_string(),
                        message: format!("invalid project name `{name}`"),
                    });
                }
                projects.insert(name);
            }
        }
        for tag in tx
            .tags
            .iter()
            .chain(tx.postings.iter().flat_map(|p| &p.tags))
        {
            if !ledger.tag_metas().iter().any(|meta| meta.name == *tag) {
                tags.insert(tag);
            }
        }
        for p in &tx.postings {
            if p.auto_trading
                || is_reserved_trading_account_name(&p.account)
                || ledger.account_by_name(&p.account).is_some()
            {
                continue;
            }
            let root_type = AccountType::from_account_name(&p.account).ok_or_else(|| {
                WorkspaceError::ValidationFailed(format!(
                    "account '{}' must start with Assets, Liabilities, Equity, Income, or Expenses",
                    p.account
                ))
            })?;
            let (_, open_date) = accounts.entry(&p.account).or_insert((root_type, tx.date));
            *open_date = (*open_date).min(tx.date);
        }
    }
    Ok(NewTransactionCatalog {
        accounts: accounts
            .into_iter()
            .map(|(name, (root_type, open_date))| RawAccount {
                name: name.to_owned(),
                root_type,
                open_date,
                close_date: None,
                allowed_currencies: None,
            })
            .collect(),
        projects: projects
            .into_iter()
            .map(|name| RawProject {
                name: name.to_owned(),
                status: ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            })
            .collect(),
        tags: tags
            .into_iter()
            .map(|name| RawTagMeta {
                name: name.to_owned(),
                color: None,
                group: None,
                description: None,
            })
            .collect(),
    })
}

// A catalog change shares the same disk plan as the journals. Validate the entire
// candidate first so undo cannot remove definitions used by an external edit.
fn prepare_transaction_catalog_write(
    ledger: &Ledger,
    remove: &[EntityId],
    add: &[RawTransaction],
    catalog: &NewTransactionCatalog,
    is_undo: bool,
) -> WorkspaceResult<PreparedTransactionWrite> {
    let remove: BTreeSet<_> = remove.iter().copied().collect();
    for id in &remove {
        if ledger.transaction_by_id(*id).is_none() {
            return Err(WorkspaceError::NotFound(format!("transaction {id}")));
        }
    }
    let mut data = LedgerData {
        accounts: ledger.raw_accounts(),
        projects: ledger.raw_projects(),
        tags: ledger.raw_tags(),
        transactions: ledger
            .live_transactions()
            .filter(|tx| !remove.contains(&tx.id))
            .map(|tx| ledger.transaction_to_raw(tx))
            .chain(add.iter().cloned())
            .collect(),
        balance_assertions: ledger
            .balance_assertions()
            .iter()
            .map(|ba| ledger.balance_assertion_to_raw(ba))
            .collect(),
        fx_rates: ledger.raw_fx_rates(),
    };
    if is_undo {
        data.accounts
            .retain(|a| !catalog.accounts.iter().any(|added| a.name == added.name));
        data.projects
            .retain(|p| !catalog.projects.iter().any(|added| p.name == added.name));
        data.tags
            .retain(|t| !catalog.tags.iter().any(|added| t.name == added.name));
    } else {
        data.accounts.extend(catalog.accounts.iter().cloned());
        data.projects.extend(catalog.projects.iter().cloned());
        data.tags.extend(catalog.tags.iter().cloned());
    }
    Ledger::build(data)
        .map(|next| PreparedTransactionWrite::Rebuild(Box::new(next)))
        .map_err(|diags| WorkspaceError::ValidationFailed(format_core_diagnostics(&diags)))
}

fn write_new_transaction_catalog(
    hashes: &BTreeMap<String, String>,
    ledger: &Ledger,
    catalog: &NewTransactionCatalog,
) -> WritePlan {
    let mut plan = WritePlan::new();
    if !catalog.accounts.is_empty() {
        let mut file = AccountsFile {
            accounts: ledger.raw_accounts(),
            ..Default::default()
        };
        file.accounts.extend(catalog.accounts.iter().cloned());
        plan = plan.write_file(
            ACCOUNTS_TOML,
            format_accounts_file(&file).into_bytes(),
            Some(hashes.get(ACCOUNTS_TOML).cloned()),
        );
    }
    if !catalog.projects.is_empty() {
        let mut file = ProjectsFile {
            projects: ledger.raw_projects(),
            ..Default::default()
        };
        file.projects.extend(catalog.projects.iter().cloned());
        plan = plan.write_file(
            PROJECTS_TOML,
            format_projects_file(&file).into_bytes(),
            Some(hashes.get(PROJECTS_TOML).cloned()),
        );
    }
    if !catalog.tags.is_empty() {
        let mut file = TagsFile {
            tags: ledger.raw_tags(),
            ..Default::default()
        };
        file.tags.extend(catalog.tags.iter().cloned());
        plan = plan.write_file(
            TAGS_TOML,
            format_tags_file(&file).into_bytes(),
            Some(hashes.get(TAGS_TOML).cloned()),
        );
    }
    plan
}

fn prepare_journal_transaction(tx: &mut RawTransaction, path: &str) -> WorkspaceResult<()> {
    validate_tx_record_for_codec(tx, path)?;
    if tx.kind == TransactionKind::Exchange && !tx.postings.iter().any(|p| p.auto_trading) {
        let auto = generate_exchange_trading_postings(&tx.postings)
            .map_err(|d| WorkspaceError::ValidationFailed(d.message))?;
        tx.postings.extend(auto);
    }
    Ok(())
}

fn build_journal_file_for_path(ledger: &Ledger, rel_path: &str) -> JournalFile {
    if let Some((from, to)) = parse_canonical_journal_month(rel_path) {
        JournalFile {
            schema_version: CURRENT_SCHEMA_VERSION,
            transactions: ledger
                .live_transactions_in_date_range(from, to)
                .map(|tx| ledger.transaction_to_raw(tx))
                .collect(),
            balances: journal_balances(ledger, from, to),
        }
    } else {
        JournalFile::default()
    }
}

fn journal_balances(ledger: &Ledger, from: NaiveDate, to: NaiveDate) -> Vec<RawBalanceAssertion> {
    let balances = ledger.balance_assertions();
    let first = balances.partition_point(|ba| ba.date < from);
    balances[first..]
        .iter()
        .take_while(|ba| ba.date <= to)
        .map(|ba| ledger.balance_assertion_to_raw(ba))
        .collect()
}

/// Write canonical shards for relocated entries and migrated project names.
fn normalize_workspace_files(
    root: &Path,
    ledger: &Ledger,
    dirty_journals: &BTreeSet<String>,
    dirty_prices: &BTreeSet<String>,
    rewrite_projects: bool,
    file_hashes: &mut BTreeMap<String, String>,
) -> WorkspaceResult<()> {
    if dirty_journals.is_empty() && dirty_prices.is_empty() && !rewrite_projects {
        return Ok(());
    }

    let mut plan = WritePlan::new();

    for rel in dirty_journals {
        let jf = build_journal_file_for_path(ledger, rel);
        let bytes = format_journal_file(&jf).into_bytes();
        plan = plan.write_file(rel.clone(), bytes, Some(file_hashes.get(rel).cloned()));
    }

    if rewrite_projects {
        let file = ProjectsFile {
            projects: ledger.raw_projects(),
            ..Default::default()
        };
        plan = plan.write_file(
            PROJECTS_TOML,
            format_projects_file(&file).into_bytes(),
            Some(file_hashes.get(PROJECTS_TOML).cloned()),
        );
    }

    if !dirty_prices.is_empty() {
        let all_fx_raw = ledger.raw_fx_rates();
        for rel in dirty_prices {
            let pf = build_prices_file_for_path(&all_fx_raw, rel);
            let bytes = format_prices_file(&pf).into_bytes();
            plan = plan.write_file(rel.clone(), bytes, Some(file_hashes.get(rel).cloned()));
        }
    }

    let receipt = plan.apply(root)?;
    apply_receipt_hashes(file_hashes, &receipt);
    Ok(())
}

fn apply_undo_write_plan(root: &Path, plan: WritePlan) -> WorkspaceResult<WriteReceipt> {
    match plan.apply(root) {
        Ok(r) => Ok(r),
        Err(WorkspaceError::PreconditionMismatch {
            rel_path,
            expected,
            actual,
        })
        | Err(WorkspaceError::ExternalConflict {
            rel_path,
            expected,
            actual,
        }) => Err(WorkspaceError::UndoPreconditionFailed {
            rel_path,
            expected,
            actual,
        }),
        Err(e) => Err(e),
    }
}

fn install_disk_load_result(
    guard: &mut WorkspaceState,
    loaded: DiskLoadResult,
) -> (u64, bool, usize, usize) {
    let next_version = guard.version + 1;

    match loaded {
        DiskLoadResult::Valid {
            ledger,
            config,
            file_hashes,
            warnings,
        } => {
            guard.version = next_version;
            guard.ledger_generation += 1;
            guard.ledger = Some(*ledger);
            guard.config = Some(config);
            guard.file_hashes = file_hashes;
            guard.status = build_workspace_status(
                true,
                guard.ledger.as_ref(),
                Vec::new(),
                &warnings,
            );
            let conflict_count = guard.status.sync_conflict_files.len();
            (next_version, true, 0, conflict_count)
        }
        DiskLoadResult::Invalid {
            diagnostics,
            file_hashes,
            warnings,
        } => {
            let diag_count = diagnostics.len();
            // LKG `ledger` and `config` remain untouched in place!
            guard.version = next_version;
            guard.file_hashes = file_hashes;
            guard.status = build_workspace_status(
                false,
                guard.ledger.as_ref(),
                diagnostics,
                &warnings,
            );
            let conflict_count = guard.status.sync_conflict_files.len();
            (next_version, false, diag_count, conflict_count)
        }
    }
}

/// Resolve the real source TOML file path for a `ledger-core` validation `Diagnostic`.
fn resolve_diagnostic_source_file(
    file_hashes: &BTreeMap<String, String>,
    misplaced_entity_files: &BTreeMap<EntityId, String>,
    misplaced_price_files: &BTreeMap<NaiveDate, String>,
    d: &Diagnostic,
) -> Option<String> {
    if let Some(eid) = d.entity_id {
        if let Some(rel) = misplaced_entity_files.get(&eid) {
            return Some(rel.clone());
        }
    }

    match d.code {
        DiagnosticCode::InvalidAccountName
        | DiagnosticCode::AccountRootMismatch
        | DiagnosticCode::DuplicateAccount
        | DiagnosticCode::InvalidAccountDates
        | DiagnosticCode::ReservedTradingAccount => Some(ACCOUNTS_TOML.to_string()),
        DiagnosticCode::DuplicateProject => Some(PROJECTS_TOML.to_string()),
        DiagnosticCode::InvalidFxRate | DiagnosticCode::ConflictingFxRate => {
            find_price_diagnostic_file(file_hashes, misplaced_price_files, d)
        }
        DiagnosticCode::InvalidCurrencyCode | DiagnosticCode::EmptyCurrency
            if d.entity_id.is_none() && d.account.is_none() =>
        {
            find_price_diagnostic_file(file_hashes, misplaced_price_files, d)
        }
        _ => d
            .date
            .map(journal_rel_path_for_date)
            .filter(|rel| file_hashes.contains_key(rel)),
    }
}

fn find_price_diagnostic_file(
    file_hashes: &BTreeMap<String, String>,
    misplaced_price_files: &BTreeMap<NaiveDate, String>,
    d: &Diagnostic,
) -> Option<String> {
    if let Some(date) = d.date {
        if let Some(rel) = misplaced_price_files.get(&date) {
            return Some(rel.clone());
        }
        let candidate = prices_rel_path_for_date(date);
        if file_hashes.contains_key(&candidate) {
            return Some(candidate);
        }
    }
    file_hashes
        .keys()
        .find(|k| k.starts_with("prices/"))
        .cloned()
}

fn format_core_diagnostics(diags: &[Diagnostic]) -> String {
    diags
        .iter()
        .map(|d| d.message.as_str())
        .collect::<Vec<_>>()
        .join("; ")
}

enum DiskLoadResult {
    Valid {
        ledger: Box<Ledger>,
        config: WorkspaceConfig,
        file_hashes: BTreeMap<String, String>,
        warnings: Vec<Diagnostic>,
    },
    Invalid {
        diagnostics: Vec<Diagnostic>,
        file_hashes: BTreeMap<String, String>,
        warnings: Vec<Diagnostic>,
    },
}

fn load_workspace_from_disk(root: &Path, read_only: bool) -> DiskLoadResult {
    let warnings: Vec<Diagnostic> = scan_sync_conflicts(root)
        .unwrap_or_default()
        .into_iter()
        .map(|sc| Diagnostic::warning(DiagnosticCode::SyncConflict, sc.message).with_file(sc.rel_path))
        .collect();

    let max_attempts = if read_only { 5 } else { 1 };
    let mut raw_opt: Option<RawWorkspaceData> = None;

    for attempt in 0..max_attempts {
        let pre_hashes = if read_only {
            compute_managed_file_hashes(root).ok()
        } else {
            None
        };

        let raw = match load_raw_workspace(root) {
            Ok(r) => r,
            Err(err) => {
                if read_only && attempt + 1 < max_attempts {
                    let post_changed = match (&pre_hashes, compute_managed_file_hashes(root).ok()) {
                        (Some(a), Some(b)) => a != &b,
                        _ => true,
                    };
                    if post_changed {
                        std::thread::sleep(Duration::from_millis(15));
                        continue;
                    }
                }
                let file = match &err {
                    WorkspaceError::TomlParse { file, .. }
                    | WorkspaceError::SchemaValidation { file, .. } => Some(file.clone()),
                    WorkspaceError::UnsafePath { path, .. } => Some(path.clone()),
                    WorkspaceError::Io { path, .. } => path
                        .as_ref()
                        .and_then(|p| p.strip_prefix(root).ok())
                        .map(|p| p.to_string_lossy().replace('\\', "/")),
                    _ => None,
                };
                return DiskLoadResult::Invalid {
                    diagnostics: vec![
                        Diagnostic::error(DiagnosticCode::LoadError, err.to_string())
                            .with_file_opt(file),
                    ],
                    file_hashes: compute_managed_file_hashes(root).unwrap_or_default(),
                    warnings,
                };
            }
        };

        if read_only {
            let post_hashes = compute_managed_file_hashes(root).ok();
            let hashes_match = pre_hashes.as_ref() == Some(&raw.file_hashes)
                && post_hashes.as_ref() == Some(&raw.file_hashes);
            if !hashes_match {
                if attempt + 1 < max_attempts {
                    std::thread::sleep(Duration::from_millis(15));
                    continue;
                }
                return DiskLoadResult::Invalid {
                    diagnostics: vec![Diagnostic::error(
                        DiagnosticCode::WorkspaceInFlux,
                        "Workspace files changed concurrently during read-only load; refusing to publish a potentially torn snapshot.",
                    )],
                    file_hashes: post_hashes.unwrap_or_default(),
                    warnings,
                };
            }
        }

        raw_opt = Some(raw);
        break;
    }

    let raw = match raw_opt {
        Some(r) => r,
        None => {
            return DiskLoadResult::Invalid {
                diagnostics: vec![Diagnostic::error(
                    DiagnosticCode::WorkspaceInFlux,
                    "Workspace files changed concurrently during read-only load.",
                )],
                file_hashes: compute_managed_file_hashes(root).unwrap_or_default(),
                warnings,
            };
        }
    };

    let RawWorkspaceData {
        config,
        data,
        mut file_hashes,
        dirty_journals,
        rewrite_projects,
        dirty_prices,
        misplaced_entity_files,
        misplaced_price_files,
    } = raw;

    match Ledger::build(data) {
        Ok(ledger) => {
            if !read_only {
                if let Err(err) = normalize_workspace_files(
                    root,
                    &ledger,
                    &dirty_journals,
                    &dirty_prices,
                    rewrite_projects,
                    &mut file_hashes,
                ) {
                    return DiskLoadResult::Invalid {
                        diagnostics: vec![Diagnostic::error(
                            DiagnosticCode::LoadError,
                            err.to_string(),
                        )],
                        file_hashes: compute_managed_file_hashes(root).unwrap_or_default(),
                        warnings,
                    };
                }
            }
            DiskLoadResult::Valid {
                ledger: Box::new(ledger),
                config,
                file_hashes,
                warnings,
            }
        }
        Err(core_diags) => {
            let diagnostics = core_diags
                .into_iter()
                .map(|d| {
                    let source_file = resolve_diagnostic_source_file(
                        &file_hashes,
                        &misplaced_entity_files,
                        &misplaced_price_files,
                        &d,
                    );
                    d.with_file_opt(source_file)
                })
                .collect();
            DiskLoadResult::Invalid {
                diagnostics,
                file_hashes,
                warnings,
            }
        }
    }
}

//! Use typed readers and subscriptions for workspace state. NSH 0.11.1's
//! Rust signal handles do not implement JsValue and cannot cross the VM boundary.

use std::{collections::BTreeMap, sync::LazyLock};

use crate::wire::try_all;
use ledger_app::{AppEvent, dto as app};
use nsh_core::prelude::{CallCx, Callback, JsObject, Later, PropEnum, System, module};

use crate::{
    VmSubscribers, WorkspaceSwitchOutcome, bridge_mut, current_host, ensure_host,
    format_restore_warning, non_empty_path, open_at_impl, retire_state, runtime::ReadCoalescer,
    start_switch_workspace_outcome, wire::SafeU64,
};

// Workspace Health & Summary DTOs

native_enums! {
    /// Severity level for workspace diagnostics.
    WorkspaceDiagnosticSeverity(app::DiagnosticSeverityDto) { Error, Warning }

    /// Structured machine-readable diagnostic code.
    WorkspaceDiagnosticCode(app::DiagnosticCode) {
        #[prop(rename = "invalid_account_name")] InvalidAccountName,
        #[prop(rename = "account_root_mismatch")] AccountRootMismatch,
        #[prop(rename = "duplicate_account")] DuplicateAccount,
        #[prop(rename = "invalid_account_dates")] InvalidAccountDates,
        #[prop(rename = "invalid_on_budget_account")] InvalidOnBudgetAccount,
        #[prop(rename = "duplicate_project")] DuplicateProject,
        #[prop(rename = "invalid_project_dates")] InvalidProjectDates,
        #[prop(rename = "unknown_project")] UnknownProject,
        #[prop(rename = "duplicate_id")] DuplicateId,
        #[prop(rename = "unknown_account")] UnknownAccount,
        #[prop(rename = "account_not_open")] AccountNotOpen,
        #[prop(rename = "account_closed")] AccountClosed,
        #[prop(rename = "currency_not_allowed")] CurrencyNotAllowed,
        #[prop(rename = "empty_currency")] EmptyCurrency,
        #[prop(rename = "invalid_currency_code")] InvalidCurrencyCode,
        #[prop(rename = "too_few_postings")] TooFewPostings,
        #[prop(rename = "too_many_postings")] TooManyPostings,
        #[prop(rename = "unbalanced_transaction")] UnbalancedTransaction,
        #[prop(rename = "reserved_trading_account")] ReservedTradingAccount,
        #[prop(rename = "invalid_auto_trading_posting")] InvalidAutoTradingPosting,
        #[prop(rename = "invalid_exchange_net_signs")] InvalidExchangeNetSigns,
        #[prop(rename = "arithmetic_overflow")] ArithmeticOverflow,
        #[prop(rename = "balance_assertion_mismatch")] BalanceAssertionMismatch,
        #[prop(rename = "invalid_fx_rate")] InvalidFxRate,
        #[prop(rename = "conflicting_fx_rate")] ConflictingFxRate,
        #[prop(rename = "invalid_budget_envelope")] InvalidBudgetEnvelope,
        #[prop(rename = "invalid_budget_project_cap")] InvalidBudgetProjectCap,
        #[prop(rename = "invalid_budget_allocation")] InvalidBudgetAllocation,
        #[prop(rename = "entity_not_found")] EntityNotFound,
        #[prop(rename = "load_error")] LoadError,
        #[prop(rename = "workspace_in_flux")] WorkspaceInFlux,
        #[prop(rename = "sync_conflict")] SyncConflict,
    }
}

native_objects! {
    /// Structured workspace validation / load diagnostic.
    try_from WorkspaceDiagnostic(d: app::Diagnostic) {
        code: WorkspaceDiagnosticCode,
        severity: WorkspaceDiagnosticSeverity,
        #[prop(nullable)] file: Option<String>,
        message: String,
        #[prop(nullable)] entity_id: Option<SafeU64> =
            d.entity_id.map(|id| SafeU64::new(id.into(), "diagnostic.entityId")).transpose()?,
    }

    /// Unified workspace validity, LKG, lock, and diagnostic snapshot.
    try_from WorkspaceHealth(status: app::WorkspaceStatus) {
        is_valid: bool,
        using_lkg: bool,
        mutations_locked: bool,
        sync_conflict_files: Vec<String>,
        diagnostics: Vec<WorkspaceDiagnostic> = try_all(status.diagnostics)?,
    }

    /// Small authoritative workspace summary snapshot.
    try_from WorkspaceSummary(dto: app::WorkspaceSummaryDto) {
        has_budget_resolutions: bool,
        has_auto_allocate_rules: bool,
        workspace_path: String,
        display_currency: String,
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        tx_count: u32,
        balance_assertion_count: u32,
        can_undo: bool,
        can_redo: bool,
        #[prop(nullable)] undo_label: Option<String>,
        #[prop(nullable)] redo_label: Option<String>,
        owner_mode: bool,
        owner_emojis: BTreeMap<String, String>,
        health: WorkspaceHealth = dto.health.try_into()?,
    }
}

// Git Backup Status & Typed Event DTOs

native_enums! {
    /// Lifecycle phase of Git backup & sync.
    GitBackupPhase(app::GitBackupPhaseDto) {
        Disabled,
        #[prop(rename = "git-missing")] GitMissing,
        #[prop(rename = "not-initialized")] NotInitialized,
        #[prop(rename = "needs-identity")] NeedsIdentity,
        #[prop(rename = "local-only")] LocalOnly,
        #[prop(rename = "needs-upstream")] NeedsUpstream,
        Idle,
        Syncing,
        #[prop(rename = "diverged-mergeable")] DivergedMergeable,
        #[prop(rename = "diverged-conflict")] DivergedConflict,
        #[prop(rename = "auth-required")] AuthRequired,
        #[prop(rename = "sync-error")] SyncError,
    }

    /// Classification of a Git sync divergence conflict.
    GitConflictKind(app::GitConflictKindDto) {
        #[prop(rename = "git-conflict")] GitConflict,
        #[prop(rename = "ledger-validation")] LedgerValidation,
        #[prop(rename = "in-progress-merge")] InProgressMerge,
        #[prop(rename = "unsupported-git")] UnsupportedGit,
    }
}

native_objects! {
    /// Persisted Git backup settings.
    from GitBackupSettings(dto: app::GitBackupSettingsDto) {
        enabled: bool,
        auto_commit_debounce_seconds: u32,
        auto_sync_interval_minutes: u32,
    }

    /// Details about local/remote Git divergence.
    from GitDivergenceInfo(dto: app::GitDivergenceInfoDto) {
        local_ahead: u32,
        remote_behind: u32,
        local_commits: Vec<String>,
        remote_commits: Vec<String>,
        can_auto_merge: bool,
        #[prop(nullable)]
        conflict_kind: Option<GitConflictKind>,
        conflicted_files: Vec<String>,
        validation_errors: Vec<String>,
    }

    /// Full Git backup & sync status snapshot carrying its independent `statusVersion`.
    try_from GitBackupStatus(dto: app::GitBackupStatusDto) {
        status_version: SafeU64 =
            SafeU64::new(dto.status_version, "gitBackupStatus.statusVersion")?,
        phase: GitBackupPhase,
        mutations_locked: bool,
        settings: GitBackupSettings,
        git_available: bool,
        #[prop(nullable)] git_version: Option<String>,
        repo_initialized: bool,
        nested_in_parent_repo: bool,
        #[prop(nullable)] parent_repo_root: Option<String>,
        #[prop(nullable)] branch: Option<String>,
        #[prop(nullable)] remote_name: Option<String>,
        #[prop(nullable)] remote_url: Option<String>,
        #[prop(nullable)] upstream_ref: Option<String>,
        identity_configured: bool,
        #[prop(nullable)] user_name: Option<String>,
        #[prop(nullable)] user_email: Option<String>,
        has_uncommitted_changes: bool,
        ahead: u32,
        behind: u32,
        #[prop(nullable)] last_commit_at: Option<String>,
        #[prop(nullable)] last_sync_at: Option<String>,
        #[prop(nullable)] last_error: Option<String>,
        #[prop(nullable)] last_backup_branch: Option<String>,
        #[prop(nullable)] divergence: Option<GitDivergenceInfo>,
    }

    /// Payload for `snapshotPublished` workspace events.
    try_from WorkspaceSnapshotPublishedEvent(ev: app::SnapshotPublishedEvent) {
        snapshot_version: SafeU64 = SafeU64::new(ev.snapshot_version, "snapshotVersion")?,
    }
}

/// Typed discriminated workspace event delivered directly to JS listeners without JSON parsing.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(tag = "type", content = "payload", exact)]
pub enum WorkspaceAppEvent {
    SnapshotPublished(WorkspaceSnapshotPublishedEvent),
    ValidityChanged(WorkspaceHealth),
    GitBackupStatusChanged(GitBackupStatus),
}

impl TryFrom<AppEvent> for WorkspaceAppEvent {
    type Error = String;

    fn try_from(event: AppEvent) -> Result<Self, Self::Error> {
        match event {
            AppEvent::SnapshotPublished(s) => Ok(Self::SnapshotPublished(s.try_into()?)),
            AppEvent::ValidityChanged(h) => Ok(Self::ValidityChanged(h.try_into()?)),
            AppEvent::GitBackupStatusChanged(g) => Ok(Self::GitBackupStatusChanged(g.try_into()?)),
        }
    }
}

static GIT_STATUS_COALESCER: LazyLock<ReadCoalescer<GitBackupStatus>> =
    LazyLock::new(ReadCoalescer::new);

pub(crate) fn read_git_status(
    host: &ledger_app::WorkspaceHost,
) -> Result<crate::Pending<GitBackupStatus>, String> {
    // A follower immediately drops its redundant pin. The leader moves
    // the very same session used for the key into its Git worker.
    let session = host.begin_async_op()?;
    Ok(
        GIT_STATUS_COALESCER.join_or_spawn(session.session_id(), async move {
            session.get_git_backup_status().await?.try_into()
        }),
    )
}

host_methods! {
    /// Typed in-process workspace small-state & event module exported to TSX.
    Workspace(host);

    lifecycle {
        /// Initialize (or re-target) the in-process ledger workspace host.
        pub fn init(
            data_dir: Option<String>,
            config_dir: Option<String>,
            sys: System,
        ) -> Result<(), String> {
            bridge_mut().init(
                non_empty_path(data_dir).or(sys.data_dir),
                non_empty_path(config_dir),
            )?;
            Ok(())
        }

        /// Open a workspace directly at `root`, bypassing environment overrides.
        pub fn open_at(
            root: String,
            default_currency: Option<String>,
            preference_path: Option<String>,
        ) -> Result<(), String> {
            let root_path = std::path::PathBuf::from(&root);
            let currency = default_currency
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "CNY".to_owned());
            let pref = non_empty_path(preference_path)
                .unwrap_or_else(|| root_path.join(".last-workspace.json"));
            open_at_impl(root_path, currency, pref)?;
            Ok(())
        }

        /// Close the active workspace host and release its file lock and watcher.
        pub fn reset() {
            retire_state(&mut bridge_mut());
        }

        /// Consume the one-shot startup restore warning, or `null` when none occurred.
        pub fn take_restore_warning() -> Option<String> {
            let host = current_host()?.ok()?;
            host.take_restore_warning().map(format_restore_warning)
        }

        /// Reload workspace files from disk and return the refreshed summary.
        pub fn reload(sys: System) -> Result<WorkspaceSummary, String> {
            WorkspaceSummary::try_from(ensure_host(sys.data_dir)?.reload_workspace()?)
        }

        /// Switch the active workspace to `path` on a blocking worker thread,
        /// returning `"switched"`, `"same_root"`, or `"cancelled"` (when `path` is
        /// `null`/`undefined`).
        pub fn switch_outcome(
            path: Option<String>,
            sys: System,
        ) -> Result<Later<WorkspaceSwitchOutcome>, String> {
            Ok(Later::new(start_switch_workspace_outcome(
                path,
                sys.data_dir,
            )?))
        }
    }

    /// Open the active workspace directory in the system terminal.
    fn open_in_terminal() -> () => host.open_workspace_in_terminal();
    /// Reveal the active workspace directory in the system file manager.
    fn open_in_folder() -> () => host.open_workspace_in_folder();
    /// Read the authoritative workspace summary (available even when invalid / without LKG).
    fn get_summary() -> WorkspaceSummary => host.get_workspace_summary();
    /// Read the current workspace health & diagnostics snapshot.
    fn get_health() -> WorkspaceHealth => host.get_workspace_summary().map(|s| s.health);
    /// Read the current workspace snapshot version (`<= JS_MAX_SAFE_INTEGER`).
    fn get_snapshot_version() -> SafeU64 =>
        SafeU64::new(host.get_workspace_summary()?.snapshot_version, "snapshotVersion");
    /// Return whether mutations are currently permitted (neither ledger-locked nor Git-divergence-locked).
    fn get_writable() -> bool => host.is_writable();
    /// Inspect Git backup status on the background runtime with pre-enqueue session pinning.
    fn get_git_backup_status() -> Later<GitBackupStatus> => read_git_status(&host)?;

    subscriptions {
        /// Subscribe to typed workspace events (no JSON string parsing). Returns a subscription id.
        pub fn subscribe(
            #[args(event)] listener: Callback<WorkspaceAppEvent>,
            sys: System,
            cx: CallCx<'_>,
        ) -> u32 {
            let subs = sys.locals.get::<VmSubscribers>();
            subs.add_typed(listener, &cx)
        }

        /// Unsubscribe a previously registered typed workspace event listener by id.
        pub fn unsubscribe(id: u32, sys: System) {
            let subs = sys.locals.get::<VmSubscribers>();
            subs.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        active_generation,
        tests::{Events, TestBridge, futures_block_on, open_ledger, switch_and_check, switch_to},
    };
    use nsh_core::element::to_json;
    use std::fs;

    #[test]
    fn t08_small_state_readers_match_rust_and_surface_invalid_and_no_lkg_diagnostics() {
        let tmp = TestBridge::new();
        let (first, _) = tmp.baseline();
        let host = ensure_host(None).unwrap();

        let direct_summary = host.get_workspace_summary().unwrap();
        let summary = Workspace::get_summary(System::default()).unwrap();
        let health = Workspace::get_health(System::default()).unwrap();
        let version = Workspace::get_snapshot_version(System::default()).unwrap();
        let writable = Workspace::get_writable(System::default()).unwrap();

        assert_eq!(
            to_json(&summary).unwrap(),
            serde_json::to_value(&direct_summary).unwrap()
        );
        assert_eq!(health, summary.health);
        assert_eq!(version, summary.snapshot_version);
        assert!(writable);

        let git_status = futures_block_on(read_git_status(&host).unwrap()).unwrap();
        assert!(!git_status.repo_initialized);
        assert_eq!(git_status.phase, GitBackupPhase::Disabled);
        assert!(git_status.status_version.0 > 0);

        // Break workspace.toml -> health turns invalid with LKG and writable becomes false.
        crate::tests::enter_lkg(&first);
        let broken_health = Workspace::get_health(System::default()).unwrap();
        assert!(!broken_health.is_valid);
        assert!(broken_health.using_lkg);
        assert!(broken_health.mutations_locked);
        assert!(!Workspace::get_writable(System::default()).unwrap());

        // Fresh open on an already-broken workspace (no LKG) still returns summary & health!
        let broken_dir = tmp.path().join("broken-initial");
        fs::create_dir_all(&broken_dir).unwrap();
        fs::write(broken_dir.join("workspace.toml"), b"[").unwrap();
        open_ledger(&broken_dir, &tmp.path().join("prefs-broken.json"));
        let no_lkg_summary = Workspace::get_summary(System::default()).unwrap();
        assert!(!no_lkg_summary.health.is_valid);
        assert!(!no_lkg_summary.health.using_lkg);
        assert!(!no_lkg_summary.health.diagnostics.is_empty());
        assert!(!Workspace::get_writable(System::default()).unwrap());
    }

    #[test]
    fn t08_typed_events_cover_health_git_version_rollback_switch_and_multi_vm_isolation() {
        let tmp = TestBridge::new();
        let (first, second, pref) = tmp.paths();
        let invalid = tmp.invalid_target();

        let mut one = Events::listen();
        let mut two = Events::listen();
        open_ledger(&first, &pref);
        let gen_a = active_generation();
        one.drain();
        two.drain();

        let git = futures_block_on(read_git_status(&ensure_host(None).unwrap()).unwrap()).unwrap();
        for vm in [&mut one, &mut two] {
            let events = vm.drain();
            if git.status_version.0 > 1 {
                assert!(events.iter().any(|event| matches!(event,
                    WorkspaceAppEvent::GitBackupStatusChanged(s) if s.status_version == git.status_version
                )));
            }
        }

        // Only the remaining VM gets health events.
        one.unsubscribe();
        let manifest = first.join("workspace.toml");
        let original = fs::read(&manifest).unwrap();
        fs::write(&manifest, b"[").unwrap();
        two.wait_validity(false);
        one.assert_empty();

        fs::write(&manifest, original).unwrap();
        assert!(switch_to(&invalid).is_err());
        assert_eq!(active_generation(), gen_a);
        assert!(
            two.drain().iter().any(|event| matches!(event,
                WorkspaceAppEvent::ValidityChanged(h) if h.is_valid
            )),
            "rollback must deliver recovered validityChanged"
        );

        switch_and_check(&second);
        let gen_b = active_generation();
        assert!(gen_b > gen_a);
        Events::publish(gen_a, 9999);
        Events::publish(gen_b, 42);
        let snapshots: Vec<_> = two
            .drain()
            .into_iter()
            .filter_map(|event| match event {
                WorkspaceAppEvent::SnapshotPublished(s) => Some(s.snapshot_version.0),
                _ => None,
            })
            .collect();
        assert!(!snapshots.contains(&9999));
        assert!(snapshots.contains(&42));
    }

    #[test]
    fn t08_get_writable_reflects_git_divergence_lock_and_resolution() {
        use crate::async_ops::git_write;
        use ledger_app::dto::GitResolutionActionDto;

        let tmp = TestBridge::new();
        let ws = tmp.git_conflict();
        assert!(Workspace::get_health(System::default()).unwrap().is_valid);
        assert!(
            !Workspace::get_writable(System::default()).unwrap(),
            "Workspace.getWritable() must return false while Git divergence lock is active"
        );

        // Resolving the conflict clears the lock and restores writability.
        let resolved = futures_block_on(git_write(
            ensure_host(None)
                .unwrap()
                .resolve_git_conflict(GitResolutionActionDto::UseRemote),
        ))
        .unwrap();
        assert_eq!(resolved.phase, GitBackupPhase::Idle);
        assert_eq!(
            fs::read_to_string(ws.join("notes.txt")).unwrap(),
            "remote version\n"
        );
        assert!(!resolved.mutations_locked);
        assert!(Workspace::get_writable(System::default()).unwrap());
    }
}

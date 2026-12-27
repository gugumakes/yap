//! Typed in-process `Workspace` NSH module (`import { Workspace } from 'yap-native'`).
//!
//! SDK 0.11.1 reactive-export decision (Plan Section 4-T08 step 1):
//! `nsh-core 0.11.1`'s `Signal<T>`, `ReadSignal<T>`, and `Memo<T>`
//! (`nsh_core::element::reactive`) are Rust-component-only reactive graph
//! handles that do NOT implement `JsValue` and cannot be exported across
//! `#[module]` to JS as reactive `Accessor<T>` handles.
//!
//! Per Plan T08 step 1, this module exposes typed small-state readers
//! (`getSummary`, `getHealth`, `getSnapshotVersion`, `getWritable`,
//! `getGitBackupStatus`) paired with typed event subscriptions
//! (`subscribe(listener)` / `unsubscribe(id)` delivering `WorkspaceAppEvent`
//! directly on the engine thread without JSON string encoding/decoding).

use std::{collections::BTreeMap, sync::LazyLock};

use ledger_app::{
    AppEvent,
    dto::{
        Diagnostic, DiagnosticCode, DiagnosticSeverityDto, GitBackupPhaseDto,
        GitBackupSettingsDto, GitBackupStatusDto, GitConflictKindDto, GitDivergenceInfoDto,
        SnapshotPublishedEvent, WorkspaceStatus, WorkspaceSummaryDto,
    },
};
use nsh_core::{
    element::{JsHost, JsIn, JsOwned, PropError, TsTypes},
    prelude::{CallCx, Callback, JsObject, JsValue, Later, PropEnum, System, module},
};

use crate::{
    BRIDGE, BridgeState, VmSubscribers, WorkspaceSwitchOutcome, ensure_host,
    format_restore_warning, init_with_dirs, non_empty_path, open_at_impl, register::SafeU64,
    retire_state, runtime::ReadCoalescer, start_switch_workspace_outcome,
};

// ---------------------------------------------------------------------------
// Workspace Health & Summary DTOs
// ---------------------------------------------------------------------------

/// Severity level for workspace diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum WorkspaceDiagnosticSeverity {
    Error,
    Warning,
}

impl From<DiagnosticSeverityDto> for WorkspaceDiagnosticSeverity {
    fn from(value: DiagnosticSeverityDto) -> Self {
        match value {
            DiagnosticSeverityDto::Error => Self::Error,
            DiagnosticSeverityDto::Warning => Self::Warning,
        }
    }
}

/// Structured machine-readable diagnostic code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum WorkspaceDiagnosticCode {
    #[prop(rename = "invalid_account_name")]
    InvalidAccountName,
    #[prop(rename = "account_root_mismatch")]
    AccountRootMismatch,
    #[prop(rename = "duplicate_account")]
    DuplicateAccount,
    #[prop(rename = "invalid_account_dates")]
    InvalidAccountDates,
    #[prop(rename = "invalid_on_budget_account")]
    InvalidOnBudgetAccount,
    #[prop(rename = "duplicate_project")]
    DuplicateProject,
    #[prop(rename = "invalid_project_dates")]
    InvalidProjectDates,
    #[prop(rename = "unknown_project")]
    UnknownProject,
    #[prop(rename = "duplicate_id")]
    DuplicateId,
    #[prop(rename = "unknown_account")]
    UnknownAccount,
    #[prop(rename = "account_not_open")]
    AccountNotOpen,
    #[prop(rename = "account_closed")]
    AccountClosed,
    #[prop(rename = "currency_not_allowed")]
    CurrencyNotAllowed,
    #[prop(rename = "empty_currency")]
    EmptyCurrency,
    #[prop(rename = "invalid_currency_code")]
    InvalidCurrencyCode,
    #[prop(rename = "too_few_postings")]
    TooFewPostings,
    #[prop(rename = "too_many_postings")]
    TooManyPostings,
    #[prop(rename = "unbalanced_transaction")]
    UnbalancedTransaction,
    #[prop(rename = "reserved_trading_account")]
    ReservedTradingAccount,
    #[prop(rename = "invalid_auto_trading_posting")]
    InvalidAutoTradingPosting,
    #[prop(rename = "invalid_exchange_net_signs")]
    InvalidExchangeNetSigns,
    #[prop(rename = "arithmetic_overflow")]
    ArithmeticOverflow,
    #[prop(rename = "balance_assertion_mismatch")]
    BalanceAssertionMismatch,
    #[prop(rename = "invalid_fx_rate")]
    InvalidFxRate,
    #[prop(rename = "conflicting_fx_rate")]
    ConflictingFxRate,
    #[prop(rename = "invalid_budget_envelope")]
    InvalidBudgetEnvelope,
    #[prop(rename = "invalid_budget_project_cap")]
    InvalidBudgetProjectCap,
    #[prop(rename = "invalid_budget_allocation")]
    InvalidBudgetAllocation,
    #[prop(rename = "entity_not_found")]
    EntityNotFound,
    #[prop(rename = "load_error")]
    LoadError,
    #[prop(rename = "workspace_in_flux")]
    WorkspaceInFlux,
    #[prop(rename = "sync_conflict")]
    SyncConflict,
}

impl From<DiagnosticCode> for WorkspaceDiagnosticCode {
    fn from(code: DiagnosticCode) -> Self {
        match code {
            DiagnosticCode::InvalidAccountName => Self::InvalidAccountName,
            DiagnosticCode::AccountRootMismatch => Self::AccountRootMismatch,
            DiagnosticCode::DuplicateAccount => Self::DuplicateAccount,
            DiagnosticCode::InvalidAccountDates => Self::InvalidAccountDates,
            DiagnosticCode::InvalidOnBudgetAccount => Self::InvalidOnBudgetAccount,
            DiagnosticCode::DuplicateProject => Self::DuplicateProject,
            DiagnosticCode::InvalidProjectDates => Self::InvalidProjectDates,
            DiagnosticCode::UnknownProject => Self::UnknownProject,
            DiagnosticCode::DuplicateId => Self::DuplicateId,
            DiagnosticCode::UnknownAccount => Self::UnknownAccount,
            DiagnosticCode::AccountNotOpen => Self::AccountNotOpen,
            DiagnosticCode::AccountClosed => Self::AccountClosed,
            DiagnosticCode::CurrencyNotAllowed => Self::CurrencyNotAllowed,
            DiagnosticCode::EmptyCurrency => Self::EmptyCurrency,
            DiagnosticCode::InvalidCurrencyCode => Self::InvalidCurrencyCode,
            DiagnosticCode::TooFewPostings => Self::TooFewPostings,
            DiagnosticCode::TooManyPostings => Self::TooManyPostings,
            DiagnosticCode::UnbalancedTransaction => Self::UnbalancedTransaction,
            DiagnosticCode::ReservedTradingAccount => Self::ReservedTradingAccount,
            DiagnosticCode::InvalidAutoTradingPosting => Self::InvalidAutoTradingPosting,
            DiagnosticCode::InvalidExchangeNetSigns => Self::InvalidExchangeNetSigns,
            DiagnosticCode::ArithmeticOverflow => Self::ArithmeticOverflow,
            DiagnosticCode::BalanceAssertionMismatch => Self::BalanceAssertionMismatch,
            DiagnosticCode::InvalidFxRate => Self::InvalidFxRate,
            DiagnosticCode::ConflictingFxRate => Self::ConflictingFxRate,
            DiagnosticCode::InvalidBudgetEnvelope => Self::InvalidBudgetEnvelope,
            DiagnosticCode::InvalidBudgetProjectCap => Self::InvalidBudgetProjectCap,
            DiagnosticCode::InvalidBudgetAllocation => Self::InvalidBudgetAllocation,
            DiagnosticCode::EntityNotFound => Self::EntityNotFound,
            DiagnosticCode::LoadError => Self::LoadError,
            DiagnosticCode::WorkspaceInFlux => Self::WorkspaceInFlux,
            DiagnosticCode::SyncConflict => Self::SyncConflict,
        }
    }
}

/// Structured workspace validation / load diagnostic.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct WorkspaceDiagnostic {
    pub code: WorkspaceDiagnosticCode,
    pub severity: WorkspaceDiagnosticSeverity,
    #[prop(nullable)]
    pub file: Option<String>,
    pub message: String,
    #[prop(nullable)]
    pub entity_id: Option<SafeU64>,
}

impl TryFrom<Diagnostic> for WorkspaceDiagnostic {
    type Error = String;

    fn try_from(d: Diagnostic) -> Result<Self, Self::Error> {
        let entity_id = d
            .entity_id
            .map(|id| SafeU64::new(id.into(), "diagnostic.entityId"))
            .transpose()?;
        Ok(Self {
            code: d.code.into(),
            severity: d.severity.into(),
            file: d.file,
            message: d.message,
            entity_id,
        })
    }
}

/// Unified workspace validity, LKG, lock, and diagnostic snapshot.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct WorkspaceHealth {
    pub is_valid: bool,
    pub using_lkg: bool,
    pub mutations_locked: bool,
    pub sync_conflict_files: Vec<String>,
    pub diagnostics: Vec<WorkspaceDiagnostic>,
}

impl TryFrom<WorkspaceStatus> for WorkspaceHealth {
    type Error = String;

    fn try_from(status: WorkspaceStatus) -> Result<Self, Self::Error> {
        Ok(Self {
            is_valid: status.is_valid,
            using_lkg: status.using_lkg,
            mutations_locked: status.mutations_locked,
            sync_conflict_files: status.sync_conflict_files,
            diagnostics: status
                .diagnostics
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// Small authoritative workspace summary snapshot.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct WorkspaceSummary {
    pub has_budget_resolutions: bool,
    pub has_auto_allocate_rules: bool,
    pub workspace_path: String,
    pub display_currency: String,
    pub snapshot_version: SafeU64,
    pub tx_count: u32,
    pub balance_assertion_count: u32,
    pub can_undo: bool,
    pub can_redo: bool,
    #[prop(nullable)]
    pub undo_label: Option<String>,
    #[prop(nullable)]
    pub redo_label: Option<String>,
    pub owner_mode: bool,
    pub owner_emojis: BTreeMap<String, String>,
    pub health: WorkspaceHealth,
}

impl TryFrom<WorkspaceSummaryDto> for WorkspaceSummary {
    type Error = String;

    fn try_from(dto: WorkspaceSummaryDto) -> Result<Self, Self::Error> {
        Ok(Self {
            has_budget_resolutions: dto.has_budget_resolutions,
            has_auto_allocate_rules: dto.has_auto_allocate_rules,
            workspace_path: dto.workspace_path,
            display_currency: dto.display_currency,
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            tx_count: dto.tx_count,
            balance_assertion_count: dto.balance_assertion_count,
            can_undo: dto.can_undo,
            can_redo: dto.can_redo,
            undo_label: dto.undo_label,
            redo_label: dto.redo_label,
            owner_mode: dto.owner_mode,
            owner_emojis: dto.owner_emojis,
            health: dto.health.try_into()?,
        })
    }
}

// ---------------------------------------------------------------------------
// Git Backup Status & Typed Event DTOs
// ---------------------------------------------------------------------------

/// Lifecycle phase of Git backup & sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum GitBackupPhase {
    Disabled,
    #[prop(rename = "git-missing")]
    GitMissing,
    #[prop(rename = "not-initialized")]
    NotInitialized,
    #[prop(rename = "needs-identity")]
    NeedsIdentity,
    #[prop(rename = "local-only")]
    LocalOnly,
    #[prop(rename = "needs-upstream")]
    NeedsUpstream,
    Idle,
    Syncing,
    #[prop(rename = "diverged-mergeable")]
    DivergedMergeable,
    #[prop(rename = "diverged-conflict")]
    DivergedConflict,
    #[prop(rename = "auth-required")]
    AuthRequired,
    #[prop(rename = "sync-error")]
    SyncError,
}

impl From<GitBackupPhaseDto> for GitBackupPhase {
    fn from(value: GitBackupPhaseDto) -> Self {
        match value {
            GitBackupPhaseDto::Disabled => Self::Disabled,
            GitBackupPhaseDto::GitMissing => Self::GitMissing,
            GitBackupPhaseDto::NotInitialized => Self::NotInitialized,
            GitBackupPhaseDto::NeedsIdentity => Self::NeedsIdentity,
            GitBackupPhaseDto::LocalOnly => Self::LocalOnly,
            GitBackupPhaseDto::NeedsUpstream => Self::NeedsUpstream,
            GitBackupPhaseDto::Idle => Self::Idle,
            GitBackupPhaseDto::Syncing => Self::Syncing,
            GitBackupPhaseDto::DivergedMergeable => Self::DivergedMergeable,
            GitBackupPhaseDto::DivergedConflict => Self::DivergedConflict,
            GitBackupPhaseDto::AuthRequired => Self::AuthRequired,
            GitBackupPhaseDto::SyncError => Self::SyncError,
        }
    }
}

/// Classification of a Git sync divergence conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum GitConflictKind {
    #[prop(rename = "git-conflict")]
    GitConflict,
    #[prop(rename = "ledger-validation")]
    LedgerValidation,
    #[prop(rename = "in-progress-merge")]
    InProgressMerge,
    #[prop(rename = "unsupported-git")]
    UnsupportedGit,
}

impl From<GitConflictKindDto> for GitConflictKind {
    fn from(value: GitConflictKindDto) -> Self {
        match value {
            GitConflictKindDto::GitConflict => Self::GitConflict,
            GitConflictKindDto::LedgerValidation => Self::LedgerValidation,
            GitConflictKindDto::InProgressMerge => Self::InProgressMerge,
            GitConflictKindDto::UnsupportedGit => Self::UnsupportedGit,
        }
    }
}

/// Persisted Git backup settings.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct GitBackupSettings {
    pub enabled: bool,
    pub auto_commit_debounce_seconds: u32,
    pub auto_sync_interval_minutes: u32,
}

impl From<GitBackupSettingsDto> for GitBackupSettings {
    fn from(dto: GitBackupSettingsDto) -> Self {
        Self {
            enabled: dto.enabled,
            auto_commit_debounce_seconds: dto.auto_commit_debounce_seconds,
            auto_sync_interval_minutes: dto.auto_sync_interval_minutes,
        }
    }
}

/// Details about local/remote Git divergence.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct GitDivergenceInfo {
    pub local_ahead: u32,
    pub remote_behind: u32,
    pub local_commits: Vec<String>,
    pub remote_commits: Vec<String>,
    pub can_auto_merge: bool,
    #[prop(nullable)]
    pub conflict_kind: Option<GitConflictKind>,
    pub conflicted_files: Vec<String>,
    pub validation_errors: Vec<String>,
}

impl From<GitDivergenceInfoDto> for GitDivergenceInfo {
    fn from(dto: GitDivergenceInfoDto) -> Self {
        Self {
            local_ahead: dto.local_ahead,
            remote_behind: dto.remote_behind,
            local_commits: dto.local_commits,
            remote_commits: dto.remote_commits,
            can_auto_merge: dto.can_auto_merge,
            conflict_kind: dto.conflict_kind.map(Into::into),
            conflicted_files: dto.conflicted_files,
            validation_errors: dto.validation_errors,
        }
    }
}

/// Full Git backup & sync status snapshot carrying its independent `statusVersion`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct GitBackupStatus {
    pub status_version: SafeU64,
    pub phase: GitBackupPhase,
    pub mutations_locked: bool,
    pub settings: GitBackupSettings,
    pub git_available: bool,
    #[prop(nullable)]
    pub git_version: Option<String>,
    pub repo_initialized: bool,
    pub nested_in_parent_repo: bool,
    #[prop(nullable)]
    pub parent_repo_root: Option<String>,
    #[prop(nullable)]
    pub branch: Option<String>,
    #[prop(nullable)]
    pub remote_name: Option<String>,
    #[prop(nullable)]
    pub remote_url: Option<String>,
    #[prop(nullable)]
    pub upstream_ref: Option<String>,
    pub identity_configured: bool,
    #[prop(nullable)]
    pub user_name: Option<String>,
    #[prop(nullable)]
    pub user_email: Option<String>,
    pub has_uncommitted_changes: bool,
    pub ahead: u32,
    pub behind: u32,
    #[prop(nullable)]
    pub last_commit_at: Option<String>,
    #[prop(nullable)]
    pub last_sync_at: Option<String>,
    #[prop(nullable)]
    pub last_error: Option<String>,
    #[prop(nullable)]
    pub last_backup_branch: Option<String>,
    #[prop(nullable)]
    pub divergence: Option<GitDivergenceInfo>,
}

impl TryFrom<GitBackupStatusDto> for GitBackupStatus {
    type Error = String;

    fn try_from(dto: GitBackupStatusDto) -> Result<Self, Self::Error> {
        Ok(Self {
            status_version: SafeU64::new(dto.status_version, "gitBackupStatus.statusVersion")?,
            phase: dto.phase.into(),
            mutations_locked: dto.mutations_locked,
            settings: dto.settings.into(),
            git_available: dto.git_available,
            git_version: dto.git_version,
            repo_initialized: dto.repo_initialized,
            nested_in_parent_repo: dto.nested_in_parent_repo,
            parent_repo_root: dto.parent_repo_root,
            branch: dto.branch,
            remote_name: dto.remote_name,
            remote_url: dto.remote_url,
            upstream_ref: dto.upstream_ref,
            identity_configured: dto.identity_configured,
            user_name: dto.user_name,
            user_email: dto.user_email,
            has_uncommitted_changes: dto.has_uncommitted_changes,
            ahead: dto.ahead,
            behind: dto.behind,
            last_commit_at: dto.last_commit_at,
            last_sync_at: dto.last_sync_at,
            last_error: dto.last_error,
            last_backup_branch: dto.last_backup_branch,
            divergence: dto.divergence.map(Into::into),
        })
    }
}

/// Payload for `snapshotPublished` workspace events.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct WorkspaceSnapshotPublishedEvent {
    pub snapshot_version: SafeU64,
}

impl TryFrom<SnapshotPublishedEvent> for WorkspaceSnapshotPublishedEvent {
    type Error = String;

    fn try_from(ev: SnapshotPublishedEvent) -> Result<Self, Self::Error> {
        Ok(Self {
            snapshot_version: SafeU64::new(ev.snapshot_version, "snapshotVersion")?,
        })
    }
}

/// Typed discriminated workspace event delivered directly to JS listeners without JSON parsing.
#[derive(Debug, Clone, PartialEq, Eq)]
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

impl JsValue for WorkspaceAppEvent {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("WorkspaceAppEvent", |types| {
                let snap = WorkspaceSnapshotPublishedEvent::ts_type(types);
                let health = WorkspaceHealth::ts_type(types);
                let git = GitBackupStatus::ts_type(types);
                format!(
                    "/** Typed discriminated workspace event delivered directly to JS listeners without JSON parsing. */\n\
                     export type WorkspaceAppEvent =\n\
                     \x20 | {{ type: \"snapshotPublished\"; payload: {snap} }}\n\
                     \x20 | {{ type: \"validityChanged\"; payload: {health} }}\n\
                     \x20 | {{ type: \"gitBackupStatusChanged\"; payload: {git} }};"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("WorkspaceAppEvent is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        match self {
            Self::SnapshotPublished(payload) => {
                host.set_field(
                    obj,
                    "type",
                    "snapshotPublished".to_owned().to_js(host)?.into_raw(),
                )?;
                host.set_field(obj, "payload", payload.to_js(host)?.into_raw())?;
            }
            Self::ValidityChanged(payload) => {
                host.set_field(
                    obj,
                    "type",
                    "validityChanged".to_owned().to_js(host)?.into_raw(),
                )?;
                host.set_field(obj, "payload", payload.to_js(host)?.into_raw())?;
            }
            Self::GitBackupStatusChanged(payload) => {
                host.set_field(
                    obj,
                    "type",
                    "gitBackupStatusChanged".to_owned().to_js(host)?.into_raw(),
                )?;
                host.set_field(obj, "payload", payload.to_js(host)?.into_raw())?;
            }
        }
        Ok(owned)
    }
}

static GIT_STATUS_COALESCER: LazyLock<ReadCoalescer<u64, GitBackupStatus>> =
    LazyLock::new(ReadCoalescer::default);

pub(crate) fn start_get_git_backup_status(
    sys_data_dir: Option<std::path::PathBuf>,
) -> Result<
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<GitBackupStatus, String>> + 'static>>,
    String,
> {
    let host = ensure_host(sys_data_dir)?;
    // Pin briefly to obtain the active `session_id` without racing a switch.
    // While `probe` is alive, `begin_switch` cannot advance sessions, so the
    // leader task (if spawned) is guaranteed to pin the exact same session.
    let probe = host.begin_async_op()?;
    let session_id = probe.session_id();
    let fut = GIT_STATUS_COALESCER.join_or_spawn(session_id, || {
        // Pin the leader's session synchronously BEFORE enqueueing onto Tokio.
        let inner = host.get_git_backup_status();
        Ok(async move { inner.await.and_then(GitBackupStatus::try_from) })
    })?;
    drop(probe);
    Ok(fut)
}

/// Typed in-process workspace small-state & event module exported to TSX.
#[module]
pub struct Workspace;

#[module]
impl Workspace {
    /// Initialize (or re-target) the in-process ledger workspace host.
    pub fn init(
        data_dir: Option<String>,
        config_dir: Option<String>,
        sys: System,
    ) -> Result<(), String> {
        init_with_dirs(data_dir, config_dir, sys.data_dir)?;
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
        let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
        retire_state(&mut guard);
    }

    /// Consume the one-shot startup restore warning, or `null` when none occurred.
    pub fn take_restore_warning() -> Option<String> {
        let host = {
            let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
            match &*guard {
                BridgeState::Active(inst) => std::sync::Arc::clone(&inst.host),
                BridgeState::Uninitialized | BridgeState::Failed(_) => return None,
            }
        };
        host.take_restore_warning().map(format_restore_warning)
    }

    /// Reload workspace files from disk and return the refreshed summary.
    pub fn reload(sys: System) -> Result<WorkspaceSummary, String> {
        let host = ensure_host(sys.data_dir)?;
        WorkspaceSummary::try_from(host.reload_workspace()?)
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

    /// Open the active workspace directory in the system terminal.
    pub fn open_in_terminal(sys: System) -> Result<(), String> {
        let host = ensure_host(sys.data_dir)?;
        host.open_workspace_in_terminal()
    }

    /// Reveal the active workspace directory in the system file manager.
    pub fn open_in_folder(sys: System) -> Result<(), String> {
        let host = ensure_host(sys.data_dir)?;
        host.open_workspace_in_folder()
    }

    /// Read the authoritative workspace summary (available even when invalid / without LKG).
    pub fn get_summary(sys: System) -> Result<WorkspaceSummary, String> {
        let host = ensure_host(sys.data_dir)?;
        WorkspaceSummary::try_from(host.get_workspace_summary()?)
    }

    /// Read the current workspace health & diagnostics snapshot.
    pub fn get_health(sys: System) -> Result<WorkspaceHealth, String> {
        let host = ensure_host(sys.data_dir)?;
        WorkspaceHealth::try_from(host.get_workspace_summary()?.health)
    }

    /// Read the current workspace snapshot version (`<= JS_MAX_SAFE_INTEGER`).
    pub fn get_snapshot_version(sys: System) -> Result<SafeU64, String> {
        let host = ensure_host(sys.data_dir)?;
        SafeU64::new(
            host.get_workspace_summary()?.snapshot_version,
            "snapshotVersion",
        )
    }

    /// Return whether mutations are currently permitted (neither ledger-locked nor Git-divergence-locked).
    pub fn get_writable(sys: System) -> Result<bool, String> {
        let host = ensure_host(sys.data_dir)?;
        host.is_writable()
    }

    /// Inspect Git backup status on the background runtime with pre-enqueue session pinning.
    pub fn get_git_backup_status(sys: System) -> Result<Later<GitBackupStatus>, String> {
        Ok(Later::new(start_get_git_backup_status(sys.data_dir)?))
    }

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ACTIVE_HOST_GENERATION, EVENT_HUB, QueuedEvent, TOKIO_RT, WorkspaceSwitchOutcome,
        start_switch_workspace_outcome,
        tests::{futures_block_on, lock_bridge},
    };
    use nsh_core::element::to_json;
    use std::{fs, sync::atomic::Ordering, time::Duration};

    include!("../../../tests/fixtures/nsh.rs");

    #[test]
    fn t08_small_state_readers_match_rust_and_surface_invalid_and_no_lkg_diagnostics() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, _) = baseline_roots(&tmp);
        let pref = tmp.path().join("prefs.json");
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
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

        let git_status = futures_block_on(start_get_git_backup_status(None).unwrap()).unwrap();
        assert!(!git_status.repo_initialized);
        assert_eq!(git_status.phase, GitBackupPhase::Disabled);
        assert!(git_status.status_version.0 > 0);

        // Break workspace.toml -> health turns invalid with LKG and writable becomes false.
        let manifest = first.join("workspace.toml");
        fs::write(&manifest, b"[").unwrap();
        let _ = Workspace::reload(System::default()).unwrap();
        let broken_health = Workspace::get_health(System::default()).unwrap();
        assert!(!broken_health.is_valid);
        assert!(broken_health.using_lkg);
        assert!(broken_health.mutations_locked);
        assert!(!Workspace::get_writable(System::default()).unwrap());

        // Fresh open on an already-broken workspace (no LKG) still returns summary & health!
        let broken_dir = tmp.path().join("broken-initial");
        fs::create_dir_all(&broken_dir).unwrap();
        fs::write(broken_dir.join("workspace.toml"), b"[").unwrap();
        Workspace::open_at(
            broken_dir.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs-broken.json").display().to_string()),
        )
        .unwrap();
        let no_lkg_summary = Workspace::get_summary(System::default()).unwrap();
        assert!(!no_lkg_summary.health.is_valid);
        assert!(!no_lkg_summary.health.using_lkg);
        assert!(!no_lkg_summary.health.diagnostics.is_empty());
        assert!(!Workspace::get_writable(System::default()).unwrap());

        Workspace::reset();
    }

    #[test]
    fn t08_typed_events_cover_health_git_version_rollback_switch_and_multi_vm_isolation() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        let invalid = tmp.path().join("invalid-target");
        fs::create_dir(&second).unwrap();
        fs::create_dir(&invalid).unwrap();
        fs::write(invalid.join("notes.txt"), "not a workspace").unwrap();
        let pref = tmp.path().join("prefs.json");

        // Two independent VM event receivers registered on EVENT_HUB.
        let (vm1_id, mut vm1_rx) = EVENT_HUB.register();
        let (vm2_id, mut vm2_rx) = EVENT_HUB.register();

        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        while vm1_rx.try_recv().is_ok() {}
        while vm2_rx.try_recv().is_ok() {}

        // 1. Independent Git statusVersion event reaches both VMs as typed WorkspaceAppEvent.
        let git = futures_block_on(start_get_git_backup_status(None).unwrap()).unwrap();
        let mut vm1_saw_git = false;
        while let Ok(q) = vm1_rx.try_recv() {
            if q.generation == gen_a {
                let typed = WorkspaceAppEvent::try_from(q.event.clone()).unwrap();
                assert_eq!(
                    to_json(&typed).unwrap(),
                    serde_json::to_value(&q.event).unwrap()
                );
                if let WorkspaceAppEvent::GitBackupStatusChanged(st) = typed
                    && st.status_version == git.status_version
                {
                    vm1_saw_git = true;
                }
            }
        }
        let mut vm2_saw_git = false;
        while let Ok(q) = vm2_rx.try_recv() {
            if q.generation == gen_a
                && let WorkspaceAppEvent::GitBackupStatusChanged(st) =
                    WorkspaceAppEvent::try_from(q.event).unwrap()
                && st.status_version == git.status_version
            {
                vm2_saw_git = true;
            }
        }
        if git.status_version.0 > 1 {
            assert!(vm1_saw_git && vm2_saw_git);
        }

        // 2. Unsubscribing VM1 isolates VM2: VM1 stops receiving while VM2 still gets health events.
        EVENT_HUB.unregister(vm1_id);
        let manifest = first.join("workspace.toml");
        let original = fs::read(&manifest).unwrap();
        fs::write(&manifest, b"[").unwrap();
        let vm2_health = TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                assert!(!rem.is_zero(), "timed out waiting for validityChanged on VM2");
                let q = tokio::time::timeout(rem, vm2_rx.recv())
                    .await
                    .expect("timeout")
                    .expect("closed");
                if q.generation != gen_a {
                    continue;
                }
                let typed = WorkspaceAppEvent::try_from(q.event.clone()).unwrap();
                assert_eq!(
                    to_json(&typed).unwrap(),
                    serde_json::to_value(&q.event).unwrap()
                );
                if let WorkspaceAppEvent::ValidityChanged(h) = typed
                    && !h.is_valid
                {
                    break h;
                }
            }
        });
        assert!(!vm2_health.is_valid);
        assert!(
            vm1_rx.try_recv().is_err(),
            "unregistered VM1 must receive no further events"
        );

        // 3. Failed switch rollback while restoring manifest delivers reconciled valid event on gen_a.
        fs::write(&manifest, &original).unwrap();
        let failed =
            start_switch_workspace_outcome(Some(invalid.display().to_string()), None).unwrap();
        assert!(futures_block_on(failed).is_err());
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_a);
        let mut saw_recovered = false;
        while let Ok(q) = vm2_rx.try_recv() {
            if q.generation == gen_a
                && let WorkspaceAppEvent::ValidityChanged(h) =
                    WorkspaceAppEvent::try_from(q.event).unwrap()
                && h.is_valid
            {
                saw_recovered = true;
            }
        }
        assert!(saw_recovered, "rollback must deliver recovered validityChanged");

        // 4. Successful switch A -> B advances generation and drops queued stale A events.
        let switched =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(switched).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );
        let gen_b = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        assert!(gen_b > gen_a);

        EVENT_HUB.publish(QueuedEvent {
            generation: gen_a,
            event: AppEvent::SnapshotPublished(SnapshotPublishedEvent {
                snapshot_version: 9999,
            }),
        });
        while let Ok(q) = vm2_rx.try_recv() {
            if q.generation == ACTIVE_HOST_GENERATION.load(Ordering::Acquire)
                && let AppEvent::SnapshotPublished(s) = q.event
            {
                assert_ne!(s.snapshot_version, 9999);
            }
        }

        // Verify SnapshotPublished wire parity directly.
        let snap_app = AppEvent::SnapshotPublished(SnapshotPublishedEvent {
            snapshot_version: 42,
        });
        let snap_typed = WorkspaceAppEvent::try_from(snap_app.clone()).unwrap();
        assert_eq!(
            to_json(&snap_typed).unwrap(),
            serde_json::to_value(&snap_app).unwrap()
        );

        EVENT_HUB.unregister(vm2_id);
        Workspace::reset();
    }

    #[test]
    fn t08_get_writable_reflects_git_divergence_lock_and_resolution() {
        use crate::async_ops::{
            start_init_git_backup, start_resolve_git_conflict, start_sync_git_backup_now,
            start_update_git_backup_settings,
        };
        use ledger_app::dto::GitResolutionActionDto;
        use std::{path::Path, process::Command};

        let run_git = |dir: &Path, args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .expect("git command should launch");
            assert!(
                output.status.success(),
                "git {:?} in {} failed: {}",
                args,
                dir.display(),
                String::from_utf8_lossy(&output.stderr)
            );
        };

        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let remote = tmp.path().join("remote.git");
        let peer = tmp.path().join("peer");
        let pref = tmp.path().join("prefs.json");

        fs::create_dir(&remote).unwrap();
        run_git(&remote, &["init", "--bare"]);

        Workspace::open_at(
            ws.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        assert!(Workspace::get_writable(System::default()).unwrap());

        futures_block_on(start_init_git_backup(true, None).unwrap()).unwrap();
        run_git(&ws, &["config", "user.name", "Yap Test"]);
        run_git(&ws, &["config", "user.email", "yap-test@example.invalid"]);
        run_git(&ws, &["config", "commit.gpgsign", "false"]);
        run_git(&ws, &["config", "tag.gpgsign", "false"]);
        run_git(
            &ws,
            &["remote", "add", "origin", &remote.display().to_string()],
        );
        futures_block_on(
            start_update_git_backup_settings(
                GitBackupSettingsDto {
                    enabled: true,
                    auto_commit_debounce_seconds: 15,
                    auto_sync_interval_minutes: 5,
                },
                None,
            )
            .unwrap(),
        )
        .unwrap();
        run_git(&ws, &["add", "-A"]);
        run_git(&ws, &["commit", "-m", "initial"]);
        run_git(&ws, &["push", "-u", "origin", "HEAD"]);

        let synced = futures_block_on(start_sync_git_backup_now(None).unwrap()).unwrap();
        assert_eq!(synced.phase, GitBackupPhase::Idle);
        assert!(Workspace::get_writable(System::default()).unwrap());

        // Diverge local and peer clones on the same file to trigger Git divergence lock.
        run_git(
            tmp.path(),
            &[
                "clone",
                &remote.display().to_string(),
                &peer.display().to_string(),
            ],
        );
        run_git(&peer, &["config", "user.name", "Peer Test"]);
        run_git(&peer, &["config", "user.email", "peer@example.invalid"]);
        run_git(&peer, &["config", "commit.gpgsign", "false"]);
        fs::write(peer.join("notes.txt"), "remote\n").unwrap();
        run_git(&peer, &["add", "notes.txt"]);
        run_git(&peer, &["commit", "-m", "remote edit"]);
        run_git(&peer, &["push", "origin", "HEAD"]);

        fs::write(ws.join("notes.txt"), "local\n").unwrap();
        run_git(&ws, &["add", "notes.txt"]);
        run_git(&ws, &["commit", "-m", "local edit"]);

        let diverged = futures_block_on(start_sync_git_backup_now(None).unwrap()).unwrap();
        assert_eq!(diverged.phase, GitBackupPhase::DivergedConflict);
        assert!(diverged.mutations_locked);
        assert!(Workspace::get_health(System::default()).unwrap().is_valid);
        assert!(
            !Workspace::get_writable(System::default()).unwrap(),
            "Workspace.getWritable() must return false while Git divergence lock is active"
        );

        // Resolving the conflict clears the lock and restores writability.
        let resolved = futures_block_on(
            start_resolve_git_conflict(GitResolutionActionDto::KeepLocal, None).unwrap(),
        )
        .unwrap();
        assert_eq!(resolved.phase, GitBackupPhase::Idle);
        assert!(!resolved.mutations_locked);
        assert!(Workspace::get_writable(System::default()).unwrap());

        Workspace::reset();
    }
}

//! Typed in-process async `FX` and `GitBackup` NSH modules (`import { FX, GitBackup } from 'yap-native'`).
//!
//! Covers all 6 asynchronous commands in Plan Section 4-T12 & Section 5:
//! - `FX.syncLatestRates`
//! - `GitBackup.getStatus`
//! - `GitBackup.init`
//! - `GitBackup.updateSettings`
//! - `GitBackup.syncNow`
//! - `GitBackup.resolveConflict`
//!
//! Every method calls `WorkspaceHost::<op>` directly (zero `dispatch_async`,
//! zero JSON strings, zero `serde_json::Value`), pins the active session
//! synchronously BEFORE returning a `Later` / `Promise` (`WorkspaceHost::begin_async_op`),
//! bounds concurrency with `runtime::acquire_background_permit` (`MAX_BACKGROUND_OPS`),
//! reuses `GIT_STATUS_COALESCER` for `GitBackup.getStatus`, and guards spawned
//! tasks with `AbortOnDrop` so cancelled queued waiters release their session pin
//! while in-flight blocking Git I/O retains its pin until the subprocess exits.

use std::{future::Future, path::PathBuf, pin::Pin};

use ledger_app::dto::{
    GitBackupSettingsDto, GitResolutionActionDto, SyncFxRatesResultDto, SyncedFxRateDto,
};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, Later, PropEnum, System, module},
};

use crate::{
    AbortOnDrop, TOKIO_RT, ensure_host,
    register::{SafeU64, read_defaulted_non_null_field, reject_unknown_keys},
    runtime,
    workspace::{GitBackupStatus, WorkspaceSummary, start_get_git_backup_status},
};

// ---------------------------------------------------------------------------
// FX DTOs
// ---------------------------------------------------------------------------

/// Optional empty request object for `FX.syncLatestRates`.
/// Rejects unknown keys at the native boundary.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyncFxRatesRequestInput;

impl JsValue for SyncFxRatesRequestInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("SyncFxRatesRequestInput", |_| {
                "/** Optional empty request object for `FX.syncLatestRates`. */\n\
                 export interface SyncFxRatesRequestInput {}"
                    .to_owned()
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("SyncFxRatesRequestInput object"));
        }
        reject_unknown_keys(value, &[])?;
        Ok(Self)
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        Ok(JsOwned::new(host, host.new_object()?))
    }
}

/// One currency's synced FX quote result.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SyncedFxRate {
    pub currency: String,
    #[prop(nullable)]
    pub rate: Option<String>,
    #[prop(nullable)]
    pub source: Option<String>,
}

impl From<SyncedFxRateDto> for SyncedFxRate {
    fn from(dto: SyncedFxRateDto) -> Self {
        Self {
            currency: dto.currency,
            rate: dto.rate.map(|r| r.0),
            source: dto.source,
        }
    }
}

/// Result returned by `FX.syncLatestRates`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct SyncFxRatesResult {
    pub date: String,
    pub display_currency: String,
    pub price_file: String,
    #[prop(nullable)]
    pub provider: Option<String>,
    pub synced_count: u32,
    pub missing_currencies: Vec<String>,
    pub rates: Vec<SyncedFxRate>,
    pub snapshot_version: SafeU64,
    pub summary: WorkspaceSummary,
}

impl TryFrom<SyncFxRatesResultDto> for SyncFxRatesResult {
    type Error = String;

    fn try_from(dto: SyncFxRatesResultDto) -> Result<Self, Self::Error> {
        Ok(Self {
            date: dto.date,
            display_currency: dto.display_currency,
            price_file: dto.price_file,
            provider: dto.provider,
            synced_count: dto.synced_count,
            missing_currencies: dto.missing_currencies,
            rates: dto.rates.into_iter().map(Into::into).collect(),
            snapshot_version: SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
            summary: dto.summary.try_into()?,
        })
    }
}

// ---------------------------------------------------------------------------
// GitBackup Input DTOs
// ---------------------------------------------------------------------------

/// Input for `GitBackup.init`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InitGitBackupInput {
    pub allow_nested: bool,
}

impl JsValue for InitGitBackupInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("InitGitBackupInput", |_| {
                "/** Input for `GitBackup.init`. */\n\
                 export interface InitGitBackupInput {\n\
                 \x20 allowNested?: boolean;\n\
                 }"
                    .to_owned()
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("InitGitBackupInput object"));
        }
        reject_unknown_keys(value, &["allowNested"])?;
        let allow_nested = read_defaulted_non_null_field(value, "allowNested", || false)?;
        Ok(Self { allow_nested })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        host.set_field(
            owned.get().raw(),
            "allowNested",
            self.allow_nested.to_js(host)?.into_raw(),
        )?;
        Ok(owned)
    }
}

/// Input for `GitBackup.updateSettings`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct GitBackupSettingsInput {
    pub enabled: bool,
    pub auto_commit_debounce_seconds: u32,
    pub auto_sync_interval_minutes: u32,
}

impl From<GitBackupSettingsInput> for GitBackupSettingsDto {
    fn from(input: GitBackupSettingsInput) -> Self {
        Self {
            enabled: input.enabled,
            auto_commit_debounce_seconds: input.auto_commit_debounce_seconds,
            auto_sync_interval_minutes: input.auto_sync_interval_minutes,
        }
    }
}

/// Conflict resolution action for `GitBackup.resolveConflict`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum GitResolutionAction {
    Merge,
    #[prop(rename = "keep-local")]
    KeepLocal,
    #[prop(rename = "use-remote")]
    UseRemote,
}

impl From<GitResolutionAction> for GitResolutionActionDto {
    fn from(value: GitResolutionAction) -> Self {
        match value {
            GitResolutionAction::Merge => Self::Merge,
            GitResolutionAction::KeepLocal => Self::KeepLocal,
            GitResolutionAction::UseRemote => Self::UseRemote,
        }
    }
}

/// Input for `GitBackup.resolveConflict`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct ResolveGitConflictInput {
    pub action: GitResolutionAction,
}

// ---------------------------------------------------------------------------
// Bounded Pinned Async Execution Helpers
// ---------------------------------------------------------------------------

/// Runs a **cancellable** already-pinned `WorkspaceHost` async future (e.g.
/// FX HTTP sync) on `TOKIO_RT` under the bounded `MAX_BACKGROUND_OPS` semaphore.
///
/// The caller MUST invoke `host.<op>(...)` (which calls `host.begin_async_op()`
/// synchronously) BEFORE calling this helper so session pinning happens before
/// returning any `Later` / `Promise` to JS. Dropping the returned Future aborts
/// the Tokio task via `AbortOnDrop`, cancelling any pending `.await`, skipping
/// post-await mutations, and immediately releasing both the semaphore permit
/// and `PinnedAsyncSession`.
fn spawn_cancellable_pinned_op<T, D, Fut, F>(
    inner: Fut,
    convert: F,
) -> Pin<Box<dyn Future<Output = Result<T, String>> + 'static>>
where
    T: Send + 'static,
    D: Send + 'static,
    Fut: Future<Output = Result<D, String>> + Send + 'static,
    F: FnOnce(D) -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = TOKIO_RT.spawn(async move {
        let result = match runtime::acquire_background_permit().await {
            Ok(_permit) => inner.await.and_then(convert),
            Err(err) => Err(err),
        };
        let _ = tx.send(result);
    });
    let abort_on_drop = AbortOnDrop(handle);
    Box::pin(async move {
        let _abort_on_drop = abort_on_drop;
        rx.await
            .map_err(|_| "async operation worker terminated unexpectedly".to_owned())?
    })
}

/// Runs a **non-cancellable blocking** already-pinned `WorkspaceHost` operation
/// (Git backup subprocess I/O on `spawn_blocking`) on `TOKIO_RT` under the
/// bounded `MAX_BACKGROUND_OPS` semaphore.
///
/// Dropping the waiter while queued (waiting for a background slot) aborts the
/// task before starting work and releases `PinnedAsyncSession`. Once a permit
/// is acquired, execution is detached so aborting the outer waiter cannot
/// release `permit` before the blocking Git thread actually exits.
fn spawn_blocking_pinned_op<T, D, Fut, F>(
    inner: Fut,
    convert: F,
) -> Pin<Box<dyn Future<Output = Result<T, String>> + 'static>>
where
    T: Send + 'static,
    D: Send + 'static,
    Fut: Future<Output = Result<D, String>> + Send + 'static,
    F: FnOnce(D) -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = TOKIO_RT.spawn(async move {
        let permit = match runtime::acquire_background_permit().await {
            Ok(permit) => permit,
            Err(err) => {
                let _ = tx.send(Err(err));
                return;
            }
        };
        // If the waiter already cancelled while waiting for a slot, skip work
        // and drop both `permit` and `inner` (releasing its session pin).
        if tx.is_closed() {
            return;
        }
        // Detach the running work once a permit is acquired so aborting the
        // outer waiter (`AbortOnDrop`) cannot release `permit` before `inner`
        // (and its non-cancellable `spawn_blocking` Git worker) finishes.
        let exec = TOKIO_RT.spawn(async move {
            let _permit = permit;
            inner.await.and_then(convert)
        });
        let result = match exec.await {
            Ok(res) => res,
            Err(_) => Err("async operation worker terminated unexpectedly".to_owned()),
        };
        let _ = tx.send(result);
    });
    let abort_on_drop = AbortOnDrop(handle);
    Box::pin(async move {
        let _abort_on_drop = abort_on_drop;
        rx.await
            .map_err(|_| "async operation worker terminated unexpectedly".to_owned())?
    })
}

pub(crate) fn start_sync_latest_fx_rates(
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<SyncFxRatesResult, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    // Pin active session synchronously BEFORE enqueueing on Tokio.
    let inner = host.sync_latest_fx_rates();
    Ok(spawn_cancellable_pinned_op(
        inner,
        SyncFxRatesResult::try_from,
    ))
}

pub(crate) fn start_init_git_backup(
    allow_nested: bool,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<GitBackupStatus, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    let inner = host.init_git_backup(allow_nested);
    Ok(spawn_blocking_pinned_op(inner, GitBackupStatus::try_from))
}

pub(crate) fn start_update_git_backup_settings(
    settings: GitBackupSettingsDto,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<GitBackupStatus, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    let inner = host.update_git_backup_settings(settings);
    Ok(spawn_blocking_pinned_op(inner, GitBackupStatus::try_from))
}

pub(crate) fn start_sync_git_backup_now(
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<GitBackupStatus, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    let inner = host.sync_git_backup_now();
    Ok(spawn_blocking_pinned_op(inner, GitBackupStatus::try_from))
}

pub(crate) fn start_resolve_git_conflict(
    action: GitResolutionActionDto,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<GitBackupStatus, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    let inner = host.resolve_git_conflict(action);
    Ok(spawn_blocking_pinned_op(inner, GitBackupStatus::try_from))
}

// ---------------------------------------------------------------------------
// Exported Native Modules
// ---------------------------------------------------------------------------

/// Typed in-process FX rate synchronization module exported to TSX.
#[module]
pub struct FX;

#[module]
impl FX {
    /// Fetch and persist latest FX rates for workspace currencies on the background runtime.
    pub fn sync_latest_rates(
        request: Option<SyncFxRatesRequestInput>,
        sys: System,
    ) -> Result<Later<SyncFxRatesResult>, String> {
        let _ = request;
        Ok(Later::new(start_sync_latest_fx_rates(sys.data_dir)?))
    }
}

/// Typed in-process Git backup & sync module exported to TSX.
#[module]
pub struct GitBackup;

#[module]
impl GitBackup {
    /// Inspect Git backup status on the background runtime (coalesced per session).
    pub fn get_status(sys: System) -> Result<Later<GitBackupStatus>, String> {
        Ok(Later::new(start_get_git_backup_status(sys.data_dir)?))
    }

    /// Initialize a Git backup repository in the active workspace.
    pub fn init(
        input: Option<InitGitBackupInput>,
        sys: System,
    ) -> Result<Later<GitBackupStatus>, String> {
        let allow_nested = input.unwrap_or_default().allow_nested;
        Ok(Later::new(start_init_git_backup(
            allow_nested,
            sys.data_dir,
        )?))
    }

    /// Update persisted Git backup settings for the active workspace.
    pub fn update_settings(
        input: GitBackupSettingsInput,
        sys: System,
    ) -> Result<Later<GitBackupStatus>, String> {
        Ok(Later::new(start_update_git_backup_settings(
            input.into(),
            sys.data_dir,
        )?))
    }

    /// Commit pending changes and synchronize with the configured Git remote.
    pub fn sync_now(sys: System) -> Result<Later<GitBackupStatus>, String> {
        Ok(Later::new(start_sync_git_backup_now(sys.data_dir)?))
    }

    /// Resolve a diverged Git backup state using the chosen resolution strategy.
    pub fn resolve_conflict(
        input: ResolveGitConflictInput,
        sys: System,
    ) -> Result<Later<GitBackupStatus>, String> {
        Ok(Later::new(start_resolve_git_conflict(
            input.action.into(),
            sys.data_dir,
        )?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ensure_host,
        runtime::MAX_BACKGROUND_OPS,
        tests::{futures_block_on, lock_bridge},
        workspace::{GitBackupPhase, Workspace},
    };
    use nsh_core::element::from_json;
    use serde_json::json;
    use std::{
        fs,
        path::Path,
        process::Command,
        thread,
        time::{Duration, Instant},
    };

    fn run_git_local(dir: &Path, args: &[&str]) {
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
    }

    #[test]
    fn t12_input_validation_rejects_unknown_keys_null_defaults_and_bad_actions() {
        assert!(from_json::<SyncFxRatesRequestInput>(&json!({})).is_ok());
        assert!(from_json::<SyncFxRatesRequestInput>(&json!({ "extra": 1 })).is_err());

        let init_default: InitGitBackupInput = from_json(&json!({})).unwrap();
        assert!(!init_default.allow_nested);
        let init_true: InitGitBackupInput = from_json(&json!({ "allowNested": true })).unwrap();
        assert!(init_true.allow_nested);
        assert!(from_json::<InitGitBackupInput>(&json!({ "allowNested": null })).is_err());
        assert!(from_json::<InitGitBackupInput>(&json!({ "extra": true })).is_err());

        let settings: GitBackupSettingsInput = from_json(&json!({
            "enabled": true,
            "autoCommitDebounceSeconds": 20,
            "autoSyncIntervalMinutes": 5,
        }))
        .unwrap();
        assert!(settings.enabled);
        assert_eq!(settings.auto_commit_debounce_seconds, 20);
        assert_eq!(settings.auto_sync_interval_minutes, 5);
        assert!(
            from_json::<GitBackupSettingsInput>(&json!({
                "enabled": true,
                "autoCommitDebounceSeconds": 20,
                "autoSyncIntervalMinutes": 5,
                "extra": 1,
            }))
            .is_err()
        );

        let action_merge: ResolveGitConflictInput =
            from_json(&json!({ "action": "merge" })).unwrap();
        assert_eq!(action_merge.action, GitResolutionAction::Merge);
        let action_local: ResolveGitConflictInput =
            from_json(&json!({ "action": "keep-local" })).unwrap();
        assert_eq!(action_local.action, GitResolutionAction::KeepLocal);
        let action_remote: ResolveGitConflictInput =
            from_json(&json!({ "action": "use-remote" })).unwrap();
        assert_eq!(action_remote.action, GitResolutionAction::UseRemote);
        assert!(from_json::<ResolveGitConflictInput>(&json!({ "action": "force" })).is_err());
        assert!(
            from_json::<ResolveGitConflictInput>(&json!({ "action": "merge", "extra": true }))
                .is_err()
        );
    }

    #[test]
    fn t12_fx_sync_offline_empty_and_invalid_workspace_error_release_session_pin() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ws_a = tmp.path().join("ws_a");
        let ws_b = tmp.path().join("ws_b");
        fs::create_dir(&ws_b).unwrap();
        let pref = tmp.path().join("prefs.json");

        Workspace::open_at(
            ws_a.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // 1. Fresh single-currency workspace completes offline with 0 foreign currencies.
        let res = futures_block_on(start_sync_latest_fx_rates(None).unwrap()).unwrap();
        assert_eq!(res.display_currency, "CNY");
        assert_eq!(res.synced_count, 0);
        assert!(res.rates.is_empty());
        assert!(res.missing_currencies.is_empty());
        assert_eq!(res.snapshot_version, res.summary.snapshot_version);

        // 2. Corrupt workspace -> fails cleanly before any network I/O and releases session pin.
        fs::write(ws_a.join("accounts.toml"), "broken = [").unwrap();
        let reloaded = Workspace::reload(System::default()).unwrap();
        assert!(!reloaded.health.is_valid);

        let err = futures_block_on(start_sync_latest_fx_rates(None).unwrap()).unwrap_err();
        assert!(err.contains("invalid") || err.contains("locked"), "got: {err}");

        // Session pin was released: immediate switch to ws_b succeeds.
        let host = ensure_host(None).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&ws_b) {
                Ok(true) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                other => panic!("switch after FX error failed: {other:?}"),
            }
        }

        Workspace::reset();
    }

    #[test]
    fn t12_git_backup_lifecycle_local_bare_remote_and_conflict_status() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let remote = tmp.path().join("remote.git");
        let peer = tmp.path().join("peer");
        let pref = tmp.path().join("prefs.json");

        // Create a local bare remote repo in TempDir (never touches user remotes/credentials).
        fs::create_dir(&remote).unwrap();
        run_git_local(&remote, &["init", "--bare"]);

        Workspace::open_at(
            ws.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // 1. Unconfigured workspace reports Disabled & repoInitialized == false.
        let initial = futures_block_on(start_get_git_backup_status(None).unwrap()).unwrap();
        assert!(!initial.repo_initialized);
        assert_eq!(initial.phase, GitBackupPhase::Disabled);

        // 2. Initialize Git repo inside TempDir workspace (allowNested = true).
        let after_init = futures_block_on(start_init_git_backup(true, None).unwrap()).unwrap();
        assert!(after_init.repo_initialized);
        assert!(after_init.status_version.0 >= initial.status_version.0);

        // Configure repo-local identity & temp bare remote (never touches global ~/.gitconfig).
        run_git_local(&ws, &["config", "user.name", "Yap Test"]);
        run_git_local(&ws, &["config", "user.email", "yap-test@example.invalid"]);
        run_git_local(&ws, &["config", "commit.gpgsign", "false"]);
        run_git_local(&ws, &["config", "tag.gpgsign", "false"]);
        run_git_local(
            &ws,
            &["remote", "add", "origin", &remote.display().to_string()],
        );

        // 3. Update settings enables Git backup and updates debounce/interval.
        let after_settings = futures_block_on(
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
        assert!(after_settings.settings.enabled);
        assert_eq!(after_settings.settings.auto_commit_debounce_seconds, 15);
        assert_eq!(after_settings.settings.auto_sync_interval_minutes, 5);

        // Make initial commit and set upstream tracking branch on the temp bare remote.
        run_git_local(&ws, &["add", "-A"]);
        run_git_local(&ws, &["commit", "-m", "initial ledger"]);
        run_git_local(&ws, &["push", "-u", "origin", "HEAD"]);

        // 4. Sync now against temp bare remote succeeds and settles into Idle.
        let after_sync = futures_block_on(start_sync_git_backup_now(None).unwrap()).unwrap();
        assert_eq!(after_sync.phase, GitBackupPhase::Idle);
        assert_eq!(after_sync.ahead, 0);
        assert_eq!(after_sync.behind, 0);

        // 5. Calling resolveConflict when not diverged rejects cleanly without corrupting state.
        let not_diverged_err = futures_block_on(
            start_resolve_git_conflict(GitResolutionActionDto::Merge, None).unwrap(),
        )
        .unwrap_err();
        assert!(
            !not_diverged_err.is_empty(),
            "expected non-diverged resolve error"
        );

        // 6. Create real local vs remote divergence using a peer clone of the temp bare remote.
        run_git_local(
            tmp.path(),
            &[
                "clone",
                &remote.display().to_string(),
                &peer.display().to_string(),
            ],
        );
        run_git_local(&peer, &["config", "user.name", "Peer Test"]);
        run_git_local(&peer, &["config", "user.email", "peer@example.invalid"]);
        run_git_local(&peer, &["config", "commit.gpgsign", "false"]);
        fs::write(peer.join("notes.txt"), "remote version\n").unwrap();
        run_git_local(&peer, &["add", "notes.txt"]);
        run_git_local(&peer, &["commit", "-m", "remote edit"]);
        run_git_local(&peer, &["push", "origin", "HEAD"]);

        fs::write(ws.join("notes.txt"), "local version\n").unwrap();
        run_git_local(&ws, &["add", "notes.txt"]);
        run_git_local(&ws, &["commit", "-m", "local edit"]);

        let diverged = futures_block_on(start_sync_git_backup_now(None).unwrap()).unwrap();
        assert_eq!(diverged.phase, GitBackupPhase::DivergedConflict);
        assert!(diverged.divergence.is_some());

        // 7. Resolve conflict with `keep-local` restores clean Idle state.
        let resolved = futures_block_on(
            start_resolve_git_conflict(GitResolutionActionDto::KeepLocal, None).unwrap(),
        )
        .unwrap();
        assert_eq!(resolved.phase, GitBackupPhase::Idle);
        assert_eq!(
            fs::read_to_string(ws.join("notes.txt")).unwrap(),
            "local version\n"
        );

        Workspace::reset();
    }

    #[test]
    fn t12_switch_isolation_and_queued_cancellation_release_pinned_session() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ws_a = tmp.path().join("a");
        let ws_b = tmp.path().join("b");
        fs::create_dir(&ws_b).unwrap();
        let pref = tmp.path().join("prefs.json");

        Workspace::open_at(
            ws_a.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();

        // Hold all MAX_BACKGROUND_OPS permits so the next queued op cannot start yet.
        let permits: Vec<_> = (0..MAX_BACKGROUND_OPS)
            .map(|_| TOKIO_RT.block_on(runtime::acquire_background_permit()).unwrap())
            .collect();

        // Start a typed async op (`start_sync_latest_fx_rates`): its session is pinned
        // synchronously BEFORE the future is polled or acquires a background permit.
        let queued_fx = start_sync_latest_fx_rates(None).unwrap();

        // Attempting to switch while `queued_fx` holds the pinned session must be rejected.
        let blocked = host
            .switch_workspace_to(&ws_b)
            .expect_err("switch must be blocked while async FX op pins session A");
        assert!(blocked.contains("Wait for the current workspace operation"));
        assert!(!ws_b.join("workspace.toml").exists());

        // Dropping the queued future aborts its Tokio task (AbortOnDrop) and releases the pin.
        drop(queued_fx);
        drop(permits);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&ws_b) {
                Ok(true) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                other => panic!("switch after cancelling queued FX op failed: {other:?}"),
            }
        }
        assert!(ws_b.join("workspace.toml").is_file());

        // Subsequent op runs strictly against session B.
        let status_b = futures_block_on(start_get_git_backup_status(None).unwrap()).unwrap();
        assert!(!status_b.repo_initialized);

        Workspace::reset();
    }

    #[test]
    fn t12_cancelling_waiter_during_blocking_worker_keeps_permit_held_until_worker_exits() {
        use std::sync::{Arc, Barrier};

        let _guard = lock_bridge();
        assert_eq!(runtime::available_background_permits(), MAX_BACKGROUND_OPS);

        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);

        let waiter = spawn_blocking_pinned_op(
            async move {
                tokio::task::spawn_blocking(move || {
                    entered_w.wait();
                    release_w.wait();
                    Ok::<u32, String>(7)
                })
                .await
                .map_err(|e| e.to_string())?
            },
            Ok,
        );

        // Wait until the blocking worker is actively executing inside `spawn_blocking`.
        entered.wait();
        assert_eq!(
            runtime::available_background_permits(),
            MAX_BACKGROUND_OPS - 1
        );

        // Cancel the outer waiter while the blocking worker is still running.
        drop(waiter);
        // Let Tokio process the outer task abort; the permit MUST stay held!
        TOKIO_RT.block_on(async {
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        });
        assert_eq!(
            runtime::available_background_permits(),
            MAX_BACKGROUND_OPS - 1,
            "dropping waiter must not release background permit while blocking worker is running"
        );

        // Let the blocking worker finish; permit must be released promptly.
        release.wait();
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime::available_background_permits() != MAX_BACKGROUND_OPS {
            assert!(
                Instant::now() < deadline,
                "background permit was not released after blocking worker exited"
            );
            thread::sleep(Duration::from_millis(10));
        }

        // Verify a panicking worker also releases its permit cleanly.
        let panic_waiter = spawn_blocking_pinned_op(
            async move {
                panic!("simulated worker panic");
                #[allow(unreachable_code)]
                Ok::<u32, String>(0)
            },
            Ok,
        );
        let err = futures_block_on(panic_waiter).unwrap_err();
        assert!(err.contains("terminated unexpectedly"));
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime::available_background_permits() != MAX_BACKGROUND_OPS {
            assert!(
                Instant::now() < deadline,
                "background permit was not released after worker panic"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn t12_cancelling_cancellable_fx_op_aborts_pending_await_skips_mutation_and_releases_pin_and_permit()
    {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        struct CancelFlag(Arc<AtomicBool>);
        impl Drop for CancelFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("fx-cancel");
        let pref = tmp.path().join("prefs.json");
        Workspace::open_at(
            ws.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();
        assert_eq!(runtime::available_background_permits(), MAX_BACKGROUND_OPS);

        let pinned = host.begin_async_op().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let post_await_mutated = Arc::new(AtomicBool::new(false));
        let cancelled_w = Arc::clone(&cancelled);
        let post_await_w = Arc::clone(&post_await_mutated);

        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel::<()>();

        let waiter = spawn_cancellable_pinned_op(
            async move {
                let _pinned = pinned;
                let _cancel_flag = CancelFlag(cancelled_w);
                let _ = started_tx.send(());
                // Simulate a pending network `.await` before the post-await price mutation.
                let _ = resume_rx.await;
                post_await_w.store(true, Ordering::SeqCst);
                Ok::<u32, String>(1)
            },
            Ok,
        );

        // Wait until the FX future has acquired its permit and parked at its network `.await`.
        TOKIO_RT
            .block_on(async { tokio::time::timeout(Duration::from_secs(5), started_rx).await })
            .expect("timed out waiting for cancellable FX op to start")
            .unwrap();
        assert_eq!(
            runtime::available_background_permits(),
            MAX_BACKGROUND_OPS - 1
        );
        assert!(
            host.switch_workspace_to(&ws)
                .unwrap_err()
                .contains("Wait for the current workspace operation")
        );

        // Cancel the waiter while the network `.await` is pending.
        drop(waiter);
        let _ = resume_tx.send(());

        // 1. Future is cancelled immediately and permit is restored.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !cancelled.load(Ordering::SeqCst)
            || runtime::available_background_permits() != MAX_BACKGROUND_OPS
        {
            assert!(
                Instant::now() < deadline,
                "cancelled FX future did not drop and release permit promptly"
            );
            thread::sleep(Duration::from_millis(5));
        }

        // 2. PinnedAsyncSession was released immediately: same-root switch succeeds!
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&ws) {
                Ok(false) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                other => panic!("same-root switch after FX cancellation failed: {other:?}"),
            }
        }

        // 3. Post-await mutation step was NEVER reached.
        assert!(
            !post_await_mutated.load(Ordering::SeqCst),
            "post-await price mutation must never execute after FX waiter cancellation"
        );

        Workspace::reset();
    }
}

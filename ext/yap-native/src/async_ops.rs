//! Typed FX and Git commands pin the session before returning a promise.
//! Git status reads coalesce per session. Other operations acquire a bounded
//! background slot and retain it for the lifetime of the actual work.

use std::future::Future;

use ledger_app::dto as app;
use nsh_core::{
    element::{JsHost, JsIn, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, Later, PropEnum, System, module},
};

use crate::{
    AbortOnDrop, Pending, TOKIO_RT, runtime,
    wire::SafeU64,
    workspace::{GitBackupStatus, WorkspaceSummary, read_git_status},
};

native_objects! {
    requests {
        /// Optional empty request object for `FX.syncLatestRates`.
        #[derive(Copy, Default)]
        pub struct SyncFxRatesRequestInput {}

        /// Input for `GitBackup.resolveConflict`.
        #[derive(Copy)]
        pub struct ResolveGitConflictInput { pub action: GitResolutionAction }
    }
}

native_objects! {
    /// One currency's synced FX quote result.
    from SyncedFxRate(dto: app::SyncedFxRateDto) {
        currency: String,
        #[prop(nullable)] rate: Option<String>,
        #[prop(nullable)] source: Option<String>,
    }

    /// Result returned by `FX.syncLatestRates`.
    try_from SyncFxRatesResult(dto: app::SyncFxRatesResultDto) {
        date: String,
        display_currency: String,
        price_file: String,
        #[prop(nullable)] provider: Option<String>,
        synced_count: u32,
        missing_currencies: Vec<String>,
        rates: Vec<SyncedFxRate>,
        snapshot_version: SafeU64 = SafeU64::new(dto.snapshot_version, "snapshotVersion")?,
        summary: WorkspaceSummary = dto.summary.try_into()?,
    }
}

// GitBackup Input DTOs

wire_object! {
    /// Input for `GitBackup.init`.
    #[derive(Copy, Default)]
    input InitGitBackupInput {
        allow_nested as "allowNested": bool = false,
    }
}

native_objects! {
    /// Input for `GitBackup.updateSettings`.
    into GitBackupSettingsInput(r => app::GitBackupSettingsDto) {
        enabled: bool,
        auto_commit_debounce_seconds: u32,
        auto_sync_interval_minutes: u32,
    }
}

native_enums! {
    /// Conflict resolution action for `GitBackup.resolveConflict`.
    GitResolutionAction(app::GitResolutionActionDto) {
        Merge,
        #[prop(rename = "keep-local")] KeepLocal,
        #[prop(rename = "use-remote")] UseRemote,
    }
}

pub(crate) enum Work {
    Cancellable,
    Blocking,
}

// Construct the host future on the caller thread: the session must already
// be pinned while this job is queued. Even an unpolled waiter owns the guard.
pub(crate) fn spawn_pinned<T: Send + 'static, D: Send + 'static>(
    kind: Work,
    inner: impl Future<Output = Result<D, String>> + Send + 'static,
    finish: impl FnOnce(D) -> Result<T, String> + Send + 'static,
) -> Pending<T> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let guard = AbortOnDrop(TOKIO_RT.spawn(async move {
        let permit = match runtime::acquire_background_permit().await {
            Ok(permit) => permit,
            Err(err) => {
                let _ = tx.send(Err(err));
                return;
            }
        };
        if tx.is_closed() {
            return;
        }
        let work = async move {
            let fetched = inner.await;
            // Aborting a Tokio task only takes effect at a yield. If the
            // response arrived in this poll, still skip a cancelled FX write.
            if tx.is_closed() {
                return;
            }
            let result = fetched.and_then(finish);
            drop(permit);
            let _ = tx.send(result);
        };
        match kind {
            Work::Cancellable => work.await,
            // A running Git subprocess must retain its permit and session.
            Work::Blocking => drop(TOKIO_RT.spawn(work)),
        }
    }));
    Box::pin(async move {
        let _guard = guard;
        rx.await
            .map_err(|_| "async operation worker terminated unexpectedly".to_owned())?
    })
}

fn sync_fx(host: &ledger_app::WorkspaceHost) -> Pending<SyncFxRatesResult> {
    let session = host.begin_async_op();
    spawn_pinned(
        Work::Cancellable,
        async move { session?.prepare_fx_sync().await },
        |apply| apply()?.try_into(),
    )
}

pub(crate) fn git_write(
    operation: impl Future<Output = Result<app::GitBackupStatusDto, String>> + Send + 'static,
) -> Pending<GitBackupStatus> {
    spawn_pinned(Work::Blocking, operation, GitBackupStatus::try_from)
}

host_methods! {
    /// Typed in-process FX rate synchronization module exported to TSX.
    FX(host);
    /// Fetch and persist latest FX rates for workspace currencies on the background runtime.
    fn sync_latest_rates(request: Option<SyncFxRatesRequestInput>) -> Later<SyncFxRatesResult> => {
        let _ = request;
        sync_fx(&host)
    };
}

host_methods! {
    /// Typed in-process Git backup & sync module exported to TSX.
    GitBackup(host);
    /// Inspect Git backup status on the background runtime (coalesced per session).
    fn get_status() -> Later<GitBackupStatus> => read_git_status(&host)?;
    /// Initialize a Git backup repository in the active workspace.
    fn init(input: Option<InitGitBackupInput>) -> Later<GitBackupStatus> =>
        git_write(host.init_git_backup(input.unwrap_or_default().allow_nested));
    /// Update persisted Git backup settings for the active workspace.
    fn update_settings(input: GitBackupSettingsInput) -> Later<GitBackupStatus> =>
        git_write(host.update_git_backup_settings(input.into()));
    /// Commit pending changes and synchronize with the configured Git remote.
    fn sync_now() -> Later<GitBackupStatus> => git_write(host.sync_git_backup_now());
    /// Resolve a diverged Git backup state using the chosen resolution strategy.
    fn resolve_conflict(input: ResolveGitConflictInput) -> Later<GitBackupStatus> =>
        git_write(host.resolve_git_conflict(input.action.into()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        runtime::MAX_BACKGROUND_OPS,
        tests::{TestBridge, assert_pinned, futures_block_on, switch_when_idle, wait_until},
        workspace::{GitBackupPhase, Workspace},
    };
    use nsh_core::element::from_json;
    use serde_json::json;
    use std::{fs, sync::mpsc, time::Duration};

    #[test]
    fn t12_input_validation_rejects_unknown_keys_null_defaults_and_bad_actions() {
        check_input!(SyncFxRatesRequestInput, {}; extra: 1);
        let init = check_input!(InitGitBackupInput, {}; allowNested: null; extra: true);
        assert!(!init.allow_nested);
        let explicit: InitGitBackupInput = from_json(&json!({ "allowNested": true })).unwrap();
        assert!(explicit.allow_nested);

        let settings = check_input! { GitBackupSettingsInput, {
            "enabled": true,
            "autoCommitDebounceSeconds": 20,
            "autoSyncIntervalMinutes": 5,
        };
            extra: 1;
        };
        assert!(settings.enabled);
        assert_eq!(settings.auto_commit_debounce_seconds, 20);
        assert_eq!(settings.auto_sync_interval_minutes, 5);

        for (label, action) in [
            ("merge", GitResolutionAction::Merge),
            ("keep-local", GitResolutionAction::KeepLocal),
            ("use-remote", GitResolutionAction::UseRemote),
        ] {
            let input: ResolveGitConflictInput = from_json(&json!({ "action": label })).unwrap();
            assert_eq!(input.action, action);
        }
        check_input! { ResolveGitConflictInput, { "action": "merge" };
            action: "force";
            extra: true;
        };
    }

    #[test]
    fn t12_fx_sync_offline_empty_and_invalid_workspace_error_release_session_pin() {
        let tmp = TestBridge::new();
        let (host, ws_b) = tmp.empty_pair();
        let ws_a = host.current_root().unwrap();
        let session = host.begin_async_op().unwrap();
        let apply = TOKIO_RT.block_on(session.prepare_fx_sync()).unwrap();
        assert!(host.switch_workspace_to(&ws_b).is_err());
        drop(apply);
        assert!(!host.switch_workspace_to(&ws_a).unwrap());

        // 1. Fresh single-currency workspace completes offline with 0 foreign currencies.
        let res = futures_block_on(sync_fx(&host)).unwrap();
        assert_eq!(res.display_currency, "CNY");
        assert_eq!(res.synced_count, 0);
        assert!(res.rates.is_empty());
        assert!(res.missing_currencies.is_empty());
        assert_eq!(res.snapshot_version, res.summary.snapshot_version);

        // 2. Corrupt workspace -> fails cleanly before any network I/O and releases session pin.
        fs::write(ws_a.join("accounts.toml"), "broken = [").unwrap();
        let reloaded = Workspace::reload(System::default()).unwrap();
        assert!(!reloaded.health.is_valid);

        let err = futures_block_on(sync_fx(&host)).unwrap_err();
        assert!(
            err.contains("invalid") || err.contains("locked"),
            "got: {err}"
        );

        // Session pin was released: immediate switch to ws_b succeeds.
        switch_when_idle(&host, &ws_b);
    }

    #[test]
    fn t12_git_backup_lifecycle_local_bare_remote_and_conflict_status() {
        let tmp = TestBridge::new();
        let ws = tmp.git_conflict();
        let host = crate::ensure_host(None).unwrap();
        let resolve = host.resolve_git_conflict(app::GitResolutionActionDto::KeepLocal);
        let resolved = futures_block_on(git_write(resolve)).unwrap();
        assert_eq!(resolved.phase, GitBackupPhase::Idle);
        assert!(!resolved.mutations_locked);
        assert!(Workspace::get_writable(System::default()).unwrap());
        assert_eq!(
            fs::read_to_string(ws.join("notes.txt")).unwrap(),
            "local version\n"
        );
    }

    #[test]
    fn t12_switch_isolation_and_queued_cancellation_release_pinned_session() {
        let tmp = TestBridge::new();
        let (host, ws_b) = tmp.empty_pair();

        // Hold all MAX_BACKGROUND_OPS permits so the next queued op cannot start yet.
        let permits: Vec<_> = (0..MAX_BACKGROUND_OPS)
            .map(|_| {
                TOKIO_RT
                    .block_on(runtime::acquire_background_permit())
                    .unwrap()
            })
            .collect();

        // Construction pins A even before the first poll or background permit.
        let queued_fx = sync_fx(&host);
        assert_pinned(&host, &ws_b);

        drop(queued_fx);
        drop(permits);

        switch_when_idle(&host, &ws_b);

        // Subsequent op runs strictly against session B.
        let status_b = futures_block_on(read_git_status(&host).unwrap()).unwrap();
        assert!(!status_b.repo_initialized);
    }

    fn wait_for_permits() {
        wait_until(|| runtime::available_background_permits() == MAX_BACKGROUND_OPS);
    }

    const TIMEOUT: Duration = Duration::from_secs(5);

    #[test]
    fn t12_cancelling_waiter_during_blocking_worker_keeps_permit_held_until_worker_exits() {
        let tmp = TestBridge::new();
        let (host, other) = tmp.empty_pair();
        let pinned = host.begin_async_op().unwrap();
        assert_eq!(runtime::available_background_permits(), MAX_BACKGROUND_OPS);

        // Bounded waits also release the worker if an assertion fails.
        let (entered, ready) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        let waiter = spawn_pinned(
            Work::Blocking,
            async move {
                tokio::task::spawn_blocking(move || {
                    let _session = pinned;
                    entered.send(()).unwrap();
                    resume.recv_timeout(TIMEOUT).unwrap();
                    Ok::<u32, String>(7)
                })
                .await
                .map_err(|e| e.to_string())?
            },
            Ok,
        );

        ready.recv_timeout(TIMEOUT).unwrap();
        let occupied = MAX_BACKGROUND_OPS - 1;
        assert_eq!(runtime::available_background_permits(), occupied);

        // Cancellation cannot release either the permit or the session while Git runs.
        drop(waiter);
        assert_eq!(runtime::available_background_permits(), occupied);
        assert_pinned(&host, &other);
        release.send(()).unwrap();
        wait_for_permits();

        switch_when_idle(&host, &other);
    }

    #[test]
    fn panicking_git_worker_releases_its_permit() {
        let _bridge = TestBridge::new();
        let panic_waiter = spawn_pinned::<(), ()>(
            Work::Blocking,
            async { panic!("simulated worker panic") },
            Ok,
        );
        let err = futures_block_on(panic_waiter).unwrap_err();
        assert!(err.contains("terminated unexpectedly"));
        wait_for_permits();
    }

    #[test]
    fn cancelled_fx_never_applies_a_late_response() {
        let tmp = TestBridge::new();
        let (host, other) = tmp.empty_pair();

        for same_poll in [false, true] {
            let session = host.begin_async_op().unwrap();
            let (started, ready) = mpsc::channel();
            let (resume, response) = mpsc::channel();
            let (write, applied) = mpsc::channel();
            let task = spawn_pinned(
                Work::Cancellable,
                async move {
                    started.send(()).unwrap();
                    if same_poll {
                        // Simulate a response arriving before this poll yields.
                        response.recv_timeout(TIMEOUT).unwrap();
                    } else {
                        // A suspended download must be aborted, releasing the pin.
                        std::future::pending::<()>().await;
                    }
                    Ok(session)
                },
                move |_session| {
                    write.send(()).unwrap();
                    Ok(())
                },
            );

            ready.recv_timeout(TIMEOUT).unwrap();
            assert_eq!(
                runtime::available_background_permits(),
                MAX_BACKGROUND_OPS - 1
            );
            assert_pinned(&host, &other);
            drop(task);
            if same_poll {
                resume.send(()).unwrap();
            }
            assert_eq!(
                applied.recv_timeout(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Disconnected)
            );
            wait_for_permits();
            assert!(
                !host
                    .switch_workspace_to(&host.current_root().unwrap())
                    .unwrap()
            );
        }
    }
}

use super::*;
use crate::{
    async_ops::git_write,
    budgets::Budgets,
    register::Register,
    transactions::{History, MutationResult, Transactions},
    workspace::{Workspace, WorkspaceAppEvent, read_git_status},
};
use nsh_core::prelude::System;
use std::{
    fs,
    sync::Barrier,
    thread,
    time::{Duration, Instant},
};

fn init_with_explicit_override(
    data: PathBuf,
    config: Option<PathBuf>,
    workspace: Option<PathBuf>,
) -> HostResult {
    let config = config.unwrap_or_else(|| data.clone());
    let key = InitKey::ExplicitOverride {
        config_dir: config.clone(),
        data_dir: data.clone(),
        workspace_override: workspace.clone(),
    };
    bridge_mut().open(key, |sink| {
        WorkspaceHost::open_default_with_override(config, data, workspace, sink)
    })
}

/// Serialize the process-wide bridge and stop its watcher **before**
/// removing the workspace, including during a failed assertion.
pub(crate) struct TestBridge {
    dir: tempfile::TempDir,
    _lock: std::sync::MutexGuard<'static, ()>,
}

impl TestBridge {
    pub(crate) fn new() -> Self {
        static LOCK: Mutex<()> = Mutex::new(());
        let lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        Workspace::reset();
        Self {
            dir: tempfile::tempdir().unwrap(),
            _lock: lock,
        }
    }

    pub(crate) fn path(&self) -> &Path {
        self.dir.path()
    }

    pub(crate) fn baseline(&self) -> (PathBuf, PathBuf) {
        let (root, second) = baseline_roots(&self.dir);
        open_ledger(&root, &self.path().join("prefs.json"));
        (root, second)
    }

    /// Paths for switch tests. Some need to subscribe before the first open.
    pub(crate) fn paths(&self) -> (PathBuf, PathBuf, PathBuf) {
        let second = self.path().join("second");
        fs::create_dir(&second).unwrap();
        (
            self.path().join("first"),
            second,
            self.path().join("prefs.json"),
        )
    }

    pub(crate) fn invalid_target(&self) -> PathBuf {
        let invalid = self.path().join("not-a-workspace");
        fs::create_dir(&invalid).unwrap();
        fs::write(invalid.join("notes.txt"), "not a ledger").unwrap();
        invalid
    }

    pub(crate) fn empty_pair(&self) -> (Arc<WorkspaceHost>, PathBuf) {
        let (first, second, prefs) = self.paths();
        open_ledger(&first, &prefs);
        (ensure_host(None).unwrap(), second)
    }

    pub(crate) fn check_restore_warning(&self) {
        let config = self.path().join("config");
        fs::create_dir_all(&config).unwrap();
        fs::write(config.join("last-workspace.json"), "not valid json").unwrap();
        init_with_explicit_override(self.path().join("data"), Some(config), None).unwrap();
        let warning = Workspace::take_restore_warning().expect("invalid preferences");
        assert!(warning.contains("Could not reopen the last workspace"));
        assert!(Workspace::take_restore_warning().is_none());
    }

    /// Create divergent commits on a private bare remote and two local clones.
    /// Both resolutions must release the same write lock.
    pub(crate) fn git_conflict(&self) -> PathBuf {
        use crate::workspace::GitBackupPhase;
        use ledger_app::dto::{GitBackupSettingsDto, GitResolutionActionDto};

        fn git(dir: &Path, args: &[&str]) {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .env(
                    "GIT_CONFIG_GLOBAL",
                    if cfg!(windows) { "NUL" } else { "/dev/null" },
                )
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .expect("launch git");
            assert!(
                output.status.success(),
                "git {args:?} in {}: {}",
                dir.display(),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        fn identity(dir: &Path) {
            git(dir, &["config", "user.name", "Yap Test"]);
            git(dir, &["config", "user.email", "yap-test@example.invalid"]);
            git(dir, &["config", "commit.gpgsign", "false"]);
            git(dir, &["config", "tag.gpgsign", "false"]);
        }

        let ws = self.path().join("ws");
        let peer = self.path().join("peer");
        git(self.path(), &["init", "--bare", "remote.git"]);
        open_ledger(&ws, &self.path().join("prefs.json"));
        assert!(Workspace::get_writable(System::default()).unwrap());
        let host = ensure_host(None).unwrap();
        let initial = futures_block_on(read_git_status(&host).unwrap()).unwrap();
        assert!(!initial.repo_initialized);
        assert_eq!(initial.phase, GitBackupPhase::Disabled);
        let initialized = futures_block_on(git_write(host.init_git_backup(true))).unwrap();
        assert!(initialized.repo_initialized);
        assert!(initialized.status_version.0 >= initial.status_version.0);
        identity(&ws);
        let remote = self.path().join("remote.git");
        git(&ws, &["remote", "add", "origin", remote.to_str().unwrap()]);

        let settings = GitBackupSettingsDto {
            enabled: true,
            auto_commit_debounce_seconds: 15,
            auto_sync_interval_minutes: 5,
        };
        let update = git_write(host.update_git_backup_settings(settings.clone()));
        assert_eq!(futures_block_on(update).unwrap().settings, settings.into());
        git(&ws, &["add", "-A"]);
        git(&ws, &["commit", "-m", "initial ledger"]);
        git(&ws, &["push", "-u", "origin", "HEAD"]);
        let sync = || futures_block_on(git_write(host.sync_git_backup_now())).unwrap();
        let synced = sync();
        assert_eq!(synced.phase, GitBackupPhase::Idle);
        assert_eq!((synced.ahead, synced.behind), (0, 0));
        assert!(Workspace::get_writable(System::default()).unwrap());

        let merge = git_write(host.resolve_git_conflict(GitResolutionActionDto::Merge));
        assert!(!futures_block_on(merge).unwrap_err().is_empty());

        git(self.path(), &["clone", "remote.git", "peer"]);
        identity(&peer);
        for (dir, side) in [(&peer, "remote"), (&ws, "local")] {
            fs::write(dir.join("notes.txt"), format!("{side} version\n")).unwrap();
            git(dir, &["add", "notes.txt"]);
            git(dir, &["commit", "-m", side]);
        }
        git(&peer, &["push", "origin", "HEAD"]);
        let diverged = sync();
        assert_eq!(diverged.phase, GitBackupPhase::DivergedConflict);
        assert!(diverged.divergence.is_some());
        assert!(diverged.mutations_locked);
        assert!(!Workspace::get_writable(System::default()).unwrap());
        ws
    }
}

impl Drop for TestBridge {
    fn drop(&mut self) {
        Workspace::reset();
    }
}

#[track_caller]
pub(crate) fn wait_until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for background work"
        );
        thread::sleep(Duration::from_millis(5));
    }
}

#[track_caller]
pub(crate) fn assert_pinned(host: &WorkspaceHost, path: &Path) {
    let err = host.switch_workspace_to(path).unwrap_err();
    assert!(
        err.contains("Wait for the current workspace operation"),
        "{err}"
    );
    assert!(!path.join("workspace.toml").exists());
    assert!(!path.join(".git").exists());
}

#[track_caller]
pub(crate) fn switch_when_idle(host: &WorkspaceHost, path: &Path) {
    wait_until(|| match host.switch_workspace_to(path) {
        Ok(switched) => {
            assert!(switched);
            true
        }
        Err(err) => {
            assert!(
                err.contains("Wait for the current workspace operation"),
                "{err}"
            );
            false
        }
    });
    assert!(path.join("workspace.toml").is_file());
}

pub(crate) fn version() -> u64 {
    Workspace::get_snapshot_version(System::default())
        .unwrap()
        .0
}

pub(crate) fn assert_stale(expected: u64, result: Result<MutationResult, String>) {
    assert!(result.unwrap_err().contains("STALE_SNAPSHOT"));
    assert_eq!(version(), expected);
}

pub(crate) fn enter_lkg(root: &Path) {
    fs::write(root.join("workspace.toml"), b"[").unwrap();
    let health = Workspace::reload(System::default()).unwrap().health;
    assert!(!health.is_valid);
    assert!(health.using_lkg);
    assert!(health.mutations_locked);
}

pub(crate) fn open_ledger(root: &Path, prefs: &Path) {
    Workspace::open_at(
        root.display().to_string(),
        Some("CNY".into()),
        Some(prefs.display().to_string()),
    )
    .unwrap();
}

pub(crate) fn switch_to(path: &Path) -> Result<WorkspaceSwitchOutcome, String> {
    let future = start_switch_workspace_outcome(Some(path.display().to_string()), None)?;
    futures_block_on(future)
}

pub(crate) fn switch_and_check(target: &Path) {
    let previous = active_generation();
    assert_eq!(switch_to(target).unwrap(), WorkspaceSwitchOutcome::Switched);
    assert!(active_generation() > previous);
    assert_root(target);
}

fn assert_root(expected: &Path) {
    let summary = Workspace::get_summary(System::default()).unwrap();
    assert_eq!(
        Path::new(&summary.workspace_path).canonicalize().unwrap(),
        expected.canonicalize().unwrap()
    );
}

/// A real event hub subscription. Check the full wire payload for every
/// current event, including those received while waiting for the watcher.
pub(crate) struct Events {
    id: u64,
    rx: UnboundedReceiver<QueuedEvent>,
}

impl Events {
    pub(crate) fn listen() -> Self {
        let (id, rx) = EVENT_HUB.register();
        Self { id, rx }
    }

    pub(crate) fn unsubscribe(&self) {
        EVENT_HUB.unregister(self.id);
    }

    pub(crate) fn assert_empty(&mut self) {
        assert!(
            self.rx.try_recv().is_err(),
            "unsubscribed VM received an event"
        );
    }

    fn decode(queued: QueuedEvent) -> Option<WorkspaceAppEvent> {
        if queued.generation != active_generation() {
            return None;
        }
        let expected = serde_json::json!(queued.event);
        let event = WorkspaceAppEvent::try_from(queued.event).unwrap();
        assert_eq!(nsh_core::element::to_json(&event).unwrap(), expected);
        Some(event)
    }

    pub(crate) fn drain(&mut self) -> Vec<WorkspaceAppEvent> {
        std::iter::from_fn(|| self.rx.try_recv().ok())
            .filter_map(Self::decode)
            .collect()
    }

    pub(crate) fn wait_validity(&mut self, valid: bool) {
        TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let queued = tokio::time::timeout_at(deadline, self.rx.recv())
                    .await
                    .expect("validity event timeout")
                    .expect("event channel closed");
                if let Some(WorkspaceAppEvent::ValidityChanged(health)) = Self::decode(queued)
                    && health.is_valid == valid
                {
                    return;
                }
            }
        });
    }

    pub(crate) fn check_watcher(&mut self, root: &Path) {
        let path = root.join("workspace.toml");
        let original = fs::read(&path).unwrap();
        fs::write(&path, b"[").unwrap();
        self.wait_validity(false);
        fs::write(&path, original).unwrap();
    }

    pub(crate) fn publish(generation: u64, snapshot_version: u64) {
        EVENT_HUB.publish(QueuedEvent {
            generation,
            event: AppEvent::SnapshotPublished(ledger_app::SnapshotPublishedEvent {
                snapshot_version,
            }),
        });
    }

    pub(crate) fn saw_snapshot(&mut self, version: u64) -> bool {
        self.drain().into_iter().any(|event| {
            matches!(event,
                WorkspaceAppEvent::SnapshotPublished(s) if s.snapshot_version.0 == version)
        })
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        self.unsubscribe();
    }
}

include!("../../../tests/fixtures/nsh.rs");

#[test]
fn baseline_typed_modules_read_the_same_ledger_and_switch_to_b() {
    let tmp = TestBridge::new();
    let (_, second) = tmp.baseline();
    let a = Workspace::reload(System::default()).unwrap();
    assert_eq!(a.tx_count, 4);
    let page = invoke!(Register::query_register, {
        "filter": {},
        "sortDirection": "asc",
        "offset": 0,
        "limit": 10
    });
    assert_eq!(page.snapshot_version, a.snapshot_version);
    let transaction = |index: usize| page.rows[index].transaction.as_ref().unwrap();
    assert_eq!(transaction(0).postings[0].currency, "USD");
    assert_eq!(transaction(1).id.0, 2);
    assert_eq!(transaction(2).id.0, 1);
    assert!(page.rows[3].balance_assertion.as_ref().unwrap().passed);
    assert_eq!(transaction(4).postings[1].payee.as_deref(), Some("B"));
    let allocations = Budgets::get_allocations(None, System::default()).unwrap();
    assert_eq!(allocations[0].to_envelope_name.as_deref(), Some("Meals"));
    switch_and_check(&second);
    let b = Workspace::get_summary(System::default()).unwrap();
    assert_eq!(b.tx_count, 0);
    assert!(b.snapshot_version.0 < a.snapshot_version.0);
}

// Both runtime workers stop before polling any of the operations under test.
// The same barrier releases them on drop, including during unwinding.
struct PausedWorkers {
    gate: Arc<Barrier>,
    workers: [tokio::task::JoinHandle<()>; 2],
}

impl PausedWorkers {
    fn start() -> Self {
        let gate = Arc::new(Barrier::new(3));
        let workers = std::array::from_fn(|_| {
            let gate = gate.clone();
            TOKIO_RT.spawn(async move {
                gate.wait();
                gate.wait();
            })
        });
        gate.wait();
        Self { gate, workers }
    }
}

impl Drop for PausedWorkers {
    fn drop(&mut self) {
        self.gate.wait();
        for worker in &mut self.workers {
            TOKIO_RT.block_on(worker).unwrap();
        }
        // Give aborted tasks a chance to run their destructors.
        for _ in 0..4 {
            TOKIO_RT.block_on(TOKIO_RT.spawn(async {})).unwrap();
        }
    }
}

#[test]
fn init_is_idempotent_and_retargets_between_temp_dirs() {
    let tmp = TestBridge::new();
    let init = |name: &str| init_with_explicit_override(tmp.path().join(name), None, None).unwrap();
    let a = init("a");
    assert!(Arc::ptr_eq(&a, &init("a")));
    let b = init("b");
    assert!(!Arc::ptr_eq(&a, &b));
    assert_root(&tmp.path().join("b/workspace"));
}

#[test]
fn typed_read_write_and_undo_in_temp_workspace() {
    let tmp = TestBridge::new();
    let (root, _, pref) = tmp.paths();
    open_ledger(&root, &pref);
    let summary = Workspace::get_summary(System::default()).unwrap();
    let v0 = summary.snapshot_version.0;
    assert!(!summary.can_undo);

    let upsert = invoke!(Transactions::upsert, {
        "expectedVersion": v0,
        "input": {
            "id": null,
            "date": "2026-12-20",
            "kind": "standard",
            "status": "cleared",
            "project": null,
            "tags": ["coffee"],
            "memo": "Morning espresso",
            "postings": [
                { "account": "Expenses:Food", "amount": "28.50", "currency": "CNY", "memo": null },
                { "account": "Assets:Cash", "amount": "-28.50", "currency": "CNY", "memo": null }
            ]
        }
    });
    assert!(upsert.snapshot_version.0 > v0);

    assert!(Workspace::get_summary(System::default()).unwrap().can_undo);

    let undo = History::undo(System::default()).unwrap();
    assert!(undo.applied);

    let after_undo = Workspace::get_summary(System::default()).unwrap();
    assert!(!after_undo.can_undo);
    assert!(after_undo.can_redo);
}

#[test]
fn external_modification_emits_event_through_bridge_sink() {
    let tmp = TestBridge::new();
    let mut events = Events::listen();
    let root = tmp.path().join("watched");
    open_ledger(&root, &tmp.path().join("last-workspace.json"));
    events.check_watcher(&root);
}

#[test]
fn switch_workspace_and_async_git_backup_status_run_on_tokio_runtime() {
    let tmp = TestBridge::new();
    let (host, second) = tmp.empty_pair();

    // Drive the returned futures WITHOUT an ambient Tokio runtime to prove
    // TOKIO_RT supplies the reactor.
    let status_fut = read_git_status(&host).unwrap();
    let status = futures_block_on(status_fut).unwrap();
    assert!(!status.repo_initialized);

    switch_and_check(&second);

    assert_eq!(
        switch_to(&second).unwrap(),
        WorkspaceSwitchOutcome::SameRoot
    );

    assert_root(&second);
}

#[test]
fn restore_warning_is_consumed_once() {
    let tmp = TestBridge::new();
    tmp.check_restore_warning();
}

#[test]
fn b1_sync_start_pins_before_first_poll_and_blocks_immediate_switch() {
    let tmp = TestBridge::new();
    let (host, ledger_b) = tmp.empty_pair();
    let ledger_a = host.current_root().unwrap();

    let paused = PausedWorkers::start();
    let queued = git_write(host.init_git_backup(true));
    assert_pinned(&host, &ledger_b);
    drop(paused);
    let init_result = futures_block_on(queued);
    assert!(!ledger_b.join(".git").exists());
    assert!(!ledger_b.join("workspace.toml").exists());
    if let Ok(status) = init_result {
        assert!(status.repo_initialized);
        assert!(ledger_a.join(".git").exists());
    }
}

#[test]
fn b2_dropping_queued_future_aborts_task_and_stale_events_cannot_reach_new_ledger() {
    let tmp = TestBridge::new();
    let (ledger_a, ledger_b, pref_a) = tmp.paths();
    let pref_b = tmp.path().join("pref-b.json");

    let mut events = Events::listen();
    open_ledger(&ledger_a, &pref_a);
    let gen_a = active_generation();

    let saturation = PausedWorkers::start();

    // Cancel before the first poll, leaving a stale A event in the queue.
    let retired = ensure_host(None).unwrap();
    drop(git_write(retired.init_git_backup(true)));
    Events::publish(gen_a, 9999);

    // Retire A and open B while workers are still blocked.
    Workspace::reset();
    open_ledger(&ledger_b, &pref_b);
    assert!(active_generation() > gen_a);

    // Unblock workers so Tokio drops the aborted task.
    drop(saturation);

    assert!(!ledger_a.join(".git").exists());
    assert!(!ledger_b.join(".git").exists());

    // Even a retained handle can only publish to its original session.
    let late = retired.reload_workspace().unwrap().snapshot_version;
    let queued = events.drain();
    assert!(!queued.iter().any(|event| matches!(event,
        WorkspaceAppEvent::SnapshotPublished(s) if s.snapshot_version.0 == 9999 || s.snapshot_version.0 == late
    )), "retired event from A reached B: {queued:?}");
    events.check_watcher(&ledger_b);
}

#[test]
fn b2b_dropping_switch_future_still_advances_generation_and_updates_cache_key() {
    let tmp = TestBridge::new();
    let (ledger_a, ledger_b, pref) = tmp.paths();

    open_ledger(&ledger_a, &pref);
    let gen_before = active_generation();

    // Dropping the waiter cannot cancel an already dispatched switch.
    drop(start_switch_workspace_outcome(Some(ledger_b.display().to_string()), None).unwrap());
    wait_until(|| active_generation() > gen_before);
    assert_root(&ledger_b);

    open_ledger(&ledger_a, &pref);
    assert_root(&ledger_a);
}

#[test]
fn b3_open_at_reopens_after_switch_and_failed_open_blocks_default_fallback() {
    let tmp = TestBridge::new();
    let (ledger_a, ledger_b, pref) = tmp.paths();

    open_ledger(&ledger_a, &pref);
    switch_and_check(&ledger_b);
    open_ledger(&ledger_a, &pref);
    assert_root(&ledger_a);

    // A failed explicit open must never silently fall back to the default ledger.
    let invalid_file = tmp.path().join("not-a-directory");
    fs::write(&invalid_file, "plain file").unwrap();

    let path = invalid_file.display().to_string();
    let err = Workspace::open_at(path, None, Some(pref.display().to_string())).unwrap_err();
    assert!(!err.is_empty());
    assert!(Workspace::get_summary(System::default()).is_err());
    assert!(Workspace::get_git_backup_status(System::default()).is_err());
    assert!(start_switch_workspace_outcome(Some(ledger_b.display().to_string()), None).is_err());
    assert!(Workspace::take_restore_warning().is_none());

    open_ledger(&ledger_a, &pref);
    assert_root(&ledger_a);
}

#[test]
fn b3_preserves_trailing_spaces_in_paths_across_open_and_switch() {
    let tmp = TestBridge::new();
    let spaced = tmp.path().join("book ");
    let trimmed_sibling = tmp.path().join("book");
    fs::create_dir(&spaced).unwrap();
    let second = tmp.path().join("second ");
    fs::create_dir(&second).unwrap();
    let pref = tmp.path().join("pref .json");

    open_ledger(&spaced, &pref);
    assert!(spaced.join("workspace.toml").is_file());
    assert!(!trimmed_sibling.exists());
    assert_root(&spaced);

    // Blank path is rejected cleanly without touching `second`.
    assert!(start_switch_workspace_outcome(Some("   ".to_owned()), None).is_err());
    assert!(fs::read_dir(&second).unwrap().next().is_none());

    // Switching to a trailing-space path preserves it intact and persists prefs.
    switch_and_check(&second);
    assert!(second.join("workspace.toml").is_file());
    assert!(!tmp.path().join("second").exists());
    assert!(pref.is_file());
}

#[test]
fn b4_explicit_override_init_is_isolated_from_environment() {
    let tmp = TestBridge::new();
    let data_dir = tmp.path().join("data");
    let override_dir = tmp.path().join("explicit-override");

    init_with_explicit_override(data_dir.clone(), None, None).unwrap();
    assert_root(&data_dir.join("workspace"));
    init_with_explicit_override(data_dir, None, Some(override_dir.clone())).unwrap();
    assert_root(&override_dir);
}

#[test]
fn t02_switch_workspace_outcome_distinguishes_cancelled_same_root_switched_and_blank() {
    use nsh_core::element::PropEnum;

    let tmp = TestBridge::new();
    let (first, second, pref) = tmp.paths();

    use WorkspaceSwitchOutcome::{Cancelled, SameRoot, Switched};
    for (outcome, name) in [
        (Switched, "switched"),
        (Cancelled, "cancelled"),
        (SameRoot, "same_root"),
    ] {
        assert_eq!(outcome.js_name(), name);
    }

    // Cancelled (`None`) before any host is initialized must NOT initialize a host or bump generation.
    let check_cancelled = || {
        let before = active_generation();
        let cancelled = start_switch_workspace_outcome(None, None).unwrap();
        assert_eq!(futures_block_on(cancelled).unwrap(), Cancelled);
        assert_eq!(active_generation(), before);
    };
    check_cancelled();
    assert!(matches!(
        *BRIDGE.read().unwrap(),
        BridgeState::Uninitialized
    ));

    open_ledger(&first, &pref);
    let gen_a = active_generation();

    // Cancelled (`None`) on an active host must NOT quiesce, bump generation, or write preference.
    check_cancelled();
    assert!(!pref.exists());

    // Blank string is rejected explicitly (distinct from `None` / cancelled).
    let blank_err = start_switch_workspace_outcome(Some("   ".to_owned()), None)
        .err()
        .expect("blank path must be rejected");
    assert!(blank_err.contains("cannot be empty"));

    // Same-root resolves to `same_root` without advancing generation.
    assert_eq!(switch_to(&first).unwrap(), WorkspaceSwitchOutcome::SameRoot);
    assert_eq!(active_generation(), gen_a);
    assert!(pref.is_file());

    // Different valid target resolves to `switched` and advances generation.
    switch_and_check(&second);
}

#[test]
fn t02_switch_rollback_preserves_quiesce_changes_and_generation_isolation() {
    let tmp = TestBridge::new();
    let (first, second, pref) = tmp.paths();
    let invalid = tmp.invalid_target();

    let mut events = Events::listen();
    open_ledger(&first, &pref);
    let gen_a = active_generation();
    let v0 = version();
    events.drain();

    // Rollback must read an external edit and deliver its snapshot.
    write_april(&first);
    assert!(switch_to(&invalid).is_err());
    assert_eq!(active_generation(), gen_a);

    let after_fail = Workspace::get_summary(System::default()).unwrap();
    let v1 = after_fail.snapshot_version.0;
    assert_eq!(after_fail.tx_count, 1);
    assert!(v1 > v0);

    assert!(events.saw_snapshot(v1), "missing snapshot after rollback");

    // A same-root rollback must also publish external invalidation.
    let manifest = first.join("workspace.toml");
    let original_manifest = fs::read(&manifest).unwrap();
    fs::write(&manifest, b"[").unwrap();
    assert_eq!(switch_to(&first).unwrap(), WorkspaceSwitchOutcome::SameRoot);
    assert_eq!(active_generation(), gen_a);

    let invalid_health = Workspace::get_health(System::default()).unwrap();
    assert!(!invalid_health.is_valid);

    assert!(
        events.drain().into_iter().any(|event| matches!(event,
            WorkspaceAppEvent::ValidityChanged(h) if !h.is_valid
        )),
        "missing invalid health after same-root rollback"
    );

    // A continues watching after rollback.
    fs::write(&manifest, &original_manifest).unwrap();
    events.wait_validity(true);

    // Successful switch drops late events from A and starts B's watcher.
    switch_and_check(&second);
    Events::publish(gen_a, 7777);
    assert!(!events.saw_snapshot(7777));
    events.check_watcher(&second);
}

// Exercise the bridge from outside a Tokio runtime, as in QuickJS.
pub(crate) use futures_executor::block_on as futures_block_on;

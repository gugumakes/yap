use super::*;
use crate::service::workspace_summary;
use crate::tests::{observe, open_host, open_with_sink, write_april};
use std::sync::{mpsc, Barrier};
use std::thread;
use std::time::Instant;
use tempfile::TempDir;

fn snapshot(snapshot_version: u64) -> AppEvent {
    AppEvent::SnapshotPublished(SnapshotPublishedEvent { snapshot_version })
}

fn next_validity(rx: &mpsc::Receiver<AppEvent>) -> AppEvent {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let event = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("watcher did not publish validity");
        if matches!(event, AppEvent::ValidityChanged(_)) {
            return event;
        }
    }
}

fn aud_workspace(dir: &TempDir) -> (WorkspaceHost, PathBuf, PathBuf) {
    let root = dir.path().join("first");
    let pref = dir.path().join("config/last-workspace.json");
    let host = WorkspaceHost::open_at(&root, "AUD", pref.clone(), Arc::new(NoopEventSink)).unwrap();
    (host, root, pref)
}

#[test]
fn switches_in_place_releases_old_lock_and_restores_choice_after_restart() {
    let tmp = TempDir::new().unwrap();
    let (desktop, first, preference) = aud_workspace(&tmp);
    let second = tmp.path().join("第二个账本");
    assert!(restore_workspace(&preference).unwrap().is_none());

    fs::create_dir(&second).unwrap();
    assert!(desktop.switch_workspace_to(&second).unwrap());
    assert_eq!(
        desktop.get_workspace_summary().unwrap().display_currency,
        "CNY"
    );
    assert!(WorkspaceManager::open(&second).is_err());
    assert!(WorkspaceManager::open(&first).is_ok());

    assert!(desktop.switch_workspace_to(&first).unwrap());
    assert!(desktop.switch_workspace_to(&second).unwrap());
    assert!(!desktop.switch_workspace_to(&second.join(".")).unwrap());
    drop(desktop);

    let restored = restore_workspace(&preference).unwrap().unwrap();
    assert_eq!(restored.manager.root(), second.canonicalize().unwrap());
    assert_eq!(workspace_summary(&restored.manager).display_currency, "CNY");
    drop(restored);

    // A disconnected or moved workspace must not be initialized during preference lookup.
    fs::rename(&second, tmp.path().join("moved")).unwrap();
    assert!(restore_workspace(&preference).is_err());
    assert!(!second.exists());
}

#[test]
fn failed_switch_preserves_active_workspace_and_last_selection() {
    let tmp = TempDir::new().unwrap();
    let (mut desktop, first, preference) = aud_workspace(&tmp);
    let other = tmp.path().join("other");
    assert!(!desktop.switch_workspace_to(&first).unwrap());
    let saved = fs::read(&preference).unwrap();

    fs::create_dir(&other).unwrap();
    fs::write(other.join("notes.txt"), "unrelated folder").unwrap();
    assert!(desktop.switch_workspace_to(&other).is_err());
    assert!(!other.join(WORKSPACE_TOML).exists());

    let locked = AppState::open_or_init(&other, "USD").unwrap();
    assert!(desktop.switch_workspace_to(&other).is_err());
    drop(locked);
    desktop.preference_path = preference.join("unwritable");
    assert!(desktop.switch_workspace_to(&other).is_err());
    assert!(WorkspaceManager::open(&other).is_ok());
    desktop.preference_path = preference.clone();

    fs::write(other.join(WORKSPACE_TOML), "[").unwrap();
    assert!(desktop.switch_workspace_to(&other).is_err());
    assert_eq!(
        desktop.get_workspace_summary().unwrap().display_currency,
        "AUD"
    );
    assert!(WorkspaceManager::open(&first).is_err());
    assert_eq!(fs::read(&preference).unwrap(), saved);
}

fn restore_explicit(config: &Path, data: &Path, root: Option<PathBuf>) -> WorkspaceHost {
    WorkspaceHost::open_default_with_override(
        config.into(),
        data.into(),
        root,
        Arc::new(NoopEventSink),
    )
    .unwrap()
}

#[test]
fn missing_saved_workspace_warns_without_overwriting_the_preference() {
    let dir = TempDir::new().unwrap();
    let data = dir.path().join("app.yap.ledger");
    let preference = dir.path().join("last-workspace.json");
    let missing = dir.path().join("external/workspace");
    remember_workspace(&preference, &missing).unwrap();

    let host = restore_explicit(dir.path(), &data, None);
    let warning = host.take_restore_warning().unwrap();
    assert!(warning.reason.contains("external"));
    assert_eq!(
        warning.fallback_root,
        data.join("workspace").display().to_string()
    );
    assert_eq!(
        fs::read(&preference).unwrap(),
        serde_json::to_vec(&missing).unwrap()
    );
    assert!(!missing.exists());
}

#[test]
fn override_takes_priority_and_a_bad_preference_warns_once() {
    let dir = TempDir::new().unwrap();
    let preference = dir.path().join("last-workspace.json");
    let fallback = dir.path().join("app.yap.ledger");
    let selected = dir.path().join("override");
    fs::write(&preference, "invalid json").unwrap();
    let restore = |root| restore_explicit(dir.path(), &fallback, root);

    let host = restore(Some(selected.clone()));
    assert_eq!(
        host.current_root().unwrap().canonicalize().unwrap(),
        selected.canonicalize().unwrap()
    );
    assert!(host.take_restore_warning().is_none());
    assert!(!fallback.exists());
    drop(host);

    let host = restore(None);
    let warning = host.take_restore_warning().unwrap();
    assert!(!warning.reason.is_empty());
    assert_eq!(
        serde_json::to_value(&warning).unwrap()["fallbackRoot"],
        fallback.join("workspace").display().to_string()
    );
    assert!(host.take_restore_warning().is_none());
    assert!(host.switch_workspace_to(&selected).unwrap());
    drop(host);

    let host = restore(None);
    assert_eq!(
        host.current_root().unwrap(),
        selected.canonicalize().unwrap()
    );
    assert!(host.take_restore_warning().is_none());
}

#[test]
fn switching_preserves_in_flight_sessions_and_rebinds_the_watcher() {
    let dir = TempDir::new().unwrap();
    let second = dir.path().join("second");
    fs::create_dir(&second).unwrap();
    let (host, rx) = observe(&dir);
    let pinned = host.begin_async_op().unwrap();
    assert!(host.switch_workspace_to(&second).is_err());
    assert!(!second.join(WORKSPACE_TOML).exists());
    drop(pinned);
    assert!(host.switch_workspace_to(&second).unwrap());
    let manifest = second.join(WORKSPACE_TOML);
    let valid = fs::read(&manifest).unwrap();
    for (contents, is_valid) in [(b"[".as_slice(), false), (valid.as_slice(), true)] {
        fs::write(&manifest, contents).unwrap();
        let event = next_validity(&rx);
        let wire = serde_json::to_value(event).unwrap();
        assert_eq!(wire["type"], "validityChanged");
        assert_eq!(wire["payload"]["isValid"], is_valid);
        assert_eq!(
            host.get_workspace_summary().unwrap().health.is_valid,
            is_valid
        );
    }
}

#[test]
fn retired_sinks_cannot_deliver_after_switch_invalidation_or_drop() {
    let tmp = TempDir::new().unwrap();
    let b = tmp.path().join("b");
    fs::create_dir(&b).unwrap();
    let (tx, rx) = mpsc::channel();
    let open = || open_with_sink(&tmp, Arc::new(tx.clone()));
    let host = open();
    let old_id = host.begin_async_op().unwrap().session_id();
    let old = host.scoped_sink(old_id);
    old.emit(snapshot(1));
    {
        let _pending = host.begin_switch().unwrap();
        assert!(host.begin_async_op().is_err());
        assert!(host.current_root().is_err());
        assert!(host.switch_workspace_to(&b).is_err());
        old.emit(snapshot(2));
    }
    old.emit(snapshot(3)); // rollback
    assert!(host.switch_workspace_to(&b).unwrap());
    let id = host.begin_async_op().unwrap().session_id();
    assert!(id > old_id);
    let current = host.scoped_sink(id);
    old.emit(snapshot(4));
    current.emit(snapshot(5));
    host.invalidate_events();
    current.emit(snapshot(6));
    drop(host);

    let replacement = open();
    let pinned = replacement.begin_async_op().unwrap();
    assert!(pinned.session_id() > id);
    let latest = replacement.scoped_sink(pinned.session_id());
    latest.emit(snapshot(7));
    drop(replacement); // AppState still lives through pinned
    latest.emit(snapshot(8));
    old.emit(snapshot(9));
    drop(pinned);
    let versions: Vec<_> = rx
        .try_iter()
        .filter_map(|event| match event {
            AppEvent::SnapshotPublished(s) => Some(s.snapshot_version),
            _ => None,
        })
        .collect();
    assert_eq!(versions, [1, 3, 5, 7]);
}

#[test]
fn default_workspace_uses_only_yap() {
    // Change only a subprocess's environment, never the parallel test runner's.
    const CHILD: &str = "YAP_LEDGER_APP_OVERRIDE_TEST_CHILD";
    let tmp = TempDir::new().unwrap();
    let Some(mode) = std::env::var_os(CHILD) else {
        for (mode, value) in [
            ("default", PathBuf::from("  ")),
            ("override", tmp.path().join("override")),
        ] {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "session::tests::default_workspace_uses_only_yap"])
                .env(CHILD, mode)
                .env("YAP_WORKSPACE", value)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&result.stdout);
            assert!(
                result.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        return;
    };

    let config = tmp.path().join("config");
    let data = tmp.path().join("app.yap.ledger");
    let current = data.join("workspace");
    let host =
        WorkspaceHost::open_default(config.clone(), data.clone(), Arc::new(NoopEventSink)).unwrap();
    let expected = if mode == "override" {
        assert!(!current.exists());
        PathBuf::from(std::env::var_os("YAP_WORKSPACE").unwrap())
    } else {
        current.clone()
    };
    assert_eq!(
        host.current_root().unwrap().canonicalize().unwrap(),
        expected.canonicalize().unwrap()
    );
    assert!(host.take_restore_warning().is_none());
    drop(host);

    let host = restore_explicit(&config, &data, None);
    assert_eq!(
        host.current_root().unwrap().canonicalize().unwrap(),
        current.canonicalize().unwrap()
    );
}

#[test]
fn rollback_resyncs_quiesce_window_changes_and_successful_switch_drops_late_old_events() {
    let tmp = TempDir::new().unwrap();
    let a = tmp.path().join("ledger");
    let b = tmp.path().join("b");
    fs::create_dir(&b).unwrap();
    let (host, rx) = observe(&tmp);
    let events = || rx.try_iter().collect::<Vec<_>>();
    let old_id = host.begin_async_op().unwrap().session_id();
    let old_sink = host.scoped_sink(old_id);
    let summary = || host.get_workspace_summary().unwrap();
    let git = || host.current().unwrap().git_backup.cached_status();
    let before = summary();
    assert_eq!(before.tx_count, 0);
    assert!(before.health.is_valid);
    let initial_git = git();
    events();

    // Both the watcher and Git refresh during the switch. Their changes must
    // remain silent until rollback and be published on the restored session.
    let refreshed = {
        let _pending = host.begin_switch().unwrap();
        write_april(&a);
        let active = host.active.read().unwrap();
        let _ = active.current.manager.on_watcher_quiescent();
        let status = active.current.git_backup.refresh_status();
        assert!(events().is_empty());
        status
    };
    let after = summary();
    assert_eq!(after.tx_count, 1);
    assert!(after.snapshot_version > before.snapshot_version);
    assert!(after.health.is_valid);
    let published = events();
    assert!(
        published.contains(&snapshot(after.snapshot_version)),
        "{published:?}"
    );
    assert_eq!(git().status_version, refreshed.status_version);
    if refreshed.status_version > initial_git.status_version {
        assert!(
            published.contains(&AppEvent::GitBackupStatusChanged(refreshed)),
            "{published:?}"
        );
    }

    // A disk edit the watcher hasn't noticed yet must also be reconciled.
    let manifest = a.join(WORKSPACE_TOML);
    let valid_manifest = fs::read(&manifest).unwrap();
    {
        let _pending = host.begin_switch().unwrap();
        fs::write(&manifest, b"[").unwrap();
        assert!(events().is_empty());
    }
    let invalid = summary().health;
    assert!(!invalid.is_valid);
    let published = events();
    assert!(
        published.contains(&AppEvent::ValidityChanged(invalid)),
        "{published:?}"
    );

    // The restored watcher still receives new edits.
    fs::write(&manifest, &valid_manifest).unwrap();
    assert!(matches!(next_validity(&rx), AppEvent::ValidityChanged(status) if status.is_valid));
    let recovered = summary();
    assert!(recovered.health.is_valid);
    assert_eq!(recovered.tx_count, 1);

    // Successful switching drops late events from A and delivers B's.
    assert!(host.switch_workspace_to(&b).unwrap());
    let new_id = host.begin_async_op().unwrap().session_id();
    assert!(new_id > old_id);
    events();
    old_sink.emit(snapshot(9999));
    assert!(events().is_empty());
    host.scoped_sink(new_id).emit(snapshot(42));
    assert_eq!(events(), [snapshot(42)]);
}

#[test]
fn concurrent_reload_and_switch_never_deadlock() {
    let tmp = TempDir::new().unwrap();
    let invalid = tmp.path().join("invalid");
    fs::create_dir(&invalid).unwrap();
    fs::write(invalid.join("notes.txt"), "not a workspace").unwrap();
    let host = Arc::new(open_host(&tmp));
    let a = host.current_root().unwrap();

    // 1. Deterministic lock-order check: a caller holding `active.read()`
    //    emits through `SessionScopedSink` (`delivery.read()`) while another
    //    thread calls `switch_workspace_to(&a)` (`begin_switch` + rollback).
    let ready = Arc::new(Barrier::new(2));
    let reader = ready.clone();
    let first = a.clone();
    race(
        &host,
        move |host| {
            let sid = host.active.read().unwrap().session_id;
            let sink = host.scoped_sink(sid);
            let _guard = host.current().unwrap();
            reader.wait();
            // Let the switch enter begin_switch before the read tries to emit.
            thread::sleep(Duration::from_millis(25));
            sink.emit(snapshot(1));
        },
        move |host| {
            ready.wait();
            let _ = host.switch_workspace_to(&first);
        },
    );

    // 2. Concurrent stress loop: `reload_workspace()` racing same-root and failed switches.
    race(
        &host,
        |host| {
            for _ in 0..30 {
                let _ = host.reload_workspace();
            }
        },
        move |host| {
            for i in 0..30 {
                let _ = host.switch_workspace_to(if i % 2 == 0 { &a } else { &invalid });
            }
        },
    );
}

fn race(
    host: &Arc<WorkspaceHost>,
    left: impl FnOnce(Arc<WorkspaceHost>) + Send + 'static,
    right: impl FnOnce(Arc<WorkspaceHost>) + Send + 'static,
) {
    let (tx, rx) = mpsc::channel();
    let (a, b) = (host.clone(), host.clone());
    thread::spawn(move || {
        thread::scope(|s| {
            s.spawn(move || left(a));
            right(b);
        });
        tx.send(()).unwrap();
    });
    rx.recv_timeout(Duration::from_secs(5))
        .expect("concurrent session operations deadlocked or panicked");
}

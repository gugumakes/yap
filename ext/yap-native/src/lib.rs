//! NSH mixed in-process native extension for YAP (`yap-native`).
//!
//! Exposes `ledger_app::WorkspaceHost`, synchronous/asynchronous JSON command
//! dispatch, workspace switching, and cross-thread workspace events to QuickJS
//! via `import { LedgerBridge } from 'yap-native'`.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::PathBuf,
    rc::Rc,
    sync::{
        Arc, LazyLock, Mutex, RwLock,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
};

use ledger_app::{AppEvent, EventSink, RestoreWarning, WorkspaceHost};
use nsh_core::{
    element::Local,
    prelude::{CallCx, Callback, Registry, Spawned, System, module, native_module, spawn},
};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

/// Registers the `yap-native` module exported to TSX.
#[native_module("yap-native")]
fn native(registry: &mut Registry) {
    registry.module::<LedgerBridge>();
}

/// Dedicated multi-threaded Tokio runtime for async ledger commands (FX HTTP
/// sync via `reqwest`, Git backup operations) and blocking workspace switches.
/// Keeping an explicit runtime here guarantees a live Tokio IO/time reactor
/// without blocking the QuickJS or UI thread.
static TOKIO_RT: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("yap-native-io")
        .enable_all()
        .build()
        .expect("failed to build yap-native Tokio runtime")
});

#[derive(Debug, Clone, PartialEq, Eq)]
enum InitKey {
    Default {
        config_dir: PathBuf,
        data_dir: PathBuf,
        env_yap_workspace: Option<String>,
        env_money_workspace: Option<String>,
    },
    Direct {
        root: PathBuf,
        default_currency: String,
        preference_path: PathBuf,
    },
}

struct BridgeInstance {
    key: InitKey,
    host: Arc<WorkspaceHost>,
}

static BRIDGE: LazyLock<RwLock<Option<BridgeInstance>>> = LazyLock::new(|| RwLock::new(None));

static NEXT_SUBSCRIPTION_ID: AtomicU32 = AtomicU32::new(1);
static NEXT_HUB_ID: AtomicU64 = AtomicU64::new(1);

/// Thread-safe fan-out hub bridging background `EventSink::emit` calls (from
/// filesystem watcher, Git worker, or command threads) to per-VM engine-thread
/// event pumps.
#[derive(Default)]
struct EventHub {
    senders: Mutex<HashMap<u64, UnboundedSender<String>>>,
}

impl EventHub {
    fn register(&self) -> (u64, UnboundedReceiver<String>) {
        let id = NEXT_HUB_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        self.senders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);
        (id, rx)
    }

    fn unregister(&self, id: u64) {
        self.senders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    fn publish_json(&self, json: String) {
        // Snapshot senders and release the hub lock before invoking `send`,
        // avoiding any lock-order inversion with the NSH executor's waker lock.
        let targets: Vec<(u64, UnboundedSender<String>)> = {
            let guard = self.senders.lock().unwrap_or_else(|e| e.into_inner());
            guard.iter().map(|(&id, tx)| (id, tx.clone())).collect()
        };

        let mut dead = Vec::new();
        for (id, tx) in targets {
            if tx.send(json.clone()).is_err() {
                dead.push(id);
            }
        }

        if !dead.is_empty() {
            let mut guard = self.senders.lock().unwrap_or_else(|e| e.into_inner());
            for id in dead {
                guard.remove(&id);
            }
        }
    }
}

static EVENT_HUB: LazyLock<EventHub> = LazyLock::new(EventHub::default);

struct BridgeEventSink;

impl EventSink for BridgeEventSink {
    fn emit(&self, event: AppEvent) {
        if let Ok(json) = serde_json::to_string(&event) {
            EVENT_HUB.publish_json(json);
        }
    }
}

/// Per-VM JS event listener registry stored in `System::locals`.
///
/// `Callback<String>` is `!Send` and must remain on the engine thread. Each VM
/// with active listeners owns one engine-thread pump task reading JSON strings
/// from `EVENT_HUB` and posting them to its JS callbacks.
#[derive(Default)]
struct VmSubscribers {
    listeners: RefCell<Vec<(u32, Callback<String>)>>,
    hub_id: Cell<Option<u64>>,
    generation: Cell<u64>,
    pump_task: RefCell<Option<Spawned<()>>>,
}

impl VmSubscribers {
    fn add(self: &Rc<Self>, listener: Callback<String>, cx: &CallCx<'_>) -> u32 {
        let id = NEXT_SUBSCRIPTION_ID.fetch_add(1, Ordering::Relaxed);
        self.listeners.borrow_mut().push((id, listener));
        self.ensure_pump(cx);
        id
    }

    fn remove(&self, id: u32) {
        let empty = {
            let mut listeners = self.listeners.borrow_mut();
            listeners.retain(|(existing, _)| *existing != id);
            listeners.is_empty()
        };
        if empty {
            self.stop_pump();
        }
    }

    fn ensure_pump(self: &Rc<Self>, cx: &CallCx<'_>) {
        if self.hub_id.get().is_some() {
            return;
        }
        let (hub_id, mut rx) = EVENT_HUB.register();
        let generation = self.generation.get().wrapping_add(1);
        self.generation.set(generation);
        self.hub_id.set(Some(hub_id));

        let weak = Rc::downgrade(self);
        // `cx.start` runs once on the engine thread and returns immediately,
        // so `Core::async_calls_pending()` does not stay permanently true
        // while the background listener loop waits for events.
        cx.start(async move {
            let Some(subs) = weak.upgrade() else {
                EVENT_HUB.unregister(hub_id);
                return;
            };
            if subs.generation.get() != generation {
                return;
            }
            let weak_loop = Rc::downgrade(&subs);
            let task = spawn(async move {
                while let Some(json) = rx.recv().await {
                    let Some(subs) = weak_loop.upgrade() else {
                        break;
                    };
                    if subs.generation.get() != generation {
                        break;
                    }
                    // Clone handles out before posting so we never hold a
                    // RefCell borrow while invoking JS bridge hooks.
                    let callbacks: Vec<Callback<String>> = subs
                        .listeners
                        .borrow()
                        .iter()
                        .map(|(_, cb)| cb.clone())
                        .collect();
                    for cb in callbacks {
                        cb.post(json.clone());
                    }
                }
            });
            *subs.pump_task.borrow_mut() = Some(task);
        });
    }

    fn stop_pump(&self) {
        self.generation.set(self.generation.get().wrapping_add(1));
        if let Some(hub_id) = self.hub_id.take() {
            EVENT_HUB.unregister(hub_id);
        }
        if let Some(task) = self.pump_task.borrow_mut().take() {
            task.cancel();
        }
    }
}

impl Local for VmSubscribers {
    fn close(&self) {
        self.stop_pump();
        self.listeners.borrow_mut().clear();
    }
}

fn non_empty_path(value: Option<String>) -> Option<PathBuf> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    })
}

fn env_var_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .and_then(|s| if s.trim().is_empty() { None } else { Some(s) })
}

fn default_app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = nsh_core::data_dir() {
        return Ok(dir);
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("app.yap.ledger"));
    }
    #[cfg(target_os = "windows")]
    if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(appdata).join("app.yap.ledger"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(xdg).join("app.yap.ledger"));
        }
        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("app.yap.ledger"));
        }
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(".yap-data"))
        .map_err(|e| format!("failed to resolve default data directory: {e}"))
}

fn resolve_dirs(
    data_dir: Option<String>,
    config_dir: Option<String>,
    sys_data_dir: Option<PathBuf>,
) -> Result<(PathBuf, PathBuf), String> {
    let explicit_data = non_empty_path(data_dir);
    let explicit_config = non_empty_path(config_dir);

    let resolved_data = match explicit_data.clone() {
        Some(dir) => dir,
        None => match sys_data_dir {
            Some(dir) => dir,
            None => default_app_data_dir()?,
        },
    };

    let resolved_config = match explicit_config {
        Some(dir) => dir,
        None => resolved_data.clone(),
    };

    Ok((resolved_config, resolved_data))
}

fn init_with_dirs(
    data_dir: Option<String>,
    config_dir: Option<String>,
    sys_data_dir: Option<PathBuf>,
) -> Result<Arc<WorkspaceHost>, String> {
    let (resolved_config, resolved_data) = resolve_dirs(data_dir, config_dir, sys_data_dir)?;
    let key = InitKey::Default {
        config_dir: resolved_config.clone(),
        data_dir: resolved_data.clone(),
        env_yap_workspace: env_var_non_empty("YAP_WORKSPACE"),
        env_money_workspace: env_var_non_empty("MONEY_WORKSPACE"),
    };

    {
        let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref()
            && existing.key == key
        {
            return Ok(Arc::clone(&existing.host));
        }
    }

    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.as_ref()
        && existing.key == key
    {
        return Ok(Arc::clone(&existing.host));
    }

    // Release any previous WorkspaceHost (and its flock/watcher) before opening
    // the new one in case both resolve to the same underlying workspace folder.
    *guard = None;

    let sink: Arc<dyn EventSink> = Arc::new(BridgeEventSink);
    let host = Arc::new(WorkspaceHost::open_default(
        resolved_config,
        resolved_data,
        sink,
    )?);
    *guard = Some(BridgeInstance {
        key,
        host: Arc::clone(&host),
    });
    Ok(host)
}

fn open_at_impl(
    root: PathBuf,
    default_currency: String,
    preference_path: PathBuf,
) -> Result<Arc<WorkspaceHost>, String> {
    let key = InitKey::Direct {
        root: root.clone(),
        default_currency: default_currency.clone(),
        preference_path: preference_path.clone(),
    };

    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.as_ref()
        && existing.key == key
    {
        return Ok(Arc::clone(&existing.host));
    }

    *guard = None;

    let sink: Arc<dyn EventSink> = Arc::new(BridgeEventSink);
    let host = Arc::new(WorkspaceHost::open_at(
        &root,
        &default_currency,
        preference_path,
        sink,
    )?);
    *guard = Some(BridgeInstance {
        key,
        host: Arc::clone(&host),
    });
    Ok(host)
}

fn ensure_host(sys_data_dir: Option<PathBuf>) -> Result<Arc<WorkspaceHost>, String> {
    {
        let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(&existing.host));
        }
    }
    init_with_dirs(None, None, sys_data_dir)
}

fn format_restore_warning(warning: RestoreWarning) -> String {
    format!(
        "Could not reopen the last workspace: {}\nOpened {} instead.",
        warning.reason, warning.fallback_root
    )
}

/// In-process native bridge to the YAP Rust ledger engine (`ledger-app`).
#[module]
pub struct LedgerBridge;

#[module]
impl LedgerBridge {
    /// Initialize (or re-target) the in-process ledger workspace host.
    /// Calling `init` again with the same directories and workspace overrides is a no-op;
    /// passing different directories replaces the active host cleanly.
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
        let root_path = PathBuf::from(root);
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
        *guard = None;
    }

    /// Execute a synchronous ledger command with a JSON argument object.
    pub fn call_sync(command: String, args_json: String, sys: System) -> Result<String, String> {
        let host = ensure_host(sys.data_dir)?;
        ledger_app::dispatch_sync(&host, &command, &args_json)
    }

    /// Execute an asynchronous ledger command on the dedicated Tokio runtime.
    pub async fn call_async(
        command: String,
        args_json: String,
        sys: System,
    ) -> Result<String, String> {
        let host = ensure_host(sys.data_dir)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        TOKIO_RT.spawn(async move {
            let result = ledger_app::dispatch_async(host, &command, &args_json).await;
            let _ = tx.send(result);
        });
        rx.await
            .map_err(|_| "async command worker terminated unexpectedly".to_owned())?
    }

    /// Switch the active workspace to `path` on a blocking worker thread.
    pub async fn switch_workspace(path: String, sys: System) -> Result<bool, String> {
        let host = ensure_host(sys.data_dir)?;
        let target = PathBuf::from(path);
        let (tx, rx) = tokio::sync::oneshot::channel();
        TOKIO_RT.spawn_blocking(move || {
            let result = host.switch_workspace_to(&target);
            let _ = tx.send(result);
        });
        rx.await
            .map_err(|_| "switch workspace worker terminated unexpectedly".to_owned())?
    }

    /// Consume the one-shot startup restore warning, or `null` when none occurred.
    pub fn take_restore_warning() -> Option<String> {
        let host = {
            let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|inst| Arc::clone(&inst.host))
        }?;
        host.take_restore_warning().map(format_restore_warning)
    }

    /// Subscribe to workspace events serialized as JSON strings. Returns a subscription id.
    pub fn subscribe(
        #[args(event_json)] listener: Callback<String>,
        sys: System,
        cx: CallCx<'_>,
    ) -> u32 {
        let subs = sys.locals.get::<VmSubscribers>();
        subs.add(listener, &cx)
    }

    /// Unsubscribe a previously registered workspace event listener by id.
    pub fn unsubscribe(id: u32, sys: System) {
        let subs = sys.locals.get::<VmSubscribers>();
        subs.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    /// Serialize tests that share the process-wide `BRIDGE` singleton.
    static TEST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    fn lock_bridge() -> std::sync::MutexGuard<'static, ()> {
        let guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        LedgerBridge::reset();
        guard
    }

    #[test]
    fn init_is_idempotent_and_retargets_between_temp_dirs() {
        let _test_guard = lock_bridge();
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();

        let host_a1 = init_with_dirs(Some(dir_a.path().display().to_string()), None, None).unwrap();
        let host_a2 = init_with_dirs(Some(dir_a.path().display().to_string()), None, None).unwrap();
        assert!(Arc::ptr_eq(&host_a1, &host_a2));

        let host_b = init_with_dirs(Some(dir_b.path().display().to_string()), None, None).unwrap();
        assert!(!Arc::ptr_eq(&host_a1, &host_b));
        assert!(host_b.current_root().unwrap().starts_with(dir_b.path()));

        LedgerBridge::reset();
    }

    #[test]
    fn dispatch_sync_read_write_and_undo_in_temp_workspace() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("ledger");
        let pref = tmp.path().join("last-workspace.json");

        LedgerBridge::open_at(
            root.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        let summary_json = LedgerBridge::call_sync(
            "get_workspace_summary".to_owned(),
            "{}".to_owned(),
            System::default(),
        )
        .unwrap();
        let summary: serde_json::Value = serde_json::from_str(&summary_json).unwrap();
        let v0 = summary["snapshotVersion"].as_u64().unwrap();
        assert_eq!(summary["canUndo"], false);

        let tx_args = serde_json::json!({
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
                    {
                        "account": "Expenses:Food",
                        "amount": "28.50",
                        "currency": "CNY",
                        "memo": null
                    },
                    {
                        "account": "Assets:Cash",
                        "amount": "-28.50",
                        "currency": "CNY",
                        "memo": null
                    }
                ]
            }
        });
        let upsert_json = LedgerBridge::call_sync(
            "upsert_transaction".to_owned(),
            tx_args.to_string(),
            System::default(),
        )
        .unwrap();
        let upsert: serde_json::Value = serde_json::from_str(&upsert_json).unwrap();
        assert!(upsert["snapshotVersion"].as_u64().unwrap() > v0);

        let after_write: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(after_write["canUndo"], true);

        let undo_json = LedgerBridge::call_sync(
            "undo_last_action".to_owned(),
            "{}".to_owned(),
            System::default(),
        )
        .unwrap();
        let undo: serde_json::Value = serde_json::from_str(&undo_json).unwrap();
        assert_eq!(undo["applied"], true);

        let after_undo: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(after_undo["canUndo"], false);
        assert_eq!(after_undo["canRedo"], true);

        LedgerBridge::reset();
    }

    #[test]
    fn external_modification_emits_event_through_bridge_sink() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("watched");
        let pref = tmp.path().join("last-workspace.json");

        let (hub_id, mut rx) = EVENT_HUB.register();
        LedgerBridge::open_at(
            root.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        let manifest = root.join("workspace.toml");
        let original = fs::read(&manifest).unwrap();
        fs::write(&manifest, b"[").unwrap();

        let received = TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for validityChanged event"
                );
                let json = tokio::time::timeout(remaining, rx.recv())
                    .await
                    .expect("event timeout")
                    .expect("event channel closed");
                let value: serde_json::Value = serde_json::from_str(&json).unwrap();
                if value["type"] == "validityChanged" && value["payload"]["isValid"] == false {
                    break value;
                }
            }
        });
        assert_eq!(received["type"], "validityChanged");
        assert_eq!(received["payload"]["isValid"], false);

        // Restore valid manifest before cleanup.
        fs::write(&manifest, original).unwrap();
        EVENT_HUB.unregister(hub_id);
        LedgerBridge::reset();
    }

    #[test]
    fn switch_workspace_and_async_git_backup_status_run_on_tokio_runtime() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        fs::create_dir(&second).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        LedgerBridge::open_at(
            first.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // Drive the `async fn` futures WITHOUT an ambient Tokio runtime (like
        // a non-Tokio executor) to prove TOKIO_RT supplies the reactor.
        let status_json = futures_block_on(LedgerBridge::call_async(
            "get_git_backup_status".to_owned(),
            "{}".to_owned(),
            System::default(),
        ))
        .unwrap();
        let status: serde_json::Value = serde_json::from_str(&status_json).unwrap();
        assert_eq!(status["repoInitialized"], false);

        let switched = futures_block_on(LedgerBridge::switch_workspace(
            second.display().to_string(),
            System::default(),
        ))
        .unwrap();
        assert!(switched);

        let switched_again = futures_block_on(LedgerBridge::switch_workspace(
            second.display().to_string(),
            System::default(),
        ))
        .unwrap();
        assert!(!switched_again);

        let summary_json = LedgerBridge::call_sync(
            "get_workspace_summary".to_owned(),
            "{}".to_owned(),
            System::default(),
        )
        .unwrap();
        let summary: serde_json::Value = serde_json::from_str(&summary_json).unwrap();
        assert_eq!(
            PathBuf::from(summary["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            second.canonicalize().unwrap()
        );

        LedgerBridge::reset();
    }

    #[test]
    fn restore_warning_is_consumed_once() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let config_dir = tmp.path().join("config");
        let data_dir = tmp.path().join("data");
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(config_dir.join("last-workspace.json"), "not valid json").unwrap();

        LedgerBridge::init(
            Some(data_dir.display().to_string()),
            Some(config_dir.display().to_string()),
            System::default(),
        )
        .unwrap();

        let warning = LedgerBridge::take_restore_warning();
        assert!(warning.is_some());
        assert!(
            warning
                .unwrap()
                .contains("Could not reopen the last workspace")
        );
        assert!(LedgerBridge::take_restore_warning().is_none());

        LedgerBridge::reset();
    }

    /// Minimal single-threaded future poller with NO Tokio context entered,
    /// verifying our async bridge methods work on any executor.
    fn futures_block_on<F: std::future::Future>(future: F) -> F::Output {
        use std::{
            pin::pin,
            sync::Arc,
            task::{Context, Poll, Wake, Waker},
            thread::{self, Thread},
        };

        struct ThreadWaker(Thread);
        impl Wake for ThreadWaker {
            fn wake(self: Arc<Self>) {
                self.0.unpark();
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.0.unpark();
            }
        }

        let waker = Waker::from(Arc::new(ThreadWaker(thread::current())));
        let mut cx = Context::from_waker(&waker);
        let mut future = pin!(future);
        loop {
            match future.as_mut().poll(&mut cx) {
                Poll::Ready(output) => return output,
                Poll::Pending => thread::park(),
            }
        }
    }
}

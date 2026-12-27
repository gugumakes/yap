//! NSH mixed in-process native extension for YAP (`yap-native`).
//!
//! Exposes `ledger_app::WorkspaceHost` directly to QuickJS via typed native
//! modules (`Workspace`, `Register`, `Dashboard`, `Catalog`, `Analytics`,
//! `Transactions`, `History`, `Budgets`, `Projects`, `FX`, `GitBackup`) and
//! typed cross-thread workspace events without JSON command strings.

mod async_ops;
mod budgets;
mod reads;
mod register;
mod runtime;
mod transactions;
mod workspace;

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    rc::Rc,
    sync::{
        Arc, LazyLock, Mutex, RwLock,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
};

use ledger_app::{AppEvent, EventSink, RestoreWarning, WorkspaceHost};
use nsh_core::{
    element::Local,
    prelude::{
        CallCx, Callback, PropEnum, Registry, Spawned, after_answer, native_module, spawn,
    },
};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

/// Explicit outcome of attempting to switch the active workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum WorkspaceSwitchOutcome {
    /// Switched the active host in place to the selected workspace.
    Switched,
    /// Directory selection was cancelled before touching the active workspace.
    Cancelled,
    /// Selected path resolves to the already-active workspace root.
    #[prop(rename = "same_root")]
    SameRoot,
}

/// Registers the typed `yap-native` modules exported to TSX.
#[native_module("yap-native")]
fn native(registry: &mut Registry) {
    registry.module::<register::Register>();
    registry.module::<reads::Dashboard>();
    registry.module::<reads::Catalog>();
    registry.module::<reads::Analytics>();
    registry.module::<budgets::Budgets>();
    registry.module::<budgets::Projects>();
    registry.module::<workspace::Workspace>();
    registry.module::<transactions::Transactions>();
    registry.module::<transactions::History>();
    registry.module::<async_ops::FX>();
    registry.module::<async_ops::GitBackup>();
}

/// Dedicated multi-threaded Tokio runtime for async ledger commands (FX HTTP
/// sync via `reqwest`, Git backup operations) and blocking workspace switches.
/// Keeping an explicit runtime here guarantees a live Tokio IO/time reactor
/// without blocking the QuickJS or UI thread.
pub(crate) static TOKIO_RT: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("yap-native-io")
        .enable_all()
        .build()
        .expect("failed to build yap-native Tokio runtime")
});

/// Global monotonically increasing workspace activation generation.
/// Zero means no active host. Incremented on every `init`, `openAt`,
/// successful `switchWorkspace`, and `reset` so queued/in-flight events from
/// a retired host or session are discarded before reaching JS listeners.
pub(crate) static ACTIVE_HOST_GENERATION: AtomicU64 = AtomicU64::new(0);

fn next_host_generation() -> u64 {
    ACTIVE_HOST_GENERATION
        .fetch_add(1, Ordering::AcqRel)
        .checked_add(1)
        .expect("host generation counter overflow")
}

/// Aborts a spawned Tokio task if the awaiting Future is dropped before
/// completion (preventing cancelled queued tasks from running once a worker
/// becomes free).
pub(crate) struct AbortOnDrop<T>(pub(crate) tokio::task::JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum InitKey {
    Default {
        config_dir: PathBuf,
        data_dir: PathBuf,
        env_yap_workspace: Option<String>,
        env_money_workspace: Option<String>,
    },
    #[cfg(test)]
    ExplicitOverride {
        config_dir: PathBuf,
        data_dir: PathBuf,
        workspace_override: Option<PathBuf>,
    },
    Direct {
        root: PathBuf,
        default_currency: String,
        preference_path: PathBuf,
    },
    Switched {
        root: PathBuf,
    },
}

pub(crate) struct BridgeInstance {
    key: InitKey,
    pub(crate) host: Arc<WorkspaceHost>,
    host_generation: Arc<AtomicU64>,
}

pub(crate) enum BridgeState {
    Uninitialized,
    Active(BridgeInstance),
    Failed(String),
}

pub(crate) static BRIDGE: LazyLock<RwLock<BridgeState>> =
    LazyLock::new(|| RwLock::new(BridgeState::Uninitialized));

static NEXT_SUBSCRIPTION_ID: AtomicU32 = AtomicU32::new(1);
static NEXT_HUB_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub(crate) struct QueuedEvent {
    pub(crate) generation: u64,
    pub(crate) event: AppEvent,
}

/// Thread-safe fan-out hub bridging background `EventSink::emit` calls (from
/// filesystem watcher, Git worker, or command threads) to per-VM engine-thread
/// event pumps using structured Rust `AppEvent` values (no JSON on the hot path).
#[derive(Default)]
pub(crate) struct EventHub {
    senders: Mutex<HashMap<u64, UnboundedSender<QueuedEvent>>>,
}

impl EventHub {
    pub(crate) fn register(&self) -> (u64, UnboundedReceiver<QueuedEvent>) {
        let id = NEXT_HUB_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        self.senders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);
        (id, rx)
    }

    pub(crate) fn unregister(&self, id: u64) {
        self.senders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    pub(crate) fn publish(&self, event: QueuedEvent) {
        // Snapshot senders and release the hub lock before invoking `send`,
        // avoiding any lock-order inversion with the NSH executor's waker lock.
        let targets: Vec<(u64, UnboundedSender<QueuedEvent>)> = {
            let guard = self.senders.lock().unwrap_or_else(|e| e.into_inner());
            guard.iter().map(|(&id, tx)| (id, tx.clone())).collect()
        };

        let mut dead = Vec::new();
        for (id, tx) in targets {
            if tx.send(event.clone()).is_err() {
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

pub(crate) static EVENT_HUB: LazyLock<EventHub> = LazyLock::new(EventHub::default);

struct BridgeEventSink {
    host_generation: Arc<AtomicU64>,
}

impl EventSink for BridgeEventSink {
    fn emit(&self, event: AppEvent) {
        let generation = self.host_generation.load(Ordering::Acquire);
        if generation == 0 || generation != ACTIVE_HOST_GENERATION.load(Ordering::Acquire) {
            return;
        }
        EVENT_HUB.publish(QueuedEvent { generation, event });
    }
}

/// Per-VM JS event listener registry stored in `System::locals`.
///
/// `Callback<T>` is `!Send` and must remain on the engine thread. Each VM
/// with active listeners owns one engine-thread pump task reading Rust
/// `AppEvent` values from `EVENT_HUB` and converting them directly on the
/// engine thread to typed `WorkspaceAppEvent` JS objects.
#[derive(Default)]
pub(crate) struct VmSubscribers {
    listeners: RefCell<Vec<(u32, Callback<workspace::WorkspaceAppEvent>)>>,
    hub_id: Cell<Option<u64>>,
    generation: Cell<u64>,
    pump_task: RefCell<Option<Spawned<()>>>,
}

impl VmSubscribers {
    pub(crate) fn add_typed(
        self: &Rc<Self>,
        listener: Callback<workspace::WorkspaceAppEvent>,
        cx: &CallCx<'_>,
    ) -> u32 {
        let id = NEXT_SUBSCRIPTION_ID.fetch_add(1, Ordering::Relaxed);
        self.listeners.borrow_mut().push((id, listener));
        self.ensure_pump(cx);
        id
    }

    pub(crate) fn remove(&self, id: u32) {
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
                while let Some(queued) = rx.recv().await {
                    if queued.generation != ACTIVE_HOST_GENERATION.load(Ordering::Acquire) {
                        continue;
                    }
                    let Some(subs) = weak_loop.upgrade() else {
                        break;
                    };
                    if subs.generation.get() != generation {
                        break;
                    }
                    // Snapshot `(id, Callback)` so we never hold a RefCell borrow
                    // across `.await` or JS re-entrancy.
                    let listeners: Vec<(u32, Callback<workspace::WorkspaceAppEvent>)> = subs
                        .listeners
                        .borrow()
                        .iter()
                        .map(|(id, cb)| (*id, cb.clone()))
                        .collect();
                    let Ok(typed_event) = workspace::WorkspaceAppEvent::try_from(queued.event)
                    else {
                        continue;
                    };
                    for (id, cb) in listeners {
                        if queued.generation != ACTIVE_HOST_GENERATION.load(Ordering::Acquire) {
                            break;
                        }
                        let Some(subs) = weak_loop.upgrade() else {
                            break;
                        };
                        if subs.generation.get() != generation {
                            break;
                        }
                        if !subs
                            .listeners
                            .borrow()
                            .iter()
                            .any(|(live_id, _)| *live_id == id)
                        {
                            continue;
                        }
                        // Post the callback without awaiting any Promise it may return
                        // (`Callback::post` sets `settles = false`, unlike `call_async`),
                        // then wait one engine turn (`after_answer`) so the listener's
                        // synchronous body finishes before we re-check generation and
                        // subscription liveness for the next listener.
                        cb.post(typed_event.clone());
                        wait_for_js_turn().await;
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

/// Yields until the engine finishes handing posted callbacks to JS and
/// applying their synchronous replies, without awaiting any JS Promises
/// returned by those callbacks.
async fn wait_for_js_turn() {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    after_answer(move || {
        let _ = tx.send(());
    });
    let _ = rx.await;
}

impl Local for VmSubscribers {
    fn close(&self) {
        self.stop_pump();
        self.listeners.borrow_mut().clear();
    }
}

fn canonical_or_raw(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// Checks whether a path string is non-blank while preserving legitimate
/// leading/trailing whitespace in directory or file names (e.g. `"book "`).
pub(crate) fn non_empty_path(value: Option<String>) -> Option<PathBuf> {
    value.and_then(|s| {
        if s.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(s))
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

    let resolved_data = match explicit_data {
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

/// Retire any active host: advance the global event generation, drain and
/// silence the old host's event stream, and drop the old `WorkspaceHost` so
/// its file lock and watcher are released before opening a replacement.
pub(crate) fn retire_state(guard: &mut BridgeState) -> u64 {
    let next_gen = next_host_generation();
    let previous = std::mem::replace(guard, BridgeState::Uninitialized);
    if let BridgeState::Active(old) = previous {
        old.host_generation.store(0, Ordering::Release);
        old.host.invalidate_events();
        drop(old);
    }
    next_gen
}

pub(crate) fn init_with_dirs(
    data_dir: Option<String>,
    config_dir: Option<String>,
    sys_data_dir: Option<PathBuf>,
) -> Result<Arc<WorkspaceHost>, String> {
    let (resolved_config, resolved_data) = match resolve_dirs(data_dir, config_dir, sys_data_dir) {
        Ok(dirs) => dirs,
        Err(err) => {
            let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
            retire_state(&mut guard);
            *guard = BridgeState::Failed(err.clone());
            return Err(err);
        }
    };
    let key = InitKey::Default {
        config_dir: resolved_config.clone(),
        data_dir: resolved_data.clone(),
        env_yap_workspace: env_var_non_empty("YAP_WORKSPACE"),
        env_money_workspace: env_var_non_empty("MONEY_WORKSPACE"),
    };

    {
        let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
        if let BridgeState::Active(existing) = &*guard
            && existing.key == key
        {
            return Ok(Arc::clone(&existing.host));
        }
    }

    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let BridgeState::Active(existing) = &*guard
        && existing.key == key
    {
        return Ok(Arc::clone(&existing.host));
    }

    let generation = retire_state(&mut guard);
    let host_generation = Arc::new(AtomicU64::new(generation));
    let sink: Arc<dyn EventSink> = Arc::new(BridgeEventSink {
        host_generation: Arc::clone(&host_generation),
    });

    match WorkspaceHost::open_default(resolved_config, resolved_data, sink) {
        Ok(host) => {
            let host = Arc::new(host);
            *guard = BridgeState::Active(BridgeInstance {
                key,
                host: Arc::clone(&host),
                host_generation,
            });
            Ok(host)
        }
        Err(err) => {
            host_generation.store(0, Ordering::Release);
            *guard = BridgeState::Failed(err.clone());
            Err(err)
        }
    }
}

#[cfg(test)]
pub(crate) fn init_with_explicit_override(
    data_dir: PathBuf,
    config_dir: Option<PathBuf>,
    workspace_override: Option<PathBuf>,
) -> Result<Arc<WorkspaceHost>, String> {
    let resolved_config = config_dir.unwrap_or_else(|| data_dir.clone());
    let key = InitKey::ExplicitOverride {
        config_dir: resolved_config.clone(),
        data_dir: data_dir.clone(),
        workspace_override: workspace_override.clone(),
    };

    {
        let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
        if let BridgeState::Active(existing) = &*guard
            && existing.key == key
        {
            return Ok(Arc::clone(&existing.host));
        }
    }

    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let BridgeState::Active(existing) = &*guard
        && existing.key == key
    {
        return Ok(Arc::clone(&existing.host));
    }

    let generation = retire_state(&mut guard);
    let host_generation = Arc::new(AtomicU64::new(generation));
    let sink: Arc<dyn EventSink> = Arc::new(BridgeEventSink {
        host_generation: Arc::clone(&host_generation),
    });

    match WorkspaceHost::open_default_with_override(
        resolved_config,
        data_dir,
        workspace_override,
        sink,
    ) {
        Ok(host) => {
            let host = Arc::new(host);
            *guard = BridgeState::Active(BridgeInstance {
                key,
                host: Arc::clone(&host),
                host_generation,
            });
            Ok(host)
        }
        Err(err) => {
            host_generation.store(0, Ordering::Release);
            *guard = BridgeState::Failed(err.clone());
            Err(err)
        }
    }
}

pub(crate) fn open_at_impl(
    root: PathBuf,
    default_currency: String,
    preference_path: PathBuf,
) -> Result<Arc<WorkspaceHost>, String> {
    let is_blank =
        root.as_os_str().is_empty() || root.to_str().is_some_and(|s| s.trim().is_empty());
    if is_blank {
        let err = "workspace root path cannot be empty".to_owned();
        let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
        retire_state(&mut guard);
        *guard = BridgeState::Failed(err.clone());
        return Err(err);
    }

    let canonical_target = canonical_or_raw(&root);
    let canonical_pref = canonical_or_raw(&preference_path);
    let key = InitKey::Direct {
        root: canonical_target.clone(),
        default_currency: default_currency.clone(),
        preference_path: canonical_pref.clone(),
    };

    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let BridgeState::Active(existing) = &*guard
        && existing.key == key
        && existing
            .host
            .current_root()
            .ok()
            .map(|p| canonical_or_raw(&p))
            == Some(canonical_target.clone())
    {
        return Ok(Arc::clone(&existing.host));
    }

    let generation = retire_state(&mut guard);
    let host_generation = Arc::new(AtomicU64::new(generation));
    let sink: Arc<dyn EventSink> = Arc::new(BridgeEventSink {
        host_generation: Arc::clone(&host_generation),
    });

    match WorkspaceHost::open_at(&root, &default_currency, preference_path, sink) {
        Ok(host) => {
            let actual_root = host
                .current_root()
                .map(|p| canonical_or_raw(&p))
                .unwrap_or(canonical_target);
            let host = Arc::new(host);
            *guard = BridgeState::Active(BridgeInstance {
                key: InitKey::Direct {
                    root: actual_root,
                    default_currency,
                    preference_path: canonical_pref,
                },
                host: Arc::clone(&host),
                host_generation,
            });
            Ok(host)
        }
        Err(err) => {
            host_generation.store(0, Ordering::Release);
            *guard = BridgeState::Failed(err.clone());
            Err(err)
        }
    }
}

pub(crate) fn ensure_host(sys_data_dir: Option<PathBuf>) -> Result<Arc<WorkspaceHost>, String> {
    {
        let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
        match &*guard {
            BridgeState::Active(existing) => return Ok(Arc::clone(&existing.host)),
            BridgeState::Failed(err) => return Err(err.clone()),
            BridgeState::Uninitialized => {}
        }
    }
    init_with_dirs(None, None, sys_data_dir)
}

/// Update cache key and advance event generation after an in-place workspace
/// switch succeeds on `host`, provided `host` is still the active bridge host.
fn record_workspace_switch(host: &Arc<WorkspaceHost>) {
    let mut guard = BRIDGE.write().unwrap_or_else(|e| e.into_inner());
    if let BridgeState::Active(existing) = &mut *guard
        && Arc::ptr_eq(&existing.host, host)
    {
        let next_gen = next_host_generation();
        existing.host_generation.store(next_gen, Ordering::Release);
        if let Ok(root) = existing.host.current_root() {
            existing.key = InitKey::Switched {
                root: canonical_or_raw(&root),
            };
        }
    }
}

fn start_switch_workspace_outcome_on_host(
    host: Arc<WorkspaceHost>,
    target: PathBuf,
) -> Pin<Box<dyn Future<Output = Result<WorkspaceSwitchOutcome, String>> + 'static>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    TOKIO_RT.spawn_blocking(move || {
        let result = host.switch_workspace_to(&target).map(|switched| {
            if switched {
                // Commit generation & cache updates INSIDE the blocking worker before
                // sending the reply, so even if the caller drops the awaiting Future,
                // a committed switch never leaves generation or InitKey stale.
                record_workspace_switch(&host);
                WorkspaceSwitchOutcome::Switched
            } else {
                WorkspaceSwitchOutcome::SameRoot
            }
        });
        let _ = tx.send(result);
    });
    Box::pin(async move {
        rx.await
            .map_err(|_| "switch workspace worker terminated unexpectedly".to_owned())?
    })
}

pub(crate) fn start_switch_workspace_outcome(
    path: Option<String>,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<WorkspaceSwitchOutcome, String>> + 'static>>, String> {
    let Some(path) = path else {
        // Picker cancelled: do not initialize, quiesce, or perturb the active session.
        return Ok(Box::pin(async { Ok(WorkspaceSwitchOutcome::Cancelled) }));
    };
    if path.trim().is_empty() {
        return Err("switch_workspace_outcome: workspace path cannot be empty".to_owned());
    }
    let host = ensure_host(sys_data_dir)?;
    Ok(start_switch_workspace_outcome_on_host(
        host,
        PathBuf::from(path),
    ))
}

pub(crate) fn format_restore_warning(warning: RestoreWarning) -> String {
    format!(
        "Could not reopen the last workspace: {}\nOpened {} instead.",
        warning.reason, warning.fallback_root
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        async_ops::start_init_git_backup,
        budgets::Budgets,
        register::Register,
        transactions::{History, Transactions},
        workspace::{Workspace, WorkspaceAppEvent, start_get_git_backup_status},
    };
    use nsh_core::{element::from_json, prelude::System};
    use serde_json::json;
    use std::{
        fs,
        sync::Barrier,
        task::{Context, Poll, Wake, Waker},
        thread,
        time::{Duration, Instant},
    };

    /// Serialize tests that share the process-wide `BRIDGE` singleton.
    static TEST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    pub(crate) fn lock_bridge() -> std::sync::MutexGuard<'static, ()> {
        let guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        Workspace::reset();
        guard
    }

    include!("../../../tests/fixtures/nsh.rs");

    #[test]
    fn baseline_typed_modules_read_the_same_ledger_and_switch_to_b() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, second) = baseline_roots(&tmp);
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let a = Workspace::reload(System::default()).unwrap();
        assert_eq!(a.tx_count, 4);
        let page = Register::query_register(
            from_json(&json!({
                "filter": {},
                "sortDirection": "asc",
                "offset": 0,
                "limit": 10
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(page.snapshot_version, a.snapshot_version);
        let rows = &page.rows;
        assert_eq!(
            rows[0].transaction.as_ref().unwrap().postings[0].currency,
            "USD"
        );
        assert_eq!(rows[1].transaction.as_ref().unwrap().id.0, 2);
        assert_eq!(rows[2].transaction.as_ref().unwrap().id.0, 1);
        assert!(rows[3].balance_assertion.as_ref().unwrap().passed);
        assert_eq!(
            rows[4].transaction.as_ref().unwrap().postings[1]
                .payee
                .as_deref(),
            Some("B")
        );
        let allocations = Budgets::get_allocations(None, System::default()).unwrap();
        assert_eq!(allocations[0].to_envelope_name.as_deref(), Some("Meals"));
        let switch =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(switch).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );
        let b = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(b.tx_count, 0);
        assert!(b.snapshot_version.0 < a.snapshot_version.0);
        Workspace::reset();
    }

    /// Occupies both workers of `TOKIO_RT` deterministically until released (or dropped).
    struct WorkerSaturation {
        release: Option<Arc<Barrier>>,
        handles: Vec<tokio::task::JoinHandle<()>>,
    }

    impl WorkerSaturation {
        fn start() -> Self {
            let entered = Arc::new(Barrier::new(3));
            let release = Arc::new(Barrier::new(3));
            let mut handles = Vec::with_capacity(2);
            for _ in 0..2 {
                let entered = Arc::clone(&entered);
                let release = Arc::clone(&release);
                handles.push(TOKIO_RT.spawn(async move {
                    entered.wait();
                    release.wait();
                }));
            }
            entered.wait();
            Self {
                release: Some(release),
                handles,
            }
        }

        fn release_and_drain(mut self) {
            if let Some(release) = self.release.take() {
                release.wait();
            }
            let handles = std::mem::take(&mut self.handles);
            TOKIO_RT.block_on(async move {
                for handle in handles {
                    let _ = handle.await;
                }
                // Let each worker turn once so any aborted tasks finish dropping.
                for _ in 0..4 {
                    let _ = TOKIO_RT.spawn(async {}).await;
                }
            });
        }
    }

    impl Drop for WorkerSaturation {
        fn drop(&mut self) {
            if let Some(release) = self.release.take() {
                release.wait();
            }
        }
    }

    #[test]
    fn init_is_idempotent_and_retargets_between_temp_dirs() {
        let _test_guard = lock_bridge();
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();

        let host_a1 = init_with_explicit_override(dir_a.path().to_path_buf(), None, None).unwrap();
        let host_a2 = init_with_explicit_override(dir_a.path().to_path_buf(), None, None).unwrap();
        assert!(Arc::ptr_eq(&host_a1, &host_a2));

        let host_b = init_with_explicit_override(dir_b.path().to_path_buf(), None, None).unwrap();
        assert!(!Arc::ptr_eq(&host_a1, &host_b));
        assert!(
            host_b
                .current_root()
                .unwrap()
                .canonicalize()
                .unwrap()
                .starts_with(dir_b.path().canonicalize().unwrap())
        );

        Workspace::reset();
    }

    #[test]
    fn typed_read_write_and_undo_in_temp_workspace() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("ledger");
        let pref = tmp.path().join("last-workspace.json");

        Workspace::open_at(
            root.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        let summary = Workspace::get_summary(System::default()).unwrap();
        let v0 = summary.snapshot_version.0;
        assert!(!summary.can_undo);

        let upsert = Transactions::upsert(
            from_json(&json!({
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
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert!(upsert.snapshot_version.0 > v0);

        let after_write = Workspace::get_summary(System::default()).unwrap();
        assert!(after_write.can_undo);

        let undo = History::undo(System::default()).unwrap();
        assert!(undo.applied);

        let after_undo = Workspace::get_summary(System::default()).unwrap();
        assert!(!after_undo.can_undo);
        assert!(after_undo.can_redo);

        Workspace::reset();
    }

    #[test]
    fn external_modification_emits_event_through_bridge_sink() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("watched");
        let pref = tmp.path().join("last-workspace.json");

        let (hub_id, mut rx) = EVENT_HUB.register();
        Workspace::open_at(
            root.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let expected_gen = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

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
                let event = tokio::time::timeout(remaining, rx.recv())
                    .await
                    .expect("event timeout")
                    .expect("event channel closed");
                if event.generation != expected_gen {
                    continue;
                }
                if let WorkspaceAppEvent::ValidityChanged(health) =
                    WorkspaceAppEvent::try_from(event.event).unwrap()
                    && !health.is_valid
                {
                    break health;
                }
            }
        });
        assert!(!received.is_valid);

        fs::write(&manifest, original).unwrap();
        EVENT_HUB.unregister(hub_id);
        Workspace::reset();
    }

    #[test]
    fn switch_workspace_and_async_git_backup_status_run_on_tokio_runtime() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        fs::create_dir(&second).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // Drive the returned futures WITHOUT an ambient Tokio runtime to prove
        // TOKIO_RT supplies the reactor.
        let status_fut = start_get_git_backup_status(None).unwrap();
        let status = futures_block_on(status_fut).unwrap();
        assert!(!status.repo_initialized);

        let switch_fut =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(switch_fut).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );

        let switch_again_fut =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(switch_again_fut).unwrap(),
            WorkspaceSwitchOutcome::SameRoot
        );

        let summary = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&summary.workspace_path)
                .canonicalize()
                .unwrap(),
            second.canonicalize().unwrap()
        );

        Workspace::reset();
    }

    #[test]
    fn restore_warning_is_consumed_once() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let config_dir = tmp.path().join("config");
        let data_dir = tmp.path().join("data");
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(config_dir.join("last-workspace.json"), "not valid json").unwrap();

        init_with_explicit_override(data_dir, Some(config_dir), None).unwrap();

        let warning = Workspace::take_restore_warning();
        assert!(warning.is_some());
        assert!(
            warning
                .unwrap()
                .contains("Could not reopen the last workspace")
        );
        assert!(Workspace::take_restore_warning().is_none());

        Workspace::reset();
    }

    #[test]
    fn b1_sync_start_pins_before_first_poll_and_blocks_immediate_switch() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();

        // Saturate both Tokio workers so the spawned task stays queued.
        let saturation = WorkerSaturation::start();

        // NOTE: We DO NOT poll `queued_git_init` at all! `start_init_git_backup`
        // (called synchronously inside `GitBackup::init` before returning
        // `Later<GitBackupStatus>`) must already have pinned A.
        let queued_git_init = start_init_git_backup(true, None).unwrap();

        // Immediate synchronous `switch_workspace_to` on the next line MUST fail!
        let sync_switch_err = host
            .switch_workspace_to(&ledger_b)
            .expect_err("switch_workspace_to must reject before async Future is even polled");
        assert!(
            sync_switch_err.contains("Wait for the current workspace operation"),
            "unexpected switch error: {sync_switch_err}"
        );
        assert!(!ledger_b.join("workspace.toml").exists());
        assert!(!ledger_b.join(".git").exists());

        // Release workers and let the queued task finish on ledger A only.
        saturation.release_and_drain();
        let init_result = futures_block_on(queued_git_init);
        assert!(!ledger_b.join(".git").exists());
        assert!(!ledger_b.join("workspace.toml").exists());
        if let Ok(status) = init_result {
            assert!(status.repo_initialized);
            assert!(ledger_a.join(".git").exists());
        }

        Workspace::reset();
    }

    #[test]
    fn b2_dropping_queued_future_aborts_task_and_stale_events_cannot_reach_new_ledger() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        let pref_a = tmp.path().join("pref-a.json");
        let pref_b = tmp.path().join("pref-b.json");

        let (hub_id, mut rx) = EVENT_HUB.register();
        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref_a.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

        let saturation = WorkerSaturation::start();

        // Enqueue `GitBackup::init` on A, then drop the unpolled Future immediately.
        let cancelled_init = start_init_git_backup(true, None).unwrap();
        drop(cancelled_init);

        // Simulate a stale event from A already sitting in EVENT_HUB before reset.
        EVENT_HUB.publish(QueuedEvent {
            generation: gen_a,
            event: AppEvent::SnapshotPublished(ledger_app::SnapshotPublishedEvent {
                snapshot_version: 9999,
            }),
        });

        // Retire A and open B while workers are still blocked.
        Workspace::reset();
        Workspace::open_at(
            ledger_b.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref_b.display().to_string()),
        )
        .unwrap();
        let gen_b = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        assert!(gen_b > gen_a);

        // Unblock workers so Tokio drops the aborted task.
        saturation.release_and_drain();

        // The aborted task must NEVER have run `init_git_backup` on A or B.
        assert!(
            !ledger_a.join(".git").exists(),
            "aborted queued init_git_backup must not create .git in A"
        );
        assert!(!ledger_b.join(".git").exists());

        // Drain already queued events and verify the generation filter drops every stale event from A.
        let mut leaked = Vec::new();
        while let Ok(event) = rx.try_recv() {
            if event.generation == ACTIVE_HOST_GENERATION.load(Ordering::Acquire) {
                if let WorkspaceAppEvent::SnapshotPublished(ev) =
                    WorkspaceAppEvent::try_from(event.event.clone()).unwrap()
                    && ev.snapshot_version.0 == 9999
                {
                    leaked.push(event);
                }
            }
        }
        assert!(
            leaked.is_empty(),
            "stale events from A must be dropped by generation filter: {leaked:?}"
        );

        // New events on B still carry `gen_b` and pass the active generation check.
        let manifest_b = ledger_b.join("workspace.toml");
        let original_b = fs::read(&manifest_b).unwrap();
        fs::write(&manifest_b, b"[").unwrap();
        let b_event = TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                assert!(!remaining.is_zero(), "timed out waiting for B event");
                let event = tokio::time::timeout(remaining, rx.recv())
                    .await
                    .expect("event timeout")
                    .expect("channel closed");
                if event.generation != gen_b {
                    continue;
                }
                if let WorkspaceAppEvent::ValidityChanged(health) =
                    WorkspaceAppEvent::try_from(event.event).unwrap()
                    && !health.is_valid
                {
                    break health;
                }
            }
        });
        assert!(!b_event.is_valid);

        fs::write(&manifest_b, original_b).unwrap();
        EVENT_HUB.unregister(hub_id);
        Workspace::reset();
    }

    #[test]
    fn b2b_dropping_switch_future_still_advances_generation_and_updates_cache_key() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_before = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

        // Start switchOutcome(B) and immediately DROP the returned Future.
        let switch_fut =
            start_switch_workspace_outcome(Some(ledger_b.display().to_string()), None).unwrap();
        drop(switch_fut);

        // Wait for the background blocking switch to commit B and advance generation.
        let deadline = Instant::now() + Duration::from_secs(10);
        while ACTIVE_HOST_GENERATION.load(Ordering::Acquire) == gen_before {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for detached switchOutcome to advance generation"
            );
            thread::sleep(Duration::from_millis(10));
        }

        // Verify the active workspace is now B and its cache key was updated so
        // calling `openAt(A)` actually switches back to A instead of staying on B.
        let summary_b = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&summary_b.workspace_path)
                .canonicalize()
                .unwrap(),
            ledger_b.canonicalize().unwrap()
        );

        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let summary_a = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&summary_a.workspace_path)
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        Workspace::reset();
    }

    #[test]
    fn b3_open_at_reopens_after_switch_and_failed_open_blocks_default_fallback() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        // 1. openAt(A) -> switchOutcome(B) -> openAt(A) must actually return to A.
        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let sw =
            start_switch_workspace_outcome(Some(ledger_b.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(sw).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );

        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let summary_a = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&summary_a.workspace_path)
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        // 2. openAt(invalid_path) must enter Failed state and block implicit default fallback.
        let invalid_file = tmp.path().join("not-a-directory");
        fs::write(&invalid_file, "plain file").unwrap();

        let err = Workspace::open_at(
            invalid_file.display().to_string(),
            None,
            Some(pref.display().to_string()),
        )
        .expect_err("openAt on a regular file must fail");
        assert!(!err.is_empty());

        assert!(
            Workspace::get_summary(System::default()).is_err(),
            "getSummary must fail in Failed state instead of opening the default workspace"
        );
        assert!(
            start_get_git_backup_status(None).is_err(),
            "getGitBackupStatus must fail in Failed state instead of opening the default workspace"
        );
        assert!(
            start_switch_workspace_outcome(Some(ledger_b.display().to_string()), None).is_err(),
            "switchOutcome must fail in Failed state instead of opening the default workspace"
        );
        assert!(Workspace::take_restore_warning().is_none());

        // 3. Explicit recovery via valid openAt succeeds.
        Workspace::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let recovered = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&recovered.workspace_path)
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        Workspace::reset();
    }

    #[test]
    fn b3_preserves_trailing_spaces_in_paths_across_open_and_switch() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let spaced = tmp.path().join("book ");
        let trimmed_sibling = tmp.path().join("book");
        fs::create_dir(&spaced).unwrap();
        let second = tmp.path().join("second ");
        fs::create_dir(&second).unwrap();
        let pref = tmp.path().join("pref .json");

        Workspace::open_at(
            spaced.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        assert!(spaced.join("workspace.toml").is_file());
        assert!(
            !trimmed_sibling.exists(),
            "trailing space must not be stripped into sibling `book` directory"
        );
        let summary = Workspace::get_summary(System::default()).unwrap();
        assert_eq!(
            PathBuf::from(&summary.workspace_path)
                .canonicalize()
                .unwrap(),
            spaced.canonicalize().unwrap()
        );

        // Blank path is rejected cleanly without touching `second`.
        assert!(start_switch_workspace_outcome(Some("   ".to_owned()), None).is_err());
        assert!(fs::read_dir(&second).unwrap().next().is_none());

        // Switching to a trailing-space path preserves it intact and persists prefs.
        let fut =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(fut).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );
        assert!(second.join("workspace.toml").is_file());
        assert!(!tmp.path().join("second").exists());
        assert!(pref.is_file());

        Workspace::reset();
    }

    #[test]
    fn b4_explicit_override_init_is_isolated_from_environment() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let override_dir = tmp.path().join("explicit-override");

        let host_default = init_with_explicit_override(data_dir.clone(), None, None).unwrap();
        assert_eq!(
            host_default.current_root().unwrap().canonicalize().unwrap(),
            data_dir.join("workspace").canonicalize().unwrap()
        );

        let host_override =
            init_with_explicit_override(data_dir, None, Some(override_dir.clone())).unwrap();
        assert_eq!(
            host_override
                .current_root()
                .unwrap()
                .canonicalize()
                .unwrap(),
            override_dir.canonicalize().unwrap()
        );

        Workspace::reset();
    }

    #[test]
    fn t02_switch_workspace_outcome_distinguishes_cancelled_same_root_switched_and_blank() {
        use nsh_core::element::PropEnum;

        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        fs::create_dir(&second).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        // Verify the JS wire strings exported by PropEnum.
        assert_eq!(WorkspaceSwitchOutcome::Switched.js_name(), "switched");
        assert_eq!(WorkspaceSwitchOutcome::Cancelled.js_name(), "cancelled");
        assert_eq!(WorkspaceSwitchOutcome::SameRoot.js_name(), "same_root");

        // Cancelled (`None`) before any host is initialized must NOT initialize a host or bump generation.
        let gen_uninit = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        let cancelled_uninit = start_switch_workspace_outcome(None, None).unwrap();
        assert_eq!(
            futures_block_on(cancelled_uninit).unwrap(),
            WorkspaceSwitchOutcome::Cancelled
        );
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_uninit);
        assert!(matches!(
            *BRIDGE.read().unwrap(),
            BridgeState::Uninitialized
        ));

        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

        // Cancelled (`None`) on an active host must NOT quiesce, bump generation, or write preference.
        let cancelled = start_switch_workspace_outcome(None, None).unwrap();
        assert_eq!(
            futures_block_on(cancelled).unwrap(),
            WorkspaceSwitchOutcome::Cancelled
        );
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_a);
        assert!(!pref.exists());

        // Blank string is rejected explicitly (distinct from `None` / cancelled).
        let blank_err = start_switch_workspace_outcome(Some("   ".to_owned()), None)
            .err()
            .expect("blank path must be rejected");
        assert!(blank_err.contains("cannot be empty"));

        // Same-root resolves to `same_root` without advancing generation.
        let same = start_switch_workspace_outcome(Some(first.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(same).unwrap(),
            WorkspaceSwitchOutcome::SameRoot
        );
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_a);
        assert!(pref.is_file());

        // Different valid target resolves to `switched` and advances generation.
        let switched =
            start_switch_workspace_outcome(Some(second.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(switched).unwrap(),
            WorkspaceSwitchOutcome::Switched
        );
        assert!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire) > gen_a);

        Workspace::reset();
    }

    #[test]
    fn t02_switch_rollback_preserves_quiesce_changes_and_generation_isolation() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        let invalid = tmp.path().join("not-a-workspace");
        fs::create_dir(&second).unwrap();
        fs::create_dir(&invalid).unwrap();
        fs::write(invalid.join("notes.txt"), "not a ledger").unwrap();
        let pref = tmp.path().join("last-workspace.json");

        let (hub_id, mut rx) = EVENT_HUB.register();
        Workspace::open_at(
            first.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        let v0 = Workspace::get_snapshot_version(System::default())
            .unwrap()
            .0;
        while rx.try_recv().is_ok() {}

        // 1. External edit lands around a FAILED switch attempt -> rollback must resync A and deliver event.
        let journals_dir = first.join("journals");
        fs::create_dir_all(&journals_dir).unwrap();
        fs::write(
            journals_dir.join("2026-05.toml"),
            r#"schema_version = 1

[[tx]]
id = 201
date = 2026-05-14
status = "cleared"
memo = "Rollback visible"
postings = [
  { account = "Assets:Cash", amount = "-15.00", currency = "CNY" },
  { account = "Expenses:Food", amount = "15.00", currency = "CNY" },
]
"#,
        )
        .unwrap();
        let failed =
            start_switch_workspace_outcome(Some(invalid.display().to_string()), None).unwrap();
        assert!(futures_block_on(failed).is_err());
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_a);

        let after_fail = Workspace::get_summary(System::default()).unwrap();
        let v1 = after_fail.snapshot_version.0;
        assert_eq!(after_fail.tx_count, 1);
        assert!(v1 > v0);

        let mut saw_snapshot = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.generation == gen_a
                && let WorkspaceAppEvent::SnapshotPublished(snap) =
                    WorkspaceAppEvent::try_from(ev.event).unwrap()
                && snap.snapshot_version.0 == v1
            {
                saw_snapshot = true;
            }
        }
        assert!(
            saw_snapshot,
            "failed switch rollback must deliver reconciled snapshotPublished event"
        );

        // 2. External invalidation lands around a SAME-ROOT switch -> rollback must surface invalid health.
        let manifest = first.join("workspace.toml");
        let original_manifest = fs::read(&manifest).unwrap();
        fs::write(&manifest, b"[").unwrap();
        let same = start_switch_workspace_outcome(Some(first.display().to_string()), None).unwrap();
        assert_eq!(
            futures_block_on(same).unwrap(),
            WorkspaceSwitchOutcome::SameRoot
        );
        assert_eq!(ACTIVE_HOST_GENERATION.load(Ordering::Acquire), gen_a);

        let invalid_health = Workspace::get_health(System::default()).unwrap();
        assert!(!invalid_health.is_valid);

        let mut saw_invalid = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.generation == gen_a
                && let WorkspaceAppEvent::ValidityChanged(health) =
                    WorkspaceAppEvent::try_from(ev.event).unwrap()
                && !health.is_valid
            {
                saw_invalid = true;
            }
        }
        assert!(
            saw_invalid,
            "same-root switch rollback must deliver reconciled validityChanged(false) event"
        );

        // 3. Restored A watcher still delivers subsequent external edits.
        fs::write(&manifest, &original_manifest).unwrap();
        let recovered_event = TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for restored A watcher event"
                );
                let event = tokio::time::timeout(remaining, rx.recv())
                    .await
                    .expect("event timeout")
                    .expect("channel closed");
                if event.generation != gen_a {
                    continue;
                }
                if let WorkspaceAppEvent::ValidityChanged(health) =
                    WorkspaceAppEvent::try_from(event.event).unwrap()
                    && health.is_valid
                {
                    break health;
                }
            }
        });
        assert!(recovered_event.is_valid);

        // 4. Successful A -> B switch advances generation so late A events are filtered out.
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
            event: AppEvent::SnapshotPublished(ledger_app::SnapshotPublishedEvent {
                snapshot_version: 7777,
            }),
        });
        while let Ok(ev) = rx.try_recv() {
            if ev.generation == ACTIVE_HOST_GENERATION.load(Ordering::Acquire)
                && let WorkspaceAppEvent::SnapshotPublished(snap) =
                    WorkspaceAppEvent::try_from(ev.event).unwrap()
            {
                assert_ne!(
                    snap.snapshot_version.0, 7777,
                    "late A event must not match B's active generation"
                );
            }
        }

        let manifest_b = second.join("workspace.toml");
        let original_b = fs::read(&manifest_b).unwrap();
        fs::write(&manifest_b, b"[").unwrap();
        let b_event = TOKIO_RT.block_on(async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                assert!(!remaining.is_zero(), "timed out waiting for B event");
                let event = tokio::time::timeout(remaining, rx.recv())
                    .await
                    .expect("event timeout")
                    .expect("channel closed");
                if event.generation != gen_b {
                    continue;
                }
                if let WorkspaceAppEvent::ValidityChanged(health) =
                    WorkspaceAppEvent::try_from(event.event).unwrap()
                    && !health.is_valid
                {
                    break health;
                }
            }
        });
        assert!(!b_event.is_valid);

        fs::write(&manifest_b, original_b).unwrap();
        EVENT_HUB.unregister(hub_id);
        Workspace::reset();
    }

    /// Minimal single-threaded future poller with NO Tokio context entered,
    /// verifying our async bridge methods work on any executor.
    pub(crate) fn futures_block_on<F: Future>(future: F) -> F::Output {
        use std::{pin::pin, thread::Thread};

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

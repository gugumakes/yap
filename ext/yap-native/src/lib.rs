//! NSH mixed in-process native extension for YAP (`yap-native`).
//!
//! Exposes `ledger_app::WorkspaceHost`, synchronous/asynchronous JSON command
//! dispatch, workspace switching, and cross-thread workspace events to QuickJS
//! via `import { LedgerBridge } from 'yap-native'`.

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
        CallCx, Callback, Later, PropEnum, Registry, Spawned, System, after_answer, module,
        native_module, spawn,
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

/// Registers the `yap-native` module exported to TSX.
#[native_module("yap-native")]
fn native(registry: &mut Registry) {
    registry.module::<LedgerBridge>();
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

#[derive(Clone)]
enum SubscriberCallback {
    Typed(Callback<workspace::WorkspaceAppEvent>),
    LegacyJson(Callback<String>),
}

/// Per-VM JS event listener registry stored in `System::locals`.
///
/// `Callback<T>` is `!Send` and must remain on the engine thread. Each VM
/// with active listeners owns one engine-thread pump task reading Rust
/// `AppEvent` values from `EVENT_HUB` and converting them on the engine thread
/// for typed JS listeners (or lazily to JSON only for legacy listeners).
#[derive(Default)]
pub(crate) struct VmSubscribers {
    listeners: RefCell<Vec<(u32, SubscriberCallback)>>,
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
        self.listeners
            .borrow_mut()
            .push((id, SubscriberCallback::Typed(listener)));
        self.ensure_pump(cx);
        id
    }

    fn add(self: &Rc<Self>, listener: Callback<String>, cx: &CallCx<'_>) -> u32 {
        let id = NEXT_SUBSCRIPTION_ID.fetch_add(1, Ordering::Relaxed);
        self.listeners
            .borrow_mut()
            .push((id, SubscriberCallback::LegacyJson(listener)));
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
                    let listeners: Vec<(u32, SubscriberCallback)> = subs
                        .listeners
                        .borrow()
                        .iter()
                        .map(|(id, cb)| (*id, cb.clone()))
                        .collect();
                    let typed_event = if listeners
                        .iter()
                        .any(|(_, cb)| matches!(cb, SubscriberCallback::Typed(_)))
                    {
                        workspace::WorkspaceAppEvent::try_from(queued.event.clone()).ok()
                    } else {
                        None
                    };
                    let legacy_json = if listeners
                        .iter()
                        .any(|(_, cb)| matches!(cb, SubscriberCallback::LegacyJson(_)))
                    {
                        serde_json::to_string(&queued.event).ok()
                    } else {
                        None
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
                        match cb {
                            SubscriberCallback::Typed(cb) => {
                                let Some(ref ev) = typed_event else {
                                    continue;
                                };
                                cb.post(ev.clone());
                            }
                            SubscriberCallback::LegacyJson(cb) => {
                                let Some(ref json) = legacy_json else {
                                    continue;
                                };
                                cb.post(json.clone());
                            }
                        }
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

fn start_switch_workspace(
    path: String,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<bool, String>> + 'static>>, String> {
    if path.trim().is_empty() {
        return Err("switch_workspace: workspace path cannot be empty".to_owned());
    }
    let host = ensure_host(sys_data_dir)?;
    let fut = start_switch_workspace_outcome_on_host(host, PathBuf::from(path));
    Ok(Box::pin(async move {
        Ok(matches!(fut.await?, WorkspaceSwitchOutcome::Switched))
    }))
}

fn start_call_async(
    command: String,
    args_json: String,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pin<Box<dyn Future<Output = Result<String, String>> + 'static>>, String> {
    let host = ensure_host(sys_data_dir)?;
    if command == "switch_workspace" {
        // Delegate directly to `ledger_app::dispatch_async` so argument decoding
        // uses the exact same `#[derive(Deserialize)] #[serde(deny_unknown_fields)]`
        // `SwitchArgs` struct as `dispatch_sync` (rejecting duplicate JSON keys,
        // non-string `locale`, and unknown fields with zero filesystem side effects).
        let (tx, rx) = tokio::sync::oneshot::channel();
        let host_for_task = Arc::clone(&host);
        TOKIO_RT.spawn(async move {
            let result = ledger_app::dispatch_async(
                Arc::clone(&host_for_task),
                "switch_workspace",
                &args_json,
            )
            .await;
            if matches!(result.as_deref(), Ok("true")) {
                record_workspace_switch(&host_for_task);
            }
            let _ = tx.send(result);
        });
        return Ok(Box::pin(async move {
            rx.await
                .map_err(|_| "switch workspace worker terminated unexpectedly".to_owned())?
        }));
    }

    if !ledger_app::is_async_command(&command) {
        return Err(format!("Unknown async command: {command}"));
    }

    // Pin the active session synchronously BEFORE enqueueing on Tokio and
    // BEFORE returning a Promise to JS so subsequent sync calls (`openAt`,
    // `callSync('switch_workspace', ...)`, `reset`) cannot race ahead of
    // `begin_async_op()`.
    let session = host.begin_async_op()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = TOKIO_RT.spawn(async move {
        let result = match runtime::acquire_background_permit().await {
            Ok(_permit) => ledger_app::dispatch_async_pinned(session, &command, &args_json).await,
            Err(err) => Err(err),
        };
        let _ = tx.send(result);
    });
    let abort_on_drop = AbortOnDrop(handle);
    Ok(Box::pin(async move {
        let _abort_on_drop = abort_on_drop;
        rx.await
            .map_err(|_| "async command worker terminated unexpectedly".to_owned())?
    }))
}

pub(crate) fn format_restore_warning(warning: RestoreWarning) -> String {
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
        let root_path = PathBuf::from(&root);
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

    /// Execute a synchronous ledger command with a JSON argument object.
    pub fn call_sync(command: String, args_json: String, sys: System) -> Result<String, String> {
        let host = ensure_host(sys.data_dir)?;
        let result = ledger_app::dispatch_sync(&host, &command, &args_json)?;
        if command == "switch_workspace" && result == "true" {
            record_workspace_switch(&host);
        }
        Ok(result)
    }

    /// Execute an asynchronous ledger command on the dedicated Tokio runtime.
    pub fn call_async(
        command: String,
        args_json: String,
        sys: System,
    ) -> Result<Later<String>, String> {
        Ok(Later::new(start_call_async(
            command,
            args_json,
            sys.data_dir,
        )?))
    }

    /// Switch the active workspace to `path` on a blocking worker thread.
    pub fn switch_workspace(path: String, sys: System) -> Result<Later<bool>, String> {
        Ok(Later::new(start_switch_workspace(path, sys.data_dir)?))
    }

    /// Switch the active workspace to `path` on a blocking worker thread,
    /// returning `"switched"`, `"same_root"`, or `"cancelled"` (when `path` is
    /// `null`/`undefined`). Rejects on switch failure after rolling back the
    /// previous session.
    pub fn switch_workspace_outcome(
        path: Option<String>,
        sys: System,
    ) -> Result<Later<WorkspaceSwitchOutcome>, String> {
        Ok(Later::new(start_switch_workspace_outcome(
            path,
            sys.data_dir,
        )?))
    }

    /// Consume the one-shot startup restore warning, or `null` when none occurred.
    pub fn take_restore_warning() -> Option<String> {
        let host = {
            let guard = BRIDGE.read().unwrap_or_else(|e| e.into_inner());
            match &*guard {
                BridgeState::Active(inst) => Arc::clone(&inst.host),
                BridgeState::Uninitialized | BridgeState::Failed(_) => return None,
            }
        };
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
        LedgerBridge::reset();
        guard
    }

    include!("../../../tests/fixtures/nsh.rs");

    #[test]
    fn baseline_native_dispatch_reads_the_same_ledger_and_switches_to_b() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, second) = baseline_roots(&tmp);
        LedgerBridge::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let call = |command: &str, args: serde_json::Value| {
            let result =
                LedgerBridge::call_sync(command.into(), args.to_string(), System::default())
                    .unwrap();
            serde_json::from_str::<serde_json::Value>(&result).unwrap()
        };
        use serde_json::json;
        let a = call("reload_workspace", json!({}));
        assert_eq!(a["txCount"], 4);
        let page = call(
            "query_register",
            json!({"request":{"filter":{},"sortDirection":"asc","offset":0,"limit":10}}),
        );
        assert_eq!(page["snapshotVersion"], a["snapshotVersion"]);
        let rows = &page["rows"];
        assert_eq!(rows[0]["transaction"]["postings"][0]["currency"], "USD");
        assert_eq!(rows[1]["transaction"]["id"], 2);
        assert_eq!(rows[2]["transaction"]["id"], 1);
        assert_eq!(rows[3]["balanceAssertion"]["passed"], true);
        assert_eq!(rows[4]["transaction"]["postings"][1]["payee"], "B");
        let allocations = call("get_budget_allocations", json!({}));
        assert_eq!(allocations[0]["toEnvelopeName"], "Meals");
        let switch = start_switch_workspace(second.display().to_string(), None).unwrap();
        assert!(futures_block_on(switch).unwrap());
        let b = call("get_workspace_summary", json!({}));
        assert_eq!(b["txCount"], 0);
        assert!(b["snapshotVersion"].as_u64().unwrap() < a["snapshotVersion"].as_u64().unwrap());
        LedgerBridge::reset();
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
                let value = serde_json::to_value(&event.event).unwrap();
                if value["type"] == "validityChanged" && value["payload"]["isValid"] == false {
                    break value;
                }
            }
        });
        assert_eq!(received["type"], "validityChanged");
        assert_eq!(received["payload"]["isValid"], false);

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

        // Drive the returned futures WITHOUT an ambient Tokio runtime to prove
        // TOKIO_RT supplies the reactor.
        let status_fut =
            start_call_async("get_git_backup_status".to_owned(), "{}".to_owned(), None).unwrap();
        let status_json = futures_block_on(status_fut).unwrap();
        let status: serde_json::Value = serde_json::from_str(&status_json).unwrap();
        assert_eq!(status["repoInitialized"], false);

        let switch_fut = start_switch_workspace(second.display().to_string(), None).unwrap();
        let switched = futures_block_on(switch_fut).unwrap();
        assert!(switched);

        let switch_again_fut = start_switch_workspace(second.display().to_string(), None).unwrap();
        let switched_again = futures_block_on(switch_again_fut).unwrap();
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

        init_with_explicit_override(data_dir, Some(config_dir), None).unwrap();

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

    #[test]
    fn b1_sync_start_pins_before_first_poll_and_blocks_immediate_switch() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // Saturate both Tokio workers so the spawned task stays queued.
        let saturation = WorkerSaturation::start();

        // NOTE: We DO NOT poll `queued_git_init` at all! `start_call_async`
        // (called synchronously inside `LedgerBridge::call_async` before
        // returning `Later<String>`) must already have pinned A.
        let queued_git_init = start_call_async(
            "init_git_backup".to_owned(),
            r#"{"allowNested":true}"#.to_owned(),
            None,
        )
        .unwrap();

        // Immediate synchronous `switch_workspace` on the next line MUST fail!
        let sync_switch_err = LedgerBridge::call_sync(
            "switch_workspace".to_owned(),
            serde_json::json!({ "path": ledger_b.display().to_string() }).to_string(),
            System::default(),
        )
        .expect_err("sync switch_workspace must reject before async Future is even polled");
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
        if let Ok(json) = init_result {
            let status: serde_json::Value = serde_json::from_str(&json).unwrap();
            assert_eq!(status["repoInitialized"], true);
            assert!(ledger_a.join(".git").exists());
        }

        LedgerBridge::reset();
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
        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref_a.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

        let saturation = WorkerSaturation::start();

        // Enqueue `init_git_backup` on A, then drop the unpolled Future immediately.
        let cancelled_init = start_call_async(
            "init_git_backup".to_owned(),
            r#"{"allowNested":true}"#.to_owned(),
            None,
        )
        .unwrap();
        drop(cancelled_init);

        // Simulate a stale event from A already sitting in EVENT_HUB before reset.
        EVENT_HUB.publish(QueuedEvent {
            generation: gen_a,
            event: AppEvent::SnapshotPublished(ledger_app::SnapshotPublishedEvent {
                snapshot_version: 9999,
            }),
        });

        // Retire A and open B while workers are still blocked.
        LedgerBridge::reset();
        LedgerBridge::open_at(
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
                let parsed = serde_json::to_value(&event.event).unwrap();
                if parsed["payload"]["snapshotVersion"] == 9999 {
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
                let value = serde_json::to_value(&event.event).unwrap();
                if value["type"] == "validityChanged" && value["payload"]["isValid"] == false {
                    break value;
                }
            }
        });
        assert_eq!(b_event["payload"]["isValid"], false);

        fs::write(&manifest_b, original_b).unwrap();
        EVENT_HUB.unregister(hub_id);
        LedgerBridge::reset();
    }

    #[test]
    fn b2b_dropping_switch_future_still_advances_generation_and_updates_cache_key() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_before = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);

        // Start switchWorkspace(B) and immediately DROP the returned Future.
        let switch_fut = start_switch_workspace(ledger_b.display().to_string(), None).unwrap();
        drop(switch_fut);

        // Wait for the background blocking switch to commit B and advance generation.
        let deadline = Instant::now() + Duration::from_secs(10);
        while ACTIVE_HOST_GENERATION.load(Ordering::Acquire) == gen_before {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for detached switchWorkspace to advance generation"
            );
            thread::sleep(Duration::from_millis(10));
        }

        // Verify the active workspace is now B and its cache key was updated so
        // calling `openAt(A)` actually switches back to A instead of staying on B.
        let summary_b: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(summary_b["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            ledger_b.canonicalize().unwrap()
        );

        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let summary_a: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(summary_a["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        LedgerBridge::reset();
    }

    #[test]
    fn b3_open_at_reopens_after_switch_and_failed_open_blocks_default_fallback() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let ledger_a = tmp.path().join("ledger-a");
        let ledger_b = tmp.path().join("ledger-b");
        fs::create_dir(&ledger_b).unwrap();
        let pref = tmp.path().join("last-workspace.json");

        // 1. openAt(A) -> switchWorkspace(B) -> openAt(A) must actually return to A.
        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let sw = start_switch_workspace(ledger_b.display().to_string(), None).unwrap();
        assert!(futures_block_on(sw).unwrap());

        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let summary_a: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(summary_a["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        // 2. openAt(invalid_path) must enter Failed state and block implicit default fallback.
        let invalid_file = tmp.path().join("not-a-directory");
        fs::write(&invalid_file, "plain file").unwrap();

        let err = LedgerBridge::open_at(
            invalid_file.display().to_string(),
            None,
            Some(pref.display().to_string()),
        )
        .expect_err("openAt on a regular file must fail");
        assert!(!err.is_empty());

        assert!(
            LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .is_err(),
            "callSync must fail in Failed state instead of opening the default workspace"
        );
        assert!(
            start_call_async("get_git_backup_status".to_owned(), "{}".to_owned(), None).is_err(),
            "callAsync must fail in Failed state instead of opening the default workspace"
        );
        assert!(
            start_switch_workspace(ledger_b.display().to_string(), None).is_err(),
            "switchWorkspace must fail in Failed state instead of opening the default workspace"
        );
        assert!(LedgerBridge::take_restore_warning().is_none());

        // 3. Explicit recovery via valid openAt succeeds.
        LedgerBridge::open_at(
            ledger_a.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let recovered: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(recovered["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            ledger_a.canonicalize().unwrap()
        );

        LedgerBridge::reset();
    }

    #[test]
    fn b3_preserves_trailing_spaces_in_paths_and_rejects_invalid_async_switch_locale() {
        let _test_guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let spaced = tmp.path().join("book ");
        let trimmed_sibling = tmp.path().join("book");
        fs::create_dir(&spaced).unwrap();
        let second = tmp.path().join("second ");
        fs::create_dir(&second).unwrap();
        let pref = tmp.path().join("pref .json");

        LedgerBridge::open_at(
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
        let summary: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(summary["workspacePath"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            spaced.canonicalize().unwrap()
        );

        // Async `switch_workspace` must reject non-string `locale: 42` AND
        // duplicate JSON fields (`{"path":"A","path":"B"}`,
        // `{"path":"B","locale":42,"locale":null}`) just like `dispatch_sync`,
        // with zero filesystem side effects in `second`.
        let bad_cases = [
            (
                "numeric locale",
                serde_json::json!({
                    "path": second.display().to_string(),
                    "locale": 42,
                })
                .to_string(),
            ),
            (
                "duplicate path",
                format!(
                    r#"{{"path":{},"path":{}}}"#,
                    serde_json::to_string(&spaced.display().to_string()).unwrap(),
                    serde_json::to_string(&second.display().to_string()).unwrap(),
                ),
            ),
            (
                "duplicate locale with bad first value",
                format!(
                    r#"{{"path":{},"locale":42,"locale":null}}"#,
                    serde_json::to_string(&second.display().to_string()).unwrap(),
                ),
            ),
            (
                "unknown extra field",
                serde_json::json!({
                    "path": second.display().to_string(),
                    "extra": null,
                })
                .to_string(),
            ),
        ];

        for (label, bad_args) in bad_cases {
            assert!(
                LedgerBridge::call_sync(
                    "switch_workspace".to_owned(),
                    bad_args.clone(),
                    System::default()
                )
                .is_err(),
                "callSync switch_workspace must reject {label}"
            );
            let async_fut =
                start_call_async("switch_workspace".to_owned(), bad_args, None).unwrap();
            let async_err = futures_block_on(async_fut)
                .expect_err(&format!("callAsync switch_workspace must reject {label}"));
            assert!(
                async_err.starts_with("switch_workspace:"),
                "unexpected async switch_workspace error for {label}: {async_err}"
            );
            assert!(
                fs::read_dir(&second).unwrap().next().is_none(),
                "rejected {label} must leave target folder completely untouched"
            );
        }

        // Valid `locale: "zh-CN"` with trailing-space path succeeds on async switch_workspace.
        let ok_args = serde_json::json!({
            "path": second.display().to_string(),
            "locale": "zh-CN",
        })
        .to_string();
        let fut = start_call_async("switch_workspace".to_owned(), ok_args, None).unwrap();
        assert_eq!(futures_block_on(fut).unwrap(), "true");
        assert!(second.join("workspace.toml").is_file());
        assert!(!tmp.path().join("second").exists());
        assert!(pref.is_file());

        LedgerBridge::reset();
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

        LedgerBridge::reset();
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

        LedgerBridge::open_at(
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

        // Legacy `switch_workspace` keeps returning `false` for same-root and `true` for switched.
        let legacy_same = start_switch_workspace(second.display().to_string(), None).unwrap();
        assert!(!futures_block_on(legacy_same).unwrap());
        let legacy_switched = start_switch_workspace(first.display().to_string(), None).unwrap();
        assert!(futures_block_on(legacy_switched).unwrap());

        LedgerBridge::reset();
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
        LedgerBridge::open_at(
            first.display().to_string(),
            Some("CNY".to_owned()),
            Some(pref.display().to_string()),
        )
        .unwrap();
        let gen_a = ACTIVE_HOST_GENERATION.load(Ordering::Acquire);
        let initial: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        let v0 = initial["snapshotVersion"].as_u64().unwrap();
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

        let after_fail: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        let v1 = after_fail["snapshotVersion"].as_u64().unwrap();
        assert_eq!(after_fail["txCount"], 1);
        assert!(v1 > v0);

        let mut saw_snapshot = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.generation == gen_a {
                let parsed = serde_json::to_value(&ev.event).unwrap();
                if parsed["type"] == "snapshotPublished"
                    && parsed["payload"]["snapshotVersion"].as_u64() == Some(v1)
                {
                    saw_snapshot = true;
                }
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

        let invalid_summary: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "get_workspace_summary".to_owned(),
                "{}".to_owned(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(invalid_summary["health"]["isValid"], false);

        let mut saw_invalid = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.generation == gen_a {
                let parsed = serde_json::to_value(&ev.event).unwrap();
                if parsed["type"] == "validityChanged" && parsed["payload"]["isValid"] == false {
                    saw_invalid = true;
                }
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
                let value = serde_json::to_value(&event.event).unwrap();
                if value["type"] == "validityChanged" && value["payload"]["isValid"] == true {
                    break value;
                }
            }
        });
        assert_eq!(recovered_event["payload"]["isValid"], true);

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
            if ev.generation == ACTIVE_HOST_GENERATION.load(Ordering::Acquire) {
                let parsed = serde_json::to_value(&ev.event).unwrap();
                assert_ne!(
                    parsed["payload"]["snapshotVersion"].as_u64(),
                    Some(7777),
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
                let value = serde_json::to_value(&event.event).unwrap();
                if value["type"] == "validityChanged" && value["payload"]["isValid"] == false {
                    break value;
                }
            }
        });
        assert_eq!(b_event["payload"]["isValid"], false);

        fs::write(&manifest_b, original_b).unwrap();
        EVENT_HUB.unregister(hub_id);
        LedgerBridge::reset();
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

//! NSH mixed in-process native extension for YAP (`yap-native`).
//!
//! Exposes `ledger_app::WorkspaceHost` directly to QuickJS via typed native
//! modules (`Workspace`, `Register`, `Dashboard`, `Catalog`, `Analytics`,
//! `Transactions`, `History`, `Budgets`, `Projects`, `FX`, `GitBackup`) and
//! typed cross-thread workspace events without JSON command strings.

// Test requests take the same typed decoding path as calls from QuickJS.
// Fail a test at the call site if its input is malformed.
#[cfg(test)]
macro_rules! try_invoke {
    ($method:path, $input:tt $(, $arg:expr)*) => {
        $method(
            nsh_core::element::from_json(&serde_json::json!($input)).unwrap(),
            $($arg,)*
            nsh_core::prelude::System::default(),
        )
    };
}

#[cfg(test)]
macro_rules! invoke {
    ($($call:tt)*) => { try_invoke!($($call)*).unwrap() };
}

// Parse the valid control first. Replacing one field at a time prevents
// an unrelated missing key from making every negative case pass.
#[cfg(test)]
macro_rules! check_input {
    ($ty:ty, $valid:tt; $($key:ident: $bad:tt $(=> $error:literal)?);+ $(;)?) => {{
        let control = serde_json::json!($valid);
        let parsed = nsh_core::element::from_json::<$ty>(&control).unwrap();
        let encoded = nsh_core::element::to_json(&parsed).unwrap();
        assert_eq!(nsh_core::element::from_json::<$ty>(&encoded).unwrap(), parsed);
        $(
            let mut changed = control.clone();
            changed[stringify!($key)] = serde_json::json!($bad);
            let _error = nsh_core::element::from_json::<$ty>(&changed)
                .expect_err(concat!("accepted invalid ", stringify!($ty), ".", stringify!($key)));
            $(assert!(_error.0.contains($error), "{changed}: {_error}");)?
        )+
        parsed
    }};
}

fn host_error(error: impl ToString) -> String {
    error.to_string()
}

// NSH injects System into each call. Resolve the active ledger at the time of
// the call, never when the module is mounted. Async operations pin separately.
// Keep Option<...> visible to #[module]. Capturing it as a single Rust
// type hides optional parameters from NSH's TypeScript generator.
// Map ordinary responses with TryFrom and lists element by element.
// Construct the pinned work before wrapping it in NSH's Later promise.
macro_rules! host_methods {
    (
        $(#[$module_doc:meta])* $name:ident($host:ident);
        $(lifecycle { $($setup:item)* })?
        $(
            $(#[$doc:meta])*
            fn $method:ident($( $arg:ident: $ty:ident $(<$inner:ty>)? ),* $(,)?)
                -> $out:tt $(<$item:ident>)? => $call:expr;
        )*
        $(subscriptions { $($sub:item)* })?
    ) => {
        $(#[$module_doc])*
        #[module]
        pub struct $name;

        #[module]
        impl $name {
            $($($setup)*)?
            $(
                $(#[$doc])*
                pub fn $method($( $arg: $ty $(<$inner>)?, )* sys: System) -> Result<$out $(<$item>)?, String> {
                    let $host = crate::ensure_host(sys.data_dir)?;
                    host_methods!(@return $out $(<$item>)? => $call)
                }
            )*
            $($($sub)*)?
        }
    };
    (@return () => $call:expr) => { $call };
    (@return Later<$item:ident> => $call:expr) => { Ok(Later::new($call)) };
    (@return Vec<$item:ident> => $call:expr) => {
        crate::wire::try_all(($call).map_err(crate::host_error)?)
    };
    (@return $out:ident => $call:expr) => {
        $out::try_from(($call).map_err(crate::host_error)?).map_err(crate::host_error)
    };
}

#[macro_use]
mod wire;
mod async_ops;
mod budgets;
mod reads;
mod register;
mod runtime;
mod transactions;
mod workspace;

use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap},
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
    prelude::{CallCx, Callback, PropEnum, Registry, Spawned, after_answer, native_module, spawn},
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

/// Distinguish events queued before a reset, host replacement or successful
/// in-place switch, even when both ledgers have the same snapshot version.
static ACTIVE_HOST_GENERATION: AtomicU64 = AtomicU64::new(0);

fn active_generation() -> u64 {
    ACTIVE_HOST_GENERATION.load(Ordering::Acquire)
}

fn next_host_generation() {
    ACTIVE_HOST_GENERATION
        .try_update(Ordering::AcqRel, Ordering::Acquire, |id| id.checked_add(1))
        .expect("host generation counter overflow");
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
        workspace_override: Option<PathBuf>,
    },
    Direct {
        root: PathBuf,
        default_currency: String,
        preference_path: PathBuf,
    },
    Switched,
}

struct BridgeInstance {
    key: InitKey,
    pub(crate) host: Arc<WorkspaceHost>,
}

enum BridgeState {
    Uninitialized,
    Active(BridgeInstance),
    Failed(String),
}

static BRIDGE: LazyLock<RwLock<BridgeState>> =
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
        let targets = self
            .senders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for (id, tx) in targets {
            if tx.send(event.clone()).is_err() {
                self.unregister(id);
            }
        }
    }
}

static EVENT_HUB: LazyLock<Arc<EventHub>> = LazyLock::new(Arc::default);

impl EventSink for EventHub {
    fn emit(&self, event: AppEvent) {
        self.publish(QueuedEvent {
            generation: active_generation(),
            event,
        });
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
    listeners: RefCell<BTreeMap<u32, Callback<workspace::WorkspaceAppEvent>>>,
    hub_id: Cell<Option<u64>>,
    pump_task: RefCell<Option<Spawned<()>>>,
}

impl VmSubscribers {
    pub(crate) fn add_typed(
        self: &Rc<Self>,
        listener: Callback<workspace::WorkspaceAppEvent>,
        cx: &CallCx<'_>,
    ) -> u32 {
        let id = NEXT_SUBSCRIPTION_ID.fetch_add(1, Ordering::Relaxed);
        self.listeners.borrow_mut().insert(id, listener);
        self.ensure_pump(cx);
        id
    }

    pub(crate) fn remove(&self, id: u32) {
        self.listeners.borrow_mut().remove(&id);
        if self.listeners.borrow().is_empty() {
            self.stop_pump();
        }
    }

    fn ensure_pump(self: &Rc<Self>, cx: &CallCx<'_>) {
        if self.hub_id.get().is_some() {
            return;
        }
        let (hub_id, mut rx) = EVENT_HUB.register();
        // Each registration has a unique hub id. Unsubscribe + subscribe
        // therefore invalidates the previous pump even in the same JS turn.
        self.hub_id.set(Some(hub_id));
        let weak = Rc::downgrade(self);
        // Return from cx.start immediately: the long-lived task must not
        // keep Core::async_calls_pending() true while there are no events.
        cx.start(async move {
            let Some(subs) = weak.upgrade().filter(|s| s.hub_id.get() == Some(hub_id)) else {
                EVENT_HUB.unregister(hub_id);
                return;
            };
            let task = spawn(async move {
                while let Some(queued) = rx.recv().await {
                    let Some(subs) = weak.upgrade().filter(|s| s.hub_id.get() == Some(hub_id))
                    else {
                        break;
                    };
                    if queued.generation == active_generation() {
                        subs.deliver(hub_id, queued).await;
                    }
                }
            });
            *subs.pump_task.borrow_mut() = Some(task);
        });
    }

    async fn deliver(&self, hub_id: u64, queued: QueuedEvent) {
        let Ok(event) = workspace::WorkspaceAppEvent::try_from(queued.event) else {
            return;
        };
        // Keep subscription order. JS can unsubscribe a later listener,
        // register a new one or switch workspaces between any two callbacks.
        let ids: Vec<_> = self.listeners.borrow().keys().copied().collect();
        for id in ids {
            if self.hub_id.get() != Some(hub_id) || queued.generation != active_generation() {
                break;
            }
            let callback = self.listeners.borrow().get(&id).cloned();
            if let Some(callback) = callback {
                callback.post(event.clone());
                wait_for_js_turn().await;
            }
        }
    }

    fn stop_pump(&self) {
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
    value.filter(|s| !s.trim().is_empty()).map(PathBuf::from)
}

fn default_app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = nsh_core::data_dir() {
        return Ok(dir);
    }
    let directory = |key: &str| {
        std::env::var_os(key)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(target_os = "macos") {
        directory("HOME").map(|p| p.join("Library/Application Support"))
    } else if cfg!(windows) {
        directory("APPDATA")
    } else if cfg!(unix) {
        directory("XDG_DATA_HOME").or_else(|| directory("HOME").map(|p| p.join(".local/share")))
    } else {
        None
    };
    if let Some(base) = base {
        return Ok(base.join("app.yap.ledger"));
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(".yap-data"))
        .map_err(|e| format!("failed to resolve default data directory: {e}"))
}

/// Stop and drain the old host *before* advancing the queue generation.
/// Even a retained async session cannot send to the next workspace.
fn retire_state(guard: &mut BridgeState) {
    if let BridgeState::Active(old) = std::mem::replace(guard, BridgeState::Uninitialized) {
        old.host.invalidate_events();
    }
    next_host_generation();
}

type HostResult = Result<Arc<WorkspaceHost>, String>;

impl BridgeState {
    fn current(&self) -> Option<HostResult> {
        match self {
            Self::Active(existing) => Some(Ok(existing.host.clone())),
            Self::Failed(error) => Some(Err(error.clone())),
            Self::Uninitialized => None,
        }
    }

    fn fail(&mut self, error: String) -> HostResult {
        retire_state(self);
        *self = Self::Failed(error.clone());
        Err(error)
    }

    // All entry points use the same lock, cache and event lifecycle. A failed
    // explicit open must keep failing until an explicit retry or reset.
    fn open(
        &mut self,
        mut key: InitKey,
        create: impl FnOnce(Arc<dyn EventSink>) -> Result<WorkspaceHost, String>,
    ) -> HostResult {
        if let Self::Active(active) = self
            && active.key == key
        {
            let same_root = match &key {
                InitKey::Direct { root, .. } => active
                    .host
                    .current_root()
                    .is_ok_and(|p| canonical_or_raw(&p) == *root),
                _ => true,
            };
            if same_root {
                return Ok(active.host.clone());
            }
        }

        retire_state(self);
        match create(EVENT_HUB.clone()) {
            Ok(host) => {
                // A directory created during open can now be canonicalized.
                if let InitKey::Direct { root, .. } = &mut key
                    && let Ok(actual) = host.current_root()
                {
                    *root = canonical_or_raw(&actual);
                }
                let host = Arc::new(host);
                *self = Self::Active(BridgeInstance {
                    key,
                    host: host.clone(),
                });
                Ok(host)
            }
            Err(err) => self.fail(err),
        }
    }

    fn init(&mut self, data: Option<PathBuf>, config: Option<PathBuf>) -> HostResult {
        let data = match data.map_or_else(default_app_data_dir, Ok) {
            Ok(dir) => dir,
            Err(error) => return self.fail(error),
        };
        self.init_with_override(data, config, WorkspaceHost::workspace_override_from_env())
    }

    fn init_with_override(
        &mut self,
        data: PathBuf,
        config: Option<PathBuf>,
        workspace_override: Option<PathBuf>,
    ) -> HostResult {
        let config = config.unwrap_or_else(|| data.clone());
        let key = InitKey::Default {
            config_dir: config.clone(),
            data_dir: data.clone(),
            workspace_override: workspace_override.clone(),
        };
        self.open(key, |sink| {
            WorkspaceHost::open_default_with_override(config, data, workspace_override, sink)
        })
    }
}

fn bridge_mut() -> std::sync::RwLockWriteGuard<'static, BridgeState> {
    BRIDGE.write().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn open_at_impl(
    root: PathBuf,
    default_currency: String,
    preference_path: PathBuf,
) -> HostResult {
    if root.to_str().is_some_and(|s| s.trim().is_empty()) {
        return bridge_mut().fail("workspace root path cannot be empty".to_owned());
    }
    let key = InitKey::Direct {
        root: canonical_or_raw(&root),
        default_currency: default_currency.clone(),
        preference_path: canonical_or_raw(&preference_path),
    };
    bridge_mut().open(key, |sink| {
        WorkspaceHost::open_at(&root, &default_currency, preference_path, sink)
    })
}

fn current_host() -> Option<HostResult> {
    BRIDGE.read().unwrap_or_else(|e| e.into_inner()).current()
}

pub(crate) fn ensure_host(sys_data_dir: Option<PathBuf>) -> HostResult {
    if let Some(host) = current_host() {
        return host;
    }
    // An explicit open may have won while acquiring the write lock.
    let mut state = bridge_mut();
    state
        .current()
        .unwrap_or_else(|| state.init(sys_data_dir, None))
}

/// Update cache key and advance event generation after an in-place workspace
/// switch succeeds on `host`, provided `host` is still the active bridge host.
fn record_workspace_switch(host: &Arc<WorkspaceHost>) {
    let mut guard = bridge_mut();
    if let BridgeState::Active(existing) = &mut *guard
        && Arc::ptr_eq(&existing.host, host)
    {
        next_host_generation();
        existing.key = InitKey::Switched;
    }
}

type Pending<T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send>>;

pub(crate) fn start_switch_workspace_outcome(
    path: Option<String>,
    sys_data_dir: Option<PathBuf>,
) -> Result<Pending<WorkspaceSwitchOutcome>, String> {
    let Some(path) = path else {
        // Picker cancelled: do not initialize, quiesce, or perturb the active session.
        return Ok(Box::pin(async { Ok(WorkspaceSwitchOutcome::Cancelled) }));
    };
    if path.trim().is_empty() {
        return Err("switch_workspace_outcome: workspace path cannot be empty".to_owned());
    }
    let host = ensure_host(sys_data_dir)?;
    // Dropping a JoinHandle detaches the switch. Commit the generation inside
    // the worker, even if the JS promise goes away before the reply.
    let task = TOKIO_RT.spawn_blocking(move || {
        if host.switch_workspace_to(Path::new(&path))? {
            record_workspace_switch(&host);
            Ok(WorkspaceSwitchOutcome::Switched)
        } else {
            Ok(WorkspaceSwitchOutcome::SameRoot)
        }
    });
    Ok(Box::pin(async move {
        task.await
            .map_err(|_| "switch workspace worker terminated unexpectedly".to_owned())?
    }))
}

pub(crate) fn format_restore_warning(warning: RestoreWarning) -> String {
    format!(
        "Could not reopen the last workspace: {}\nOpened {} instead.",
        warning.reason, warning.fallback_root
    )
}

#[cfg(test)]
mod tests;

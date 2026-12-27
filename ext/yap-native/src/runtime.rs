//! Profile-driven background execution, bounded concurrency, and in-flight read
//! coalescing for `yap-native` (T09).
//!
//! Measurement rationale (Plan Section 6-P, T00 baseline @ 1,000 & 10,000 tx):
//! - All 6 read scenarios (dashboard first paint, 200-row register page,
//!   cross-page selection, archive month expand, filter switch, cashflow
//!   analytics) measured 0.049 ms – 0.655 ms median (p95 <= 0.764 ms) on the
//!   synchronous bridge even at 10,000 transactions. Per Plan T09, these cheap
//!   in-memory reads stay synchronous so they avoid thread-hop latency.
//! - Network/subprocess and blocking disk/switch paths (FX HTTP sync, Git
//!   backup commands, workspace switch) execute on `TOKIO_RT` with:
//!   1. Pre-enqueue session pinning (`WorkspaceHost::begin_async_op`),
//!   2. Bounded background concurrency (`MAX_BACKGROUND_OPS`),
//!   3. Per-session in-flight read coalescing (`ReadCoalescer`) so bursty
//!      duplicate read requests share a single worker and never cross sessions,
//!   4. Guaranteed pin/permit/slot release on completion, error, cancellation,
//!      or worker panic.

use std::{
    collections::HashMap,
    future::Future,
    hash::Hash,
    pin::Pin,
    sync::{Arc, LazyLock, Mutex},
};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

/// Maximum concurrent background I/O / subprocess jobs on `TOKIO_RT`.
pub(crate) const MAX_BACKGROUND_OPS: usize = 4;

static BACKGROUND_SLOTS: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_BACKGROUND_OPS)));

/// Acquire a bounded background execution permit on `TOKIO_RT`.
pub(crate) async fn acquire_background_permit() -> Result<OwnedSemaphorePermit, String> {
    Arc::clone(&BACKGROUND_SLOTS)
        .acquire_owned()
        .await
        .map_err(|_| "background execution pool closed".to_owned())
}

#[cfg(test)]
pub(crate) fn available_background_permits() -> usize {
    BACKGROUND_SLOTS.available_permits()
}

/// Removes an in-flight coalescer entry on drop, including on task abort or panic,
/// and guarantees waiters are notified if the leader exited without publishing.
struct CoalesceGuard<K, V>
where
    K: Eq + Hash + Clone,
    V: Clone,
{
    map: Arc<Mutex<HashMap<K, watch::Receiver<Option<Result<V, String>>>>>>,
    key: K,
    tx: watch::Sender<Option<Result<V, String>>>,
    published: bool,
}

impl<K, V> CoalesceGuard<K, V>
where
    K: Eq + Hash + Clone,
    V: Clone,
{
    fn publish(mut self, result: Result<V, String>) {
        let _ = self.tx.send(Some(result));
        self.published = true;
    }
}

impl<K, V> Drop for CoalesceGuard<K, V>
where
    K: Eq + Hash + Clone,
    V: Clone,
{
    fn drop(&mut self) {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
        if !self.published {
            let _ = self.tx.send(Some(Err(
                "background read worker terminated unexpectedly".to_owned(),
            )));
        }
    }
}

/// Coalesces concurrent identical read-only background operations keyed by
/// `(session_id, ...)` so duplicate bursts run once while staying strictly
/// isolated across workspace switches.
pub(crate) struct ReadCoalescer<K, V>
where
    K: Eq + Hash + Clone + Send + 'static,
    V: Clone + Send + Sync + 'static,
{
    in_flight: Arc<Mutex<HashMap<K, watch::Receiver<Option<Result<V, String>>>>>>,
}

impl<K, V> Default for ReadCoalescer<K, V>
where
    K: Eq + Hash + Clone + Send + 'static,
    V: Clone + Send + Sync + 'static,
{
    fn default() -> Self {
        Self {
            in_flight: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl<K, V> ReadCoalescer<K, V>
where
    K: Eq + Hash + Clone + Send + 'static,
    V: Clone + Send + Sync + 'static,
{
    /// Join an existing in-flight read for `key`, or spawn a single leader task
    /// on `TOKIO_RT` (bounded by `MAX_BACKGROUND_OPS`).
    ///
    /// `make_work` is invoked synchronously ONLY when this caller becomes the
    /// leader, allowing callers to pin the active workspace session before any
    /// background task is enqueued.
    ///
    /// Dropping a returned Future cancels only that waiter; any other waiters
    /// still receive the leader's result, and the leader always cleans up its
    /// coalescer entry and pinned session on completion, error, or panic.
    pub(crate) fn join_or_spawn<F, Fut>(
        &self,
        key: K,
        make_work: F,
    ) -> Result<Pin<Box<dyn Future<Output = Result<V, String>> + Send + 'static>>, String>
    where
        F: FnOnce() -> Result<Fut, String>,
        Fut: Future<Output = Result<V, String>> + Send + 'static,
    {
        let mut rx = {
            let mut guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&key) {
                existing.clone()
            } else {
                let fut = make_work()?;
                let (tx, rx) = watch::channel(None);
                guard.insert(key.clone(), rx.clone());
                let map = Arc::clone(&self.in_flight);
                let guard_entry = CoalesceGuard {
                    map,
                    key,
                    tx,
                    published: false,
                };
                crate::TOKIO_RT.spawn(async move {
                    let guard_entry = guard_entry;
                    let result = match acquire_background_permit().await {
                        Ok(_permit) => fut.await,
                        Err(err) => Err(err),
                    };
                    guard_entry.publish(result);
                });
                rx
            }
        };

        Ok(Box::pin(async move {
            loop {
                if let Some(result) = rx.borrow_and_update().clone() {
                    return result;
                }
                if rx.changed().await.is_err() {
                    return Err("background read worker terminated unexpectedly".to_owned());
                }
            }
        }))
    }

    #[cfg(test)]
    fn in_flight_len(&self) -> usize {
        self.in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        TOKIO_RT, ensure_host,
        tests::{futures_block_on, lock_bridge},
        workspace::{Workspace, start_get_git_backup_status},
    };
    use std::{
        fs,
        sync::{
            Barrier,
            atomic::{AtomicUsize, Ordering},
        },
        thread,
        time::{Duration, Instant},
    };

    #[test]
    fn t09_waiter_cancellation_while_blocking_task_runs_keeps_session_pinned_until_work_finishes() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        Workspace::open_at(
            a.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();

        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);

        // Pin session BEFORE enqueueing and move the guard into the non-cancellable blocking work.
        let session = host.begin_async_op().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let handle = TOKIO_RT.spawn(async move {
            let result = tokio::task::spawn_blocking(move || {
                let _pinned = session;
                entered_w.wait();
                release_w.wait();
                Ok(())
            })
            .await
            .map_err(|e| format!("worker failed: {e}"))
            .and_then(|inner| inner);
            let _ = tx.send(result);
        });
        let waiter = {
            let abort_on_drop = crate::AbortOnDrop(handle);
            async move {
                let _abort_on_drop = abort_on_drop;
                rx.await
            }
        };

        // Wait until blocking disk/IO work is actually running inside spawn_blocking.
        entered.wait();

        // Cancel the waiter (drop the JS Promise) while blocking work is STILL running.
        drop(waiter);

        // Dropping the Promise must NOT release the session prematurely: switch must still reject!
        let err = host
            .switch_workspace_to(&b)
            .expect_err("switch must remain blocked while blocking op still holds pinned session");
        assert!(err.contains("Wait for the current workspace operation"));
        assert!(!b.join("workspace.toml").exists());

        // Let the blocking work finish; session guard drops and switch succeeds immediately after.
        release.wait();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&b) {
                Ok(true) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                other => panic!("expected switch to succeed after blocking op finished: {other:?}"),
            }
        }
        assert!(b.join("workspace.toml").is_file());

        Workspace::reset();
    }

    #[test]
    fn t09_error_and_panic_in_background_worker_release_pinned_session_and_coalescer_slot() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        Workspace::open_at(
            a.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();
        let coalescer: ReadCoalescer<(u64, &'static str), u32> = ReadCoalescer::default();

        // 1. Worker returning Err releases pin and coalescer slot.
        let session_id = {
            let s = host.begin_async_op().unwrap();
            s.session_id()
        };
        let err_fut = coalescer
            .join_or_spawn((session_id, "err"), || {
                let pinned = host.begin_async_op()?;
                Ok(async move {
                    let _pinned = pinned;
                    Err::<u32, String>("boom error".into())
                })
            })
            .unwrap();
        assert_eq!(futures_block_on(err_fut).unwrap_err(), "boom error");
        assert_eq!(coalescer.in_flight_len(), 0);

        // 2. Worker panicking inside async task releases pin, permit, and coalescer slot.
        let panic_fut = coalescer
            .join_or_spawn((session_id, "panic"), || {
                let pinned = host.begin_async_op()?;
                Ok(async move {
                    let _pinned = pinned;
                    panic!("simulated worker panic");
                })
            })
            .unwrap();
        let panic_err = futures_block_on(panic_fut).unwrap_err();
        assert!(panic_err.contains("terminated unexpectedly"));
        assert_eq!(coalescer.in_flight_len(), 0);

        // 3. Subsequent switch to B succeeds cleanly (no leaked pin or permit).
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&b) {
                Ok(true) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                other => panic!("switch failed after error/panic recovery: {other:?}"),
            }
        }

        Workspace::reset();
    }

    #[test]
    fn t09_coalescer_merges_duplicate_concurrent_reads_and_isolates_sessions() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        Workspace::open_at(
            a.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();
        let host = ensure_host(None).unwrap();
        let session_a = host.begin_async_op().unwrap().session_id();

        let coalescer: ReadCoalescer<(u64, &'static str), u64> = ReadCoalescer::default();
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let spawn_for = |session_id: u64,
                         runs: &Arc<AtomicUsize>,
                         entered: &Arc<Barrier>,
                         release: &Arc<Barrier>| {
            let runs = Arc::clone(runs);
            let entered = Arc::clone(entered);
            let release = Arc::clone(release);
            coalescer
                .join_or_spawn((session_id, "read"), move || {
                    let count = runs.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(async move {
                        tokio::task::spawn_blocking(move || {
                            entered.wait();
                            release.wait();
                            Ok(session_id * 100 + count as u64)
                        })
                        .await
                        .map_err(|e| e.to_string())?
                    })
                })
                .unwrap()
        };

        // Three concurrent waiters on session A: only ONE leader executes; dropping waiter #1
        // does not cancel waiters #2 and #3.
        let f1 = spawn_for(session_a, &runs, &entered, &release);
        let f2 = spawn_for(session_a, &runs, &entered, &release);
        let f3 = spawn_for(session_a, &runs, &entered, &release);
        entered.wait();
        drop(f1);
        release.wait();

        let r2 = futures_block_on(f2).unwrap();
        let r3 = futures_block_on(f3).unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert_eq!(r2, session_a * 100 + 1);
        assert_eq!(r3, r2);
        assert_eq!(coalescer.in_flight_len(), 0);

        // Switch A -> B: session B has a distinct session_id and never reuses A's result.
        assert!(host.switch_workspace_to(&b).unwrap());
        let session_b = host.begin_async_op().unwrap().session_id();
        assert!(session_b > session_a);
        let fb = coalescer
            .join_or_spawn((session_b, "read"), || Ok(async move { Ok(session_b * 100) }))
            .unwrap();
        assert_eq!(futures_block_on(fb).unwrap(), session_b * 100);

        Workspace::reset();
    }

    #[test]
    fn t09_bounded_concurrency_caps_parallel_background_jobs_and_git_status_coalesces() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        fs::create_dir(&b).unwrap();
        Workspace::open_at(
            a.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();

        // 1. Bounded concurrency across MAX_BACKGROUND_OPS + 4 tasks.
        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..(MAX_BACKGROUND_OPS + 4))
            .map(|_| {
                let active = Arc::clone(&active);
                let max_seen = Arc::clone(&max_seen);
                TOKIO_RT.spawn(async move {
                    let _permit = acquire_background_permit().await.unwrap();
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(cur, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                })
            })
            .collect();
        TOKIO_RT.block_on(async {
            for h in handles {
                h.await.unwrap();
            }
        });
        assert!(max_seen.load(Ordering::SeqCst) <= MAX_BACKGROUND_OPS);
        assert_eq!(active.load(Ordering::SeqCst), 0);

        // 2. Concurrent `Workspace.getGitBackupStatus` calls coalesce cleanly and release pin.
        let f1 = start_get_git_backup_status(None).unwrap();
        let f2 = start_get_git_backup_status(None).unwrap();
        let (s1, s2) = TOKIO_RT.block_on(async { (f1.await.unwrap(), f2.await.unwrap()) });
        assert_eq!(s1.status_version, s2.status_version);
        assert_eq!(s1.phase, s2.phase);

        // Pin is released after coalesced status finishes, so workspace switch succeeds.
        let host = ensure_host(None).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match host.switch_workspace_to(&b) {
                Ok(true) => break,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                other => panic!("switch failed after coalesced git status: {other:?}"),
            }
        }

        Workspace::reset();
    }
}

//! Keep in-memory reads synchronous. Limit disk, subprocess and network work
//! on Tokio and coalesce overlapping Git status reads within each session.

use crate::{Pending, TOKIO_RT};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
};
use tokio::sync::{Semaphore, SemaphorePermit, broadcast};

pub(crate) const MAX_BACKGROUND_OPS: usize = 4;
static BACKGROUND_SLOTS: Semaphore = Semaphore::const_new(MAX_BACKGROUND_OPS);

pub(crate) async fn acquire_background_permit() -> Result<SemaphorePermit<'static>, String> {
    BACKGROUND_SLOTS
        .acquire()
        .await
        .map_err(|_| "background execution pool closed".into())
}

#[cfg(test)]
pub(crate) fn available_background_permits() -> usize {
    BACKGROUND_SLOTS.available_permits()
}

type Readers<V> = Arc<Mutex<HashMap<u64, broadcast::Sender<Result<V, String>>>>>;

pub(crate) struct ReadCoalescer<V>(Readers<V>);

struct ActiveRead<V> {
    readers: Readers<V>,
    session: u64,
}

impl<V> Drop for ActiveRead<V> {
    fn drop(&mut self) {
        self.readers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.session);
    }
}

impl<V: Clone + Send + 'static> ReadCoalescer<V> {
    pub(crate) fn new() -> Self {
        Self(Default::default())
    }

    // Work already owns the pin used for the key. Only a leader keeps it.
    // Each caller owns a receiver, so dropping a waiter never aborts the read.
    pub(crate) fn join_or_spawn(
        &self,
        session: u64,
        work: impl Future<Output = Result<V, String>> + Send + 'static,
    ) -> Pending<V> {
        let mut readers = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut rx = if let Some(tx) = readers.get(&session) {
            tx.subscribe()
        } else {
            let (tx, rx) = broadcast::channel(1);
            readers.insert(session, tx.clone());
            let active = ActiveRead {
                readers: self.0.clone(),
                session,
            };
            TOKIO_RT.spawn(async move {
                let result = match acquire_background_permit().await {
                    Ok(_permit) => work.await,
                    Err(error) => Err(error),
                };
                // Allow immediate retries before waking waiters. On panic,
                // ActiveRead removes the map's sender and the channel closes.
                drop(active);
                let _ = tx.send(result);
            });
            rx
        };
        Box::pin(async move {
            rx.recv()
                .await
                .map_err(|_| "background read worker terminated unexpectedly".to_owned())?
        })
    }

    #[cfg(test)]
    fn in_flight_len(&self) -> usize {
        self.0.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        tests::{TestBridge, futures_block_on},
        workspace::read_git_status,
    };
    use std::{
        sync::{
            Barrier,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    #[test]
    fn t09_error_and_panic_in_background_worker_release_pinned_session_and_coalescer_slot() {
        let tmp = TestBridge::new();
        let (host, b) = tmp.empty_pair();
        let coalescer = ReadCoalescer::<u32>::new();
        for (panic, expected) in [(false, "boom error"), (true, "terminated unexpectedly")] {
            let pinned = host.begin_async_op().unwrap();
            let pending = coalescer.join_or_spawn(pinned.session_id(), async move {
                let _pinned = pinned;
                assert!(!panic, "simulated worker panic");
                Err("boom error".into())
            });
            let error = futures_block_on(pending).unwrap_err();
            assert!(error.contains(expected), "{error}");
            assert_eq!(coalescer.in_flight_len(), 0);
            assert_eq!(available_background_permits(), MAX_BACKGROUND_OPS);
        }

        // Neither failure leaks the workspace pin.
        crate::tests::switch_when_idle(&host, &b);
    }

    #[test]
    fn t09_coalescer_merges_duplicate_concurrent_reads_and_isolates_sessions() {
        let tmp = TestBridge::new();
        let (host, b) = tmp.empty_pair();
        let session_a = host.begin_async_op().unwrap().session_id();

        let coalescer = ReadCoalescer::new();
        let runs = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let read = || {
            let runs = runs.clone();
            let entered = entered.clone();
            let release = release.clone();
            coalescer.join_or_spawn(session_a, async move {
                let count = runs.fetch_add(1, Ordering::SeqCst) + 1;
                tokio::task::spawn_blocking(move || {
                    entered.wait();
                    release.wait();
                    session_a * 100 + count as u64
                })
                .await
                .map_err(|e| e.to_string())
            })
        };

        // Dropping the original waiter leaves both followers attached.
        let (f1, f2, f3) = (read(), read(), read());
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
        let fb = coalescer.join_or_spawn(session_b, async move { Ok(session_b * 100) });
        assert_eq!(futures_block_on(fb).unwrap(), session_b * 100);
    }

    #[test]
    fn t09_bounded_concurrency_caps_parallel_background_jobs_and_git_status_coalesces() {
        let tmp = TestBridge::new();
        let (host, b) = tmp.empty_pair();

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
        let f1 = read_git_status(&host).unwrap();
        let f2 = read_git_status(&host).unwrap();
        let (s1, s2) = TOKIO_RT.block_on(async { (f1.await.unwrap(), f2.await.unwrap()) });
        assert_eq!(s1.status_version, s2.status_version);
        assert_eq!(s1.phase, s2.phase);

        // Pin is released after coalesced status finishes, so workspace switch succeeds.
        crate::tests::switch_when_idle(&host, &b);
    }
}

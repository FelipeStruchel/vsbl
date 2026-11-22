//! Port of `RetryScheduler` from `web/src/rtc.ts`: per-peer reconnect backoff.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::task::JoinHandle;

/// Backoff delays in ms; the last one repeats.
const DELAYS_MS: [u64; 5] = [1000, 2000, 4000, 8000, 15000];

struct Entry {
    attempt: usize,
    /// Pending timer, if any.
    timer: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    peers: HashMap<String, Entry>,
}

/// Must be created and used inside a tokio runtime (timers are spawned tasks).
pub struct RetryScheduler {
    reconnect: Arc<dyn Fn(&str) + Send + Sync>,
    state: Arc<Mutex<State>>,
}

impl RetryScheduler {
    pub fn new(reconnect: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        Self { reconnect, state: Arc::new(Mutex::new(State::default())) }
    }

    /// Peer connection was lost: schedule a retry unless one is already pending.
    pub fn lost(&self, peer_id: &str) {
        let mut st = self.state.lock().unwrap();
        let entry = st
            .peers
            .entry(peer_id.to_string())
            .or_insert(Entry { attempt: 0, timer: None });
        if entry.timer.is_some() {
            return;
        }
        let delay = DELAYS_MS[entry.attempt.min(DELAYS_MS.len() - 1)];
        entry.attempt += 1;
        let id = peer_id.to_string();
        let state = Arc::clone(&self.state);
        let reconnect = Arc::clone(&self.reconnect);
        entry.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            // Timer fired: no longer pending (attempt count is kept for backoff).
            if let Some(e) = state.lock().unwrap().peers.get_mut(&id) {
                e.timer = None;
            }
            reconnect(&id);
        }));
    }

    /// True while the peer is in a retry cycle (a timer pending, or fired and not yet recovered/stopped).
    /// A `reconnect` callback that arrives after `recovered`/`stop` ran is stale and must be ignored.
    pub fn is_tracked(&self, peer_id: &str) -> bool {
        self.state.lock().unwrap().peers.contains_key(peer_id)
    }

    /// Peer is connected again: cancel the timer and reset backoff.
    pub fn recovered(&self, peer_id: &str) {
        self.stop(peer_id);
    }

    /// Peer is gone for good: cancel and forget it.
    pub fn stop(&self, peer_id: &str) {
        if let Some(e) = self.state.lock().unwrap().peers.remove(peer_id) {
            if let Some(t) = e.timer {
                t.abort();
            }
        }
    }

    pub fn clear(&self) {
        for (_, e) in self.state.lock().unwrap().peers.drain() {
            if let Some(t) = e.timer {
                t.abort();
            }
        }
    }
}

impl Drop for RetryScheduler {
    fn drop(&mut self) {
        self.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn recorder() -> (Arc<StdMutex<Vec<String>>>, RetryScheduler) {
        let calls = Arc::new(StdMutex::new(Vec::new()));
        let c = Arc::clone(&calls);
        let s = RetryScheduler::new(Arc::new(move |id: &str| c.lock().unwrap().push(id.to_string())));
        (calls, s)
    }

    /// Advance virtual time, letting spawned timer tasks run.
    async fn advance(ms: u64) {
        // Let freshly spawned timers register their deadline first.
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(Duration::from_millis(ms)).await;
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn retries_a_lost_peer_after_the_first_backoff_delay() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        assert!(calls.lock().unwrap().is_empty());
        advance(1000).await;
        assert_eq!(*calls.lock().unwrap(), vec!["peer-1"]);
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_retrying_with_increasing_backoff_while_lost() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        advance(1000).await;
        assert_eq!(calls.lock().unwrap().len(), 1);
        s.lost("peer-1");
        advance(1999).await;
        assert_eq!(calls.lock().unwrap().len(), 1); // second delay is 2000 ms
        advance(1).await;
        assert_eq!(calls.lock().unwrap().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_schedule_a_second_retry_while_one_is_pending() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        s.lost("peer-1");
        advance(1000).await;
        assert_eq!(calls.lock().unwrap().len(), 1);
        advance(60_000).await;
        assert_eq!(calls.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn resets_backoff_once_a_peer_recovers() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        advance(1000).await;
        s.recovered("peer-1");
        s.lost("peer-1");
        advance(999).await;
        assert_eq!(calls.lock().unwrap().len(), 1);
        advance(1).await;
        assert_eq!(calls.lock().unwrap().len(), 2); // 1000 ms again, not 2000
    }

    #[tokio::test(start_paused = true)]
    async fn stops_retrying_a_peer_that_left_for_good() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        s.stop("peer-1");
        advance(60_000).await;
        assert!(calls.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn clear_cancels_every_pending_retry_across_peers() {
        let (calls, s) = recorder();
        s.lost("peer-1");
        s.lost("peer-2");
        s.clear();
        advance(60_000).await;
        assert!(calls.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn caps_backoff_at_the_longest_delay() {
        let (calls, s) = recorder();
        for _ in 0..6 {
            s.lost("peer-1");
            advance(15_000).await;
        }
        assert_eq!(calls.lock().unwrap().len(), 6);
    }

    #[tokio::test(start_paused = true)]
    async fn delays_follow_the_full_schedule() {
        let (calls, s) = recorder();
        for (i, d) in [1000u64, 2000, 4000, 8000, 15000, 15000].iter().enumerate() {
            s.lost("p");
            advance(d - 1).await;
            assert_eq!(calls.lock().unwrap().len(), i);
            advance(1).await;
            assert_eq!(calls.lock().unwrap().len(), i + 1);
        }
    }
}

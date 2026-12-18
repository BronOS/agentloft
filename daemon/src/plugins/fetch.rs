//! `ctx.net.fetchPublic` (ADR 0026): a GET the daemon makes for a plugin with `net: "public"`, to public addresses
//! only, through the one HTTP client (`http_client.rs`). Its caps: 16 MiB, 30 seconds with redirects, 3 redirects, 60
//! a minute per plugin, 4 at once per host.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;

use super::http_client::{HttpClient, HttpRefusal, Limits, Method, Request, Response};
use crate::ports::Clock;

pub const FETCH_MAX: u64 = 16 << 20;
pub const FETCH_DEADLINE: Duration = Duration::from_secs(30);
pub const FETCH_REDIRECTS: u8 = 3;
pub const FETCH_PER_MINUTE: usize = 60;
pub const FETCH_IN_FLIGHT: usize = 4;

/// Fetches `url` for a plugin. `max_bytes` lowers the 16 MiB cap; above it the call is refused, never cut.
pub async fn fetch_public(client: &HttpClient, url: &str, max_bytes: Option<u64>) -> Result<Response, HttpRefusal> {
    let max_bytes = match max_bytes {
        Some(n) if n > FETCH_MAX => return Err(HttpRefusal::TooBig),
        Some(n) => n,
        None => FETCH_MAX,
    };
    let limits = Limits { max_bytes, deadline: FETCH_DEADLINE, redirects: FETCH_REDIRECTS };
    client.send(Request { method: Method::Get, url: url.to_string(), limits, https_only: false }).await
}

/// At most `per_minute` takes in any minute per key (a sliding window over the times of the takes).
pub struct PerMinute {
    clock: Arc<dyn Clock>,
    per_minute: usize,
    taken: Mutex<HashMap<String, VecDeque<i64>>>,
}

impl PerMinute {
    pub fn new(clock: Arc<dyn Clock>, per_minute: usize) -> PerMinute {
        PerMinute { clock, per_minute, taken: Mutex::default() }
    }

    /// Takes one for `key`, or `false` when the minute is full (a refusal does not count).
    pub fn take(&self, key: &str) -> bool {
        let now = self.clock.now().0;
        let mut taken = self.taken.lock();
        let times = taken.entry(key.to_string()).or_default();
        while times.front().is_some_and(|&t| t <= now - 60_000) {
            times.pop_front();
        }
        if times.len() >= self.per_minute {
            return false;
        }
        times.push_back(now);
        true
    }
}

/// At most `max` at once per key; a slot is given back when its guard drops.
pub struct Slots {
    max: usize,
    used: Arc<Mutex<HashMap<String, usize>>>,
}

pub struct Slot {
    key: String,
    used: Arc<Mutex<HashMap<String, usize>>>,
}

impl Slots {
    pub fn new(max: usize) -> Slots {
        Slots { max, used: Arc::default() }
    }

    pub fn try_take(&self, key: &str) -> Option<Slot> {
        let mut used = self.used.lock();
        let n = used.entry(key.to_string()).or_default();
        if *n >= self.max {
            return None;
        }
        *n += 1;
        Some(Slot { key: key.to_string(), used: self.used.clone() })
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut used = self.used.lock();
        if let Some(n) = used.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                used.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::http_client::SystemLookup;
    use crate::ports::Time;
    use crate::ports::fake::FixedClock;

    #[test]
    fn the_61st_in_a_minute_is_refused() {
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(0))));
        let limit = PerMinute::new(clock.clone(), FETCH_PER_MINUTE);
        for _ in 0..60 {
            assert!(limit.take("p"));
        }
        assert!(!limit.take("p"));
        assert!(limit.take("q"), "another plugin has its own minute");
        *clock.0.lock().unwrap() = Time(59_999);
        assert!(!limit.take("p"));
        *clock.0.lock().unwrap() = Time(60_000);
        assert!(limit.take("p"), "a minute later the first ones have left the window");
    }

    #[test]
    fn a_fifth_fetch_is_limited() {
        let slots = Slots::new(FETCH_IN_FLIGHT);
        let held: Vec<Slot> = (0..4).map(|_| slots.try_take("host").unwrap()).collect();
        assert!(slots.try_take("host").is_none());
        assert!(slots.try_take("other host").is_some());
        drop(held);
        assert!(slots.try_take("host").is_some(), "given back when they end");
    }

    #[tokio::test]
    async fn a_max_above_the_cap_is_refused_before_anything_is_sent() {
        let client = HttpClient::new(Arc::new(SystemLookup), Default::default());
        assert_eq!(fetch_public(&client, "http://10.0.0.1/", Some(FETCH_MAX + 1)).await, Err(HttpRefusal::TooBig));
        assert_eq!(fetch_public(&client, "http://10.0.0.1/", None).await, Err(HttpRefusal::NotPublic));
    }
}

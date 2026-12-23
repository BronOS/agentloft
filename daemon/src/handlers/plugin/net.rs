//! `host.net.fetchPublic` (ADR 0026): a GET the daemon makes for a plugin with `net: "public"`, to public addresses
//! only (`plugins/http_client.rs`). 16 MiB, 30 seconds, 60 a minute per plugin, 4 at once per backend.

use std::sync::{Arc, LazyLock, OnceLock};

use agentloft_protocol::{ErrorCode, HostNetFetchPublic, HostNetFetchPublicResult, WireError};
use futures_util::FutureExt;

use super::files::{answer_vec, host_of, slot_key};
use crate::plugins::fetch::{FETCH_IN_FLIGHT, FETCH_PER_MINUTE, PerMinute, Slots, fetch_public};
use crate::plugins::http_client::{HttpClient, SystemLookup};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

static IN_FLIGHT: LazyLock<Slots> = LazyLock::new(|| Slots::new(FETCH_IN_FLIGHT));
static PER_MINUTE: OnceLock<PerMinute> = OnceLock::new();

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostNetFetchPublic>(Limit::taking(30), |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let minute = PER_MINUTE.get_or_init(|| PerMinute::new(s.plugins.clock.clone(), FETCH_PER_MINUTE));
            if !minute.take(&key.plugin.0) {
                return Err(HandlerError(limited("60 fetches a minute", "rate", 1000)));
            }
            let _slot = IN_FLIGHT
                .try_take(&slot_key(&key))
                .ok_or_else(|| HandlerError(limited("4 fetches are running for this backend", "busy", 100)))?;
            let client = client(&s);
            let response =
                fetch_public(&client, &p.url, p.max_bytes.map(u64::from)).await.map_err(|r| HandlerError(r.wire()))?;
            let (bytes, stream) = answer_vec(&s, &key, response.body, call.deadline).await.map_err(HandlerError)?;
            Ok(HostNetFetchPublicResult { status: response.status, kind: response.kind, bytes, stream })
        }
        .boxed()
    });
}

fn limited(message: &str, reason: &str, retry_ms: u32) -> WireError {
    let mut e = WireError::new(ErrorCode::Limited, message).because(reason);
    e.retry_ms = Some(retry_ms);
    e
}

/// The daemon's HTTP client: the system's resolver; the test knob's addresses count as public (debug builds only
/// take the knob).
pub(in crate::handlers) fn client(s: &State) -> Arc<HttpClient> {
    let allowed = s.plugins.knobs.net_allow.clone().unwrap_or_default().into_iter().collect();
    Arc::new(HttpClient::new(Arc::new(SystemLookup), allowed).with_names(s.plugins.knobs.names()))
}

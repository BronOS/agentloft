//! `host.net.fetchPublic` (ADR 0026): a GET the daemon makes for a plugin with `net: "public"`, to public addresses
//! only (`plugins/http_client.rs`). 16 MiB, 30 seconds, 60 a minute per plugin, 4 at once per backend. And
//! `host.net.server` (ADR 0076): the server whose address the person saved, 16 MiB, 2 minutes, 4 at once.

use std::sync::{Arc, LazyLock, OnceLock};

use agentloft_protocol::{
    ErrorCode, FieldType, HostNetFetchPublic, HostNetFetchPublicResult, HostNetServer, HostNetServerParams,
    ServerMethod, WireError,
};
use futures_util::FutureExt;

use super::files::{answer_vec, host_of, slot_key};
use crate::plugins::fetch::{FETCH_IN_FLIGHT, FETCH_PER_MINUTE, PerMinute, Slots, fetch_public};
use crate::plugins::http_client::{HttpClient, SystemLookup};
use crate::plugins::ports::HostKey;
use crate::plugins::server;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

static IN_FLIGHT: LazyLock<Slots> = LazyLock::new(|| Slots::new(FETCH_IN_FLIGHT));
static ASKING: LazyLock<Slots> = LazyLock::new(|| Slots::new(server::IN_FLIGHT));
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
    r.add_later::<HostNetServer>(Limit::taking(server::DEADLINE_SECS), |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let ask = saved_server(&s, &key, p).map_err(HandlerError)?;
            let _slot = ASKING
                .try_take(&slot_key(&key))
                .ok_or_else(|| HandlerError(limited("4 requests are running for this backend", "busy", 100)))?;
            let answer = server::ask(&SystemLookup, ask).await.map_err(HandlerError)?;
            let (bytes, stream) = answer_vec(&s, &key, answer.body, call.deadline).await.map_err(HandlerError)?;
            Ok(HostNetFetchPublicResult { status: answer.status, kind: answer.kind, bytes, stream })
        }
        .boxed()
    });
}

/// The request to the server in `p.setting`: only a `server` setting the approved manifest's `net` names, at the address
/// that is granted there now.
fn saved_server(s: &State, key: &HostKey, p: HostNetServerParams) -> Result<server::Ask, WireError> {
    let manifest = super::settings::manifest(s, &key.plugin)?;
    if !server::settings_of(&manifest).any(|k| k == p.setting) {
        return Err(
            WireError::new(ErrorCode::Refused, "the manifest's net names no such server setting").because("notAllowed")
        );
    }
    if p.body.is_some() != (p.method == ServerMethod::Post) {
        return Err(WireError::new(ErrorCode::BadParams, "a POST has a body, and a GET has none"));
    }
    let address = super::settings::saved_server(s, key, p.project.as_ref(), &p.setting)?
        .ok_or_else(|| WireError::new(ErrorCode::Refused, "no address is saved in this setting").because("notSet"))?;
    let bearer = match &p.bearer {
        Some(k) => {
            let field = super::settings::field(&manifest, k)?;
            if field.kind != FieldType::Secret {
                return Err(WireError::new(ErrorCode::BadParams, "bearer names a secret setting"));
            }
            super::settings::secret_value(s, key, field, p.project.as_ref())?
        }
        None => None,
    };
    let own = s.files.client().rsplit_once(':').and_then(|(_, port)| port.parse().ok());
    let own_ports = own.into_iter().chain(s.files.ports()).collect();
    Ok(server::Ask { address, path: p.path, post: p.body, bearer, max_bytes: p.max_bytes, own_ports })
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

//! `host.secrets.*`: a plugin's own secrets, in the secret store under the `secret:` namespace. The name a plugin
//! gives always lands there: no call reaches a setting's secret (`setting:`, read with `host.settings.secret`) or a
//! sign-in (`oauth:`, which no plugin call names). A locked store answers `unavailable`, reason `locked`.

use agentloft_protocol::{
    Empty, ErrorCode, HostSecretKeyParams, HostSecretValueResult, HostSecretsDelete, HostSecretsGet, HostSecretsSet,
    HostSecretsSetParams, ProjectId, WireError,
};

use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use futures_util::FutureExt;

use super::files::{blocking, host_of};
use super::storage::project_for;
use crate::plugins::ports::{HostKey, SecretKey};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// Secret writes (a set or a delete) a plugin may make in a minute.
pub const WRITES_PER_MINUTE: usize = 60;

pub fn register(r: &mut Router<State>) {
    r.add::<HostSecretsGet>(|s, caller, p| {
        let key = secret(&host_of(&caller.identity).map_err(HandlerError)?, "secret", &p)?;
        Ok(HostSecretValueResult { value: s.plugins.secrets.get(&key).map_err(HandlerError)? })
    });
    // A write re-seals the store and syncs it to disk: paced per plugin, and off the async workers.
    r.add_later::<HostSecretsSet>(Limit::DEFAULT, |s, call, p: HostSecretsSetParams| {
        let s = s.clone();
        async move {
            let host = host_of(&call.identity).map_err(HandlerError)?;
            let key = named(&host, "secret", &p.key, p.project.as_ref())?;
            paced(&host)?;
            let secrets = s.plugins.secrets.clone();
            blocking(move || secrets.set(&key, &p.value)).await.map_err(HandlerError)?;
            Ok(Empty {})
        }
        .boxed()
    });
    r.add_later::<HostSecretsDelete>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let host = host_of(&call.identity).map_err(HandlerError)?;
            let key = secret(&host, "secret", &p)?;
            paced(&host)?;
            let secrets = s.plugins.secrets.clone();
            blocking(move || secrets.delete(&key).map(drop)).await.map_err(HandlerError)?;
            Ok(Empty {})
        }
        .boxed()
    });
}

/// The writes each plugin made in the last minute.
static WRITES: LazyLock<Mutex<HashMap<String, VecDeque<Instant>>>> = LazyLock::new(Mutex::default);

/// Counts one write of the plugin's, or refuses (`limited`, with when to try again) past [`WRITES_PER_MINUTE`].
fn paced(host: &HostKey) -> Result<(), HandlerError> {
    let now = Instant::now();
    let mut writes = WRITES.lock().expect("secret writes");
    let times = writes.entry(host.plugin.0.clone()).or_default();
    while times.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60)) {
        times.pop_front();
    }
    if times.len() >= WRITES_PER_MINUTE {
        let wait =
            times.front().map_or(Duration::ZERO, |t| Duration::from_secs(60).saturating_sub(now.duration_since(*t)));
        let mut e = WireError::new(ErrorCode::Limited, format!("{WRITES_PER_MINUTE} secret writes a minute"));
        e.retry_ms = Some(u32::try_from(wait.as_millis()).unwrap_or(u32::MAX).max(1));
        return Err(HandlerError(e));
    }
    times.push_back(now);
    Ok(())
}

/// The store's key for a name a backend gave, in `namespace`.
fn secret(host: &HostKey, namespace: &str, p: &HostSecretKeyParams) -> Result<SecretKey, HandlerError> {
    named(host, namespace, &p.key, p.project.as_ref())
}

fn named(host: &HostKey, namespace: &str, name: &str, project: Option<&ProjectId>) -> Result<SecretKey, HandlerError> {
    if name.is_empty() {
        return Err(HandlerError(WireError::new(ErrorCode::BadParams, "a secret has a name")));
    }
    let project = project_for(host, project).map_err(HandlerError)?;
    Ok(SecretKey { plugin: host.plugin.clone(), project, name: format!("{namespace}:{name}") })
}

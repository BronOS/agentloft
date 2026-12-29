//! `host.oauth.*` (ADR 0025, ADR 0026): signing the person in at a provider for a plugin (`plugins/oauth.rs`). The
//! sign-in needs an owner's act in a client (the provider's page opens there, through the one limiter of links), or the
//! owner's click that another plugin handed on (ADR 0063). It outlives the call that began it: once that is answered it
//! is the plugin's own work, and it keeps the backend running while it waits for the person. The grant's refresh token
//! stays in the secret store under `oauth:`, which no plugin call names.

use std::collections::HashSet;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use agentloft_protocol::{
    CallFrom, Effect, Empty, ErrorCode, FromPrincipal, HostOAuthAuthorize, HostOAuthForget, HostOAuthRefresh,
    OAuthToken, PluginId, ProjectId, WireError, reason,
};
use futures_util::FutureExt;
use parking_lot::Mutex;

use super::files::host_of;
use super::net::client;
use crate::plugins::oauth::{Grant, Grants, OAuth, OAuthRefusal, Provider, Reach, SIGN_IN_CALL};
use crate::plugins::ports::{HoldKind, SecretKey, SecretStore};
use crate::router::{ConnectionId, HandlerError, Limit, Router};
use crate::state::State;

/// The sign-ins waiting, one per plugin.
static PENDING: LazyLock<Arc<Mutex<HashSet<String>>>> = LazyLock::new(Arc::default);

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostOAuthAuthorize>(Limit::taking(SIGN_IN_CALL.as_secs()), |s, call, p| {
        let s = s.clone();
        // Now: the handler may answer before this has got to the page, and its click goes with it.
        let handed = super::links::handed(&s, &call.identity, call.cause.as_ref(), call.cause_call, p.client);
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let client = match &handed {
                Some((client, _)) => client.0,
                None => owner_client(call.cause.as_ref(), p.client).map_err(|r| HandlerError(r.wire()))?,
            };
            // The provider sends the person back to this computer: from another one the sign-in could never end.
            let mut elsewhere = false;
            s.fanout.to(ConnectionId(client), &mut |_, outbox| elsewhere = outbox.is_elsewhere());
            if elsewhere {
                let why = "this sign-in ends on the computer agentloft runs on: start it in a window there";
                return Err(HandlerError(WireError::new(ErrorCode::Failed, why).because(reason::ELSEWHERE)));
            }
            let _awake = s.plugins.hosts.hold(&key, HoldKind::SignIn);
            let reach = reach(&s, &key);
            let grants = SecretGrants {
                store: s.plugins.secrets.clone(),
                plugin: key.plugin.clone(),
                project: key.project.clone(),
            };
            let oauth = OAuth::sharing(client_of(&s), s.plugins.clock.clone(), PENDING.clone());
            let effects = s.plugins.effects.clone();
            let plugin = key.plugin.clone();
            // The limiter's own refusal (no gesture, a client gone) is what the plugin hears.
            let refused: Arc<Mutex<Option<WireError>>> = Arc::default();
            let said = refused.clone();
            let open = move |url: reqwest::Url| {
                let page = Effect::Open { url: url.to_string() };
                let sent = match &handed {
                    Some((client, act)) => effects.send_handed(*client, page, &plugin, act),
                    None => effects.send(ConnectionId(client), page, &plugin).map(|_| ()),
                };
                sent.map_err(|e| {
                    *said.lock() = Some(e);
                    OAuthRefusal::NoClient
                })
            };
            let provider = Provider::from(p.provider);
            match oauth.authorize(&key.plugin.0, &provider, &reach, &grants, open, std::future::pending()).await {
                Ok(done) => Ok(OAuthToken::from(done)),
                Err(OAuthRefusal::NoClient) if refused.lock().is_some() => {
                    Err(HandlerError(refused.lock().take().unwrap_or_else(|| OAuthRefusal::NoClient.wire())))
                }
                Err(r) => Err(HandlerError(r.wire())),
            }
        }
        .boxed()
    });
    r.add_later::<HostOAuthRefresh>(
        Limit { default: Duration::from_secs(30), max: Duration::from_secs(60) },
        |s, call, p| {
            let s = s.clone();
            async move {
                let key = host_of(&call.identity).map_err(HandlerError)?;
                let grant = grant_id(&p.grant.0).map_err(|r| HandlerError(r.wire()))?;
                let grants = SecretGrants {
                    store: s.plugins.secrets.clone(),
                    plugin: key.plugin.clone(),
                    project: key.project.clone(),
                };
                let oauth = OAuth::sharing(client_of(&s), s.plugins.clock.clone(), PENDING.clone());
                let done = oauth.refresh(grant, &reach(&s, &key), &grants).await.map_err(|r| HandlerError(r.wire()))?;
                Ok(OAuthToken::from(done))
            }
            .boxed()
        },
    );
    r.add::<HostOAuthForget>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let grant = grant_id(&p.grant.0).map_err(|r| HandlerError(r.wire()))?;
        let grants = SecretGrants { store: s.plugins.secrets.clone(), plugin: key.plugin, project: key.project };
        grants.delete(grant).map_err(|r| HandlerError(r.wire()))?;
        Ok(Empty {})
    });
}

fn client_of(s: &State) -> Arc<crate::plugins::http_client::HttpClient> {
    client(s)
}

/// The client connection of the owner's act behind the call: there the provider's page opens. A call the plugin
/// makes on its own, or for a guest, an agent or a shell, has none.
fn owner_client(cause: Option<&CallFrom>, asked: Option<u32>) -> Result<u32, OAuthRefusal> {
    match cause {
        Some(CallFrom { principal: FromPrincipal::Owner, client: Some(c), .. }) if asked.is_none_or(|a| a == *c) => {
            Ok(*c)
        }
        _ => Err(OAuthRefusal::NoClient),
    }
}

/// A grant id as the daemon minted it (32 random bytes, base64url): anything else names no grant.
fn grant_id(text: &str) -> Result<&str, OAuthRefusal> {
    let minted = text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if minted { Ok(text) } else { Err(OAuthRefusal::NotFound) }
}

/// What the plugin's approved manifest lets it sign in at: `capabilities.oauth`, and the hosts its `net` grant names
/// (with those an owner saved in a `$setting:` host field).
fn reach(s: &State, key: &crate::plugins::ports::HostKey) -> Reach {
    let plugin = &key.plugin;
    let also_https = s.plugins.knobs.net_allow.clone().unwrap_or_default().into_iter().collect();
    let names = s.plugins.knobs.names();
    let Some(record) = s.plugins.registry.record(plugin) else {
        return Reach { also_https, names, ..Reach::default() };
    };
    let caps = &record.manifest.capabilities;
    let net_hosts = s.plugins.registry.net_hosts(plugin, key.project.as_ref());
    Reach { oauth_hosts: caps.oauth.clone(), net_hosts, also_https, names }
}

/// Grants in the secret store, under `oauth:<grant>` for the plugin and its backend's scope.
struct SecretGrants {
    store: Arc<dyn SecretStore>,
    plugin: PluginId,
    project: Option<ProjectId>,
}

impl SecretGrants {
    fn key(&self, grant: &str) -> SecretKey {
        SecretKey { plugin: self.plugin.clone(), project: self.project.clone(), name: format!("oauth:{grant}") }
    }
}

fn store_refusal(e: WireError) -> OAuthRefusal {
    if e.reason.as_deref() == Some(reason::LOCKED) { OAuthRefusal::Locked } else { OAuthRefusal::BadResponse }
}

impl Grants for SecretGrants {
    fn get(&self, grant: &str) -> Result<Option<Grant>, OAuthRefusal> {
        match self.store.get(&self.key(grant)).map_err(store_refusal)? {
            Some(text) => serde_json::from_str(&text).map(Some).map_err(|_| OAuthRefusal::BadResponse),
            None => Ok(None),
        }
    }

    fn put(&self, grant: &str, value: &Grant) -> Result<(), OAuthRefusal> {
        let text = serde_json::to_string(value).map_err(|_| OAuthRefusal::BadResponse)?;
        self.store.set(&self.key(grant), &text).map_err(store_refusal)
    }

    fn delete(&self, grant: &str) -> Result<(), OAuthRefusal> {
        self.store.delete(&self.key(grant)).map_err(store_refusal)
    }
}

#[cfg(test)]
#[path = "oauth_tests.rs"]
mod tests;

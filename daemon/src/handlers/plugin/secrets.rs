//! `host.secrets.*`: a plugin's own secrets, in the secret store under the `secret:` namespace. The name a plugin
//! gives always lands there: no call reaches a setting's secret (`setting:`, read with `host.settings.secret`) or a
//! sign-in (`oauth:`, which no plugin call names). A locked store answers `unavailable`, reason `locked`.

use agentloft_protocol::{
    Empty, ErrorCode, HostSecretKeyParams, HostSecretValueResult, HostSecretsDelete, HostSecretsGet, HostSecretsSet,
    HostSecretsSetParams, ProjectId, WireError,
};

use super::files::host_of;
use super::storage::project_for;
use crate::plugins::ports::{HostKey, SecretKey};
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostSecretsGet>(|s, caller, p| {
        let key = secret(&host_of(&caller.identity).map_err(HandlerError)?, "secret", &p)?;
        Ok(HostSecretValueResult { value: s.plugins.secrets.get(&key).map_err(HandlerError)? })
    });
    r.add::<HostSecretsSet>(|s, caller, p: HostSecretsSetParams| {
        let host = host_of(&caller.identity).map_err(HandlerError)?;
        let key = named(&host, "secret", &p.key, p.project.as_ref())?;
        s.plugins.secrets.set(&key, &p.value).map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add::<HostSecretsDelete>(|s, caller, p| {
        let key = secret(&host_of(&caller.identity).map_err(HandlerError)?, "secret", &p)?;
        s.plugins.secrets.delete(&key).map_err(HandlerError)?;
        Ok(Empty {})
    });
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

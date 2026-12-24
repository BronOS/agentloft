//! A backend's link served by the daemon's own connection loop: the identity it was started as, its grant, the
//! pings and the silence close, the router for every request; `plugin.call` goes out as an event on its connection.

use std::sync::{Arc, OnceLock, Weak};

use agentloft_protocol::{ErrorCode, PluginCall, PluginCallData, WireError, reason};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::Wire;
use crate::access::{Identity, Lookup};
use crate::auth::SignInBy;
use crate::plugins::link::{Links, Wired};
use crate::plugins::ports::HostKey;
use crate::server::{Daemon, Known, serve_known};
use crate::state::State;

/// The daemon's side of every backend's link.
pub struct DaemonWire {
    pub daemon: Arc<OnceLock<Weak<Daemon<State>>>>,
    /// Each served link's streams, for the Streams port, while it lasts.
    pub links: Arc<Links>,
}

fn who(key: &HostKey) -> Identity {
    Identity::Plugin { id: key.plugin.clone(), project: key.project.clone() }
}

impl DaemonWire {
    fn daemon(&self) -> Option<Arc<Daemon<State>>> {
        self.daemon.get().and_then(Weak::upgrade)
    }
}

impl Wire for DaemonWire {
    fn serve(&self, key: &HostKey, link: Wired) -> Result<(), WireError> {
        let down = |why: &str| WireError::new(ErrorCode::Unavailable, why.to_string()).because(reason::BACKEND_DOWN);
        let daemon = self.daemon().ok_or_else(|| down("the daemon is not serving yet"))?;
        let who = who(key);
        let grant = daemon.state.grant(&who).ok_or_else(|| down("the plugin is not on there"))?;
        let known = Known { who, by: SignInBy::Credential, grant, run: None, port: None, elsewhere: false };
        let Wired { tx, rx, streams, .. } = link;
        self.links.add(key, streams.clone());
        let (links, key) = (self.links.clone(), key.clone());
        tokio::spawn(async move {
            let _ = serve_known(known, tx, rx, &daemon).await;
            links.remove(&key, &streams);
        });
        Ok(())
    }

    fn send(&self, key: &HostKey, call: &PluginCallData) -> bool {
        let Some(daemon) = self.daemon() else { return false };
        let open = daemon.open().of_identity(&who(key));
        open.iter().fold(false, |sent, (_, outbox)| outbox.send_event::<PluginCall>(call) || sent)
    }

    fn close(&self, key: &HostKey) {
        // The link ends now even when its queue is full (the connection's close would wait behind it).
        self.links.close(key);
        let Some(daemon) = self.daemon() else { return };
        for (_, outbox) in daemon.open().of_identity(&who(key)) {
            outbox.close(CloseCode::from(4403), "stopped");
        }
    }
}

#[cfg(test)]
mod tests;

//! The network settings: one row, none until they are first changed.

use agentloft_protocol::NetworkSettings;
use rusqlite::{OptionalExtension, params};

use super::SqlDomains;
use crate::ports::{DomainError, NetworkStore};

impl NetworkStore for SqlDomains {
    fn install_id(&self) -> String {
        self.store
            .read(|c| c.query_row("SELECT value FROM meta WHERE key = 'install_id'", [], |r| r.get(0)))
            .unwrap_or_else(|e| {
                eprintln!("agentloft-daemon: this installation's id could not be read: {e}");
                String::new()
            })
    }

    fn network(&self) -> Option<NetworkSettings> {
        self.store
            .read(|c| {
                c.query_row("SELECT listen, port, allow, public_url FROM network", [], |r| {
                    Ok(NetworkSettings { listen: r.get(0)?, port: r.get(1)?, allow: r.get(2)?, public_url: r.get(3)? })
                })
                .optional()
            })
            .unwrap_or_else(|e| {
                eprintln!("agentloft-daemon: the network settings could not be read: {e}");
                None
            })
    }

    fn keep_network(&self, n: &NetworkSettings) -> Result<(), DomainError> {
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO network (one, listen, port, allow, public_url) VALUES (1, ?1, ?2, ?3, ?4)
                 ON CONFLICT (one) DO UPDATE SET listen = ?1, port = ?2, allow = ?3, public_url = ?4",
                params![n.listen, n.port, n.allow, n.public_url],
            )?;
            Ok::<_, DomainError>(())
        })
    }
}

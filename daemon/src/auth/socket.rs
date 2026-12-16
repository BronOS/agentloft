//! The local socket `aloft` talks over (foundations §1): `<data>/run/aloft.sock`, in a folder only this user can
//! enter, and every connection's peer uid checked against ours. On it, a `hello` with no token is the local shell, and
//! one with a terminal's `AGENTLOFT_TOKEN` is that terminal's agent; the token rules live with `authenticate`.

use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::Path;

use super::token_file::ensure_private_dir;

/// Binds the socket at `path`. Its folder is created at 0700 (or must already be private). A socket file left by a
/// daemon that died is ours to replace; anything else at that path (a regular file, a link, another user's socket)
/// is refused. Two daemons on one data folder are stopped earlier, by the store's lock.
pub fn bind(path: &Path) -> Result<UnixListener, String> {
    let dir = path.parent().ok_or_else(|| format!("{}: no folder", path.display()))?;
    ensure_private_dir(dir)?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() && meta.uid() == my_uid() => {
            std::fs::remove_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
        }
        Ok(_) => return Err(format!("{} exists and is not this user's socket; remove it", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    let listener = UnixListener::bind(path).map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(listener)
}

fn my_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Whether a connection's peer may talk to us: only a process of this same user. An unknown peer is refused.
pub fn peer_allowed(peer_uid: Option<u32>) -> bool {
    peer_uid == Some(my_uid())
}

/// The peer uid of a connected stream, or `None` when the system cannot tell (which refuses).
pub fn peer_uid(stream: &tokio::net::UnixStream) -> Option<u32> {
    stream.peer_cred().ok().map(|c| c.uid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::testdir::TestDir;

    #[test]
    fn another_uid_is_refused() {
        assert!(peer_allowed(Some(my_uid())));
        assert!(!peer_allowed(Some(my_uid().wrapping_add(1))));
        assert!(!peer_allowed(None), "an unknown peer");
    }

    #[tokio::test]
    async fn a_connecting_process_of_this_user_is_seen_as_this_user() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        let listener = bind(&path).unwrap();
        listener.set_nonblocking(true).unwrap();
        let listener = tokio::net::UnixListener::from_std(listener).unwrap();
        let _client = tokio::net::UnixStream::connect(&path).await.unwrap();
        let (server, _) = listener.accept().await.unwrap();
        assert!(peer_allowed(peer_uid(&server)));
    }

    #[test]
    fn the_socket_and_its_folder_are_private() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        let _l = bind(&path).unwrap();
        let mode = |p: &Path| std::fs::symlink_metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        assert_eq!(mode(&path), 0o600);
    }

    #[test]
    fn a_stale_socket_is_replaced_and_anything_else_refused() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        drop(bind(&path).unwrap());
        assert!(path.exists(), "a dead daemon's socket stays behind");
        let _again = bind(&path).unwrap();

        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        ensure_private_dir(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "not a socket").unwrap();
        assert!(bind(&path).unwrap_err().contains("not this user's socket"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not a socket");
    }

    #[test]
    fn a_loose_run_folder_is_refused() {
        let dir = TestDir::new();
        let run = dir.path().join("run");
        std::fs::create_dir(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(bind(&run.join("aloft.sock")).unwrap_err().contains("mode 0755"));
    }

    /// The credentials of a daemon with a token file, one paired device, one guest and one terminal's agent.
    struct Fixture {
        credentials: crate::auth::Credentials,
        local: crate::auth::Secret,
        device: crate::auth::Secret,
        agent: String,
    }

    fn fixture() -> Fixture {
        use crate::ports::{AccessStore, AgentTokens as _};
        use std::sync::Arc;
        let model = Arc::new(crate::ports::fake::MemModel::new(crate::ports::Time(0)));
        let device = crate::auth::Secret::mint().unwrap();
        model.add_device("Safari, paired 2026-12-15", device.hash(), false).unwrap();
        let agents = Arc::new(crate::auth::AgentTokens::default());
        let agent = agents.mint(agentloft_protocol::TerminalId(3), 1).unwrap();
        let local = crate::auth::Secret::mint().unwrap();
        let credentials = crate::auth::Credentials::new(local.hash(), model, agents);
        Fixture { credentials, local, device, agent }
    }

    use crate::access::Identity;
    use crate::auth::Transport::{Socket, Tcp};

    #[test]
    fn an_empty_token_on_tcp_is_refused() {
        let f = fixture();
        assert_eq!(f.credentials.authenticate("", Tcp), None);
        assert_eq!(f.credentials.authenticate("", Socket), Some(Identity::LocalShell));
    }

    #[test]
    fn a_token_file_token_on_the_socket_is_refused() {
        let f = fixture();
        assert_eq!(f.credentials.authenticate(f.local.text(), Socket), None);
        assert_eq!(f.credentials.authenticate(f.device.text(), Socket), None, "nor a paired device's");
        let local = Some(Identity::Owner { device: agentloft_protocol::DeviceId::local() });
        assert_eq!(f.credentials.authenticate(f.local.text(), Tcp), local, "it is this Mac on TCP");
    }

    #[test]
    fn an_agent_token_on_tcp_is_refused() {
        let f = fixture();
        assert_eq!(f.credentials.authenticate(&f.agent, Tcp), None);
        let agent = Some(Identity::Agent { terminal: agentloft_protocol::TerminalId(3) });
        assert_eq!(f.credentials.authenticate(&f.agent, Socket), agent);
        assert_eq!(f.credentials.authenticate("unknown", Socket), None, "never falls back to the local shell");
    }

    #[test]
    fn a_forgotten_agent_token_names_no_one() {
        use crate::ports::AgentTokens as _;
        let f = fixture();
        f.credentials.agents.forget(agentloft_protocol::TerminalId(3), 1);
        assert_eq!(f.credentials.authenticate(&f.agent, Socket), None);
    }

    #[test]
    fn forgetting_an_earlier_run_keeps_the_next_runs_token() {
        use crate::ports::AgentTokens as _;
        let f = fixture();
        let next = f.credentials.agents.mint(agentloft_protocol::TerminalId(3), 2).unwrap();
        assert_eq!(f.credentials.authenticate(&f.agent, Socket), None, "the earlier run's stops working");
        // The earlier run's exit, handled after the Run again minted.
        f.credentials.agents.forget(agentloft_protocol::TerminalId(3), 1);
        let agent = Some(Identity::Agent { terminal: agentloft_protocol::TerminalId(3) });
        assert_eq!(f.credentials.authenticate(&next, Socket), agent);
    }
}

//! WebSocket close codes the daemon sends with a reason, and what a client does on each.

/// The connection's access ended (a guest or device removed, its project removed). A client shows "access ended"
/// and does not reconnect.
pub const ACCESS_REMOVED: u16 = 4403;

/// The daemon is exiting. A client reconnects with backoff.
pub const DAEMON_EXITING: u16 = 1001;

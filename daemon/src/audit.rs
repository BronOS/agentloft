//! The access log (foundations §2): every refusal, and every change to who can reach this daemon. One line each, on
//! stderr for now. An identity is logged by id; a guest's name is logged once, when its invite is redeemed. No line
//! ever holds a secret or a host folder.

use agentloft_protocol::{Capability, DeviceId, GuestId, Target};

use crate::access::Identity;
use crate::router::ConnectionId;

/// A call or an attach was refused: no grant, an unknown target, or the grant rule said no.
pub fn refused(connection: ConnectionId, who: &Identity, method: &str, cap: Capability, target: &Target, exists: bool) {
    let target = match target {
        Target::None => "-".to_string(),
        Target::Project(p) => format!("project {}", p.0),
        Target::Terminal(t) => format!("terminal {}", t.0),
    };
    let exists = if exists { "exists" } else { "unknown" };
    eprintln!(
        "access: refused {method} ({}) for {} on connection {} on {target} ({exists})",
        cap.name(),
        name(who),
        connection.0
    );
}

/// Access was widened: a device paired.
pub fn widened(by: &Identity, device: &DeviceId) {
    eprintln!("access: device {} paired by {}", device.0, name(by));
}

/// An invite was redeemed: the one line that names the guest.
pub fn redeemed(guest: &GuestId, guest_name: &str) {
    eprintln!("access: guest {} ({guest_name:?}) joined", guest.0);
}

/// Access ended: a guest or device removed, an invite revoked.
pub fn ended(by: &Identity, what: &str) {
    eprintln!("access: {what} ended by {}", name(by));
}

fn name(who: &Identity) -> String {
    match who {
        Identity::Owner { device } => format!("owner device {}", device.0),
        Identity::LocalShell => "the local shell".into(),
        Identity::Guest { id } => format!("guest {}", id.0),
        Identity::Agent { terminal } => format!("the agent in terminal {}", terminal.0),
    }
}

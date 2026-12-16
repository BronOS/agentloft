//! `access.*`: invites, pairing links, and removing guests, devices and invites.

use agentloft_protocol::{AccessInvite, AccessPairLink, AccessRemoveDevice, AccessRemoveGuest, AccessRevokeInvite};

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<AccessInvite>(|_, _, _| Err(HandlerError::failed("not built yet")));
    r.add::<AccessRevokeInvite>(|_, _, _| Err(HandlerError::failed("not built yet")));
    r.add::<AccessRemoveGuest>(|_, _, _| Err(HandlerError::failed("not built yet")));
    r.add::<AccessRemoveDevice>(|_, _, _| Err(HandlerError::failed("not built yet")));
    r.add::<AccessPairLink>(|_, _, _| Err(HandlerError::failed("not built yet")));
}

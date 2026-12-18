//! A plugin's stored values, per app and per project. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostStorageDelete, HostStorageGet, HostStorageList, HostStorageSet, HostStorageWatch};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostStorageGet>(r);
    super::stub::<HostStorageSet>(r);
    super::stub::<HostStorageDelete>(r);
    super::stub::<HostStorageList>(r);
    super::stub::<HostStorageWatch>(r);
}

//! Files under the folders a plugin was granted, and its outside reads.
//! Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    HostFilesList, HostFilesRead, HostFilesReadOutside, HostFilesRemove, HostFilesRename, HostFilesStat,
    HostFilesWatch, HostFilesWrite,
};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostFilesRead>(r);
    super::stub::<HostFilesWrite>(r);
    super::stub::<HostFilesList>(r);
    super::stub::<HostFilesStat>(r);
    super::stub::<HostFilesWatch>(r);
    super::stub::<HostFilesRemove>(r);
    super::stub::<HostFilesRename>(r);
    super::stub::<HostFilesReadOutside>(r);
}

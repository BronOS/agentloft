//! Programs a plugin starts, each under the reaper shim (`agentloft-daemon --reap`). Not built yet.

use std::os::fd::RawFd;

/// `--reap <lifeline-fd> -- argv…`, checked: the lifeline pipe's descriptor and the program to run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reap {
    pub lifeline: RawFd,
    pub argv: Vec<String>,
}

/// The reaper shim's body: runs `reap.argv` as the subreaper of its own tree and exits with its status. Not built
/// yet: it refuses (exit 2).
pub fn reap_main(reap: Reap) -> i32 {
    let _ = reap;
    eprintln!("agentloft-daemon --reap: not built yet");
    2
}

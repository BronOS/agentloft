//! The web client is embedded from `client/dist` (`http.rs`, rust-embed): rebuild the daemon when that build changes.
//! Without a build the daemon still compiles and serves the "how to build" page.
//!
//! A path that does not exist counts as changed at every build, which would recompile the daemon every time; so
//! without `client/dist` the nearest folder that exists is watched instead, and the build appearing in it is noticed.

use std::path::Path;

fn main() {
    let watched = ["../client/dist", "../client"].into_iter().find(|p| Path::new(p).exists()).unwrap_or("build.rs");
    println!("cargo:rerun-if-changed={watched}");
}

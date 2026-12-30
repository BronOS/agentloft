//! The web client is embedded from `client/dist` (`http.rs`, rust-embed): rebuild the daemon when that build changes.
//! So are the plugin host library (`deno-host/`) and the SDK releases (`sdk/releases/`).
//! Without a build the daemon still compiles and serves the "how to build" page.
//!
//! A path that does not exist counts as changed at every build, which would recompile the daemon every time; so
//! without `client/dist` the nearest folder that exists is watched instead, and the build appearing in it is noticed.
//!
//! On macOS, `Info.plist` is linked into the daemon's binary (a `__TEXT,__info_plist` section): the bundle id, the
//! name "agentloft" and a text for each thing (the microphone, other apps, contacts), which macOS needs before it asks
//! the person on behalf of a program the daemon started, instead of denying it in silence.

use std::path::Path;

fn main() {
    let watched = ["../client/dist", "../client"].into_iter().find(|p| Path::new(p).exists()).unwrap_or("build.rs");
    println!("cargo:rerun-if-changed={watched}");
    // The plugin host library and the SDK releases the daemon embeds.
    println!("cargo:rerun-if-changed=../deno-host");
    println!("cargo:rerun-if-changed=../sdk/releases");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let dir = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
        let plist = Path::new(&dir).join("Info.plist");
        println!("cargo:rerun-if-changed=Info.plist");
        println!("cargo:rustc-link-arg-bin=agentloft-daemon=-Wl,-sectcreate,__TEXT,__info_plist,{}", plist.display());
    }
}

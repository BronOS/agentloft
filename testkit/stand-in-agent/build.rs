//! Stamps the hash of the stand-in's sources into it (`--stand-in-sources` prints it), so the daemon's tests find a
//! binary built from other sources.

mod sources {
    include!("sources.rs");
}

fn main() {
    let dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    for input in ["src", "Cargo.toml", "build.rs", "sources.rs", "../../Cargo.lock"] {
        println!("cargo::rerun-if-changed={input}");
    }
    println!("cargo::rustc-env=STAND_IN_SOURCES={}", sources::hash(&dir));
}

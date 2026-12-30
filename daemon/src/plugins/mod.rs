//! The plugin runtime: the hub of its ports ([`hub`], [`ports`]), the records the grant check reads ([`record`]),
//! the test knobs ([`knobs`]), and one module per area, each filled in by the work that builds it (until then an
//! area's port refuses: [`fake::NotBuilt`]).

pub mod fake;
pub mod hub;
pub mod knobs;
pub mod ports;
pub mod record;

// Backends: starting and stopping them, their link, calls, programs, services, presence, logs.
pub mod calls;
pub mod deno;
pub mod host_fake;
pub mod link;
pub mod log;
pub mod presence;
pub mod procs;
pub mod services;
pub mod supervisor;
pub mod work;

// Installs and data: the registry, staging, the index, packages, approval words, secrets, storage, settings.
pub mod git;
pub mod home;
pub mod index;
pub mod install;
pub mod keychain;
pub mod package;
pub mod registry;
pub mod secret_store;
pub mod settings;
pub mod storage;
pub mod words;

// Reach: files under grants, fetches, sign-in, blobs.
pub mod address;
pub mod blobs;
pub mod fence;
pub mod fetch;
pub mod files;
pub mod http_client;
pub mod ignored;
pub mod oauth;
pub mod outside;
pub mod search;
pub mod server;
pub mod trash;
pub mod watch;

// Views, actions, effects, the guest closure, page tickets and files.
pub mod actions;
pub mod click;
pub mod closure;
pub mod effects;
pub mod instances;
pub mod page_files;
pub mod pictures;
pub mod sdk_files;
pub mod tickets;
pub mod views;

pub use hub::Hub;

// The crates the areas will use, declared once (in `daemon/Cargo.toml`) before their code exists: the secret store's
// file cipher, the folder watcher, the HTTP client for fetches and sign-in, and version ranges.
use chacha20poly1305 as _;
use notify as _;
use reqwest as _;
use semver as _;

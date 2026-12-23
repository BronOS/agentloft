//! The agentloft protocol: the one source of truth for everything the daemon, the clients, plugin hosts and
//! `aloft` say to each other (ADR 0007). Rust types here; the TS side is generated from them
//! (`cargo run -p agentloft-protocol --bin gen`) and committed, and a test fails when the committed copy
//! differs from what these types produce.
//!
//! Every method is a [`Method`] impl. The trait has no default for [`Method::CAPABILITY`] or
//! [`Method::target`], so a method that does not say what it requires does not compile (foundations §2,
//! "One enforcement point"):
//!
//! ```compile_fail,E0046
//! use agentloft_protocol::{Method, Target};
//! struct Sneaky;
//! impl Method for Sneaky {
//!     const NAME: &'static str = "sneaky.call";
//!     const DOC: &'static str = "No capability declared.";
//!     type Params = ();
//!     type Result = ();
//!     fn target(_: &()) -> Target { Target::None }
//! }
//! ```
//!
//! Events are [`Event`] impls under the same rule: an event that does not say who may see it does not compile.
//!
//! ```compile_fail,E0046
//! use agentloft_protocol::{Event, Target};
//! struct Leaky;
//! impl Event for Leaky {
//!     const TOPIC: &'static str = "leaky.thing";
//!     const DOC: &'static str = "No capability declared.";
//!     type Data = ();
//!     fn target(_: &()) -> Target { Target::None }
//! }
//! ```

#[macro_use]
mod macros;

mod capability;
pub mod close;
mod envelope;
mod event;
pub mod frames;
pub mod generate;
mod method;
mod methods;
pub mod paths;
pub mod plugin;
pub mod routes;

pub use capability::{Capability, Target};
pub use envelope::{ClientMessage, ErrorCode, PrincipalKind, ServerMessage, WireError};
pub use event::{Event, EventInfo};
pub use method::{Method, MethodInfo};
pub use methods::*;
pub use plugin::*;

/// The protocol version a `hello` carries; a `hello` with another version is answered `protocolMismatch` and closed
/// (foundations §6, "Versions").
pub const PROTOCOL_VERSION: u32 = 4;

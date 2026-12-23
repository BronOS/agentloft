//! The short way to declare a method or an event whose parts are all plain.

/// Declares a method: its unit type and its [`crate::Method`] impl.
macro_rules! method {
    ($ty:ident, $name:literal, $doc:literal, $cap:ident, $params:ty => $result:ty, |$p:ident| $target:expr) => {
        pub struct $ty;

        impl $crate::method::Method for $ty {
            const NAME: &'static str = $name;
            const DOC: &'static str = $doc;
            const CAPABILITY: $crate::capability::Capability = $crate::capability::Capability::$cap;
            type Params = $params;
            type Result = $result;
            fn target($p: &$params) -> $crate::capability::Target {
                $target
            }
        }
    };
}

/// Declares an event: its unit type and its [`crate::Event`] impl.
macro_rules! event {
    ($ty:ident, $topic:literal, $doc:literal, $cap:ident, $data:ty, |$d:ident| $target:expr) => {
        pub struct $ty;

        impl $crate::event::Event for $ty {
            const TOPIC: &'static str = $topic;
            const DOC: &'static str = $doc;
            const CAPABILITY: $crate::capability::Capability = $crate::capability::Capability::$cap;
            type Data = $data;
            fn target($d: &$data) -> $crate::capability::Target {
                $target
            }
        }
    };
}

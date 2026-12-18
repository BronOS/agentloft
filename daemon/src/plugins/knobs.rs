//! `--plugin-test <json>`: the plugin runtime's timings and test seams, for debug builds only (a release build
//! refuses the flag, as it does `--client-dir`). Every knob is optional; an absent one is the runtime's own value.

use serde::Deserialize;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Knobs {
    /// An idle backend's stop.
    pub idle_ms: Option<u32>,
    /// The waits before the first, second and third restart after a crash.
    pub backoff_ms: Option<[u32; 3]>,
    /// How long a backend's stop handler may take.
    pub stop_grace_ms: Option<u32>,
    /// The shortest timer.
    pub timer_min_seconds: Option<u32>,
    /// Addresses `fetchPublic` and oauth treat as public and `https` (a local test server).
    pub net_allow: Option<Vec<std::net::SocketAddr>>,
    /// The plugin index's address.
    pub index_url: Option<String>,
    /// The Deno to run (absolute).
    pub deno_path: Option<std::path::PathBuf>,
    pub heap_mb: Option<u32>,
    /// A backend silent this long is stopped.
    pub silence_ms: Option<u32>,
    /// How often a backend is pinged.
    pub ping_ms: Option<u32>,
    /// How long a started backend has to call `host.ready`.
    pub ready_ms: Option<u32>,
}

impl Knobs {
    /// Reads the flag's value: JSON, every field known; `denoPath` absolute.
    pub fn parse(json: &str) -> Result<Knobs, String> {
        let knobs: Knobs = serde_json::from_str(json).map_err(|e| format!("--plugin-test: {e}"))?;
        if knobs.deno_path.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err("--plugin-test: denoPath must be absolute".into());
        }
        Ok(knobs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_knob_reads_and_nothing_else() {
        let all = r#"{"idleMs":1,"backoffMs":[1,2,3],"stopGraceMs":1,"timerMinSeconds":1,"netAllow":["127.0.0.1:9"],
            "indexUrl":"http://127.0.0.1:9/i","denoPath":"/x/deno","heapMb":64,"silenceMs":1,"pingMs":1,"readyMs":1}"#;
        let k = Knobs::parse(all).unwrap();
        assert_eq!(k.backoff_ms, Some([1, 2, 3]));
        assert!(Knobs::parse(r#"{"idle":1}"#).is_err(), "an unknown knob");
        assert!(Knobs::parse(r#"{"denoPath":"deno"}"#).is_err(), "a relative Deno");
        assert_eq!(Knobs::parse("{}").unwrap(), Knobs::default());
    }
}

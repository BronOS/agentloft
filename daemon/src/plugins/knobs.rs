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
    /// Names a local test server answers to: `"name:port"` to the address connected to, answered before the system's
    /// resolver. Only a scheme's own port (80, 443): a URL that names another port connects to that port. It widens
    /// nothing: the address is still checked (`netAllow`), and a local name (`localhost`) is still refused.
    pub net_names: Option<std::collections::BTreeMap<String, std::net::SocketAddr>>,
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
    /// How long an agent may say nothing after its start before its status is unknown.
    pub no_status_ms: Option<u32>,
    /// A hook's deadline.
    pub hook_ms: Option<u32>,
    /// Where bundled plugins are looked for (absolute); absent, none in a test daemon.
    pub bundled_roots: Option<Vec<std::path::PathBuf>>,
    /// The PATH an agent's program is found on, in place of the login shell's.
    pub login_path: Option<String>,
    /// How long an earlier run's program is waited for after it is killed, before a resume.
    pub kill_wait_ms: Option<u32>,
    /// An adapter's `trusted` deadline.
    pub trusted_ms: Option<u32>,
    /// An adapter's `launch` and `resume` deadline.
    pub launch_ms: Option<u32>,
    /// How many texts one plugin may send a minute.
    pub sends_per_minute: Option<u32>,
    /// The data folder with the home Trash of the desktop standard, on a Mac too (absolute); absent, a test daemon has no
    /// Trash.
    pub trash: Option<std::path::PathBuf>,
    /// The keychain file a test made (absolute); absent, a debug build has no keychain.
    pub keychain: Option<std::path::PathBuf>,
    /// The installer that runs in place of the makers' (ADR 0082).
    pub installer: Option<crate::agents::install::StandIn>,
    /// The flag was given: a test daemon, which sees no bundled plugin it did not name.
    #[serde(skip)]
    pub given: bool,
}

impl Knobs {
    /// `netNames` by lowercase name and port.
    pub fn names(&self) -> std::collections::HashMap<(String, u16), std::net::SocketAddr> {
        let entries = self.net_names.iter().flatten();
        entries
            .filter_map(|(key, at)| {
                let (name, port) = key.rsplit_once(':')?;
                Some(((name.to_ascii_lowercase(), port.parse().ok()?), *at))
            })
            .collect()
    }

    /// Reads the flag's value: JSON, every field known; `denoPath` absolute.
    pub fn parse(json: &str) -> Result<Knobs, String> {
        let mut knobs: Knobs = serde_json::from_str(json).map_err(|e| format!("--plugin-test: {e}"))?;
        knobs.given = true;
        if knobs.deno_path.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err("--plugin-test: denoPath must be absolute".into());
        }
        if knobs.trash.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err("--plugin-test: trash must be absolute".into());
        }
        if knobs.installer.as_ref().is_some_and(|i| !i.program.is_absolute()) {
            return Err("--plugin-test: installer.program must be absolute".into());
        }
        for key in knobs.net_names.iter().flat_map(|n| n.keys()) {
            match key.rsplit_once(':') {
                Some((name, "80" | "443")) if !name.is_empty() && !name.contains(':') => {}
                _ => return Err(format!("--plugin-test: netNames: {key} is not name:80 or name:443")),
            }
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
            "indexUrl":"http://127.0.0.1:9/i","denoPath":"/x/deno","heapMb":64,"silenceMs":1,"pingMs":1,"readyMs":1,
            "netNames":{"provider.test:443":"127.0.0.1:5000"},"noStatusMs":1,"hookMs":1,"bundledRoots":["/b"],
            "loginPath":"/usr/bin","killWaitMs":1,"trustedMs":1,"launchMs":1,"sendsPerMinute":2,"trash":"/t"}"#;
        let k = Knobs::parse(all).unwrap();
        assert_eq!(k.backoff_ms, Some([1, 2, 3]));
        assert_eq!((k.sends_per_minute, k.bundled_roots.as_deref()), (Some(2), Some(&["/b".into()][..])));
        assert!(Knobs::parse(r#"{"idle":1}"#).is_err(), "an unknown knob");
        assert!(Knobs::parse(r#"{"denoPath":"deno"}"#).is_err(), "a relative Deno");
        assert!(Knobs::parse(r#"{"trash":"t"}"#).is_err(), "a relative Trash");
        assert_eq!(k.names()[&("provider.test".into(), 443)], "127.0.0.1:5000".parse().unwrap());
        for key in ["provider.test:8443", "provider.test", ":443", "[::1]:443"] {
            let one = format!(r#"{{"netNames":{{"{key}":"127.0.0.1:5000"}}}}"#);
            assert!(Knobs::parse(&one).is_err(), "{key}");
        }
        assert_eq!(Knobs::parse("{}").unwrap(), Knobs { given: true, ..Knobs::default() });
    }
}

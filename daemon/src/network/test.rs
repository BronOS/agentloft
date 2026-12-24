//! The test of the public URL (design 017 §5): the daemon asks for its own WebSocket through the public URL, with a
//! random mark in the address, and its front door says how the request with that mark arrived. No secret is sent.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use agentloft_protocol::{NetworkTestKind, NetworkTestResult};

use crate::auth::front_door::Origin;

/// How long the public URL has to answer.
const DEADLINE: Duration = Duration::from_secs(12);
/// The query's name for the mark: `/ws?agentloft-test=<mark>`.
const NAME: &str = "agentloft-test";

/// A request with a mark, as the front door saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Arrived {
    pub host: String,
    pub upgrades: bool,
    /// The front door let it in.
    pub passed: bool,
}

/// The marks sent out, and how each arrived.
#[derive(Default)]
pub struct Marks(Mutex<HashMap<String, Option<Arrived>>>);

impl Marks {
    /// Keeps how `mark` arrived, the first time; one not sent out is nothing.
    pub fn arrived(&self, mark: &str, how: Arrived) {
        if let Some(slot @ None) = self.0.lock().expect("marks lock").get_mut(mark) {
            *slot = Some(how);
        }
    }

    fn send(&self) -> String {
        let mark = format!("{:032x}", rand::random::<u128>());
        self.0.lock().expect("marks lock").insert(mark.clone(), None);
        mark
    }

    fn take(&self, mark: &str) -> Option<Arrived> {
        self.0.lock().expect("marks lock").remove(mark).flatten()
    }
}

/// The mark in a request's query.
pub fn mark(query: &str) -> Option<&str> {
    query.strip_prefix(NAME)?.strip_prefix('=')
}

/// What came back to the asker.
enum Back {
    Status(u16),
    Certificate,
    Nothing,
}

/// Tries `public` once.
pub async fn run(marks: &Marks, public: &Origin) -> NetworkTestResult {
    let mark = marks.send();
    let back = ask(&format!("{public}/ws?{NAME}={mark}"), &public.to_string()).await;
    result(public, marks.take(&mark), back)
}

async fn ask(url: &str, origin: &str) -> Back {
    let http = reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DEADLINE)
        .build();
    let Ok(http) = http else { return Back::Nothing };
    let request = http
        .get(url)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "YWdlbnRsb2Z0IHRlc3QhIQ==")
        .header("origin", origin);
    match request.send().await {
        Ok(answer) => Back::Status(answer.status().as_u16()),
        Err(e) => {
            // The TLS library's own words, somewhere down the chain.
            let chain = std::iter::successors(Some(&e as &dyn std::error::Error), |e| e.source());
            let certificate = chain.map(|e| e.to_string()).any(|e| e.to_lowercase().contains("certificate"));
            if certificate { Back::Certificate } else { Back::Nothing }
        }
    }
}

fn result(public: &Origin, arrived: Option<Arrived>, back: Back) -> NetworkTestResult {
    let answer = |kind, message: String| NetworkTestResult { kind, message };
    match (arrived, back) {
        (Some(a), _) if a.passed && !a.upgrades => answer(
            NetworkTestKind::NoUpgrade,
            "It reaches agentloft, but the proxy drops the WebSocket upgrade: it must pass the headers Upgrade and \
             Connection."
                .into(),
        ),
        (Some(a), Back::Status(101)) if a.passed => {
            answer(NetworkTestKind::Works, "Works: agentloft answered there.".into())
        }
        (Some(a), _) if a.passed => answer(
            NetworkTestKind::NoUpgrade,
            "It reaches agentloft, but the proxy does not pass the WebSocket's answer back.".into(),
        ),
        (Some(a), _) => answer(
            NetworkTestKind::Renamed,
            format!(
                "It reaches agentloft, but the proxy changes the host name to {}: it must pass the Host header as it is.",
                if a.host.is_empty() { "nothing".into() } else { crate::label::clean(&a.host) }
            ),
        ),
        (None, Back::Certificate) => {
            answer(NetworkTestKind::Certificate, format!("The certificate of {public} is not valid."))
        }
        (None, Back::Status(status)) => answer(
            NetworkTestKind::AnotherServer,
            format!("Something else answers at {public} (status {status}), not this agentloft."),
        ),
        (None, Back::Nothing) => answer(
            NetworkTestKind::Unreachable,
            format!(
                "Could not reach {public} from this computer. It may still work from elsewhere: many routers do not let \
                 a computer reach its own public address."
            ),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_way_it_can_go_is_named() {
        let public = Origin::public("https://example.com").unwrap();
        let came = |host: &str, upgrades, passed| Some(Arrived { host: host.into(), upgrades, passed });
        for (arrived, back, kind) in [
            (came("example.com", true, true), Back::Status(101), NetworkTestKind::Works),
            (came("example.com", true, true), Back::Status(502), NetworkTestKind::NoUpgrade),
            (came("example.com", false, true), Back::Status(400), NetworkTestKind::NoUpgrade),
            (came("127.0.0.1:7433", false, false), Back::Status(403), NetworkTestKind::Renamed),
            (None, Back::Status(200), NetworkTestKind::AnotherServer),
            (None, Back::Certificate, NetworkTestKind::Certificate),
            (None, Back::Nothing, NetworkTestKind::Unreachable),
        ] {
            assert_eq!(result(&public, arrived, back).kind, kind);
        }
    }

    #[test]
    fn a_mark_arrives_once_and_only_when_it_was_sent() {
        let marks = Marks::default();
        let how = |host: &str| Arrived { host: host.into(), upgrades: true, passed: true };
        marks.arrived("not-sent", how("x"));
        assert_eq!(marks.take("not-sent"), None);
        let sent = marks.send();
        marks.arrived(&sent, how("first"));
        marks.arrived(&sent, how("second"));
        assert_eq!(marks.take(&sent), Some(how("first")));
        assert_eq!(marks.take(&sent), None, "forgotten");
        assert_eq!(mark(&format!("{NAME}={sent}")), Some(sent.as_str()));
        assert_eq!(mark("a=1"), None);
    }
}

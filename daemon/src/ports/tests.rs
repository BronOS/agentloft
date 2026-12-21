use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::{ProjectId, close};
use serde_json::json;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::*;
use crate::access::Identity;
use crate::server::Connections;
use crate::state::{fake, owner};
use crate::terminal::fake::FakeScript;
use crate::viewers::testing::Conn;

#[test]
fn times_are_rfc3339_in_utc() {
    assert_eq!(Time(0).rfc3339(), "1970-01-01T00:00:00.000Z");
    assert_eq!(Time(951_782_400_000).rfc3339(), "2000-02-29T00:00:00.000Z", "a leap day");
    assert_eq!(Time(1_765_800_000_123).rfc3339(), "2025-12-15T12:00:00.123Z");
    assert_eq!(Time(-1).rfc3339(), "1969-12-31T23:59:59.999Z");
    assert_eq!(Time(253_402_300_799_999).rfc3339(), "9999-12-31T23:59:59.999Z");
}

/// What `rfc3339` writes reads back the same; any fraction and an offset are read too; anything else is none.
#[test]
fn times_read_back_from_rfc3339() {
    for ms in [0, 951_782_400_000, 1_765_800_000_123, -1, 253_402_300_799_999] {
        assert_eq!(Time::parse_rfc3339(&Time(ms).rfc3339()), Some(Time(ms)), "{ms}");
    }
    let at = |s| Time::parse_rfc3339(s);
    assert_eq!(at("2025-12-15T12:00:00Z"), Some(Time(1_765_800_000_000)));
    assert_eq!(at("2025-12-15T12:00:00.1234567Z"), Some(Time(1_765_800_000_123)), "past a millisecond: cut");
    assert_eq!(at("2025-12-15T12:00:00.5Z"), Some(Time(1_765_800_000_500)));
    assert_eq!(at("2025-12-15T13:30:00+01:30"), Some(Time(1_765_800_000_000)));
    assert_eq!(at("2025-12-15T10:00:00-02:00"), Some(Time(1_765_800_000_000)));
    for bad in [
        "",
        "2025-12-15",
        "2025-12-15T12:00:00",
        "2025-13-15T12:00:00Z",
        "2025-12-15T12:00:00.Z",
        "x025-12-15T12:00:00Z",
        "2025-12-15T12:00:00+0100",
    ] {
        assert_eq!(at(bad), None, "{bad:?}");
    }
}

/// Revoking a guest, a terminal's exit, a snapshot and a size change, all at once, a thousand times: the lock order
/// in this module's comment holds if none of them ever waits on another for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lock_order() {
    let f = fake(&["p1"], FakeScript { echo: true, ..FakeScript::default() });
    let state = f.state.clone();
    let r = Arc::new(crate::router());
    let p1 = ProjectId("p1".into());
    let rounds = async {
        for round in 0..1000u32 {
            let mut hash = [0u8; 32];
            hash[..4].copy_from_slice(&round.to_be_bytes());
            hash[31] = 0xee;
            let g = f.mem.seed_guest(&p1, "Guest", crate::access::Scope::All, hash);
            let id = state.open(&p1, Launch::Shell, None, &owner(), 80, 24).unwrap();
            let attach = json!({"terminal": id.0, "cols": 80, "rows": 24});
            let me = Arc::new(Conn::new(&state, owner(), 1));
            let them = Arc::new(Conn::new(&state, Identity::Guest { id: g.clone() }, 2 + round));
            f.fanout.add(owner(), me.caller.outbox.clone());
            f.fanout.add(Identity::Guest { id: g.clone() }, them.caller.outbox.clone());
            me.call(&r, &state, "terminal.attach", attach.clone()).unwrap();
            me.call(&r, &state, "terminal.input", json!({"terminal": id.0, "data": "x"})).unwrap();
            them.call(&r, &state, "terminal.attach", attach).unwrap();

            let revoke = {
                let (mem, state, them) = (f.mem.clone(), state.clone(), them.clone());
                tokio::task::spawn_blocking(move || {
                    let outbox = them.caller.outbox.clone();
                    let ended = AccessStore::end(mem.as_ref(), &Ending::Guest(g), &mut |_| {
                        outbox.close(CloseCode::from(close::ACCESS_REMOVED), "access removed");
                    });
                    ended.unwrap();
                    state.disconnected(them.id());
                })
            };
            let exit = {
                let state = state.clone();
                tokio::spawn(async move {
                    let live = state.terminal(id).unwrap();
                    live.close();
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
                    live.finish_close(&state.terminals, deadline, || state.records.changed(id)).await;
                    state.records.remove_terminal(id).unwrap();
                })
            };
            let sync = {
                let (state, me, r) = (state.clone(), me.clone(), r.clone());
                tokio::task::spawn_blocking(move || me.call(&r, &state, "state.sync", json!({})).map(|_| ()))
            };
            let size = {
                let (state, me, r) = (state.clone(), me.clone(), r.clone());
                tokio::task::spawn_blocking(move || {
                    let _ = me.call(&r, &state, "terminal.fit", json!({"terminal": id.0}));
                })
            };
            let (a, b, c, d) = tokio::join!(revoke, exit, sync, size);
            a.unwrap();
            b.unwrap();
            c.unwrap().unwrap();
            d.unwrap();
            assert!(them.caller.outbox.is_closed(), "round {round}: the revoked guest's connection is closed");
            state.disconnected(me.id());
            f.fanout.clear();
        }
    };
    tokio::time::timeout(Duration::from_secs(5), rounds).await.expect("a thousand rounds within 5 s: no deadlock");
}

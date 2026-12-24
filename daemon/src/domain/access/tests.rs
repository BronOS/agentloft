use crate::ports::CreateTab as _;
use std::sync::{Arc, Barrier};

use agentloft_protocol::ErrorCode;
use sha2::{Digest, Sha256};

use super::*;
use crate::access::Grant;
use crate::domain::tests::{clock, events, wired};
use crate::ports::{Launch, Model, Projects, Records};

fn project(d: &SqlDomains, root: &tempfile::TempDir) -> agentloft_protocol::ProjectId {
    d.add(root.path().to_path_buf()).unwrap().id
}

fn invite(project: &agentloft_protocol::ProjectId, hash: [u8; 32], expires: i64) -> NewInvite {
    NewInvite {
        project: project.clone(),
        name: "Ann".into(),
        scope: Scope::All,
        hash,
        expires: Time(expires),
        by: crate::access::Identity::LocalShell,
    }
}

#[test]
fn two_racing_redeems_make_one_guest() {
    let data = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::open(data.path(), clock()).unwrap());
    let p = project(&d, &work);
    for round in 0..50u8 {
        let hash = [round; 32];
        d.create_invite(invite(&p, hash, 2_000_000)).unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let racers: Vec<_> = (0..2u8)
            .map(|r| {
                let (d, barrier) = (d.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    let mut guest = [200 + r; 32];
                    guest[0] = round;
                    d.redeem_invite(&hash, Time(1_000_000), guest)
                })
            })
            .collect();
        let results: Vec<_> = racers.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1, "round {round}: {results:?}");
    }
    let guests: i64 = d.store().read(|c| c.query_row("SELECT count(*) FROM guests", [], |r| r.get(0))).unwrap();
    assert_eq!(guests, 50);
}

#[test]
fn used_expired_and_revoked_invites_answer_alike() {
    let work = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = project(&d, &work);
    d.create_invite(invite(&p, [1; 32], 2_000_000)).unwrap();
    d.redeem_invite(&[1; 32], Time(1_000_000), [11; 32]).unwrap();
    d.create_invite(invite(&p, [2; 32], 1_000_000)).unwrap();
    let revoked = d.create_invite(invite(&p, [3; 32], 2_000_000)).unwrap();
    d.end(&Ending::Invite(revoked.id), &mut |_| {}).unwrap();
    for (what, hash) in [("used", [1; 32]), ("expired", [2; 32]), ("revoked", [3; 32]), ("unknown", [4; 32])] {
        assert_eq!(d.redeem_invite(&hash, Time(1_000_000), [12; 32]), Err(Redeem::Unknown), "{what}");
    }
    let open: Vec<_> = d.snapshot(&crate::domain::AllRunning, &mut || 0).access.unwrap().invites;
    assert_eq!(open.len(), 1, "the expired invite is still listed; used and revoked ones are not");
}

#[test]
fn an_only_scope_keeps_the_tabs_still_open() {
    let work = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = project(&d, &work);
    let t: Vec<_> = (0..3).map(|_| d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id).collect();
    let only = |ids: &[TerminalId]| Scope::Only(ids.iter().copied().collect());
    d.create_invite(NewInvite { scope: only(&t[..2]), ..invite(&p, [1; 32], 2_000_000) }).unwrap();
    d.remove_terminal(t[0]).unwrap();
    let g = d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap();
    assert_eq!(g.scope, only(&t[1..2]));
    assert_eq!(stored_tabs(&d, &g.id), BTreeSet::from([t[1].0]));
    d.remove_terminal(t[1]).unwrap();
    assert_eq!(
        d.grant(&Identity::Guest { id: g.id.clone() }),
        Some(Grant::Guest {
            project: p.clone(),
            scope: only(&[]),
            plugins: Default::default(),
            views: Default::default()
        })
    );
    assert!(stored_tabs(&d, &g.id).is_empty());
    let other = tempfile::tempdir().unwrap();
    let q = project(&d, &other);
    let elsewhere = d.create_tab(&q, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
    let err = d.create_invite(NewInvite { scope: only(&[elsewhere]), ..invite(&p, [3; 32], 2_000_000) });
    assert!(matches!(err, Err(DomainError::Invalid(_))), "a tab of another project");
}

#[test]
fn the_store_refuses_a_write_guest() {
    let work = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = project(&d, &work);
    let insert = |write: i64| {
        d.store().write(|tx| {
            tx.execute(
                "INSERT INTO guests (id, project_id, name, scope, write, token_hash, created_at)
                 VALUES (?1, ?2, 'g', 'all', ?3, randomblob(32), 0)",
                rusqlite::params![format!("g_{write}"), p.0, write],
            )
        })
    };
    let err = insert(1).unwrap_err();
    assert!(err.to_string().contains("CHECK constraint failed"), "{err}");
    insert(0).expect("a guest who watches");
}

#[test]
fn an_ended_or_unknown_guest_or_device_has_no_grant() {
    let data = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (guest, kept, device, removed_project_guest);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let p = project(&d, &work);
        let q = project(&d, &other);
        for (i, project) in [&p, &p, &q].into_iter().enumerate() {
            d.create_invite(invite(project, [i as u8 + 1; 32], 2_000_000)).unwrap();
        }
        guest = d.redeem_invite(&[1; 32], Time(1_000_000), [11; 32]).unwrap().id;
        kept = d.redeem_invite(&[2; 32], Time(1_000_000), [12; 32]).unwrap().id;
        removed_project_guest = d.redeem_invite(&[3; 32], Time(1_000_000), [13; 32]).unwrap().id;
        device = d.add_device("Phone", [20; 32], false, false).unwrap().id;
        let mut closed = Vec::new();
        d.end(&Ending::Guest(guest.clone()), &mut |ids| closed.extend_from_slice(ids)).unwrap();
        d.end(&Ending::Device(device.clone()), &mut |ids| closed.extend_from_slice(ids)).unwrap();
        assert_eq!(closed, vec![Identity::Guest { id: guest.clone() }, Identity::Owner { device: device.clone() }]);
        d.retire(&q).unwrap();
        assert_eq!(d.grant(&Identity::Guest { id: removed_project_guest.clone() }), None, "its project is going");
        d.remove(&q).unwrap();
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let nobody = [
        Identity::Guest { id: guest },
        Identity::Owner { device: device.clone() },
        Identity::Guest { id: removed_project_guest },
        Identity::Guest { id: GuestId("g_never".into()) },
        Identity::Owner { device: DeviceId("d_never".into()) },
        Identity::Agent { terminal: TerminalId(77) },
    ];
    for who in &nobody {
        assert_eq!(d.grant(who), None, "{who:?} after a reopen");
    }
    assert!(d.grant(&Identity::Guest { id: kept }).is_some(), "the guest not ended keeps watching");
    assert_eq!(d.guest_by_hash(&[11; 32]), None);
    assert_eq!(d.device_by_hash(&[20; 32]), None);
    assert_eq!(d.end(&Ending::Device(device), &mut |_| panic!("nothing to close")), Err(DomainError::NotFound));
}

#[test]
fn the_local_device_cannot_be_removed() {
    let data = tempfile::tempdir().unwrap();
    let local = Identity::Owner { device: DeviceId::local() };
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let err = d.end(&Ending::Device(DeviceId::local()), &mut |_| panic!("nothing is closed")).unwrap_err();
        let answer: crate::router::HandlerError = err.into();
        assert_eq!(answer.0.code, ErrorCode::BadParams);
        assert_eq!(d.grant(&local), Some(Grant::Owner { trusted: true }));
        // A device added as untrusted stays so: trust is the record's.
        let phone = d.add_device("Phone", [5; 32], false, false).unwrap();
        assert_eq!(d.grant(&Identity::Owner { device: phone.id }), Some(Grant::Owner { trusted: false }));
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(d.grant(&local), Some(Grant::Owner { trusted: true }), "after a reopen");
    assert_eq!(d.device_by_hash(&[0; 32]), None, "the local device has no stored credential");
}

#[test]
fn presence_flips_emit_access_changed_and_throttle_last_seen() {
    let work = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::memory(clock()).unwrap());
    let (_fanout, o) = wired(&d);
    let p = project(&d, &work);
    d.create_invite(invite(&p, [1; 32], 2_000_000)).unwrap();
    let g = Identity::Guest { id: d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap().id };
    let phone = d.add_device("Phone", [3; 32], false, false).unwrap().id;
    let dev = Identity::Owner { device: phone.clone() };
    let access_events = || events(&o).into_iter().filter(|e| e.1 == "access.changed").count();
    let last_seen = || -> Option<i64> {
        d.store()
            .read(|c| c.query_row("SELECT last_seen FROM devices WHERE id = ?1", [&phone.0], |r| r.get(0)))
            .unwrap()
    };
    let online = |who: &Identity| {
        let info = d.snapshot(&crate::domain::AllRunning, &mut || 0).access.unwrap();
        info.devices.iter().any(|x| x.online && Identity::Owner { device: x.id.clone() } == *who)
            || info.guests.iter().any(|x| x.online && Identity::Guest { id: x.id.clone() } == *who)
    };

    let n = access_events();
    d.presence(&g, true, Time(1_000_000));
    assert_eq!(access_events(), n + 1, "a guest came online");
    assert!(online(&g));
    d.presence(&g, true, Time(1_000_001));
    assert_eq!(access_events(), n + 1, "no flip, no event");
    d.presence(&g, false, Time(1_000_002));
    assert_eq!(access_events(), n + 2);
    assert!(!online(&g));

    d.presence(&dev, true, Time(1_000_000));
    assert_eq!(last_seen(), Some(1_000_000));
    let accesses = d.store().accesses();
    d.presence(&dev, false, Time(1_030_000));
    assert_eq!(d.store().accesses(), accesses, "within a minute: not written");
    assert_eq!(last_seen(), Some(1_000_000));
    d.presence(&dev, true, Time(1_060_000));
    assert_eq!(last_seen(), Some(1_060_000), "a minute on: written");
    assert_eq!(access_events(), n + 5, "on, off, on");

    for who in [Identity::LocalShell, Identity::Guest { id: GuestId("g_never".into()) }] {
        let before = access_events();
        d.presence(&who, true, Time(1_000_000));
        assert_eq!(access_events(), before, "{who:?} is ignored");
    }
}

#[test]
fn no_column_holds_a_secret() {
    let data = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let secrets: Vec<[u8; 32]> = (0..3).map(|_| rand::random()).collect();
    let hash = |s: &[u8; 32]| -> [u8; 32] { Sha256::digest(s).into() };
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let p = project(&d, &work);
        d.create_invite(invite(&p, hash(&secrets[0]), 2_000_000)).unwrap();
        d.redeem_invite(&hash(&secrets[0]), Time(1_000_000), hash(&secrets[1])).unwrap();
        d.add_device("Phone", hash(&secrets[2]), false, false).unwrap();
    }
    let mut bytes = Vec::new();
    for entry in std::fs::read_dir(data.path()).unwrap() {
        bytes.extend(std::fs::read(entry.unwrap().path()).unwrap());
    }
    assert!(bytes.windows(32).any(|w| w == hash(&secrets[2])), "the scan sees the stored hashes");
    for s in &secrets {
        let hex: String = s.iter().map(|b| format!("{b:02x}")).collect();
        assert!(!bytes.windows(32).any(|w| w == s), "a raw secret is in the store");
        assert!(!bytes.windows(hex.len()).any(|w| w == hex.as_bytes()), "a hex secret is in the store");
    }
}

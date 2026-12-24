//! The daemon's TCP ports, kept as the network settings say while it runs.
//!
//! `localhost` is always served, on both loopbacks. For all addresses the loopback socket of that kind gives its place
//! to the wide one, which serves it too; for one address a socket is opened beside them. An address this computer does
//! not have now is waited for. Connections already open live on when a socket closes; the ones the new settings do not
//! let in are cut.

use std::collections::BTreeMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{NetworkChanged, NetworkInfo, NetworkSettings, NetworkState};

use super::{Checked, addresses, check, defaults, links_start};
use crate::auth::Links;
use crate::auth::front_door::Loopback;
use crate::conns::{self, Conns};
use crate::ports::{Fanout, NetworkStore};

/// How often this computer's addresses are looked at, while something other than loopback is listened on.
const LOOK_EVERY: Duration = Duration::from_secs(5);
/// Between answering a reset and cutting everybody elsewhere: the caller may be one of them, and hears it was done.
const CUT_AFTER: Duration = Duration::from_millis(300);

const V4: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const V6: IpAddr = IpAddr::V6(Ipv6Addr::LOCALHOST);

/// The addresses to listen on for `listen`.
fn wanted(listen: IpAddr) -> Vec<IpAddr> {
    let (all4, all6) = (IpAddr::V4(Ipv4Addr::UNSPECIFIED), IpAddr::V6(Ipv6Addr::UNSPECIFIED));
    match listen {
        ip if ip == all4 => vec![all4, V6],
        // Every address of both kinds.
        ip if ip == all6 => vec![all4, all6],
        ip if ip.is_loopback() => vec![V4, V6],
        ip => vec![V4, V6, ip],
    }
}

/// Opens one address. An IPv6 socket takes IPv6 callers only, whatever the system's default.
fn bind(ip: IpAddr, port: u16) -> io::Result<TcpListener> {
    use socket2::{Domain, Socket, Type};
    let at = SocketAddr::from((ip, port));
    let socket = Socket::new(Domain::for_address(at), Type::STREAM, None)?;
    if ip.is_ipv6() {
        socket.set_only_v6(true)?;
    }
    socket.set_reuse_address(true)?;
    socket.bind(&at.into())?;
    socket.listen(1024)?;
    Ok(socket.into())
}

/// An open port and the task that serves it.
struct Door(tokio::task::JoinHandle<()>);

impl Door {
    /// Closes the port; it is free again when this returns.
    async fn close(self) {
        self.0.abort();
        let _ = self.0.await;
    }
}

struct Now {
    checked: Checked,
    doors: BTreeMap<IpAddr, Door>,
    state: NetworkState,
    /// The addresses seen at the last look.
    seen: Vec<agentloft_protocol::NetworkAddress>,
}

/// What the listener works with.
pub struct Deps {
    pub store: Arc<dyn NetworkStore>,
    pub fanout: Arc<dyn Fanout>,
    pub links: Arc<Links>,
    pub conns: Arc<Conns>,
    /// Its file pages are told the client's origin, which may frame them.
    pub state: Arc<crate::state::State>,
    pub app: axum::Router,
    /// The port the command line gave (`--port`), which wins.
    pub fixed: Option<u16>,
}

pub struct Listener {
    deps: Deps,
    install_id: String,
    now: tokio::sync::Mutex<Now>,
    /// What was last told, so an event is sent only for a change.
    told: Mutex<Option<NetworkInfo>>,
}

/// The settings the daemon starts with: the kept ones, or the defaults when there are none or they no longer read.
pub fn starting(store: &dyn NetworkStore, fixed: Option<u16>) -> Checked {
    let mut kept = store.network().unwrap_or_else(defaults);
    if let Some(port) = fixed {
        kept.port = port;
    }
    check(&kept, None).unwrap_or_else(|problems| {
        eprintln!("agentloft-daemon: the network settings were not used: {}", problems[0].message);
        let port = kept.port.max(1);
        check(&NetworkSettings { port, ..defaults() }, None).expect("the defaults are good")
    })
}

impl Listener {
    /// Serves on the loopback sockets `run` bound, then as `checked` says.
    pub async fn start(deps: Deps, checked: Checked, loopback: Loopback) -> Result<Arc<Listener>, String> {
        let mut now = Now { checked, doors: BTreeMap::new(), state: NetworkState::Listening, seen: addresses() };
        now.checked.settings.port = loopback.port;
        let install_id = deps.store.install_id();
        let listener = Listener { deps, install_id, told: Mutex::default(), now: tokio::sync::Mutex::new(now) };
        {
            let mut now = listener.now.lock().await;
            for (ip, tcp) in [(V4, Some(loopback.v4)), (V6, loopback.v6)] {
                if let Some(tcp) = tcp {
                    let door = listener.serve(tcp).map_err(|e| e.to_string())?;
                    now.doors.insert(ip, door);
                }
            }
            listener.settle(&mut now).await;
        }
        let listener = Arc::new(listener);
        tokio::spawn(look(Arc::downgrade(&listener)));
        Ok(listener)
    }

    pub fn fixed(&self) -> Option<u16> {
        self.deps.fixed
    }

    fn serve(&self, tcp: TcpListener) -> io::Result<Door> {
        tcp.set_nonblocking(true)?;
        let tcp = tokio::net::TcpListener::from_std(tcp)?;
        Ok(Door(tokio::spawn(conns::serve(tcp, self.deps.app.clone(), self.deps.conns.clone()))))
    }

    fn open(&self, now: &mut Now, ip: IpAddr) -> io::Result<()> {
        if !now.doors.contains_key(&ip) {
            let door = self.serve(bind(ip, now.checked.settings.port)?)?;
            now.doors.insert(ip, door);
        }
        Ok(())
    }

    /// Makes everything what `now.checked` says: the ports, the names let in, the callers let in.
    async fn settle(&self, now: &mut Now) {
        let Checked { listen, public, allowed, settings } = now.checked.clone();
        let there = listen.is_unspecified() || listen.is_loopback() || super::has(listen);
        let mut want = wanted(listen);
        want.retain(|ip| there || *ip != listen);
        // What gives up its place goes first.
        let gone: Vec<IpAddr> = now.doors.keys().filter(|ip| !want.contains(ip)).copied().collect();
        for ip in gone {
            if let Some(door) = now.doors.remove(&ip) {
                door.close().await;
            }
        }
        now.state = if there { NetworkState::Listening } else { NetworkState::Waiting };
        for ip in want {
            match self.open(now, ip) {
                Ok(()) => {}
                // A computer without IPv6 has no `::1`; a VPN's address may go between the look and now.
                Err(e) if e.kind() == io::ErrorKind::AddrNotAvailable && ip == V6 => {}
                Err(e) if e.kind() == io::ErrorKind::AddrNotAvailable && ip == listen => {
                    now.state = NetworkState::Waiting;
                }
                Err(e) => {
                    let why = match e.kind() {
                        io::ErrorKind::AddrInUse => format!("another program uses port {}", settings.port),
                        io::ErrorKind::PermissionDenied => format!("this account may not use port {}", settings.port),
                        _ => e.to_string(),
                    };
                    now.state = NetworkState::Failed { why: format!("Could not listen on {ip}: {why}.") };
                    // The wide one did not open: this computer's own stays served.
                    if let Err(e) = self.open(now, if ip.is_ipv4() { V4 } else { V6 }) {
                        eprintln!("agentloft-daemon: localhost: {e}");
                    }
                }
            }
        }
        let links = &self.deps.links;
        links.bound(settings.port);
        links.set_public(public);
        links.set_start(links_start(&now.checked));
        self.deps.state.files.client_at(crate::auth::front_door::canonical_origin(settings.port));
        self.deps.conns.allow(allowed);
    }

    fn info_of(&self, now: &Now) -> NetworkInfo {
        NetworkInfo {
            install_id: self.install_id.clone(),
            computer: super::computer(),
            settings: now.checked.settings.clone(),
            state: now.state.clone(),
            addresses: now.seen.clone(),
            links: links_start(&now.checked).to_string(),
            port_fixed: self.deps.fixed.is_some(),
            last_elsewhere: self.deps.conns.last_elsewhere().map(|t| t.rfc3339()),
        }
    }

    pub async fn info(&self) -> NetworkInfo {
        self.info_of(&*self.now.lock().await)
    }

    fn tell(&self, now: &Now) -> NetworkInfo {
        let info = self.info_of(now);
        // Somebody's coming and going is not a change of the settings' own.
        let quiet = NetworkInfo { last_elsewhere: None, ..info.clone() };
        let changed = self.told.lock().expect("told lock").replace(quiet.clone()) != Some(quiet);
        if changed {
            crate::ports::broadcast::<NetworkChanged>(self.deps.fanout.as_ref(), &info);
        }
        info
    }

    /// Keeps `new` in place of `was` and does it. A port that is taken on `localhost` changes nothing. `Err` is for the
    /// person.
    pub async fn set(&self, was: &NetworkSettings, new: Checked) -> Result<NetworkInfo, String> {
        let mut now = self.now.lock().await;
        if now.checked.settings != *was {
            return Err("Somebody else changed the settings meanwhile. Look at them again.".into());
        }
        self.change(&mut now, new).await
    }

    async fn change(&self, now: &mut Now, new: Checked) -> Result<NetworkInfo, String> {
        let old = now.checked.clone();
        if new == old {
            return Ok(self.tell(now));
        }
        let port = new.settings.port;
        let moved = if port == old.settings.port {
            None
        } else {
            let taken = |_| format!("Port {port} cannot be used on this computer: another program may use it.");
            Some(crate::auth::front_door::bind_loopback(port).map_err(taken)?)
        };
        // `--port` wins only while it is given: the kept port stays for the day it is not.
        let kept = match self.deps.fixed {
            Some(_) => self.deps.store.network().unwrap_or_else(defaults).port,
            None => port,
        };
        self.deps
            .store
            .keep_network(&NetworkSettings { port: kept, ..new.settings.clone() })
            .map_err(|_| "The settings could not be saved.".to_string())?;
        if let Some(at) = moved {
            for (_, door) in std::mem::take(&mut now.doors) {
                door.close().await;
            }
            for (ip, tcp) in [(V4, Some(at.v4)), (V6, at.v6)] {
                if let Some(door) = tcp.and_then(|tcp| self.serve(tcp).ok()) {
                    now.doors.insert(ip, door);
                }
            }
        }
        now.checked = new;
        now.seen = addresses();
        self.settle(now).await;
        // Whoever came another way than there is now comes again, or not at all.
        let ways = |c: &Checked| (c.listen, c.public.clone(), c.settings.port);
        let (everybody, allowed) = (ways(&old) != ways(&now.checked), now.checked.allowed.clone());
        let conns = self.deps.conns.clone();
        // Those that come from now on came by the new settings.
        let until = conns.last();
        tokio::spawn(async move {
            tokio::time::sleep(CUT_AFTER).await;
            conns.cut(until, |peer, elsewhere| elsewhere && (everybody || !allowed.holds(peer)));
        });
        Ok(self.tell(now))
    }

    /// `localhost` only, with no public URL. The port and the allowed callers stay.
    pub async fn reset(&self) -> Result<NetworkInfo, String> {
        let mut now = self.now.lock().await;
        let mut settings = now.checked.settings.clone();
        settings.listen = defaults().listen;
        settings.public_url = String::new();
        self.change(&mut now, check(&settings, None).expect("kept settings are good")).await
    }

    /// Looks at this computer's addresses, and settles again when they changed or something is still not open.
    async fn look(&self) {
        let mut now = self.now.lock().await;
        let open = matches!(now.state, NetworkState::Listening);
        if open && now.checked.listen.is_loopback() {
            return;
        }
        let seen = addresses();
        if !open || seen != now.seen {
            now.seen = seen;
            self.settle(&mut now).await;
        }
        self.tell(&now);
    }
}

async fn look(listener: std::sync::Weak<Listener>) {
    loop {
        tokio::time::sleep(LOOK_EVERY).await;
        let Some(listener) = listener.upgrade() else { return };
        listener.look().await;
    }
}

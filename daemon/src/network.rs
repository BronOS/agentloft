//! The daemon's network settings (design 017 §1): the checks as plain functions, and the listener that keeps the
//! daemon's ports as they say.

pub mod allowed;
pub mod listener;
pub mod test;

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

use agentloft_protocol::{NetworkAddress, NetworkField, NetworkProblem, NetworkSettings};

use crate::auth::front_door::Origin;
use allowed::Allowed;

/// The settings of a new install: this computer only.
pub fn defaults() -> NetworkSettings {
    NetworkSettings {
        listen: Ipv4Addr::LOCALHOST.to_string(),
        port: crate::DEFAULT_PORT,
        allow: String::new(),
        public_url: String::new(),
    }
}

/// Settings that passed [`check`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    /// As they are kept and shown.
    pub settings: NetworkSettings,
    pub listen: IpAddr,
    pub allowed: Allowed,
    pub public: Option<Origin>,
}

/// Reads settings as typed. `fixed` is the port the daemon's command line gives, which wins.
pub fn check(typed: &NetworkSettings, fixed: Option<u16>) -> Result<Checked, Vec<NetworkProblem>> {
    let mut problems = Vec::new();
    let mut wrong = |field, message: String| problems.push(NetworkProblem { field, message });
    let listen = typed.listen.trim().trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>();
    let listen = match listen.map(|ip| ip.to_canonical()) {
        // Every loopback address is this computer only, which `localhost` serves already.
        Ok(ip) if ip.is_loopback() => IpAddr::from(Ipv4Addr::LOCALHOST),
        Ok(ip) if ip.is_multicast() || ip == IpAddr::from(Ipv4Addr::BROADCAST) => {
            wrong(NetworkField::Listen, format!("{ip} is not a computer's address."));
            ip
        }
        // It means a computer only together with a network interface.
        Ok(IpAddr::V6(ip)) if ip.is_unicast_link_local() => {
            wrong(NetworkField::Listen, format!("{ip} is a link-local address. Use another of this computer's."));
            ip.into()
        }
        Ok(ip) => ip,
        Err(_) => {
            wrong(NetworkField::Listen, "Type an IP address, such as 192.168.1.20.".into());
            Ipv4Addr::LOCALHOST.into()
        }
    };
    if typed.port == 0 {
        wrong(NetworkField::Port, "The port is a number from 1 to 65535.".into());
    } else if let Some(port) = fixed.filter(|p| *p != typed.port) {
        wrong(NetworkField::Port, format!("The daemon was started with --port {port}, which wins."));
    }
    let allowed = Allowed::parse(&typed.allow).unwrap_or_else(|e| {
        wrong(NetworkField::Allow, e);
        Allowed::default()
    });
    let public = match typed.public_url.trim() {
        "" => None,
        url => Origin::public(url).map_err(|e| wrong(NetworkField::PublicUrl, e.into())).ok(),
    };
    if !problems.is_empty() {
        return Err(problems);
    }
    let settings = NetworkSettings {
        listen: listen.to_string(),
        port: typed.port,
        allow: allowed.to_string(),
        public_url: public.as_ref().map(Origin::to_string).unwrap_or_default(),
    };
    Ok(Checked { settings, listen, allowed, public })
}

/// The command that turns `now` into `then` on the daemon's computer; `None` when they are the same.
pub fn command(now: &NetworkSettings, then: &NetworkSettings) -> Option<String> {
    let or = |value: &str, empty: &str| if value.is_empty() { empty.to_string() } else { value.to_string() };
    let mut words: Vec<String> = ["aloft", "remote", "set"].map(String::from).to_vec();
    let mut add = |flag: &str, differs: bool, value: String| {
        if differs {
            words.extend([flag.to_string(), value]);
        }
    };
    add("--listen", now.listen != then.listen, then.listen.clone());
    add("--port", now.port != then.port, then.port.to_string());
    // Without the spaces, so it is one plain word.
    add("--allow", now.allow != then.allow, or(&then.allow.replace(' ', ""), "any"));
    add("--public-url", now.public_url != then.public_url, or(&then.public_url, "none"));
    (words.len() > 3).then(|| shell_words::join(words))
}

/// This computer's addresses now, without loopback and the link-local ones nobody types.
pub fn addresses() -> Vec<NetworkAddress> {
    let mut found: Vec<NetworkAddress> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback() && !i.is_link_local())
        .map(|i| NetworkAddress { ip: i.ip().to_string(), name: i.name })
        .collect();
    found.sort_by_key(|a| (a.ip.contains(':'), a.name.clone(), a.ip.clone()));
    found.dedup();
    found
}

/// Whether this computer has `ip` now, whatever its kind.
pub fn has(ip: IpAddr) -> bool {
    if_addrs::get_if_addrs().unwrap_or_default().iter().any(|i| i.ip() == ip)
}

/// This computer's address on its main network: the one it would call out from. Nothing is sent.
pub fn main_address() -> Option<IpAddr> {
    let probe = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // TEST-NET-1: it only picks the route.
    probe.connect(("192.0.2.1", 9)).ok()?;
    Some(probe.local_addr().ok()?.ip()).filter(|ip| !ip.is_unspecified() && !ip.is_loopback())
}

/// What links for others start with.
pub fn links_start(checked: &Checked) -> Origin {
    let port = checked.settings.port;
    if let Some(public) = &checked.public {
        return public.clone();
    }
    let ip = if checked.listen.is_unspecified() {
        main_address().or_else(|| addresses().first().and_then(|a| a.ip.parse().ok()))
    } else {
        Some(checked.listen).filter(|ip| !ip.is_loopback())
    };
    ip.map_or_else(|| Origin::localhost(port), |ip| Origin::of_address(ip, port))
}

/// `link` as a QR code's rows, `1` a dark square; `None` when it is too long for one.
pub fn qr(link: &str) -> Option<Vec<String>> {
    let code = qrcode::QrCode::with_error_correction_level(link, qrcode::EcLevel::L).ok()?;
    let dark = |c: &qrcode::Color| if *c == qrcode::Color::Dark { '1' } else { '0' };
    Some(code.to_colors().chunks(code.width()).map(|row| row.iter().map(dark).collect()).collect())
}

/// This computer's name, without its domain.
pub fn computer() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is ours, one byte shorter for the call than it is, so it always ends in a zero.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len() - 1) } == 0;
    let end = buf.iter().position(|b| *b == 0).unwrap_or(0);
    let name = String::from_utf8_lossy(&buf[..end]);
    let short = crate::label::clean(name.split('.').next().unwrap_or_default());
    if ok && !short.is_empty() { short } else { "This computer".into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(listen: &str, allow: &str, url: &str) -> NetworkSettings {
        NetworkSettings { listen: listen.into(), port: 7433, allow: allow.into(), public_url: url.into() }
    }

    #[test]
    fn what_is_typed_is_kept_in_one_form() {
        let kept = check(&typed(" 0.0.0.0 ", "10.0.0.0/8 , 192.168.1.5", "https://Example.com/"), None).unwrap();
        assert_eq!(kept.settings, typed("0.0.0.0", "10.0.0.0/8, 192.168.1.5", "https://example.com"));
        assert_eq!(check(&kept.settings, None).unwrap(), kept, "kept settings read as themselves");
        for loopback in ["127.0.0.1", "127.0.0.9", "::1", "[::1]"] {
            assert_eq!(check(&typed(loopback, "", ""), None).unwrap().settings, defaults(), "{loopback}");
        }
        assert_eq!(check(&typed("100.64.0.7", "", ""), None).unwrap().settings.listen, "100.64.0.7", "down is fine");
        assert_eq!(check(&typed("[fd00::7]", "", ""), None).unwrap().settings.listen, "fd00::7");
    }

    #[test]
    fn every_wrong_field_is_named() {
        let wrong = NetworkSettings {
            listen: "my-server".into(),
            port: 0,
            allow: "10.0.0/8".into(),
            public_url: "https://example.com/app".into(),
        };
        let fields: Vec<_> = check(&wrong, None).unwrap_err().into_iter().map(|p| p.field).collect();
        assert_eq!(fields, [NetworkField::Listen, NetworkField::Port, NetworkField::Allow, NetworkField::PublicUrl]);
        assert_eq!(check(&typed("224.0.0.1", "", ""), None).unwrap_err()[0].field, NetworkField::Listen);
        assert_eq!(check(&defaults(), Some(9000)).unwrap_err()[0].field, NetworkField::Port, "--port wins");
        assert!(check(&defaults(), Some(crate::DEFAULT_PORT)).is_ok());
    }

    #[test]
    fn the_command_names_only_what_changes() {
        let now = defaults();
        assert_eq!(command(&now, &now), None);
        let then = typed("0.0.0.0", "10.0.0.0/8, 192.168.1.5", "https://example.com");
        assert_eq!(
            command(&now, &then).unwrap(),
            "aloft remote set --listen 0.0.0.0 --allow 10.0.0.0/8,192.168.1.5 --public-url https://example.com"
        );
        assert_eq!(command(&then, &now).unwrap(), "aloft remote set --listen 127.0.0.1 --allow any --public-url none");
    }

    #[test]
    fn links_start_with_what_others_can_reach() {
        let start = |listen, url| links_start(&check(&typed(listen, "", url), None).unwrap()).to_string();
        assert_eq!(start("127.0.0.1", ""), "http://localhost:7433");
        assert_eq!(start("192.168.1.20", ""), "http://192.168.1.20:7433");
        assert_eq!(start("fd00::7", ""), "http://[fd00::7]:7433");
        assert_eq!(start("0.0.0.0", "https://example.com"), "https://example.com");
        assert!(!start("0.0.0.0", "").contains("0.0.0.0"));
    }
}

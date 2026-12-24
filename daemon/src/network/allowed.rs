//! The callers let in, by address. Loopback always is: a proxy on this computer brings everybody's, and filters them
//! itself.

use std::net::{IpAddr, Ipv4Addr};

/// Addresses and ranges; none lets in anybody.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Allowed(Vec<Range>);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Range {
    ip: IpAddr,
    bits: u8,
}

/// An address as 128 bits from the top, so one mask serves both kinds.
fn top(ip: IpAddr) -> u128 {
    match ip {
        IpAddr::V4(ip) => u128::from(ip.to_bits()) << 96,
        IpAddr::V6(ip) => ip.to_bits(),
    }
}

fn width(ip: IpAddr) -> u8 {
    if ip.is_ipv4() { 32 } else { 128 }
}

fn mask(bits: u8) -> u128 {
    u128::MAX.checked_shl(128 - u32::from(bits)).unwrap_or(0)
}

impl Range {
    fn holds(&self, ip: IpAddr) -> bool {
        ip.is_ipv4() == self.ip.is_ipv4() && (top(ip) ^ top(self.ip)) & mask(self.bits) == 0
    }

    fn parse(text: &str) -> Option<Range> {
        let (ip, bits) = match text.split_once('/') {
            Some((ip, bits)) if !bits.is_empty() && bits.bytes().all(|b| b.is_ascii_digit()) => {
                (ip, Some(bits.parse::<u8>().ok()?))
            }
            Some(_) => return None,
            None => (text, None),
        };
        let ip: IpAddr = ip.parse().ok()?;
        let bits = bits.unwrap_or(width(ip));
        if bits > width(ip) {
            return None;
        }
        // An IPv4 address written as IPv6: callers are compared as IPv4.
        let (ip, bits) = match (ip.to_canonical(), bits.checked_sub(96)) {
            (v4 @ IpAddr::V4(_), Some(of_v4)) if ip.is_ipv6() => (v4, of_v4),
            _ => (ip, bits),
        };
        // The range's own first address, as it is shown again.
        let first = top(ip) & mask(bits);
        let ip = match ip {
            IpAddr::V4(_) => Ipv4Addr::from_bits((first >> 96) as u32).into(),
            IpAddr::V6(_) => std::net::Ipv6Addr::from_bits(first).into(),
        };
        Some(Range { ip, bits })
    }

    /// What was meant by `10.0.0/8`: the missing numbers are zeros.
    fn guess(text: &str) -> Option<Range> {
        let (ip, bits) = text.split_once('/')?;
        let dots = ip.matches('.').count();
        (dots < 3).then(|| Range::parse(&format!("{ip}{}/{bits}", ".0".repeat(3 - dots))))?
    }
}

impl std::fmt::Display for Range {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.ip)?;
        if self.bits == width(self.ip) { Ok(()) } else { write!(f, "/{}", self.bits) }
    }
}

impl Allowed {
    /// Comma separated, spaces ignored. `Err` says which part is wrong.
    pub fn parse(text: &str) -> Result<Allowed, String> {
        const MOST: usize = 100;
        let parts: Vec<&str> = text.split(',').map(str::trim).filter(|p| !p.is_empty()).collect();
        if parts.len() > MOST {
            return Err(format!("At most {MOST} addresses and ranges."));
        }
        let mut ranges: Vec<Range> = Vec::new();
        for part in parts {
            let Some(range) = Range::parse(part) else {
                let short: String = part.chars().take(60).collect();
                let meant = Range::guess(part).map(|r| format!(" Did you mean {r}?")).unwrap_or_default();
                return Err(format!("{short} is not an address or a range.{meant}"));
            };
            if !ranges.contains(&range) {
                ranges.push(range);
            }
        }
        Ok(Allowed(ranges))
    }

    pub fn holds(&self, peer: IpAddr) -> bool {
        let peer = peer.to_canonical();
        self.0.is_empty() || peer.is_loopback() || self.0.iter().any(|r| r.holds(peer))
    }
}

impl std::fmt::Display for Allowed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for (i, range) in self.0.iter().enumerate() {
            write!(f, "{}{range}", if i == 0 { "" } else { ", " })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn ranges_hold_their_addresses_and_loopback_always_passes() {
        let any = Allowed::parse(" , ").unwrap();
        assert!(any.holds(ip("203.0.113.9")) && any.to_string().is_empty());
        let some = Allowed::parse("10.1.2.3/8, 192.168.1.5, fd00::/8,10.0.0.0/8").unwrap();
        assert_eq!(some.to_string(), "10.0.0.0/8, 192.168.1.5, fd00::/8", "first addresses, each once");
        for inside in ["10.255.0.1", "::ffff:10.0.0.1", "192.168.1.5", "fd12::1", "127.0.0.1", "::1"] {
            assert!(some.holds(ip(inside)), "{inside}");
        }
        for outside in ["11.0.0.1", "192.168.1.6", "fe80::1", "a00::1", "203.0.113.9"] {
            assert!(!some.holds(ip(outside)), "{outside}");
        }
        let mapped = Allowed::parse("::ffff:10.1.2.3/104, ::ffff:192.168.1.5").unwrap();
        assert_eq!(mapped.to_string(), "10.0.0.0/8, 192.168.1.5", "IPv4 written as IPv6");
        assert!(Allowed::parse("0.0.0.0/0").unwrap().holds(ip("203.0.113.9")));
        assert!(!Allowed::parse("0.0.0.0/0").unwrap().holds(ip("2001:db8::1")), "every IPv4 is no IPv6");
    }

    #[test]
    fn a_wrong_part_is_named_with_what_was_meant() {
        assert_eq!(
            Allowed::parse("10.0.0/8").unwrap_err(),
            "10.0.0/8 is not an address or a range. Did you mean 10.0.0.0/8?"
        );
        for wrong in ["example.com", "10.0.0.0/33", "10.0.0.0/", "10.0.0.0/+8", "10.0.0.0/8/8", "10.0.0.0-10.0.0.9"] {
            assert_eq!(Allowed::parse(wrong).unwrap_err(), format!("{wrong} is not an address or a range."), "{wrong}");
        }
    }

    proptest::proptest! {
        /// A range holds exactly the addresses that share its first bits, checked bit by bit.
        #[test]
        fn a_range_is_its_first_bits(a: u32, b: u32, bits in 0u8..=32) {
            let range = Allowed::parse(&format!("{}/{bits}", Ipv4Addr::from_bits(a))).unwrap();
            let same = (0..u32::from(bits)).all(|i| (a >> (31 - i)) & 1 == (b >> (31 - i)) & 1);
            let peer = IpAddr::from(Ipv4Addr::from_bits(b));
            assert_eq!(range.holds(peer), same || peer.is_loopback());
        }
    }
}

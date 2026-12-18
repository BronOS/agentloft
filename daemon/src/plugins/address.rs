//! Which addresses `ctx.net.fetchPublic` may reach (ADR 0026): the public internet only, never this machine, the
//! person's network or a cloud's metadata service. An allow list, not a deny list: an address is public only when it is
//! global unicast and outside every special-purpose range, so a range nobody thought of fails closed. An IPv6 address
//! that carries an IPv4 one (mapped, compatible, NAT64, 6to4) is judged by that IPv4 address. Pure: no lookup here.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Whether `ip` is an address on the public internet.
pub fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => public_v6(v6),
    }
}

/// IPv4 outside the IANA special-purpose registry (RFC 6890 and its updates) and outside multicast and reserved space.
fn public_v4(ip: Ipv4Addr) -> bool {
    let a = u32::from(ip);
    let within = |net: u32, bits: u32| bits == 0 || a >> (32 - bits) == net >> (32 - bits);
    const NOT_PUBLIC: [(u32, u32); 16] = [
        (0x0000_0000, 8),  // 0.0.0.0/8, this network
        (0x0a00_0000, 8),  // 10.0.0.0/8, private
        (0x6440_0000, 10), // 100.64.0.0/10, carrier-grade NAT (a cloud's metadata service sits here too)
        (0x7f00_0000, 8),  // 127.0.0.0/8, loopback
        (0xa9fe_0000, 16), // 169.254.0.0/16, link-local and the usual metadata address
        (0xac10_0000, 12), // 172.16.0.0/12, private
        (0xc000_0000, 24), // 192.0.0.0/24, protocol assignments
        (0xc000_0200, 24), // 192.0.2.0/24, documentation
        (0xc058_6300, 24), // 192.88.99.0/24, 6to4 relays
        (0xc0a8_0000, 16), // 192.168.0.0/16, private
        (0xc612_0000, 15), // 198.18.0.0/15, benchmarking
        (0xc633_6400, 24), // 198.51.100.0/24, documentation
        (0xcb00_7100, 24), // 203.0.113.0/24, documentation
        (0xe000_0000, 4),  // 224.0.0.0/4, multicast
        (0xf000_0000, 4),  // 240.0.0.0/4, reserved
        (0xffff_ffff, 32), // the broadcast address
    ];
    !NOT_PUBLIC.iter().any(|&(net, bits)| within(net, bits))
}

/// IPv6: global unicast (2000::/3) outside its special ranges; any form that carries an IPv4 address is judged by it.
fn public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    let v4 = |hi: u16, lo: u16| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo));
    // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (the deprecated compatible form; :: and ::1 are not public either way).
    if s[..5].iter().all(|&g| g == 0) && (s[5] == 0xffff || s[5] == 0) {
        return public_v4(v4(s[6], s[7]));
    }
    // 64:ff9b::/96, the well-known NAT64 prefix: the IPv4 address in its last 32 bits decides.
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|&g| g == 0) {
        return public_v4(v4(s[6], s[7]));
    }
    // 64:ff9b:1::/48, local-use NAT64: whatever it reaches is someone's own network.
    if s[0] == 0x64 && s[1] == 0xff9b && s[2] == 1 {
        return false;
    }
    // 2002::/16, 6to4: the IPv4 address in bits 16 to 47 decides.
    if s[0] == 0x2002 {
        return public_v4(v4(s[1], s[2]));
    }
    if s[0] & 0xe000 != 0x2000 {
        return false; // outside 2000::/3: loopback, unspecified, unique local, link-local, site-local, multicast, ...
    }
    // 2001::/23, the IETF protocol block (Teredo, which hides an IPv4 address, among them), and 2001:db8::/32.
    !(s[0] == 0x2001 && (s[1] < 0x0200 || s[1] == 0x0db8))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every class the fence must refuse, and public neighbours that must pass (the cases of the person's earlier mail
    /// plugin, which had the same guard).
    #[test]
    fn address_classes() {
        let table: &[(&str, bool)] = &[
            ("127.0.0.1", false),
            ("127.255.0.9", false),
            ("10.1.2.3", false),
            ("10.0.0.1", false),
            ("172.16.0.1", false),
            ("172.31.255.255", false),
            ("192.168.1.10", false),
            ("169.254.169.254", false),
            ("100.64.0.1", false),
            ("100.100.100.200", false),
            ("100.127.255.254", false),
            ("0.0.0.0", false),
            ("0.1.2.3", false),
            ("224.0.0.1", false),
            ("239.255.255.250", false),
            ("255.255.255.255", false),
            ("240.0.0.1", false),
            ("192.0.0.8", false),
            ("192.0.2.1", false),
            ("192.88.99.1", false),
            ("198.18.0.1", false),
            ("198.19.255.255", false),
            ("198.51.100.7", false),
            ("203.0.113.9", false),
            ("172.32.0.1", true),
            ("172.15.255.255", true),
            ("100.128.0.1", true),
            ("100.63.255.255", true),
            ("198.20.0.1", true),
            ("93.184.216.34", true),
            ("8.8.8.8", true),
            ("1.1.1.1", true),
            ("::1", false),
            ("::", false),
            ("fe80::1", false),
            ("fd12:3456::1", false),
            ("fc00::1", false),
            ("fd00:ec2::254", false),
            ("ff02::1", false),
            ("fec0::1", false),
            ("100::1", false),
            ("2001:db8::1", false),
            ("2001:0:4136:e378:8000:63bf:3fff:fdd2", false),
            ("2001:10::1", false),
            ("::ffff:127.0.0.1", false),
            ("::ffff:7f00:1", false),
            ("::ffff:10.0.0.1", false),
            ("::ffff:169.254.169.254", false),
            ("::127.0.0.1", false),
            ("64:ff9b::a00:1", false),
            ("64:ff9b:1::1", false),
            ("2002:c0a8:0101::1", false),
            ("2002:7f00:1::1", false),
            ("::ffff:93.184.216.34", true),
            ("64:ff9b::5db8:d822", true),
            ("2002:5db8:d822::1", true),
            ("2606:4700:4700::1111", true),
            ("2a00:1450:4001:80b::200e", true),
            ("2001:4860:4860::8888", true),
        ];
        for (text, want) in table {
            let ip: IpAddr = text.parse().unwrap_or_else(|e| panic!("{text}: {e}"));
            assert_eq!(public(ip), *want, "{text}");
        }
    }
}

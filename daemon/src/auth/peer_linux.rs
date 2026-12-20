//! Linux: a process's terminal, session and parent from `/proc/<pid>/stat`. The parsing is compiled everywhere, so its
//! tests run on every system; reading the file is Linux's.

use super::peer::Proc;

/// The fields of a `/proc/<pid>/stat` line this needs. The command name (field 2) is in parentheses and may hold
/// spaces and parentheses, so the fields are counted from the last `)`. After it: state, ppid, pgrp, session,
/// tty_nr (`proc(5)`).
pub fn parse_stat(line: &str) -> Option<Proc> {
    let rest = &line[line.rfind(')')? + 1..];
    let mut fields = rest.split_ascii_whitespace();
    let _state = fields.next()?;
    let ppid: i32 = fields.next()?.parse().ok()?;
    let _pgrp = fields.next()?;
    let sid: i32 = fields.next()?.parse().ok()?;
    let tty_nr: i64 = fields.next()?.parse().ok()?;
    let ctty = (tty_nr != 0).then(|| tty_dev(tty_nr as u32));
    Some(Proc { ctty, sid, ppid })
}

/// The kernel's `tty_nr` (major in bits 8–15, minor in bits 0–7 and 20–31) as the `st_rdev` a `stat` of the device
/// gives (glibc's `makedev`).
pub fn tty_dev(tty_nr: u32) -> u64 {
    let major = u64::from((tty_nr >> 8) & 0xfff);
    let minor = u64::from((tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00));
    ((major & 0xffff_f000) << 32) | ((major & 0xfff) << 8) | ((minor & 0xffff_ff00) << 12) | (minor & 0xff)
}

#[cfg(target_os = "linux")]
pub fn read(pid: i32) -> Option<Proc> {
    parse_stat(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stat_line_gives_the_parent_session_and_terminal() {
        // /dev/pts/3 is major 136, minor 3: tty_nr 34819.
        let line = "4242 (sh) S 4200 4242 4200 34819 4242 4194560 100 0 0 0 0 0 0 0 20 0 1 0 1 1 1";
        let dev = tty_dev(34819);
        assert_eq!(parse_stat(line), Some(Proc { ctty: Some(dev), sid: 4200, ppid: 4200 }));
        assert_eq!(dev, (136 << 8) | 3, "glibc's makedev(136, 3)");
    }

    #[test]
    fn a_command_name_with_spaces_and_parentheses_is_skipped() {
        let line = "77 (a b) (c)) R 1 77 77 0 -1 0";
        assert_eq!(parse_stat(line), Some(Proc { ctty: None, sid: 77, ppid: 1 }));
    }

    #[test]
    fn a_large_minor_keeps_its_high_bits() {
        // /dev/pts/300: major 136, minor 300 (0x12c): the minor's high bits sit at 20–31 in tty_nr.
        let tty_nr = (136 << 8) | (0x2c) | (0x100 << 12);
        let dev = tty_dev(tty_nr);
        let (major, minor) = (136u64, 300u64);
        assert_eq!(dev, ((minor & 0xffff_ff00) << 12) | (major << 8) | (minor & 0xff));
    }

    #[test]
    fn a_cut_line_is_nothing() {
        assert_eq!(parse_stat("12 (x) S 1"), None);
        assert_eq!(parse_stat("no parenthesis"), None);
    }
}

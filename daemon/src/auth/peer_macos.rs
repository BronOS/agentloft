//! macOS: a process's terminal and parent from `proc_pidinfo(PROC_PIDTBSDINFO)`, its session from `getsid`.

use super::peer::Proc;

/// `e_tdev` when a process has no controlling terminal.
const NO_DEVICE: u32 = u32::MAX;

pub fn read(pid: i32) -> Option<Proc> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: the buffer is a zeroed proc_bsdinfo of the size passed; the call writes at most that many bytes and
    // returns how many it wrote.
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) };
    if wrote != size {
        return None;
    }
    // SAFETY: the call filled the whole struct (checked above), and every bit pattern is valid for its fields.
    let info = unsafe { info.assume_init() };
    // SAFETY: getsid has no preconditions; -1 means the process is gone.
    let sid = unsafe { libc::getsid(pid) };
    if sid < 0 {
        return None;
    }
    let ctty = (info.e_tdev != NO_DEVICE).then_some(u64::from(info.e_tdev));
    Some(Proc { ctty, sid, ppid: info.pbi_ppid as i32 })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// This test's own process: its parent is the one the system names, its session is `getsid(0)`'s.
    #[test]
    fn this_process_reads_as_itself() {
        let me = read(std::process::id() as i32).expect("this process");
        // SAFETY: no preconditions.
        let (ppid, sid) = unsafe { (libc::getppid(), libc::getsid(0)) };
        assert_eq!((me.ppid, me.sid), (ppid, sid));
    }

    #[test]
    fn a_process_that_is_gone_is_nothing() {
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id() as i32;
        child.wait().unwrap();
        assert_eq!(read(pid), None);
    }
}

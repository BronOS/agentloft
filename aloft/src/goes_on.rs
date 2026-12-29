//! The caller's own command, with what a plugin gave for it (ADR 0075): what was typed after `--` runs as a child of `aloft`, in
//! the same folder, environment, terminal session and sandbox, with the plugin's values in the variables the caller named.
//!
//! What it prints goes through a [`Hider`]: the texts the plugin named are replaced wherever they come up as they are. That
//! keeps a secret out of a log or a chat by accident; a command that wants to show it can (in base64, a letter at a time).

use std::io::Write;
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::time::Duration;

use agentloft_protocol::CommandGoesOn;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::signal::unix::{SignalKind, signal};

/// How long what the command left behind may keep its output open after it ended.
const LEFT_BEHIND: Duration = Duration::from_secs(1);

/// Replaces texts in a stream, also one that comes in pieces.
pub struct Hider {
    /// Longest first: of two that begin alike the longer one is hidden whole.
    texts: Vec<Vec<u8>>,
    with: Vec<u8>,
    /// The end of what came, while it may still become one of the texts.
    held: Vec<u8>,
}

impl Hider {
    pub fn new(texts: &[String], with: &str) -> Hider {
        let mut texts: Vec<Vec<u8>> = texts.iter().filter(|t| !t.is_empty()).map(|t| t.as_bytes().to_vec()).collect();
        texts.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        texts.dedup();
        Hider { texts, with: with.as_bytes().to_vec(), held: Vec::new() }
    }

    /// What can be printed now that `more` came.
    pub fn push(&mut self, more: &[u8]) -> Vec<u8> {
        self.held.extend_from_slice(more);
        self.pass(false)
    }

    /// The rest: nothing more comes.
    pub fn end(&mut self) -> Vec<u8> {
        self.pass(true)
    }

    fn pass(&mut self, last: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.held.len());
        let mut at = 0;
        while at < self.held.len() {
            let rest = &self.held[at..];
            let may_become = |t: &&Vec<u8>| t.starts_with(rest) && t.len() > rest.len();
            if !last && self.texts.iter().any(|t| may_become(&t)) {
                break;
            }
            match self.texts.iter().find(|t| rest.starts_with(t)) {
                Some(t) => {
                    out.extend_from_slice(&self.with);
                    at += t.len();
                }
                None => {
                    out.push(rest[0]);
                    at += 1;
                }
            }
        }
        self.held.drain(..at);
        out
    }
}

/// Reads what there is, or `None` at the end; an ended stream never answers again.
async fn some(from: &mut Option<impl AsyncRead + Unpin>, buf: &mut [u8]) -> Option<usize> {
    let Some(open) = from else { return std::future::pending().await };
    match open.read(buf).await {
        Ok(n) if n > 0 => Some(n),
        _ => {
            *from = None;
            None
        }
    }
}

/// Runs `own` (program first) and answers its exit code; 127 when there is no such program, 126 when it cannot be started, as a
/// shell says it. A signal that ended it is 128 and its number.
pub async fn run(
    own: &[String],
    on: &CommandGoesOn,
    name: &str,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<i32, String> {
    let (program, args) = own.split_first().ok_or("no command to run")?;
    // Ctrl+C reaches the command from the terminal itself, and `aloft` waits for what it does about it. What ends `aloft` alone
    // is handed on, so that no command stays behind with a secret.
    let on_signal = |kind| signal(kind).map_err(|e| format!("listening for signals: {e}"));
    let (mut term, mut hup, mut int) =
        (on_signal(SignalKind::terminate())?, on_signal(SignalKind::hangup())?, on_signal(SignalKind::interrupt())?);
    let started = tokio::process::Command::new(program)
        .args(args)
        .envs(&on.env)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match started {
        Ok(child) => child,
        Err(e) => {
            let _ = writeln!(err, "aloft {name}: {program}: {e}");
            return Ok(if e.kind() == std::io::ErrorKind::NotFound { 127 } else { 126 });
        }
    };
    let with = format!("[hidden by {name}]");
    let (mut hide_out, mut hide_err) = (Hider::new(&on.hide, &with), Hider::new(&on.hide, &with));
    let (mut stdout, mut stderr) = (child.stdout.take(), child.stderr.take());
    let (mut a, mut b) = (vec![0; 16 * 1024], vec![0; 16 * 1024]);
    let mut ended = None;
    let mut until = tokio::time::Instant::now();
    while ended.is_none() || stdout.is_some() || stderr.is_some() {
        let pass = |code: libc::c_int, child: &tokio::process::Child| {
            if let Some(pid) = child.id().and_then(|p| i32::try_from(p).ok()) {
                // SAFETY: the child was not waited for yet, so the number is still its own.
                unsafe { libc::kill(pid, code) };
            }
        };
        tokio::select! {
            n = some(&mut stdout, &mut a) => if let Some(n) = n {
                // Nobody reads it any more (`| head`): the command hears that as it would without `aloft`.
                if out.write_all(&hide_out.push(&a[..n])).and_then(|()| out.flush()).is_err() {
                    stdout = None;
                }
            },
            n = some(&mut stderr, &mut b) => if let Some(n) = n {
                if err.write_all(&hide_err.push(&b[..n])).and_then(|()| err.flush()).is_err() {
                    stderr = None;
                }
            },
            status = child.wait(), if ended.is_none() => {
                let status = status.map_err(|e| format!("waiting for {program}: {e}"))?;
                ended = Some(status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)));
                until = tokio::time::Instant::now() + LEFT_BEHIND;
            }
            () = tokio::time::sleep_until(until), if ended.is_some() => break,
            _ = term.recv(), if ended.is_none() => pass(libc::SIGTERM, &child),
            _ = hup.recv(), if ended.is_none() => pass(libc::SIGHUP, &child),
            _ = int.recv() => {}
        }
    }
    let _ = out.write_all(&hide_out.end()).and_then(|()| out.flush());
    let _ = err.write_all(&hide_err.end()).and_then(|()| err.flush());
    Ok(ended.unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hidden(texts: &[&str], said: &str, piece: usize) -> String {
        let mut h = Hider::new(&texts.iter().map(|t| t.to_string()).collect::<Vec<_>>(), "[x]");
        let mut out: Vec<u8> = said.as_bytes().chunks(piece).flat_map(|c| h.push(c)).collect();
        out.extend(h.end());
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn a_text_is_hidden_however_it_comes_in_pieces() {
        for piece in 1..20 {
            assert_eq!(
                hidden(&["secret"], "a secret, secsecret and secre", piece),
                "a [x], sec[x] and secre",
                "{piece}"
            );
            // The longer of two that begin alike, and one that is part of another.
            assert_eq!(
                hidden(&["ab", "abcd", "bc"], "abcd abc ab abx bcd", piece),
                "[x] [x]c [x] [x]x [x]d",
                "{piece}"
            );
            assert_eq!(hidden(&["one\ntwo"], "one\ntwo\none\n", piece), "[x]\none\n", "{piece}");
            assert_eq!(hidden(&["", "é"], "né日", piece), "n[x]日", "{piece}");
            assert_eq!(hidden(&[], "as it is", piece), "as it is");
        }
    }

    #[test]
    fn what_cannot_become_one_is_printed_at_once() {
        let mut h = Hider::new(&["secret".into()], "[x]");
        assert_eq!(h.push(b"Password: "), b"Password: ");
        assert_eq!(h.push(b"se"), b"");
        assert_eq!(h.push(b"e"), b"see");
    }

    async fn ran(own: &[&str], env: &[(&str, &str)], hide: &[&str]) -> (i32, String, String) {
        let own: Vec<String> = own.iter().map(|w| w.to_string()).collect();
        let on = CommandGoesOn {
            env: env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            hide: hide.iter().map(|h| h.to_string()).collect(),
        };
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = run(&own, &on, "vault", &mut out, &mut err).await.unwrap();
        (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
    }

    #[tokio::test]
    async fn the_command_has_the_values_and_its_own_end() {
        let said = ran(&["sh", "-c", "printf %s $T; echo $T >&2; exit 7"], &[("T", "made-up")], &["made-up"]).await;
        assert_eq!(said, (7, "[hidden by vault]".into(), "[hidden by vault]\n".into()));
        assert_eq!(ran(&["sh", "-c", "kill -9 $$"], &[], &[]).await.0, 137);
        assert_eq!(ran(&["/nonexistent-made-up"], &[("T", "made-up")], &[]).await.0, 127);
        assert_eq!(ran(&["/tmp"], &[], &[]).await.0, 126);
    }

    /// A reader that has gone away ends the command, as in a shell.
    #[tokio::test]
    async fn nobody_reads_it_any_more() {
        struct Gone;
        impl Write for Gone {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let own = ["sh", "-c", "while echo x; do :; done"].map(str::to_string);
        let (on, mut gone, mut err) = (CommandGoesOn::default(), Gone, Vec::new());
        let ran = run(&own, &on, "vault", &mut gone, &mut err);
        assert_ne!(tokio::time::timeout(Duration::from_secs(10), ran).await.expect("it ended").unwrap(), 0);
    }

    /// Much on both sides at once, and something left behind that keeps the output open.
    #[tokio::test]
    async fn it_neither_blocks_nor_waits_for_what_stays() {
        let much = "i=0; while [ $i -lt 3000 ]; do echo 0123456789012345678901234567890123456789; \
                    echo 0123456789012345678901234567890123456789 >&2; i=$((i+1)); done; sleep 20 & exit 0";
        let begun = std::time::Instant::now();
        let (code, out, err) = ran(&["sh", "-c", much], &[], &["made-up"]).await;
        assert_eq!((code, out.len(), err.len()), (0, 123_000, 123_000));
        assert!(begun.elapsed() < Duration::from_secs(10));
    }
}

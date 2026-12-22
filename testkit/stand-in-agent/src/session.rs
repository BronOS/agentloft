//! A session: its id, the turns so far, and where they are kept. Claude's and the direct persona's go in
//! `<state>/<id>/session.json`; Codex's as Codex keeps them, `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`,
//! found again by id, never by today's date.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::args::Persona;
use crate::hooks::codex_home;

#[derive(Debug, Clone)]
pub struct Session {
    pub id: String,
    pub turns: u32,
    pub texts: Vec<String>,
    /// Where the turns are kept; `None` without `--state` (and not Codex).
    store: Option<Store>,
}

#[derive(Debug, Clone)]
enum Store {
    Json(PathBuf),
    Rollout(PathBuf),
}

/// A random version 4 UUID, from the system's random source.
pub fn uuid() -> String {
    let mut b = [0u8; 16];
    File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).expect("/dev/urandom");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// The id shape core accepts (design §1); the stand-in refuses any other, so a wrong id fails here as well.
pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 128
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

impl Session {
    /// A new session. `Err`: the id is taken (Claude refuses a `--session-id` already in use) or bad.
    pub fn new(persona: Persona, state: Option<&Path>, id: Option<String>) -> Result<Session, String> {
        let id = id.unwrap_or_else(uuid);
        if !valid_id(&id) {
            return Err(format!("Error: invalid session id {id:?}"));
        }
        let store = match persona {
            Persona::Codex => {
                let (y, mo, d, h, mi, s) = utc_now();
                let dir = codex_home()?
                    .join("sessions")
                    .join(format!("{y:04}"))
                    .join(format!("{mo:02}"))
                    .join(format!("{d:02}"));
                fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
                let file = dir.join(format!("rollout-{y:04}-{mo:02}-{d:02}T{h:02}-{mi:02}-{s:02}-{id}.jsonl"));
                let line = json!({"type": "session_meta", "payload": {"id": id}});
                fs::write(&file, format!("{line}\n")).map_err(|e| format!("{}: {e}", file.display()))?;
                Some(Store::Rollout(file))
            }
            _ => match state {
                Some(st) => {
                    let file = st.join(&id).join("session.json");
                    if file.exists() {
                        return Err(format!("Error: Session ID {id} is already in use."));
                    }
                    Some(Store::Json(file))
                }
                None => None,
            },
        };
        let s = Session { id, turns: 0, texts: Vec::new(), store };
        s.save()?;
        Ok(s)
    }

    /// The session `id` from before. `Err` with the CLI's words when it is not there.
    pub fn resume(persona: Persona, state: Option<&Path>, id: &str) -> Result<Session, String> {
        let gone = || match persona {
            Persona::Codex => format!("Error: No saved session found with ID {id}."),
            _ => format!("No conversation found with session ID: {id}"),
        };
        if !valid_id(id) {
            return Err(gone());
        }
        match persona {
            Persona::Codex => {
                let root = codex_home()?.join("sessions");
                let file = find_rollout(&root, id, 0).ok_or_else(gone)?;
                let text = fs::read_to_string(&file).map_err(|e| e.to_string())?;
                let mut texts = Vec::new();
                for line in text.lines() {
                    let v: Value = serde_json::from_str(line).map_err(|e| format!("{}: {e}", file.display()))?;
                    if v["type"] == "turn" {
                        texts.push(v["payload"]["text"].as_str().unwrap_or_default().to_string());
                    }
                }
                Ok(Session { id: id.into(), turns: texts.len() as u32, texts, store: Some(Store::Rollout(file)) })
            }
            _ => {
                let st = state.ok_or_else(gone)?;
                let file = st.join(id).join("session.json");
                let text = fs::read_to_string(&file).map_err(|_| gone())?;
                let v: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display()))?;
                let texts: Vec<String> = serde_json::from_value(v["texts"].clone()).unwrap_or_default();
                Ok(Session { id: id.into(), turns: texts.len() as u32, texts, store: Some(Store::Json(file)) })
            }
        }
    }

    pub fn add_turn(&mut self, text: &str) -> Result<(), String> {
        self.turns += 1;
        self.texts.push(text.to_string());
        match &self.store {
            Some(Store::Rollout(file)) => {
                let line = json!({"type": "turn", "payload": {"text": text}});
                let mut f = OpenOptions::new().append(true).open(file).map_err(|e| e.to_string())?;
                writeln!(f, "{line}").map_err(|e| e.to_string())
            }
            _ => self.save(),
        }
    }

    fn save(&self) -> Result<(), String> {
        if let Some(Store::Json(file)) = &self.store {
            fs::create_dir_all(file.parent().expect("a folder")).map_err(|e| e.to_string())?;
            let v = json!({"id": self.id, "turns": self.turns, "texts": self.texts});
            fs::write(file, v.to_string()).map_err(|e| format!("{}: {e}", file.display()))?;
        }
        Ok(())
    }
}

fn find_rollout(dir: &Path, id: &str, depth: u32) -> Option<PathBuf> {
    if depth > 4 {
        return None;
    }
    let suffix = format!("-{id}.jsonl");
    for e in fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        let ft = e.file_type().ok()?;
        if ft.is_dir() {
            if let Some(found) = find_rollout(&p, id, depth + 1) {
                return Some(found);
            }
        } else if ft.is_file() && p.file_name().is_some_and(|n| n.to_string_lossy().ends_with(&suffix)) {
            return Some(p);
        }
    }
    None
}

/// Now in UTC: year, month, day, hour, minute, second.
fn utc_now() -> (i64, u32, u32, u32, u32, u32) {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d, (rem / 3600) as u32, (rem % 3600 / 60) as u32, (rem % 60) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        let u = uuid();
        assert!(valid_id(&u), "{u}");
        assert_eq!(u.len(), 36);
        assert!(!valid_id("-x"));
        assert!(!valid_id("a/b"));
        assert!(!valid_id(""));
    }

    #[test]
    fn the_date_is_sane() {
        let (y, m, d, ..) = utc_now();
        assert!(y >= 2024 && (1..=12).contains(&m) && (1..=31).contains(&d));
    }
}

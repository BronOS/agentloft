//! A file a plugin keeps itself, open in a pane (ADR 0070). Its content comes from the plugin's backend and goes back to it,
//! and is never on the disk, in a log or in the store. What a pane keeps is its address in place of a path; nothing that goes
//! by a path finds a file there ([`super::allowed`] is never asked).

use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::{
    CallFrom, CallPayload, ErrorCode, FileId, FileReadOnly, FileSaved, FileText, FromPrincipal, OWN_FILE_PART, OwnFile,
    OwnFilePart, PLUGIN_FILE, PluginId, ProjectId, WireError, is_invisible,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use super::save::{Refused, as_it_was};
use super::text::Scan;
use crate::plugins::fence::Refusal;
use crate::plugins::services::key_in;
use crate::state::State;
use crate::transfers::write::{read_only, refused};

/// The largest file a plugin may have opened.
pub const OWN_MAX: u32 = 16 << 20;
/// How long a backend has for one answer.
const ANSWER: Duration = Duration::from_secs(8);
/// The most characters of a name, and of where it is.
const NAME_MAX: usize = 200;

/// Which plugin has a file, and its key there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Own {
    pub plugin: PluginId,
    pub key: String,
}

/// Whether a plugin may call a file so.
pub fn is_key(key: &str) -> bool {
    (1..=100).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

impl Own {
    /// What a pane's path says; `None`: it is a path.
    pub fn of(path: &str) -> Option<Own> {
        let mut parts = path.strip_prefix(PLUGIN_FILE)?.split('/');
        let (plugin, key) = (parts.next()?, parts.next()?);
        is_key(key).then(|| Own { plugin: PluginId(plugin.to_string()), key: key.to_string() })
    }

    /// Without a name: what a click opens it by.
    pub fn address(&self) -> String {
        format!("{PLUGIN_FILE}{}/{}", self.plugin.0, self.key)
    }

    /// The address a pane keeps, by which a window says what is open.
    pub fn path(&self, is: &OwnFile) -> String {
        let within = is.within.as_deref().map(said).filter(|w| !w.is_empty());
        let name = Some(said(&is.name)).filter(|n| !n.is_empty()).unwrap_or_else(|| "File".into());
        [Some(self.address()), within, Some(name)].into_iter().flatten().collect::<Vec<_>>().join("/")
    }
}

/// Words of a plugin's as one part of an address.
fn said(words: &str) -> String {
    let safe = |c: char| match c {
        '/' => '\u{2215}',
        c if c.is_control() || is_invisible(c) => '_',
        c => c,
    };
    words.trim().chars().take(NAME_MAX).map(safe).collect()
}

/// What is read of one.
pub struct Read {
    pub is: OwnFile,
    pub bytes: Vec<u8>,
    pub text: Option<FileText>,
}

impl Read {
    /// Why the person cannot edit it.
    pub fn read_only(&self) -> Option<FileReadOnly> {
        match &self.text {
            None => Some(FileReadOnly::NotText),
            Some(t) if !t.utf8 => Some(FileReadOnly::NotUtf8),
            Some(_) if self.is.size > OWN_FILE_PART => Some(FileReadOnly::TooBig),
            Some(_) if !self.is.write => Some(FileReadOnly::NoWrite),
            Some(_) => None,
        }
    }
}

fn failed(why: &str) -> WireError {
    WireError::new(ErrorCode::Failed, why)
}

fn too_big() -> WireError {
    WireError::new(ErrorCode::Refused, "this file is kept by a plugin, and is saved up to 512 KB").because("tooLong")
}

/// A backend's refusal, by its reason alone: its words may say what is in the file.
fn told(e: WireError) -> WireError {
    match e.reason.as_deref() {
        Some("stale") => refused(Refused::Changed),
        Some("notFound") => failed("the plugin does not have this file any more").because(Refusal::NotFound.reason()),
        Some("tooBig") => too_big(),
        Some("noSpace") => refused(Refused::NoSpace),
        _ => WireError::new(e.code, "the plugin that keeps this file did not answer for it"),
    }
}

/// Tells the windows that `own` has other content now, in every project its backend serves (`project`: in that one alone).
/// `saved`: by this pane's save, of this number.
pub fn tell(s: &State, own: &Own, project: Option<&ProjectId>, saved: Option<(FileId, u32)>) {
    for file in s.file_panes.every_file() {
        if project.is_none_or(|p| *p == file.project) && Own::of(&file.path).as_ref() == Some(own) {
            let save = saved.filter(|(id, _)| *id == file.id).map(|(_, save)| save);
            s.transfers.watching.says(&file, save);
        }
    }
}

/// Asks the backend, for the person.
async fn ask<R: serde::de::DeserializeOwned>(
    s: &State,
    project: &ProjectId,
    own: &Own,
    what: CallPayload,
) -> Result<R, WireError> {
    let off = || failed("the plugin that keeps this file is off here");
    let record = s.plugins.registry.record(&own.plugin).filter(|r| r.on.contains(project)).ok_or_else(off)?;
    let from = CallFrom {
        principal: FromPrincipal::Owner,
        client: None,
        project: Some(project.clone()),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    };
    let answer = s.plugins.hosts.call(key_in(&record, project), what, Some(from), Instant::now() + ANSWER).await;
    serde_json::from_value(answer.map_err(told)?)
        .map_err(|_| failed("the plugin that keeps this file gave no good answer"))
}

pub async fn stat(s: &State, project: &ProjectId, own: &Own) -> Result<OwnFile, WireError> {
    let is: OwnFile = ask(s, project, own, CallPayload::OwnFileStat { key: own.key.clone() }).await?;
    if is.size > OWN_MAX {
        let e = failed(&format!("a file of a plugin's opens up to {} MB", OWN_MAX >> 20));
        return Err(e.because(Refusal::TooBig.reason()));
    }
    Ok(is)
}

async fn bytes_of(s: &State, project: &ProjectId, own: &Own, is: &OwnFile, most: u32) -> Result<Vec<u8>, WireError> {
    let end = is.size.min(most);
    let mut bytes = Vec::with_capacity(end as usize);
    while (bytes.len() as u32) < end {
        let at = bytes.len() as u32;
        let length = (end - at).min(OWN_FILE_PART);
        let what = CallPayload::OwnFileRead { key: own.key.clone(), revision: is.revision.clone(), at, length };
        let part: OwnFilePart = ask(s, project, own, what).await?;
        let part = STANDARD.decode(part.bytes).ok().filter(|p| p.len() as u32 == length);
        bytes.extend(part.ok_or_else(|| failed("the plugin that keeps this file gave another part of it"))?);
    }
    Ok(bytes)
}

/// The whole file at one revision.
pub async fn read(s: &State, project: &ProjectId, own: &Own) -> Result<Read, WireError> {
    let is = stat(s, project, own).await?;
    let bytes = bytes_of(s, project, own, &is, OWN_MAX).await?;
    let mut scan = Scan::new();
    scan.feed(&bytes);
    let text = scan.end(false).0;
    Ok(Read { is, bytes, text })
}

/// Whether it looks like text, from its start; one that cannot be read is not.
pub async fn is_text(s: &State, project: &ProjectId, own: &Own, is: &OwnFile) -> bool {
    let start = bytes_of(s, project, own, is, super::text::SNIFFED as u32).await;
    start.is_ok_and(|start| {
        let mut scan = Scan::new();
        scan.feed(&start);
        !scan.is_binary()
    })
}

/// Has the backend keep `text` over the version it is based on, with the line ends and the mark that one has.
pub async fn write(
    s: &Arc<State>,
    project: &ProjectId,
    own: &Own,
    base: Option<&str>,
    text: &str,
) -> Result<FileSaved, WireError> {
    let was = read(s, project, own).await?;
    // Only the plugin makes a file: there is none to put back.
    if base != Some(was.is.revision.as_str()) {
        return Err(refused(Refused::Changed));
    }
    if let Some(why) = was.read_only() {
        return Err(read_only(why));
    }
    let text = as_it_was(was.text.as_ref().expect("read_only has seen it"), text);
    if text.len() > OWN_FILE_PART as usize {
        return Err(too_big());
    }
    let what =
        CallPayload::OwnFileWrite { key: own.key.clone(), revision: was.is.revision, bytes: STANDARD.encode(text) };
    let is: OwnFile = ask(s, project, own, what).await?;
    Ok(FileSaved { revision: is.revision, size: is.size })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn own() -> Own {
        Own { plugin: PluginId("dev.keeps".into()), key: "k-1".into() }
    }

    fn is(name: &str, within: Option<&str>) -> OwnFile {
        OwnFile { name: name.into(), within: within.map(Into::into), size: 1, revision: "r".into(), write: true }
    }

    #[test]
    fn an_address_says_whose_a_file_is_whatever_its_name() {
        for (name, within) in
            [("a.pem", Some("Staging")), ("../../etc/passwd", Some("../..")), ("", None), ("a\nb", Some(" "))]
        {
            let path = own().path(&is(name, within));
            assert_eq!(Own::of(&path), Some(own()), "{path}");
            assert_eq!(path.matches('/').count(), if within.is_some_and(|w| !w.trim().is_empty()) { 5 } else { 4 });
            assert!(!path.contains('\n'));
        }
        assert_eq!(own().path(&is("a.pem", Some("Staging"))), "plugin://dev.keeps/k-1/Staging/a.pem");
        assert_eq!(Own::of(&own().address()), Some(own()));
    }

    #[test]
    fn a_path_is_no_address() {
        for path in ["a.pem", "plugin:/x/k/a", "docs/plugin://x/k/a", "/plugin://x/k", "plugin://x", "plugin://x/a b/c"]
        {
            assert_eq!(Own::of(path), None, "{path}");
        }
    }
}

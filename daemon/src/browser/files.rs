//! The Browser's file server (ADR 0043): one loopback listener per root (a project's folder, or a folder the person
//! allowed), so two roots never share an origin. A page opened in a hidden folder gets a listener of its own too: only
//! there is that folder served, so no other page of the root can read it, not even by its key. An address is `http://localhost:<port>/<key>/<path>`; the key is one
//! device's for one root, never logged.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::served::{self, NotServed};
use crate::access::Identity;
use crate::auth::front_door::bind_loopback;
use crate::plugins::fence::RelPath;
use crate::plugins::ports::{Fence, Granted};

/// Why a file cannot be shown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoFile {
    Rule(NotServed),
    /// Not there, not a file, or outside the root.
    Missing,
    /// Its folder could not be served, in the system's words.
    Server(String),
}

/// Whether a key's holder may still see files: asked at every request, so an ended sign-in ends its keys at once.
pub type Alive = Arc<dyn Fn(&Identity) -> bool + Send + Sync>;

/// The roots being served.
pub struct Files {
    fence: Arc<dyn Fence>,
    alive: Alive,
    /// The daemon's own origin, the only page that may frame these: set once it listens, and again when its port changes.
    client: Arc<RwLock<Option<String>>>,
    data: OnceLock<PathBuf>,
    roots: Mutex<HashMap<Area, Arc<Served>>>,
}

/// What one listener serves: a root, and the one hidden folder in it that is open there, if any.
type Area = (PathBuf, Option<Vec<OsString>>);

struct Served {
    folder: PathBuf,
    /// The hidden folder its pages are in, as [`served::may_serve`] takes it: one or none.
    opened: Vec<Vec<OsString>>,
    port: u16,
    keys: Mutex<HashMap<String, Identity>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl Drop for Files {
    fn drop(&mut self) {
        for served in self.roots.lock().expect("roots lock").values() {
            served.stop();
        }
    }
}

impl Served {
    fn stop(&self) {
        for task in self.tasks.lock().expect("task lock").drain(..) {
            task.abort();
        }
    }
}

fn origin_of(client: &RwLock<Option<String>>) -> String {
    client.read().expect("client lock").clone().unwrap_or_else(|| "'none'".into())
}

impl Files {
    pub fn new(fence: Arc<dyn Fence>, alive: Alive) -> Files {
        Files { fence, alive, client: Arc::default(), data: OnceLock::new(), roots: Default::default() }
    }

    /// The daemon's data folder.
    pub fn at(&self, data: PathBuf) {
        let _ = self.data.set(data);
    }

    /// The daemon's data folder; none before [`Files::at`].
    pub fn data(&self) -> Option<&Path> {
        self.data.get().map(PathBuf::as_path)
    }

    /// The client's origin on this computer, now.
    pub fn client_at(&self, origin: String) {
        *self.client.write().expect("client lock") = Some(origin);
    }

    pub fn client(&self) -> String {
        origin_of(&self.client)
    }

    /// Serves `folder` (canonical) with `hidden`, a hidden folder in it, open; on `port` when it is free, else on one
    /// the system picks. The same one while it is served. In the async runtime.
    fn serve(&self, folder: &Path, hidden: Option<&[OsString]>, port: Option<u16>) -> Result<Arc<Served>, String> {
        let mut roots = self.roots.lock().expect("roots lock");
        let area = (folder.to_path_buf(), hidden.map(<[OsString]>::to_vec));
        if let Some(served) = roots.get(&area) {
            return Ok(served.clone());
        }
        // Both loopbacks, as the front door: `localhost` is both, and nobody else may hold the other one.
        let bound = port.and_then(|p| bind_loopback(p).ok()).map_or_else(|| bind_loopback(0), Ok)?;
        let served = Arc::new(Served {
            folder: folder.to_path_buf(),
            opened: area.1.iter().cloned().collect(),
            port: bound.port,
            keys: Default::default(),
            tasks: Default::default(),
        });
        let client = self.client.clone();
        let (fence, alive, root) = (self.fence.clone(), self.alive.clone(), served.clone());
        let app = axum::Router::new().fallback(move |req: Request| {
            let (fence, alive, client, root) = (fence.clone(), alive.clone(), client.clone(), root.clone());
            async move { with_headers(answer(fence, alive, root, req).await, &origin_of(&client)) }
        });
        for listener in [Some(bound.v4), bound.v6].into_iter().flatten() {
            listener.set_nonblocking(true).map_err(|e| e.to_string())?;
            let listener = tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())?;
            let app = app.clone();
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            served.tasks.lock().expect("task lock").push(task);
        }
        roots.insert(area, served.clone());
        Ok(served)
    }

    /// The ports it serves on.
    pub fn ports(&self) -> Vec<u16> {
        self.roots.lock().expect("roots lock").values().map(|s| s.port).collect()
    }

    /// The file a page's own address names, with its root, when it is one of these: `Some(None)` for an address of
    /// a served port that names no file.
    pub fn file_at(&self, url: &str) -> Option<Option<PathBuf>> {
        let rest = url.strip_prefix("http://localhost:")?;
        let (port, path) = rest.split_once('/').unwrap_or((rest, ""));
        let port: u16 = port.parse().ok()?;
        let served = self.roots.lock().expect("roots lock").values().find(|s| s.port == port).cloned()?;
        let path = path.split(['?', '#']).next().unwrap_or_default();
        let Some((key, file)) = path.split_once('/') else { return Some(None) };
        let known = served.keys.lock().expect("key lock").contains_key(key);
        Some(decode(file).filter(|_| known).map(|file| served.folder.join(file)))
    }

    /// Whether `text` (an address or a title a page chose) holds one of the keys: such a text is never kept.
    pub fn holds_a_key(&self, text: &str) -> bool {
        let roots = self.roots.lock().expect("roots lock");
        roots.values().any(|s| s.keys.lock().expect("key lock").keys().any(|key| text.contains(key.as_str())))
    }

    /// Opens `file` beneath `folder` (canonical) for `who`, serving the folder if it is not yet: `port` says which port
    /// an area had, `keep` hears of a new one. An area is the root, or the hidden folder in it the file is in. Answers
    /// the page's address. Blocks on the disk; in the async runtime.
    pub fn open(
        &self,
        folder: &Path,
        file: &str,
        who: &Identity,
        port: impl Fn(&Path) -> Option<u16>,
        keep: impl Fn(&Path, u16),
    ) -> Result<String, NoFile> {
        let rel = RelPath::parse(file).map_err(|_| NoFile::Missing)?;
        let real = look(&*self.fence, folder, &rel).map_err(|_| NoFile::Missing)?.1;
        // The path as asked for alone: a link that leads into another hidden folder opens nothing.
        let hidden = served::opens(rel.names());
        let opened: Vec<_> = hidden.iter().map(|h| h.to_vec()).collect();
        for names in [rel.names(), real.names()] {
            served::may_serve(names, &opened).map_err(NoFile::Rule)?;
        }
        let area = hidden.map_or_else(|| folder.to_path_buf(), |h| folder.join(h.iter().collect::<PathBuf>()));
        let had = port(&area);
        let served = self.serve(folder, hidden, had).map_err(NoFile::Server)?;
        if had != Some(served.port) {
            keep(&area, served.port);
        }
        let mut keys = served.keys.lock().expect("key lock");
        let key = match keys.iter().find(|(_, holder)| *holder == who) {
            Some((key, _)) => key.clone(),
            None => {
                let key = format!("{:032x}", rand::random::<u128>());
                keys.insert(key.clone(), who.clone());
                key
            }
        };
        let path: Vec<String> = rel.names().iter().map(|n| encode(&n.to_string_lossy())).collect();
        Ok(format!("http://localhost:{}/{key}/{}", served.port, path.join("/")))
    }

    /// Stops serving a folder, its hidden folders too: their keys die and their ports close.
    pub fn forget_folder(&self, folder: &Path) {
        self.roots.lock().expect("roots lock").retain(|(root, _), served| {
            if root != folder {
                return true;
            }
            served.keys.lock().expect("key lock").clear();
            served.stop();
            false
        });
    }
}

/// Opens `rel` beneath `folder` through the fence: the file and its real path, or whether it is a folder.
fn look(fence: &dyn Fence, folder: &Path, rel: &RelPath) -> Result<(std::fs::File, RelPath), bool> {
    // The folder as it was when it was allowed: one replaced by a link since would lead anywhere.
    if folder.canonicalize().map_or(true, |real| real != folder) {
        return Err(false);
    }
    let granted = Granted { path: folder.to_path_buf(), write: false, also: Vec::new() };
    let root = fence.root(&granted).map_err(|_| false)?;
    // Non-blocking, so a pipe with no writer does not hold the read.
    let opened = root.open_at(rel, libc::O_RDONLY | libc::O_NONBLOCK).map_err(|_| false)?;
    let file = std::fs::File::from(opened.fd);
    let meta = file.metadata().map_err(|_| false)?;
    match meta.is_file() {
        true => Ok((file, opened.real)),
        false => Err(meta.is_dir()),
    }
}

fn say(status: StatusCode, text: &'static str) -> Response {
    (status, [(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"))], text).into_response()
}

async fn answer(fence: Arc<dyn Fence>, alive: Alive, served: Arc<Served>, req: Request) -> Response {
    let nothing = || say(StatusCode::NOT_FOUND, "There is no such file.");
    let host = format!("localhost:{}", served.port);
    let mut hosts = req.headers().get_all(header::HOST).iter();
    if hosts.next().is_none_or(|h| h.as_bytes() != host.as_bytes()) || hosts.next().is_some() {
        return nothing();
    }
    let path = req.uri().path();
    let Some((key, rest)) = path.strip_prefix('/').and_then(|p| p.split_once('/')) else { return nothing() };
    let holder = served.keys.lock().expect("key lock").get(key).cloned();
    if !holder.is_some_and(|who| alive(&who)) {
        return nothing();
    }
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return say(StatusCode::METHOD_NOT_ALLOWED, "Files can only be read here.");
    }
    let Some(mut name) = decode(rest) else { return nothing() };
    if name.is_empty() || name.ends_with('/') {
        name.push_str("index.html");
    }
    let Ok(rel) = RelPath::parse(&name) else { return nothing() };
    let root = served.clone();
    let got = tokio::task::spawn_blocking(move || {
        served::may_serve(rel.names(), &root.opened).map_err(|_| false)?;
        let (file, real) = look(&*fence, &root.folder, &rel)?;
        served::may_serve(real.names(), &root.opened).map_err(|_| false)?;
        Ok::<_, bool>(file)
    })
    .await
    .unwrap_or(Err(false));
    match got {
        Ok(file) => send(file, &name, req.method() == Method::HEAD, req.headers()).await,
        // A folder: its page is `index.html`, whose own links start from the folder.
        Err(true) => match HeaderValue::from_str(&format!("{path}/")) {
            Ok(to) => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, to)]).into_response(),
            Err(_) => nothing(),
        },
        Err(false) => nothing(),
    }
}

/// What a `Range` header asks of a file of `size` bytes: `Ok(None)` for the whole file (no range, or one not
/// understood), `Err` for one past its end. The end is inclusive.
fn range(headers: &HeaderMap, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(spec) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()?.strip_prefix("bytes=")) else {
        return Ok(None);
    };
    let Some((from, to)) = spec.trim().split_once('-') else { return Ok(None) };
    let last = size.checked_sub(1).ok_or(())?;
    match (from.parse::<u64>(), to.parse::<u64>()) {
        (Ok(from), _) if from > last => Err(()),
        (Ok(from), Ok(to)) if to >= from => Ok(Some((from, to.min(last)))),
        (Ok(from), Err(_)) if to.is_empty() => Ok(Some((from, last))),
        (Err(_), Ok(0)) if from.is_empty() => Err(()),
        (Err(_), Ok(n)) if from.is_empty() => Ok(Some((size.saturating_sub(n), last))),
        _ => Ok(None),
    }
}

async fn send(file: std::fs::File, name: &str, head: bool, headers: &HeaderMap) -> Response {
    let Ok(size) = file.metadata().map(|m| m.len()) else {
        return say(StatusCode::NOT_FOUND, "There is no such file.");
    };
    let Ok(part) = range(headers, size) else {
        let all = HeaderValue::from_str(&format!("bytes */{size}")).expect("digits");
        return (StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, all)]).into_response();
    };
    let (from, length) = part.map_or((0, size), |(from, to)| (from, to - from + 1));
    let mut file = tokio::fs::File::from_std(file);
    if from > 0 && file.seek(SeekFrom::Start(from)).await.is_err() {
        return say(StatusCode::NOT_FOUND, "The file could not be read.");
    }
    let body = match head {
        true => Body::empty(),
        false => Body::from_stream(futures_util::stream::unfold(file.take(length), |mut file| async move {
            let mut buf = vec![0u8; 64 * 1024];
            match file.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), file))
                }
                Err(e) => Some((Err(e), file)),
            }
        })),
    };
    let mut answer = body.into_response();
    let h = answer.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind(name)));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some((from, to)) = part {
        let part = HeaderValue::from_str(&format!("bytes {from}-{to}/{size}")).expect("digits");
        h.insert(header::CONTENT_RANGE, part);
        *answer.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    answer
}

/// Every answer's headers: a page loads from its own root only, and only agentloft's window may frame it.
fn with_headers(mut answer: Response, client: &str) -> Response {
    let csp = format!(
        "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'; base-uri 'self'; \
         form-action 'self'; frame-ancestors 'self' {client}"
    );
    let h = answer.headers_mut();
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&csp).expect("our own origin"));
    for (name, value) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
    ] {
        h.insert(name, HeaderValue::from_static(value));
    }
    answer
}

/// A file's type by its name. Source and unknown text shows as text; the rest is offered as a download.
fn kind(name: &str) -> &'static str {
    let ext = name.rsplit('/').next().unwrap_or(name).rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref().unwrap_or("") {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" | "apng" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "xml" => "application/xml",
        "" | "txt" | "md" | "log" | "csv" | "ts" | "tsx" | "jsx" | "rs" | "py" | "go" | "sh" | "sql" | "toml"
        | "yaml" | "yml" | "diff" | "patch" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn encode(name: &str) -> String {
    name.bytes().fold(String::new(), |mut out, b| {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
        out
    })
}

pub(super) fn decode(path: &str) -> Option<String> {
    let mut out = Vec::with_capacity(path.len());
    let mut bytes = path.bytes();
    while let Some(b) = bytes.next() {
        out.push(match b {
            b'%' => {
                let digit = |b: Option<u8>| (b? as char).to_digit(16);
                (digit(bytes.next())? * 16 + digit(bytes.next())?) as u8
            }
            b => b,
        });
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;

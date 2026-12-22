//! The Browser's file server (ADR 0043): one loopback listener per root (a project's folder, or a folder the person
//! allowed), so two roots never share an origin. An address is `http://localhost:<port>/<key>/<path>`; the key is one
//! device's for one root, never logged.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::served::{self, NotServed};
use crate::access::Identity;
use crate::plugins::fence::RelPath;
use crate::plugins::ports::{Fence, Granted};

/// Why a file cannot be shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoFile {
    Rule(NotServed),
    /// Not there, not a file, or outside the root.
    Missing,
}

/// The roots being served.
pub struct Files {
    fence: Arc<dyn Fence>,
    /// The daemon's own origin: the only page that may frame these.
    client: String,
    roots: Mutex<HashMap<PathBuf, Arc<Served>>>,
}

struct Served {
    folder: PathBuf,
    port: u16,
    inner: Mutex<Inner>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

#[derive(Default)]
struct Inner {
    keys: HashMap<String, Identity>,
    /// The hidden folders opened pages are in.
    opened: Vec<Vec<OsString>>,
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
        if let Some(task) = self.task.lock().expect("task lock").take() {
            task.abort();
        }
    }
}

impl Files {
    pub fn new(fence: Arc<dyn Fence>, client: String) -> Files {
        Files { fence, client, roots: Default::default() }
    }

    /// Serves `folder` (canonical), on `port` when it is free, else on one the system picks. Answers the port, the
    /// same one while it is served.
    pub async fn serve(&self, folder: &Path, port: Option<u16>) -> std::io::Result<u16> {
        if let Some(served) = self.root(folder) {
            return Ok(served.port);
        }
        let listener = match port {
            Some(port) => match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => listener,
                Err(_) => tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?,
            },
            None => tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?,
        };
        let port = listener.local_addr()?.port();
        let served = Arc::new(Served {
            folder: folder.to_path_buf(),
            port,
            inner: Default::default(),
            task: Default::default(),
        });
        {
            let mut roots = self.roots.lock().expect("roots lock");
            // Another call served it meanwhile: that one stands, and this listener is dropped.
            if let Some(first) = roots.get(folder) {
                return Ok(first.port);
            }
            roots.insert(folder.to_path_buf(), served.clone());
        }
        let (fence, client, root) = (self.fence.clone(), self.client.clone(), served.clone());
        let app = axum::Router::new().fallback(move |req: Request| {
            let (fence, client, root) = (fence.clone(), client.clone(), root.clone());
            async move { with_headers(answer(fence, root, req).await, &client) }
        });
        *served.task.lock().expect("task lock") = Some(tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        }));
        Ok(port)
    }

    fn root(&self, folder: &Path) -> Option<Arc<Served>> {
        self.roots.lock().expect("roots lock").get(folder).cloned()
    }

    /// Opens `file` (beneath a served `folder`) for `who`: its hidden folder may be served from now on. Answers the
    /// page's address. Blocks on the disk.
    pub fn open(&self, folder: &Path, file: &str, who: &Identity) -> Result<String, NoFile> {
        let served = self.root(folder).ok_or(NoFile::Missing)?;
        let rel = RelPath::parse(file).map_err(|_| NoFile::Missing)?;
        let real = look(&*self.fence, folder, &rel).map_err(|_| NoFile::Missing)?.1;
        let mut inner = served.inner.lock().expect("root lock");
        let mut opened = inner.opened.clone();
        for names in [rel.names(), real.names()] {
            if let Some(hidden) = served::opens(names)
                && !opened.iter().any(|o| o == hidden)
            {
                opened.push(hidden.to_vec());
            }
        }
        for names in [rel.names(), real.names()] {
            served::may_serve(names, &opened).map_err(NoFile::Rule)?;
        }
        inner.opened = opened;
        let key = match inner.keys.iter().find(|(_, holder)| *holder == who) {
            Some((key, _)) => key.clone(),
            None => {
                let key = format!("{:032x}", rand::random::<u128>());
                inner.keys.insert(key.clone(), who.clone());
                key
            }
        };
        let path: Vec<String> = rel.names().iter().map(|n| encode(&n.to_string_lossy())).collect();
        Ok(format!("http://localhost:{}/{key}/{}", served.port, path.join("/")))
    }

    /// Stops serving a folder: its keys die and its port closes.
    pub fn forget_folder(&self, folder: &Path) {
        if let Some(served) = self.roots.lock().expect("roots lock").remove(folder) {
            served.inner.lock().expect("root lock").keys.clear();
            served.stop();
        }
    }

    /// The keys whose holder matches `dead` die.
    pub fn forget_holders(&self, dead: impl Fn(&Identity) -> bool) {
        for served in self.roots.lock().expect("roots lock").values() {
            served.inner.lock().expect("root lock").keys.retain(|_, who| !dead(who));
        }
    }
}

/// Opens `rel` beneath `folder` through the fence: the file and its real path, or whether it is a folder.
fn look(fence: &dyn Fence, folder: &Path, rel: &RelPath) -> Result<(std::fs::File, RelPath), bool> {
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

async fn answer(fence: Arc<dyn Fence>, served: Arc<Served>, req: Request) -> Response {
    let nothing = || say(StatusCode::NOT_FOUND, "There is no such file.");
    let host = format!("localhost:{}", served.port);
    let mut hosts = req.headers().get_all(header::HOST).iter();
    if hosts.next().is_none_or(|h| h.as_bytes() != host.as_bytes()) || hosts.next().is_some() {
        return nothing();
    }
    let path = req.uri().path();
    let Some((key, rest)) = path.strip_prefix('/').and_then(|p| p.split_once('/')) else { return nothing() };
    let opened = {
        let inner = served.inner.lock().expect("root lock");
        if !inner.keys.contains_key(key) {
            return nothing();
        }
        inner.opened.clone()
    };
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return say(StatusCode::METHOD_NOT_ALLOWED, "Files can only be read here.");
    }
    let Some(mut name) = decode(rest) else { return nothing() };
    if name.is_empty() || name.ends_with('/') {
        name.push_str("index.html");
    }
    let Ok(rel) = RelPath::parse(&name) else { return nothing() };
    let folder = served.folder.clone();
    let got = tokio::task::spawn_blocking(move || {
        served::may_serve(rel.names(), &opened).map_err(|_| false)?;
        let (file, real) = look(&*fence, &folder, &rel)?;
        served::may_serve(real.names(), &opened).map_err(|_| false)?;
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

fn decode(path: &str) -> Option<String> {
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

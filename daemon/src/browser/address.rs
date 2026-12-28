//! What a person or an agent typed as an address, and what a project keeps of it: a URL, a path in the project
//! (relative), a file outside it (absolute), or nothing (a blank page).

use std::path::{Component, Path, PathBuf};

/// The longest address kept.
pub const MAX: usize = 8 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Address {
    Blank,
    Url(String),
    /// Absolute, `.` and `..` resolved by name.
    File(PathBuf),
}

/// Where a typed path starts from.
pub struct From<'a> {
    pub cwd: &'a Path,
    pub home: Option<&'a Path>,
    pub exists: &'a dyn Fn(&Path) -> bool,
}

/// Reads what was typed. A path wins over a site's name when such a file exists.
pub fn read(text: &str, from: &From) -> Result<Address, String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(Address::Blank);
    }
    if text.len() > MAX || text.chars().any(char::is_control) {
        return Err("That is not an address.".into());
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return url(text);
    }
    if lower.starts_with("file://") {
        let rest = &text["file://".len()..];
        let path = rest.strip_prefix("localhost").unwrap_or(rest);
        let path = super::files::decode(path).filter(|p| p.starts_with('/'));
        return path.map(|p| Address::File(plain(Path::new(&p)))).ok_or_else(|| "That is not a file's address.".into());
    }
    let (host, _) = text.split_once(['/', '?', '#']).unwrap_or((text, ""));
    let named = host.rsplit_once(':').map_or((host, None), |(name, port)| (name, Some(port)));
    let port_ok = |p: &str| p.parse::<u16>().is_ok_and(|p| p > 0);
    if let (name, Some(port)) = named {
        if port_ok(port) && !name.is_empty() {
            let scheme = if loopback(name) { "http" } else { "https" };
            return url(&format!("{scheme}://{text}"));
        }
        if !host.contains(['.', '~']) && name.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(format!("The Browser shows web pages and files, not {name}: addresses."));
        }
    }
    if loopback(host) {
        return url(&format!("http://{text}"));
    }
    let path = match text.strip_prefix("~/") {
        Some(rest) => from.home.ok_or("There is no home folder to look in.")?.join(rest),
        None => from.cwd.join(text),
    };
    let path = plain(&path);
    let explicit = text.starts_with(['/', '.', '~']);
    if !explicit && !(from.exists)(&path) && site(host) {
        return url(&format!("https://{text}"));
    }
    Ok(Address::File(path))
}

fn url(text: &str) -> Result<Address, String> {
    let url = reqwest::Url::parse(text).map_err(|_| "That is not a web address.".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("The Browser takes no user name or password in an address.".into());
    }
    Ok(Address::Url(url.to_string()))
}

/// This machine, by the names a browser takes for it.
pub fn loopback(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let ip = host.trim_start_matches('[').trim_end_matches(']').parse::<std::net::IpAddr>().map(|ip| ip.to_canonical());
    host == "localhost" || host.ends_with(".localhost") || ip.is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

/// Whether a name with no scheme reads as a site: dots, a last part of letters, and not a page's file name.
fn site(host: &str) -> bool {
    let Some((name, end)) = host.rsplit_once('.') else { return false };
    let file = ["html", "htm", "svg", "png", "jpg", "jpeg", "gif", "webp", "pdf", "md", "txt", "json", "css", "js"];
    !name.is_empty()
        && end.len() >= 2
        && end.chars().all(|c| c.is_ascii_alphabetic())
        && !file.contains(&end.to_ascii_lowercase().as_str())
}

/// `.` and `..` resolved by name.
fn plain(path: &Path) -> PathBuf {
    path.components().fold(PathBuf::new(), |mut out, c| {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
        out
    })
}

/// What a project keeps: a file in `project` by its path there.
pub fn keep(address: &Address, project: &Path) -> Result<String, String> {
    match address {
        Address::Blank => Ok(String::new()),
        Address::Url(url) => Ok(url.clone()),
        Address::File(path) => {
            let path = path.strip_prefix(project).unwrap_or(path);
            path.to_str().map(str::to_string).ok_or_else(|| "That file's name is not text.".into())
        }
    }
}

/// What was kept, read back.
pub fn kept(text: &str, project: &Path) -> Address {
    match text {
        "" => Address::Blank,
        url if url.starts_with("http://") || url.starts_with("https://") => Address::Url(url.into()),
        path => Address::File(project.join(path)),
    }
}

/// Why a folder outside the project is refused without asking: it holds far more than the files of `what`, a page or a
/// file. `real` is canonical, and so is each of the others.
pub fn too_wide(real: &Path, home: Option<&Path>, temp: &[PathBuf], data: Option<&Path>, what: &str) -> Option<String> {
    let own = format!("Put the {what} in a folder of its own.");
    let shown = real.display();
    if real.parent().is_none() || home.is_some_and(|h| h.starts_with(real)) || temp.iter().any(|t| t == real) {
        return Some(format!("{shown} holds much more than this {what}. {own}"));
    }
    if data.is_some_and(|d| real.starts_with(d) || d.starts_with(real)) {
        return Some("agentloft never shows its own data folder.".into());
    }
    let hidden = |c: Component| matches!(c, Component::Normal(n) if n.as_encoded_bytes().starts_with(b"."));
    if real.components().any(hidden) {
        return Some(format!("{shown} is in a hidden folder outside the project. {own}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(text: &str) -> Result<Address, String> {
        let exists = |p: &Path| p == Path::new("/p/notes.dev");
        read(text, &From { cwd: Path::new("/p"), home: Some(Path::new("/home/me")), exists: &exists })
    }

    #[test]
    fn what_is_typed_reads_as_a_person_means_it() {
        for (text, want) in [
            ("", Ok(Address::Blank)),
            ("https://a.test/x?y#z", Ok(Address::Url("https://a.test/x?y#z".into()))),
            ("localhost:5173", Ok(Address::Url("http://localhost:5173/".into()))),
            ("localhost:5173/a/b", Ok(Address::Url("http://localhost:5173/a/b".into()))),
            ("127.0.0.1:80", Ok(Address::Url("http://127.0.0.1/".into()))),
            ("docs.example.com/webhooks", Ok(Address::Url("https://docs.example.com/webhooks".into()))),
            ("example.com:8443", Ok(Address::Url("https://example.com:8443/".into()))),
            ("mock/a.html", Ok(Address::File("/p/mock/a.html".into()))),
            ("index.html", Ok(Address::File("/p/index.html".into()))),
            ("notes.dev", Ok(Address::File("/p/notes.dev".into()))),
            ("./x.com", Ok(Address::File("/p/x.com".into()))),
            ("../up.html", Ok(Address::File("/up.html".into()))),
            ("/tmp/m/a b.html", Ok(Address::File("/tmp/m/a b.html".into()))),
            ("~/m/a.html", Ok(Address::File("/home/me/m/a.html".into()))),
            ("file:///tmp/a%20b.html", Ok(Address::File("/tmp/a b.html".into()))),
        ] {
            assert_eq!(typed(text), want, "{text}");
        }
        for text in ["javascript:alert(1)", "data:text/html,x", "https://", "http://me:pw@a.test/", "file://x", "a\nb"]
        {
            assert!(typed(text).is_err(), "{text}: {:?}", typed(text));
        }
    }

    #[test]
    fn a_kept_address_reads_back() {
        let p = Path::new("/p");
        for (address, text) in [
            (Address::Blank, ""),
            (Address::Url("https://a.test/".into()), "https://a.test/"),
            (Address::File("/p/mock/a.html".into()), "mock/a.html"),
            (Address::File("/tmp/a.html".into()), "/tmp/a.html"),
        ] {
            assert_eq!(keep(&address, p).unwrap(), text);
            assert_eq!(kept(text, p), address);
        }
    }

    #[test]
    fn a_folder_that_holds_too_much_is_never_asked_about() {
        let wide = |p: &str| {
            let temp = [PathBuf::from("/tmp")];
            too_wide(
                Path::new(p),
                Some(Path::new("/home/me")),
                &temp,
                Some(Path::new("/home/me/data/agentloft")),
                "file",
            )
            .is_some()
        };
        for p in [
            "/",
            "/home",
            "/home/me",
            "/tmp",
            "/home/me/data",
            "/home/me/data/agentloft/x",
            "/home/me/.ssh",
            "/tmp/.x/y",
        ] {
            assert!(wide(p), "{p}");
        }
        for p in ["/tmp/mock", "/home/me/Desktop", "/srv/site"] {
            assert!(!wide(p), "{p}");
        }
    }
}

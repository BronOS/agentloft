//! The plugin index (ADR 0030): `index.json` at the head of a git repository's default branch, fetched the way a
//! plugin is, and untrusted. It can only list entries and revocations: approval always reads the plugin's own manifest
//! at the fetched commit, so nothing here names a permission. At most 1 MiB and 2,000 entries (each list); every
//! string is cleaned as a label and capped; an entry whose `sdk` range this daemon cannot serve is hidden (and listed
//! as hidden, with what it needs); an entry for a reserved `agentloft.*` id, or with a source agentloft would not
//! fetch, is dropped.

use serde::Deserialize;
use serde_json::Value;
use std::path::Path;

use super::git::{SourceUrl, tag_ok};

/// The SDK releases this daemon serves (the dev release counts as 1.0.0).
pub const SDK_RELEASES: &[&str] = &["1.0.0-dev"];

/// The index file's caps (design §16).
pub const MAX_BYTES: usize = 1024 * 1024;
pub const MAX_ENTRIES: usize = 2_000;
/// The file read from the repository's root.
pub const FILE: &str = "index.json";

const MAX_NAME: usize = 80;
const MAX_DESCRIPTION: usize = 300;
const MAX_REASON: usize = 300;
const MAX_ICON: usize = 64;

/// An entry Discover may offer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub repo: String,
    pub tag: String,
    pub version: String,
    pub sdk: String,
    pub author: Option<String>,
    pub icon: Option<String>,
}

/// An entry hidden because this daemon cannot serve its `sdk` range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hidden {
    pub id: String,
    pub name: String,
    /// The range it needs, as written (`^2.0`).
    pub needs: String,
}

/// A revocation: every version when `commit` is `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revoked {
    pub id: String,
    pub commit: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Index {
    pub entries: Vec<Entry>,
    pub hidden: Vec<Hidden>,
    pub revoked: Vec<Revoked>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexError {
    TooBig,
    TooManyEntries,
    /// Not `{ version: 1, plugins: [...], revoked: [...] }`.
    Unreadable(String),
}

impl std::fmt::Display for IndexError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IndexError::TooBig => write!(f, "the index is larger than 1 MiB"),
            IndexError::TooManyEntries => write!(f, "the index has more than {MAX_ENTRIES} entries"),
            IndexError::Unreadable(why) => write!(f, "the index cannot be read: {why}"),
        }
    }
}

impl std::error::Error for IndexError {}

#[derive(Deserialize)]
struct Raw {
    version: u32,
    #[serde(default)]
    plugins: Vec<Value>,
    #[serde(default)]
    revoked: Vec<Value>,
}

/// A plugin id: reverse-DNS, lower case, at least two parts, at most 128 characters.
pub fn id_ok(id: &str) -> bool {
    id.len() <= 128
        && id.split('.').count() >= 2
        && id.split('.').all(|part| {
            !part.is_empty()
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// Whether `id` is reserved for the bundled root.
pub fn reserved(id: &str) -> bool {
    id == "agentloft" || id.starts_with("agentloft.")
}

/// Text from the index as a label: cleaned (`crate::label::clean`: no controls, bidi or invisible format characters)
/// and cut to `max` characters.
fn text(v: &Value, max: usize) -> Option<String> {
    let clean = crate::label::clean(v.as_str()?);
    let clean = clean.trim();
    (!clean.is_empty()).then(|| clean.chars().take(max).collect())
}

/// Reads an index file. `serves` decides each entry's `sdk` range (see [`sdk_verdict`]); `allow_file` lets
/// `file://` repositories through (debug builds).
pub fn parse(bytes: &[u8], serves: &dyn Fn(&str) -> Verdict, allow_file: bool) -> Result<Index, IndexError> {
    if bytes.len() > MAX_BYTES {
        return Err(IndexError::TooBig);
    }
    let raw: Raw = serde_json::from_slice(bytes).map_err(|e| IndexError::Unreadable(e.to_string()))?;
    if raw.version != 1 {
        return Err(IndexError::Unreadable(format!("version {} (this agentloft reads 1)", raw.version)));
    }
    if raw.plugins.len() > MAX_ENTRIES || raw.revoked.len() > MAX_ENTRIES {
        return Err(IndexError::TooManyEntries);
    }
    let mut index = Index::default();
    for v in &raw.plugins {
        let Some(id) = v["id"].as_str().filter(|id| id_ok(id) && !reserved(id)) else { continue };
        let Some(name) = text(&v["name"], MAX_NAME) else { continue };
        let Some(repo) = v["repo"].as_str().filter(|r| SourceUrl::parse(r, allow_file).is_ok()) else { continue };
        let Some(tag) = v["tag"].as_str().filter(|t| tag_ok(t).is_ok()) else { continue };
        // Shown as written in Discover: a plain semver only (S20).
        let Some(version) =
            v["version"].as_str().filter(|s| Version::parse(s).is_some() && agentloft_protocol::is_semver(s))
        else {
            continue;
        };
        let Some(sdk) = v["sdk"].as_str() else { continue };
        if index.entries.iter().any(|e| e.id == id) || index.hidden.iter().any(|h| h.id == id) {
            continue;
        }
        match serves(sdk) {
            Verdict::Serves(_) => index.entries.push(Entry {
                id: id.into(),
                name,
                description: text(&v["description"], MAX_DESCRIPTION).unwrap_or_default(),
                repo: repo.into(),
                tag: tag.into(),
                version: version.into(),
                sdk: sdk.into(),
                author: text(&v["author"], MAX_NAME),
                icon: text(&v["icon"], MAX_ICON).filter(|i| i.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
            }),
            Verdict::Needs(_) => {
                index.hidden.push(Hidden { id: id.into(), name, needs: sdk.chars().take(32).collect() })
            }
            Verdict::Bad => {}
        }
    }
    for v in &raw.revoked {
        let Some(id) = v["id"].as_str().filter(|id| id_ok(id)) else { continue };
        let commit = match &v["commit"] {
            Value::Null => None,
            Value::String(c) if super::git::commit_ok(c) => Some(c.clone()),
            _ => continue,
        };
        let reason = text(&v["reason"], MAX_REASON).unwrap_or_else(|| "revoked by the index".into());
        index.revoked.push(Revoked { id: id.into(), commit, reason });
    }
    Ok(index)
}

impl Index {
    /// Why an install of `id` from `source` is revoked, if it is. An index reaches only what came through it: an
    /// install from its entries (any of its commits, or the one named), or from git at the repo its entry for `id`
    /// names. A linked folder, or git from any other repo, is never its to revoke (ADR 0030).
    pub fn revokes(&self, id: &str, source: &agentloft_protocol::PluginSource) -> Option<&str> {
        use agentloft_protocol::PluginSource as S;
        let commit = match source {
            S::Linked { .. } | S::Bundled { .. } => return None,
            S::Index { commit, .. } => commit,
            S::Git { url, commit, .. } => {
                // The same repository however it is written, as install compares origins.
                self.listed(id, url)?;
                commit
            }
        };
        self.revocation(id, Some(commit))
    }

    /// The entry that updates the plugin `id`, installed at `version` from `source`: a newer version in the repository
    /// it came from (ADR 0030: an id stays bound to its first origin). A linked folder and a bundled plugin have none.
    pub fn update(&self, id: &str, version: &str, source: &agentloft_protocol::PluginSource) -> Option<&Entry> {
        use agentloft_protocol::PluginSource as S;
        let (S::Index { url, .. } | S::Git { url, .. }) = source else { return None };
        let entry = self.listed(id, url)?;
        (Version::parse(&entry.version)? > Version::parse(version)? && self.revocation(id, None).is_none())
            .then_some(entry)
    }

    /// The entry for `id`, when it names the repository at `url`.
    pub fn listed(&self, id: &str, url: &str) -> Option<&Entry> {
        let repo = super::install::repo_key(url);
        self.entries.iter().find(|e| e.id == id && super::install::repo_key(&e.repo) == repo)
    }

    /// Why `id` at `commit` is revoked, if it is.
    pub fn revocation(&self, id: &str, commit: Option<&str>) -> Option<&str> {
        self.revoked
            .iter()
            .find(|r| r.id == id && (r.commit.is_none() || r.commit.as_deref() == commit))
            .map(|r| r.reason.as_str())
    }
}

/// A release version `M.m.p`, with an optional `-pre` that counts as `M.m.p` itself (`1.0.0-dev` is 1.0.0 until
/// 1.0.0 is cut).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl Version {
    pub fn parse(s: &str) -> Option<Version> {
        let core = s.split_once('-').map_or(s, |(c, pre)| if pre.is_empty() { "" } else { c });
        let mut parts = core.split('.');
        let num = |p: Option<&str>| -> Option<u32> {
            let p = p?;
            if p.is_empty() || (p.len() > 1 && p.starts_with('0')) || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            p.parse().ok()
        };
        let v = Version { major: num(parts.next())?, minor: num(parts.next())?, patch: num(parts.next())? };
        parts.next().is_none().then_some(v)
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Whether the daemon can serve an `sdk` range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// The newest release it serves for that range.
    Serves(Version),
    /// It cannot: the lowest version the range needs.
    Needs(Version),
    /// Not a range agentloft reads (`^M.m` or `^M.m.p`).
    Bad,
}

/// The `sdk` verdict (design §13, D17): a caret range `^M.m[.p]` is served by the newest release of major `M` at or
/// above `M.m.p` (for major 0, of minor `m` only); `releases` are the versions this daemon carries.
pub fn sdk_verdict(range: &str, releases: &[Version]) -> Verdict {
    let Some(rest) = range.strip_prefix('^') else { return Verdict::Bad };
    let parts: Vec<&str> = rest.split('.').collect();
    let full = match parts.len() {
        2 => format!("{rest}.0"),
        3 => rest.to_string(),
        _ => return Verdict::Bad,
    };
    if full.contains('-') {
        return Verdict::Bad;
    }
    let Some(low) = Version::parse(&full) else { return Verdict::Bad };
    let fits = |v: &&Version| **v >= low && v.major == low.major && (low.major > 0 || v.minor == low.minor);
    match releases.iter().filter(fits).max() {
        Some(v) => Verdict::Serves(*v),
        None => Verdict::Needs(low),
    }
}

/// Fetches the index: `index.json` at the head of `url`'s default branch, into a folder under `staging` that is
/// removed after. Nothing is checked out; the file is read from the fetched commit, at most [`MAX_BYTES`]. Blocking.
pub fn fetch(
    git: &dyn super::git::Git,
    url: &SourceUrl,
    staging: &Path,
    deadline: std::time::Instant,
    serves: &dyn Fn(&str) -> Verdict,
    allow_file: bool,
) -> Result<(Index, String), FetchIndexError> {
    let stage = staging.join(format!("index-{:032x}", rand::random::<u128>()));
    std::fs::create_dir_all(&stage).map_err(|e| FetchIndexError::Io(e.to_string()))?;
    let out = (|| {
        let fetched = git.fetch(url, &super::git::Ref::Head, &stage, deadline, INDEX_FETCH_BYTES)?;
        let bytes = git.read(&stage, &fetched.commit, FILE, MAX_BYTES as u64 + 1, deadline)?;
        let index = parse(&bytes, serves, allow_file)?;
        Ok((index, fetched.commit))
    })();
    let _ = std::fs::remove_dir_all(&stage);
    out
}

/// The most a fetch of the index's repository may write (its history is one commit deep).
pub const INDEX_FETCH_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchIndexError {
    Git(super::git::GitError),
    Index(IndexError),
    Io(String),
}

impl From<super::git::GitError> for FetchIndexError {
    fn from(e: super::git::GitError) -> Self {
        FetchIndexError::Git(e)
    }
}

impl From<IndexError> for FetchIndexError {
    fn from(e: IndexError) -> Self {
        FetchIndexError::Index(e)
    }
}

impl std::fmt::Display for FetchIndexError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FetchIndexError::Git(e) => e.fmt(f),
            FetchIndexError::Index(e) => write!(f, "the plugin index cannot be read: {e:?}"),
            FetchIndexError::Io(e) => write!(f, "{e}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    fn one_dev() -> impl Fn(&str) -> Verdict {
        |range: &str| sdk_verdict(range, &[v("1.0.0-dev")])
    }

    fn entry(id: &str, sdk: &str) -> Value {
        json!({"id": id, "name": "Name", "description": "d", "repo": "https://github.com/x/y", "tag": "v1.0.0",
               "version": "1.0.0", "sdk": sdk})
    }

    #[test]
    fn dev_release_counts_as_one_zero_zero() {
        assert_eq!(sdk_verdict("^1.0", &[v("1.0.0-dev")]), Verdict::Serves(v("1.0.0")));
        assert_eq!(sdk_verdict("^1.1", &[v("1.0.0-dev")]), Verdict::Needs(v("1.1.0")));
        assert_eq!(sdk_verdict("^1.2", &[v("1.0.0"), v("1.5.2"), v("1.3.0"), v("2.0.0")]), Verdict::Serves(v("1.5.2")));
        assert_eq!(sdk_verdict("^2.0", &[v("1.9.0")]), Verdict::Needs(v("2.0.0")));
        assert_eq!(sdk_verdict("^0.2", &[v("0.2.5"), v("0.3.0")]), Verdict::Serves(v("0.2.5")), "major 0: one minor");
        assert_eq!(sdk_verdict("^1.2.3", &[v("1.2.2")]), Verdict::Needs(v("1.2.3")));
        for bad in ["1.0", ">=1.0", "^1", "^1.0.0.0", "^01.0", "^1.0-dev", "^a.b", ""] {
            assert_eq!(sdk_verdict(bad, &[v("1.0.0")]), Verdict::Bad, "{bad}");
        }
    }

    /// S20: an entry's version reaches Discover as written, so it is a plain semver or the entry is skipped.
    #[test]
    fn an_entrys_version_is_plain_semver() {
        let mut bad = entry("dev.a.bad", "^1.0");
        bad["version"] = json!("1.0.0-\u{202E}lanif");
        let file = json!({"version": 1, "plugins": [bad, entry("dev.a.ok", "^1.0")], "revoked": []});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        assert_eq!(index.entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["dev.a.ok"]);
    }

    /// A git source is revoked by an entry for the same repository however its address is written (the host's case,
    /// a trailing `/` or `.git`), as install compares origins.
    #[test]
    fn a_revocation_matches_the_repository_not_its_spelling() {
        let file = json!({"version": 1, "plugins": [entry("dev.a.b", "^1.0")],
                          "revoked": [{"id": "dev.a.b", "reason": "bad"}]});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        let git =
            |url: &str| agentloft_protocol::PluginSource::Git { url: url.into(), tag: "v1".into(), commit: "c".into() };
        for url in ["https://github.com/x/y", "https://GitHub.com/x/y.git", "https://github.com/x/y/"] {
            assert_eq!(index.revokes("dev.a.b", &git(url)), Some("bad"), "{url}");
        }
        assert_eq!(index.revokes("dev.a.b", &git("https://github.com/x/fork")), None, "another repository");
    }

    /// Only a newer version from the plugin's own repository is an update: not the same or an older one, another
    /// repository's, a withdrawn plugin's, nor one for a folder of this computer.
    #[test]
    fn an_update_is_newer_and_from_the_same_repository() {
        use agentloft_protocol::PluginSource as S;
        let mut e = entry("dev.a.b", "^1.0");
        e["version"] = json!("1.10.0");
        let index = |revoked: Value| {
            parse(json!({"version": 1, "plugins": [e], "revoked": revoked}).to_string().as_bytes(), &one_dev(), false)
                .unwrap()
        };
        let git = |url: &str| S::Git { url: url.into(), tag: "v1".into(), commit: "c".into() };
        let same = git("https://GitHub.com/x/y.git");
        let up = |v: &str, s: &S| index(json!([])).update("dev.a.b", v, s).map(|e| e.version.clone());
        assert_eq!(up("1.9.3", &same).as_deref(), Some("1.10.0"));
        for v in ["1.10.0", "1.10.1", "2.0.0"] {
            assert_eq!(up(v, &same), None, "{v}");
        }
        assert_eq!(up("1.0.0", &git("https://github.com/x/fork")), None);
        assert_eq!(up("1.0.0", &S::Linked { path: "/x/y".into() }), None);
        assert_eq!(index(json!([])).update("dev.a.c", "1.0.0", &same), None);
        assert_eq!(index(json!([{"id": "dev.a.b", "reason": "bad"}])).update("dev.a.b", "1.0.0", &same), None);
    }

    #[test]
    fn an_entry_for_a_newer_sdk_is_hidden() {
        let file = json!({"version": 1, "plugins": [entry("dev.a.ok", "^1.0"), entry("dev.a.newer", "^2.0")],
                          "revoked": []});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        assert_eq!(index.entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["dev.a.ok"]);
        assert_eq!(index.hidden, vec![Hidden { id: "dev.a.newer".into(), name: "Name".into(), needs: "^2.0".into() }]);
    }

    /// An entry's own claims never reach approval: the parsed entry has no field that could carry a permission, and
    /// one that tries is simply ignored.
    #[test]
    fn the_index_cannot_name_a_permission() {
        let mut e = entry("dev.a.b", "^1.0");
        e["capabilities"] = json!({"run": ["sh"]});
        e["permissions"] = json!([{"text": ["Nothing at all"]}]);
        let file = json!({"version": 1, "plugins": [e]});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        let debug = format!("{:?}", index.entries[0]);
        assert!(!debug.contains("sh") && !debug.contains("Nothing"), "{debug}");
    }

    #[test]
    fn index_caps_refuse() {
        let big = vec![b' '; MAX_BYTES + 1];
        assert_eq!(parse(&big, &one_dev(), false), Err(IndexError::TooBig));
        let many: Vec<Value> = (0..=MAX_ENTRIES).map(|i| entry(&format!("dev.a.p{i}"), "^1.0")).collect();
        let file = json!({"version": 1, "plugins": many});
        assert_eq!(parse(file.to_string().as_bytes(), &one_dev(), false), Err(IndexError::TooManyEntries));
        assert!(matches!(parse(br#"{"version": 2}"#, &one_dev(), false), Err(IndexError::Unreadable(_))));
        assert!(matches!(parse(b"[]", &one_dev(), false), Err(IndexError::Unreadable(_))));
    }

    #[test]
    fn untrusted_entries_are_cleaned_or_dropped() {
        let mut shady = entry("dev.a.shady", "^1.0");
        shady["name"] = json!("Mail\u{202e}lmth.exe\u{200b} ");
        shady["description"] = json!("x".repeat(1000));
        let mut sources = vec![shady];
        for (field, value) in [
            ("id", json!("agentloft.core")),
            ("id", json!("Not.Valid")),
            ("repo", json!("http://github.com/x/y")),
            ("repo", json!("https://user:pw@github.com/x/y")),
            ("repo", json!("file:///tmp/x")),
            ("tag", json!("--upload-pack=x")),
            ("version", json!("1.0")),
            ("name", json!("\u{200b}")),
        ] {
            let mut e = entry(&format!("dev.drop.{}", sources.len()), "^1.0");
            e[field] = value;
            sources.push(e);
        }
        sources.push(entry("dev.a.shady", "^1.0"));
        let file = json!({"version": 1, "plugins": sources});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        assert_eq!(index.entries.len(), 1, "{:?}", index.entries);
        assert_eq!(index.entries[0].name, "Maillmth.exe");
        assert_eq!(index.entries[0].description.chars().count(), MAX_DESCRIPTION);
        let debug = parse(
            json!({"version": 1, "plugins": [{"id": "dev.a.f", "name": "F", "repo": "file:///tmp/r",
            "tag": "v1", "version": "1.0.0", "sdk": "^1.0"}]})
            .to_string()
            .as_bytes(),
            &one_dev(),
            true,
        )
        .unwrap();
        assert_eq!(debug.entries.len(), 1, "file:// in a debug build");
    }

    #[test]
    fn revocations_by_commit_or_every_version() {
        let c = "0123456789abcdef0123456789abcdef01234567";
        let file = json!({"version": 1, "plugins": [], "revoked": [
            {"id": "dev.a.all", "reason": "stole tokens"},
            {"id": "dev.a.one", "commit": c, "reason": "bad build"},
            {"id": "dev.a.bad", "commit": "zz", "reason": "ignored"}
        ]});
        let index = parse(file.to_string().as_bytes(), &one_dev(), false).unwrap();
        assert_eq!(index.revocation("dev.a.all", Some(c)), Some("stole tokens"));
        assert_eq!(index.revocation("dev.a.all", None), Some("stole tokens"));
        assert_eq!(index.revocation("dev.a.one", Some(c)), Some("bad build"));
        assert_eq!(index.revocation("dev.a.one", Some(&"f".repeat(40))), None);
        assert_eq!(index.revocation("dev.a.bad", Some(c)), None);
    }

    #[test]
    fn the_index_is_fetched_from_the_default_branch() {
        let repo = crate::plugins::git::tests::Repo::new();
        let file = json!({ "version": 1, "plugins": [entry("dev.a.b", "^1.0")], "revoked": [] });
        repo.write(FILE, &file.to_string());
        let commit = repo.commit();
        let (git, _home) = crate::plugins::git::tests::real();
        let staging = tempfile::tempdir().unwrap();
        let soon = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let (index, at) = fetch(&git, &repo.url(), staging.path(), soon, &one_dev(), true).unwrap();
        assert_eq!(at, commit);
        assert_eq!(index.entries.len(), 1);
        assert_eq!(std::fs::read_dir(staging.path()).unwrap().count(), 0, "nothing stays");
        repo.write(FILE, &"x".repeat(MAX_BYTES + 1));
        repo.commit();
        assert_eq!(
            fetch(&git, &repo.url(), staging.path(), soon, &one_dev(), true).unwrap_err(),
            FetchIndexError::Index(IndexError::TooBig)
        );
    }
}

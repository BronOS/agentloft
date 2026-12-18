//! Where an install keeps its data, and where `aloft` finds the daemon's socket. Only the daemon's `main.rs` and
//! `aloft` call these; everything else takes a folder explicitly, so a test never falls back to the person's real
//! data.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The variable that overrides the data folder; every test and harness sets it.
pub const DATA_DIR_VAR: &str = "AGENTLOFT_DATA_DIR";

/// A Unix socket path's limit on macOS (`sun_path` is 104 bytes, the last one the terminating NUL).
pub const SOCKET_PATH_MAX: usize = 103;

/// The data folder: `AGENTLOFT_DATA_DIR` (absolute, UTF-8), else `~/Library/Application Support/agentloft` on macOS and
/// `$XDG_DATA_HOME/agentloft` (or `~/.local/share/agentloft`) elsewhere. `Err` when none can be found (no `HOME`).
pub fn data_dir() -> Result<PathBuf, String> {
    data_dir_from(|k| std::env::var_os(k), cfg!(target_os = "macos"))
}

fn data_dir_from(var: impl Fn(&str) -> Option<OsString>, macos: bool) -> Result<PathBuf, String> {
    let set = |k: &str| var(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(dir) = set(DATA_DIR_VAR) {
        // Text, so the daemon can hand it to the programs it starts (their environment is text).
        if dir.to_str().is_none() {
            return Err(format!("{DATA_DIR_VAR} is not UTF-8"));
        }
        return if dir.is_absolute() { Ok(dir) } else { Err(format!("{DATA_DIR_VAR} is not an absolute path")) };
    }
    let home = set("HOME").filter(|h| h.is_absolute()).ok_or("HOME is not set to an absolute path")?;
    if macos {
        return Ok(home.join("Library/Application Support/agentloft"));
    }
    let base = set("XDG_DATA_HOME").filter(|d| d.is_absolute()).unwrap_or_else(|| home.join(".local/share"));
    Ok(base.join("agentloft"))
}

/// The socket's path would not fit a Unix socket address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathTooLong(pub PathBuf);

impl std::fmt::Display for PathTooLong {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "the socket path {} is longer than {SOCKET_PATH_MAX} bytes; use a shorter data folder",
            self.0.display()
        )
    }
}

/// `<data>/run/aloft.sock`. A path too long for a socket address is an error, never shortened or moved elsewhere.
pub fn socket_path(data: &Path) -> Result<PathBuf, PathTooLong> {
    let path = data.join("run").join("aloft.sock");
    if path.as_os_str().len() > SOCKET_PATH_MAX { Err(PathTooLong(path)) } else { Ok(path) }
}

/// Where plugins live under the data folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginDirs {
    /// `plugins/packages/<id>/<version>/`: installed packages, read-only once installed.
    pub packages: PathBuf,
    /// `plugins/data/<id>/`: each plugin's own files (`$data`).
    pub data: PathBuf,
    /// `plugins/logs/<id>.log`.
    pub logs: PathBuf,
    /// `plugins/staging/<stage>/`: fetched, not yet approved.
    pub staging: PathBuf,
    /// `plugins/blobs/`: the blob store.
    pub blobs: PathBuf,
    /// `plugins/runtime/`: what a running backend needs and nothing keeps.
    pub runtime: PathBuf,
    /// `plugins/runtime/hosts/`: one folder per running backend.
    pub hosts: PathBuf,
}

/// The plugin folders of a data folder. Nothing is created here.
pub fn plugin_dirs(data: &Path) -> PluginDirs {
    let root = data.join("plugins");
    let runtime = root.join("runtime");
    PluginDirs {
        packages: root.join("packages"),
        data: root.join("data"),
        logs: root.join("logs"),
        staging: root.join("staging"),
        blobs: root.join("blobs"),
        hosts: runtime.join("hosts"),
        runtime,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(list: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let list: Vec<(String, String)> = list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| list.iter().find(|(name, _)| name == k).map(|(_, v)| OsString::from(v))
    }

    #[test]
    fn the_variable_wins_and_must_be_absolute() {
        let v = vars(&[(DATA_DIR_VAR, "/tmp/al"), ("HOME", "/home/x")]);
        assert_eq!(data_dir_from(v, true).unwrap(), PathBuf::from("/tmp/al"));
        assert!(data_dir_from(vars(&[(DATA_DIR_VAR, "rel")]), true).is_err());
    }

    /// A data folder the tabs could not be given (their environment is text) is refused, not used by the daemon alone.
    #[test]
    fn the_variable_must_be_text() {
        use std::os::unix::ffi::OsStringExt;
        let odd = |k: &str| (k == DATA_DIR_VAR).then(|| OsString::from_vec(b"/tmp/a\xffb".to_vec()));
        let err = data_dir_from(odd, false).unwrap_err();
        assert!(err.contains("UTF-8"), "{err}");
    }

    #[test]
    fn platform_defaults() {
        let v = vars(&[("HOME", "/Users/x")]);
        assert_eq!(data_dir_from(v, true).unwrap(), PathBuf::from("/Users/x/Library/Application Support/agentloft"));
        let v = vars(&[("HOME", "/home/x")]);
        assert_eq!(data_dir_from(v, false).unwrap(), PathBuf::from("/home/x/.local/share/agentloft"));
        let v = vars(&[("HOME", "/home/x"), ("XDG_DATA_HOME", "/data")]);
        assert_eq!(data_dir_from(v, false).unwrap(), PathBuf::from("/data/agentloft"));
        assert!(data_dir_from(vars(&[]), false).is_err(), "no HOME: an error, never a relative folder");
    }

    #[test]
    fn a_path_over_104_bytes_is_refused() {
        assert!(socket_path(Path::new("/tmp/al")).is_ok());
        let long = PathBuf::from(format!("/{}", "d".repeat(100)));
        let err = socket_path(&long).unwrap_err();
        assert!(err.0.ends_with("run/aloft.sock"), "the error names the path it would have used");
        let fits = PathBuf::from(format!("/{}", "d".repeat(SOCKET_PATH_MAX - "/run/aloft.sock".len() - 1)));
        assert_eq!(socket_path(&fits).unwrap().as_os_str().len(), SOCKET_PATH_MAX);
    }
}

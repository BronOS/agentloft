//! Core's one outside-file rule: which absolute paths outside a plugin's grants are never handed out, whoever names
//! them (ADR 0026; it moved here from the person's earlier app, where the Files panel and the editor shared it). The
//! daemon is its only user, through `ctx.files.readOutside`, so a plugin's own code can never widen it.
//!
//! A structural rule, not a list of known secrets: under the home, a path with a hidden (dot) folder or file in it is
//! refused, unless that part lies in a toolchain or library folder a language server returns definitions in, or comes
//! after a `node_modules` folder that is not itself behind another dot folder. Credentials, tokens, shell histories and
//! app data all live in dot folders and files of the home. The system's process, device and runtime trees are refused
//! (not `/run/media`, where removable drives are mounted), and so is agentloft's own data folder wherever it is (its
//! local token, store and secrets); the fence refuses the same beneath every grant.
//!
//! Pure: the caller passes the home and the data folder as the disk names them (each read back from an opened folder,
//! so they are spelled as the candidate's real path is) and checks both the named path and the real path of what it
//! opened. Paths are compared component by component; on macOS case-insensitively, as its default volume compares
//! names (the toolchain allowances stay exact there, so another spelling of one can only be refused).

use std::ffi::OsStr;
use std::path::{Component, Path};

/// What the rule needs to know besides the path.
#[derive(Debug, Clone, Copy)]
pub struct OutsideEnv<'a> {
    /// The person's home folder; `None` (or a relative one) turns the home rules off.
    pub home: Option<&'a Path>,
    /// agentloft's data folder. A relative one refuses everything (fails closed).
    pub data_dir: &'a Path,
    /// Compare names case-insensitively, as macOS's default volume does.
    pub fold_case: bool,
}

/// System trees no definition lives in (process memory and environment, devices, sockets).
const REFUSED_ROOTS: [&str; 4] = ["/proc", "/sys", "/dev", "/run"];
/// Beneath those, where Linux mounts removable drives (udisks): a project on a USB stick is a folder like any other.
const ALLOWED_IN_REFUSED: [&str; 1] = ["/run/media"];

/// Folders of the home with no dot in their name that hold credentials or app data (macOS).
const REFUSED_IN_HOME: [&str; 3] = ["Library/Keychains", "Library/Application Support", "Library/Cookies"];

/// The hidden folders of the home that hold toolchains and libraries. A segment ending in `*` matches by its prefix.
/// Credential files beside these are left out on purpose: `.config/composer` holds `auth.json`, so only its `vendor`.
const ALLOWED_HIDDEN: [&str; 30] = [
    // Node: version managers, global prefixes, tsserver's acquired types.
    ".nvm/versions",
    ".volta/tools",
    ".fnm/node-versions",
    ".local/share/fnm/node-versions",
    ".bun/install",
    ".npm-global",
    ".local/share/pnpm",
    ".config/yarn/global",
    ".cache/typescript",
    ".local/share/nvim/mason/packages",
    // Version managers for every language.
    ".local/share/mise/installs",
    ".asdf/installs",
    // Go.
    ".go/pkg/mod",
    ".goenv/versions",
    ".gvm/gos",
    ".gvm/pkgsets",
    // PHP: Composer's global packages.
    ".composer/vendor",
    ".config/composer/vendor",
    // Python: user site-packages, interpreters, virtualenvs, tool installs.
    ".local/lib/python*",
    ".pyenv/versions",
    ".local/share/uv",
    ".virtualenvs",
    ".local/share/virtualenvs",
    ".conda/envs",
    ".cache/pypoetry/virtualenvs",
    ".local/pipx/venvs",
    ".local/share/pipx/venvs",
    // Rust: crate sources, toolchains.
    ".cargo/registry",
    ".cargo/git",
    ".rustup/toolchains",
];

/// Whether `path` is agentloft's data folder (one of `data`, or beneath it) or in one of the system trees: what no grant
/// hands out either, whatever folder it covers (the fence asks it of the real path of everything it opens). A relative
/// path, or a relative data folder, is refused (fails closed).
pub fn never_granted(path: &Path, data: &[&Path], fold_case: bool) -> bool {
    let Some(p) = parts(path) else { return true };
    let fold = |v: &[String]| -> Vec<String> { v.iter().map(|s| folded(s, fold_case)).collect() };
    let pf = fold(&p);
    let under =
        |roots: &[&str]| roots.iter().any(|r| starts_with(&pf, &fold(&parts(Path::new(r)).unwrap_or_default())));
    if under(&REFUSED_ROOTS) && !under(&ALLOWED_IN_REFUSED) {
        return true;
    }
    data.iter().any(|d| parts(d).is_none_or(|d| starts_with(&pf, &fold(&d))))
}

/// Whether `path` is one the daemon never hands out.
pub fn refused(path: &Path, env: &OutsideEnv) -> bool {
    if never_granted(path, &[env.data_dir], env.fold_case) {
        return true;
    }
    let Some(p) = parts(path) else { return true };
    let fold = |v: &[String]| -> Vec<String> { v.iter().map(|s| folded(s, env.fold_case)).collect() };
    let pf = fold(&p);
    let Some(home) = env.home.and_then(parts) else { return false };
    let hf = fold(&home);
    if !starts_with(&pf, &hf) || pf.len() == hf.len() {
        return false;
    }
    for d in REFUSED_IN_HOME {
        let mut under = hf.clone();
        under.extend(d.split('/').map(|s| folded(s, env.fold_case)));
        if starts_with(&pf, &under) {
            return true;
        }
    }
    // By segment count: folding never changes a path's separators.
    let segs = &p[home.len()..];
    if ALLOWED_HIDDEN.iter().any(|prefix| allowed_prefix(segs, prefix)) {
        return false;
    }
    for seg in segs {
        if seg == "node_modules" {
            return false;
        }
        if seg.starts_with('.') {
            return true;
        }
    }
    false
}

/// An absolute path's names, with `.` dropped and `..` applied lexically (never above the root); `None` for a relative
/// path or one holding a NUL.
fn parts(path: &Path) -> Option<Vec<String>> {
    if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
        return None;
    }
    let mut out: Vec<String> = Vec::new();
    for c in path.components() {
        match c {
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(text(name)),
        }
    }
    Some(out)
}

fn text(name: &OsStr) -> String {
    name.to_string_lossy().into_owned()
}

fn folded(s: &str, fold_case: bool) -> String {
    if fold_case { s.to_lowercase() } else { s.to_string() }
}

fn starts_with(p: &[String], dir: &[String]) -> bool {
    p.len() >= dir.len() && p[..dir.len()] == *dir
}

fn allowed_prefix(segs: &[String], prefix: &str) -> bool {
    let want: Vec<&str> = prefix.split('/').collect();
    segs.len() >= want.len()
        && want.iter().zip(segs).all(|(w, s)| match w.strip_suffix('*') {
            Some(start) => s.starts_with(start),
            None => s == w,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/home/me";
    const DATA: &str = "/home/me/.local/share/agentloft";

    fn linux(p: &str) -> bool {
        refused(Path::new(p), &OutsideEnv { home: Some(Path::new(HOME)), data_dir: Path::new(DATA), fold_case: false })
    }

    fn mac(p: &str) -> bool {
        let env = OutsideEnv {
            home: Some(Path::new("/Users/me")),
            data_dir: Path::new("/Users/me/Library/Application Support/agentloft"),
            fold_case: true,
        };
        refused(Path::new(p), &env)
    }

    fn home(rel: &str) -> String {
        format!("{HOME}/{rel}")
    }

    /// The cases of the earlier app's rule, which this one keeps.
    #[test]
    fn outside_reads_follow_cores_rule() {
        let refused = [
            "/proc/self/environ",
            "/sys/kernel",
            "/dev/null",
            "/run/user/1000/bus",
            "/proc",
            ".ssh/id_ed25519",
            ".config/agentloft/x.json",
            ".npmrc",
            ".git-credentials",
            ".pypirc",
            ".cargo/credentials.toml",
            ".bash_history",
            ".pgpass",
            ".claude/.credentials.json",
            ".codex/auth.json",
            ".config/composer/auth.json",
            ".config/gh/hosts.yml",
            ".some-new-tool/token",
            "Projects/other/.env",
            ".local/share/keyrings/login.keyring",
            ".config/x/node_modules/pkg/index.d.ts",
            ".local/libfoo/x.py",
            "Library/Application Support/x/y.json",
            "Library/Keychains/login.keychain-db",
            "Library/Cookies/Cookies.binarycookies",
            "Projects/../.ssh/id_ed25519",
        ];
        for rel in refused {
            let p = if rel.starts_with('/') { rel.to_string() } else { home(rel) };
            assert!(linux(&p), "refuses {p}");
        }
        assert!(linux("/tmp/../proc/self/environ"));
        let allowed = [
            "/usr/lib/node_modules/x/index.d.ts",
            "/usr/lib/go/src/fmt/print.go",
            "/tmp/report.pdf",
            "/procfs/x",
            "/home/me/.nvm/versions/node/v22.1.0/lib/node_modules/typescript/lib/lib.es5.d.ts",
            "/home/me/.cache/typescript/5.6/node_modules/@types/node/fs.d.ts",
            "/home/me/go/pkg/mod/github.com/x/y@v1.2.3/y.go",
            "/home/me/.go/pkg/mod/golang.org/x/net@v0.1.0/a.go",
            "/home/me/.config/composer/vendor/jetbrains/phpstorm-stubs/standard/standard_0.php",
            "/home/me/.local/lib/python3.12/site-packages/requests/api.py",
            "/home/me/.cargo/registry/src/index.crates.io-6f17d22bba15001f/serde-1.0.0/src/lib.rs",
            "/home/me/.rustup/toolchains/stable/lib/rustlib/src/rust/library/std/src/lib.rs",
            "/home/me/Projects/other/node_modules/.pnpm/x@1.0.0/node_modules/x/index.d.ts",
            "/home/me/Projects/other/src/shared.ts",
            "/home/me/x/node_modules/.bin/tsc",
            "/home/me/Library/Fonts/x.ttf",
            "/home/me",
        ];
        for p in allowed {
            assert!(!linux(p), "allows {p}");
        }
    }

    #[test]
    fn what_is_not_an_absolute_path_is_refused() {
        for p in ["relative/x", "", "~/.ssh/id_ed25519"] {
            assert!(linux(p), "{p:?}");
        }
        use std::os::unix::ffi::OsStrExt;
        let nul = Path::new(OsStr::from_bytes(b"/tmp/a\0b"));
        assert!(refused(nul, &OutsideEnv { home: None, data_dir: Path::new(DATA), fold_case: false }));
    }

    #[test]
    fn without_a_home_only_the_system_roots_and_the_data_folder_stay() {
        for home in [None, Some(Path::new("me"))] {
            let env = OutsideEnv { home, data_dir: Path::new("/srv/al"), fold_case: false };
            assert!(!refused(Path::new("/home/me/.ssh/id_ed25519"), &env));
            assert!(refused(Path::new("/proc/self/environ"), &env));
            assert!(refused(Path::new("/srv/al/local-token"), &env));
        }
    }

    #[test]
    fn macos_compares_names_case_insensitively() {
        for p in [
            "/Users/me/Library/Keychains/login.keychain-db",
            "/Users/me/library/keychains/login.keychain-db",
            "/Users/me/LIBRARY/Application Support/x",
            "/Users/me/Library/cookies/x",
            "/users/me/.ssh/id_ed25519",
            "/USERS/ME/Library/Keychains",
            "/Users/me/library/application support/AGENTLOFT/local-token",
        ] {
            assert!(mac(p), "refuses {p}");
        }
        assert!(!mac("/Users/me/.nvm/versions/node/v22/lib/x.d.ts"));
        assert!(!mac("/users/me/.nvm/versions/node/v22/lib/x.d.ts"));
        assert!(mac("/Users/me/.NVM/versions/node/v22/lib/x.d.ts"), "another spelling of an allowance is refused");
        assert!(!mac("/Users/me/Projects/x/node_modules/.bin/tsc"));
        assert!(!linux("/home/me/library/keychains/x"), "Linux compares as typed");
        assert!(linux("/home/me/Library/Keychains/x"));
    }

    #[test]
    fn removable_drives_are_not_a_system_tree() {
        for (p, never) in [
            ("/run/media/me/usb/project/a.ts", false),
            ("/run/media", false),
            ("/run/user/1000/gnupg/S.gpg-agent", true),
            ("/run/mediax/a", true),
            ("/run", true),
            ("/proc/self/environ", true),
        ] {
            assert_eq!(never_granted(Path::new(p), &[], false), never, "{p}");
        }
    }

    #[test]
    fn outside_refuses_the_data_dir() {
        for data in ["/srv/agentloft", "/home/me/Projects/app/.data", "/home/me/.local/share/agentloft"] {
            let env = OutsideEnv { home: Some(Path::new(HOME)), data_dir: Path::new(data), fold_case: false };
            for p in [data.to_string(), format!("{data}/local-token"), format!("{data}/plugins/x/y")] {
                assert!(refused(Path::new(&p), &env), "{p}");
            }
            let name = data.rsplit('/').next().unwrap();
            assert!(refused(Path::new(&format!("{data}/../{name}/agentloft.db")), &env));
        }
        let env = OutsideEnv { home: Some(Path::new(HOME)), data_dir: Path::new("/srv/agentloft"), fold_case: false };
        assert!(!refused(Path::new("/srv/agentloft-other/x"), &env));
        assert!(!refused(Path::new("/srv"), &env));
        let rel = OutsideEnv { home: Some(Path::new(HOME)), data_dir: Path::new("data"), fold_case: false };
        assert!(refused(Path::new("/tmp/x"), &rel), "a relative data folder refuses everything");
        let mac = OutsideEnv { home: None, data_dir: Path::new("/srv/agentloft"), fold_case: true };
        assert!(refused(Path::new("/srv/AGENTLOFT/local-token"), &mac));
    }
}

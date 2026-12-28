//! The person's own command for a file (ADR 0055): a program and its arguments, one of which is `{file}`. It is kept as
//! the words it was split into when it was typed and started as they are, never by a shell, so nothing in a file's name
//! is ever read as anything but its name; the path is absolute, so a name that begins with a dash is no option.

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use agentloft_protocol::FILE_WORD;

use crate::plugins::procs::env::inside;

/// More than anybody types, and nothing a program would refuse.
const WORDS: usize = 64;
const BYTES: usize = 4096;

/// Whether this can be a command, or why not, as a person reads it.
pub fn check(argv: &[String]) -> Result<(), &'static str> {
    let Some(program) = argv.first().filter(|p| !p.trim().is_empty()) else {
        return Err("a command needs a program");
    };
    if argv.len() > WORDS || argv.iter().map(String::len).sum::<usize>() > BYTES {
        return Err("that command is too long");
    }
    if argv.iter().any(|word| word.contains(|c: char| c.is_control())) {
        return Err("a command has no control characters");
    }
    if program.contains(FILE_WORD) {
        return Err("a command begins with its program, not with the file");
    }
    // It runs in every project's folder, and what is in there is not the person's choice.
    if program.contains('/') && !program.starts_with('/') {
        return Err("name the program alone, or by its whole path");
    }
    if argv.iter().any(|word| word != FILE_WORD && word.contains(FILE_WORD)) || !argv.iter().any(|w| w == FILE_WORD) {
        return Err("write {file} where the path goes, as a word of its own");
    }
    Ok(())
}

/// The command for the file at `path`, which is absolute.
pub fn fill(argv: &[String], path: &str) -> Vec<String> {
    argv.iter().map(|word| if word == FILE_WORD { path.to_string() } else { word.clone() }).collect()
}

/// Why the command may not start for the project in `folder`, as a person reads it: its program lies in there, by its own
/// path, by where a link leads, or as the first of its name in `path`, the PATH it starts with: the first that the terminal
/// takes too. What a project holds is not the person's choice: the next branch has another one. Asked at each start, since
/// the one command is for every project.
pub fn outside(argv: &[String], folder: &Path, path: &str) -> Result<(), String> {
    // As portable-pty asks: a program that this user may not run is passed over, whoever else may.
    let runs = |p: &PathBuf| {
        let name = CString::new(p.as_os_str().as_bytes());
        // SAFETY: a C string.
        !p.is_dir() && name.is_ok_and(|name| unsafe { libc::access(name.as_ptr(), libc::X_OK) } == 0)
    };
    let program = argv.first().map(PathBuf::from).and_then(|p| match p.is_absolute() {
        true => Some(p),
        false => path.split(':').map(|dir| Path::new(dir).join(&p)).find(runs),
    });
    match program.filter(|p| inside(p, &[folder.to_path_buf()])) {
        None => Ok(()),
        Some(p) => {
            Err(format!("{} is inside this project, and a command for files runs no program of it", p.display()))
        }
    }
}

/// The program's own name.
pub fn program(argv: &[String]) -> &str {
    let first = argv.first().map_or("command", String::as_str);
    first.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(first)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn words(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn a_command_names_its_program_and_the_file_as_a_word() {
        for good in [&["nvim", "{file}"][..], &["/usr/bin/less", "-R", "--", "{file}"], &["diff", "{file}", "{file}"]] {
            assert_eq!(check(&words(good)), Ok(()), "{good:?}");
        }
        for bad in [
            &[][..],
            &["", "{file}"],
            &[" ", "{file}"],
            &["nvim"],
            &["{file}"],
            &["{file}", "{file}"],
            &["nvim", "--file={file}"],
            &["sh", "-c", "nvim {file}"],
            &["nvim", "{file}", "x{file}"],
            &["./nvim", "{file}"],
            &["bin/nvim", "{file}"],
            &["../nvim", "{file}"],
            &["nvim", "a\0b", "{file}"],
            &["nvim", "a\nb", "{file}"],
        ] {
            assert!(check(&words(bad)).is_err(), "{bad:?}");
        }
        assert!(check(&[words(&["a", "{file}"]), vec!["x".into(); WORDS]].concat()).is_err());
        assert!(check(&["a".into(), "{file}".into(), "x".repeat(BYTES)]).is_err());
    }

    #[test]
    fn no_program_of_the_project_starts() {
        let tmp = tempfile::tempdir().unwrap();
        let (project, tools) = (tmp.path().join("project"), tmp.path().join("tools"));
        for dir in [&project, &tools] {
            std::fs::create_dir(dir).unwrap();
            std::fs::write(dir.join("viewer"), "").unwrap();
        }
        let path =
            |dirs: &[&str]| dirs.iter().map(|d| format!("{}/{d}", tmp.path().display())).collect::<Vec<_>>().join(":");
        std::os::unix::fs::symlink(project.join("viewer"), tools.join("link")).unwrap();
        std::os::unix::fs::symlink(&project, tmp.path().join("same")).unwrap();
        let starts = |at: &Path| outside(&words(&[at.to_str().unwrap(), "{file}"]), &project, "").is_ok();
        for inside in ["project/viewer", "project/not there", "tools/../project/viewer", "same/viewer", "tools/link"] {
            assert!(!starts(&tmp.path().join(inside)), "{inside}");
        }
        assert!(starts(&tools.join("viewer")) && starts(Path::new("nvim")));
        assert!(starts(&tmp.path().join("project-tools")), "a name that begins alike");

        // By its name alone it is the first one there that can run.
        let named = |dirs: &[&str]| outside(&words(&["viewer", "{file}"]), &project, &path(dirs)).is_ok();
        assert!(named(&["project", "tools"]), "none can run yet");
        for dir in [&project, &tools] {
            std::fs::set_permissions(dir.join("viewer"), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::create_dir(tmp.path().join("links")).unwrap();
        std::os::unix::fs::symlink(project.join("viewer"), tmp.path().join("links/viewer")).unwrap();
        for dirs in [&["project", "tools"][..], &["same"], &["nowhere", "links", "tools"]] {
            assert!(!named(dirs), "{dirs:?}");
        }
        assert!(named(&["tools", "project"]) && named(&["nowhere"]));
        // The first one is for others to run and not for this user: the terminal goes on to the next.
        std::fs::set_permissions(tools.join("viewer"), std::fs::Permissions::from_mode(0o655)).unwrap();
        assert!(!named(&["tools", "project"]));
    }

    /// Whatever the file is called, it is one word, and no other word changes.
    #[test]
    fn a_name_is_never_read_as_anything_else() {
        let argv = words(&["nvim", "-c", "set nu", "{file}", "$HOME"]);
        for name in ["a b.sh", "it's \"q\".sh", "-rf", "$(touch x)", "`x`;y&z|w", "{file}", "*", "\u{e9}.md"] {
            let path = format!("/p/{name}");
            assert_eq!(fill(&argv, &path), words(&["nvim", "-c", "set nu", &path, "$HOME"]));
        }
        assert_eq!((program(&argv), program(&words(&["/usr/bin/less"]))), ("nvim", "less"));
    }
}

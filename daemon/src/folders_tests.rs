use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;

use super::{MOST, list};

/// A path to type: the folder's own path and what follows it.
fn typed(dir: &Path, rest: &str) -> String {
    format!("{}/{rest}", dir.display())
}

fn folders(dir: &Path, names: &[&str]) {
    for name in names {
        fs::create_dir(dir.join(name)).unwrap();
    }
}

#[test]
fn only_folders_are_listed_by_the_start_of_their_name() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    folders(dir, &["alpha", "Beta", "gamma"]);
    fs::write(dir.join("afile"), "x").unwrap();
    symlink(dir.join("alpha"), dir.join("alink")).unwrap();
    let at = |rest: &str| list(&typed(dir, rest), None);
    let all = at("");
    assert_eq!(all.folders, [typed(dir, "alpha"), typed(dir, "Beta"), typed(dir, "gamma")], "no file, no link");
    assert!(!all.more);
    assert_eq!(at("a").folders, [typed(dir, "alpha")], "a folder's start; not the file or the link");
    assert_eq!(at("b").folders, [typed(dir, "Beta")], "without regard to case");
    assert_eq!(at("GA").folders, [typed(dir, "gamma")]);
    assert!(at("alphab").folders.is_empty());
    assert!(at("alpha/").folders.is_empty(), "an empty folder");
}

#[test]
fn a_dot_folder_only_when_the_typed_name_starts_with_a_dot() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    folders(dir, &[".git", ".config", "src"]);
    assert_eq!(list(&typed(dir, ""), None).folders, [typed(dir, "src")]);
    assert_eq!(list(&typed(dir, "."), None).folders, [typed(dir, ".config"), typed(dir, ".git")]);
    assert_eq!(list(&typed(dir, ".g"), None).folders, [typed(dir, ".git")]);
    assert!(list(&typed(dir, "g"), None).folders.is_empty(), "the dot is part of the name");
}

#[test]
fn at_most_fifty_sorted_and_more_says_so() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let names: Vec<String> = (0..60).rev().map(|i| format!("d{i:02}")).collect();
    folders(dir, &names.iter().map(String::as_str).collect::<Vec<_>>());
    let got = list(&typed(dir, ""), None);
    let first: Vec<String> = (0..MOST).map(|i| typed(dir, &format!("d{i:02}"))).collect();
    assert_eq!(MOST, 50);
    assert_eq!(got.folders, first, "the first 50 in order");
    assert!(got.more);
    let exactly = list(&typed(dir, "d0"), None);
    assert_eq!(exactly.folders.len(), 10);
    assert!(!exactly.more, "all of them listed");
    for i in 50..60 {
        fs::remove_dir(dir.join(format!("d{i}"))).unwrap();
    }
    let fifty = list(&typed(dir, ""), None);
    assert_eq!((fifty.folders.len(), fifty.more), (50, false), "exactly 50 is not more");
}

#[test]
fn a_tilde_is_the_home_folder_and_stays_as_typed() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    folders(home, &["Projects", "Pictures", "music"]);
    folders(&home.join("Projects"), &["agentloft"]);
    assert_eq!(list("~", Some(home)).folders, ["~/music", "~/Pictures", "~/Projects"], "~ alone is ~/");
    assert_eq!(list("~/", Some(home)).folders, ["~/music", "~/Pictures", "~/Projects"]);
    assert_eq!(list("~/Pro", Some(home)).folders, ["~/Projects"]);
    assert_eq!(list("~/Projects/a", Some(home)).folders, ["~/Projects/agentloft"]);
    assert!(list("~/", None).folders.is_empty(), "no home folder");
    assert!(list("~other/", Some(home)).folders.is_empty(), "another person's ~");
    assert!(list("~other", Some(home)).folders.is_empty());
}

#[test]
fn what_cannot_be_listed_answers_none() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    folders(dir, &["open", "shut"]);
    folders(&dir.join("shut"), &["inside"]);
    fs::write(dir.join("afile"), "x").unwrap();
    fs::set_permissions(dir.join("shut"), fs::Permissions::from_mode(0o000)).unwrap();
    let none = |path: &str| {
        let got = list(path, Some(dir));
        assert!(got.folders.is_empty() && !got.more, "{path}: {got:?}");
    };
    none(&typed(dir, "shut/"));
    none(&typed(dir, "missing/"));
    none(&typed(dir, "afile/"));
    none("open/");
    none("open");
    none("");
    fs::set_permissions(dir.join("shut"), fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(list(&typed(dir, "shut/"), None).folders, [typed(dir, "shut/inside")], "the same folder, readable");
}

//! The test harness itself (`common`): what every daemon test stands on.

mod common;

use std::collections::HashSet;

use common::*;

/// Tests that start at the same moment get folders of their own: two daemons never share a data folder (the second
/// would find the first's socket and leave before saying where it listens).
#[test]
fn folders_made_at_once_are_distinct() {
    let threads = 16;
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(threads));
    let made: Vec<_> = (0..threads)
        .map(|_| {
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                Folder::new("harness")
            })
        })
        .collect();
    let folders: Vec<Folder> = made.into_iter().map(|t| t.join().unwrap()).collect();
    let paths: HashSet<_> = folders.iter().map(|f| f.0.clone()).collect();
    assert_eq!(paths.len(), threads, "folders shared: {:?}", folders.iter().map(|f| &f.0).collect::<Vec<_>>());
}

/// A test near a path limit gets the length it asked for, however short its tag and whatever the process id: the
/// length never rests on how many digits the id has.
#[test]
fn a_folder_has_the_length_asked() {
    for len in [40, 64, 80, 90] {
        let folder = Folder::of_length("x", len);
        assert_eq!(folder.0.as_os_str().len(), len, "{}", folder.0.display());
        assert!(folder.0.is_dir());
    }
}

/// The stand-in is judged by what cargo builds it from, never by when files changed: a file cargo does not build
/// from (its README, its own tests) changed after the build leaves it current; a changed source does not.
#[test]
fn the_stand_in_is_judged_by_what_it_is_built_from() {
    fn copy(from: &std::path::Path, to: &std::path::Path) {
        std::fs::create_dir_all(to).unwrap();
        for e in std::fs::read_dir(from).unwrap().flatten() {
            if e.file_name() == "target" {
                continue;
            }
            let (from, to) = (e.path(), to.join(e.file_name()));
            if from.is_dir() { copy(&from, &to) } else { std::fs::copy(&from, &to).map(|_| ()).unwrap() }
        }
    }
    let binary = stand_in();
    let folder = Folder::new("sources");
    // As in the repository: the workspace's lock two folders up.
    let sources = folder.0.join("testkit/stand-in-agent");
    copy(&stand_in_sources(), &sources);
    let lock = folder.0.join("Cargo.lock");
    std::fs::copy(stand_in_sources().join("../../Cargo.lock"), &lock).unwrap();

    std::fs::write(sources.join("README.md"), "changed after the build").unwrap();
    std::fs::create_dir_all(sources.join("tests")).unwrap();
    std::fs::write(sources.join("tests/later.rs"), "// a test written after the build").unwrap();
    // A file the system leaves beside the sources.
    std::fs::write(sources.join("src/.DS_Store"), "finder").unwrap();
    assert_eq!(stand_in_from(&binary, &sources), Ok(()), "a file it is not built from made it stale");

    // Its dependencies' versions are part of what it is built from.
    let locked = std::fs::read_to_string(&lock).unwrap();
    std::fs::write(&lock, format!("{locked}\n# a change\n")).unwrap();
    assert!(stand_in_from(&binary, &sources).is_err(), "a changed lock left it current");
    std::fs::write(&lock, locked).unwrap();
    assert_eq!(stand_in_from(&binary, &sources), Ok(()), "the lock as it was");

    let main = sources.join("src/main.rs");
    let text = std::fs::read_to_string(&main).unwrap();
    std::fs::write(&main, format!("{text}\n// a change\n")).unwrap();
    assert!(stand_in_from(&binary, &sources).is_err(), "a changed source left it current");
}

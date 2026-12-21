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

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

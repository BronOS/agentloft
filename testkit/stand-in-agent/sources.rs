// What the stand-in is built from, as one hash. Shared by its build script, which stamps the hash into the binary,
// and the daemon's tests, which compare it with the tree's (both `include!` this file): a binary built from other
// sources is found whatever the files' times say.

/// A hash of the files cargo builds the stand-in from (its `Cargo.toml`, `build.rs`, this file, the `.rs` files under
/// `src/` and the workspace's `Cargo.lock`), by their paths and bytes; FNV-1a, 64 bits. Nothing else under `src/`
/// (a `.DS_Store`) counts.
pub fn hash(dir: &std::path::Path) -> String {
    fn walk(dir: &std::path::Path, rel: &str, out: &mut Vec<(String, std::path::PathBuf)>) {
        for e in std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())).flatten() {
            let name = format!("{rel}/{}", e.file_name().to_string_lossy());
            if e.path().is_dir() {
                walk(&e.path(), &name, out);
            } else if name.ends_with(".rs") {
                out.push((name, e.path()));
            }
        }
    }
    let mut files: Vec<(String, std::path::PathBuf)> =
        ["Cargo.toml", "build.rs", "sources.rs"].iter().map(|f| (f.to_string(), dir.join(f))).collect();
    files.push(("Cargo.lock".to_string(), dir.join("../../Cargo.lock")));
    walk(&dir.join("src"), "src", &mut files);
    files.sort();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for (name, path) in files {
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        for b in name.bytes().chain([0]).chain((bytes.len() as u64).to_le_bytes()).chain(bytes) {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    format!("{h:016x}")
}

//! Credentials and the front door (foundations §2, "Principals"; ADR 0012). Every credential the daemon mints is 32
//! random bytes from the operating system, written as base64url; the daemon keeps only the SHA-256 of what a client
//! presents, and looks a caller up by that hash. No type here prints a secret: [`Secret`]'s `Debug` is redacted, so
//! a `{:?}` in a log line cannot leak one.

pub mod front_door;
pub mod pairing;
pub mod socket;
pub mod token_file;

use rand::TryRngCore;
use sha2::{Digest, Sha256};

/// How many random bytes a credential carries.
pub const SECRET_BYTES: usize = 32;

/// A freshly minted credential: the text handed out once (a link's fragment, a token file, a redeem answer) and the
/// hash the daemon keeps. The text never goes to a log, the store or an event.
pub struct Secret {
    text: String,
    hash: [u8; 32],
}

impl Secret {
    /// 32 bytes from the operating system's generator. A generator that fails mints nothing: the caller refuses.
    pub fn mint() -> Result<Secret, MintError> {
        let mut bytes = [0u8; SECRET_BYTES];
        rand::rngs::OsRng.try_fill_bytes(&mut bytes).map_err(|_| MintError)?;
        let text = base64url(&bytes);
        let hash = hash(&text);
        Ok(Secret { text, hash })
    }

    /// The text to hand out, once.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// The SHA-256 of the text, which is all the daemon keeps.
    pub fn hash(&self) -> [u8; 32] {
        self.hash
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// The operating system's generator failed; nothing was minted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MintError;

impl std::fmt::Display for MintError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the system's random generator failed")
    }
}

/// The hash a presented credential is looked up by. The text is hashed as given, never decoded, so a malformed
/// credential simply matches nothing.
pub fn hash(presented: &str) -> [u8; 32] {
    Sha256::digest(presented.as_bytes()).into()
}

/// Base64url without padding (RFC 4648 §5): safe in a URL fragment, a JSON string and a file.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// A private temporary folder for tests, removed on drop. Tests never touch the person's real data folder.
#[cfg(test)]
pub(crate) mod testdir {
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    pub struct TestDir(PathBuf);

    impl TestDir {
        /// A new folder at mode 0700 under the system's temp folder.
        pub fn new() -> TestDir {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let n = NEXT.fetch_add(1, Ordering::SeqCst);
            let mut tag = [0u8; 4];
            rand::fill(&mut tag);
            let name =
                format!("al-{}-{n}-{:02x}{:02x}{:02x}{:02x}", std::process::id(), tag[0], tag[1], tag[2], tag[3]);
            // Canonical, so a test comparing paths is not fooled by macOS's /var -> /private/var link.
            let base = std::env::temp_dir().canonicalize().expect("a temp folder");
            let path = base.join(name);
            std::fs::create_dir(&path).expect("a new test folder");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).expect("chmod");
            TestDir(path)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_the_rfc_vectors() {
        // RFC 4648 §10, unpadded.
        for (input, expected) in
            [("", ""), ("f", "Zg"), ("fo", "Zm8"), ("foo", "Zm9v"), ("foob", "Zm9vYg"), ("fooba", "Zm9vYmE")]
        {
            assert_eq!(base64url(input.as_bytes()), expected, "{input:?}");
        }
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8", "the URL-safe letters");
    }

    #[test]
    fn a_secret_is_43_url_safe_characters_and_hashes_to_its_hash() {
        let s = Secret::mint().unwrap();
        assert_eq!(s.text().len(), 43);
        assert!(s.text().bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{}", s.text());
        assert_eq!(hash(s.text()), s.hash());
    }

    #[test]
    fn two_secrets_differ() {
        assert_ne!(Secret::mint().unwrap().text(), Secret::mint().unwrap().text());
    }

    #[test]
    fn debug_never_shows_the_secret() {
        let s = Secret::mint().unwrap();
        let shown = format!("{s:?}");
        assert!(!shown.contains(s.text()), "{shown}");
    }
}

//! A file's bytes on their way to a window: what a token for reading stands for, and the body that is sent.

use std::fs::File;
use std::io;
use std::path::PathBuf;

use agentloft_protocol::FileId;
use axum::body::{Body, Bytes};
use futures_util::StreamExt;

use crate::files::{self, Mark};
use crate::outbox::Outbox;
use crate::plugins::ports::Fence;

/// One read of an open file, as `files.read` answered it.
#[derive(Debug, Clone)]
pub struct Reading {
    pub file: FileId,
    /// The pane's: once it shows another file, this is read no more.
    pub generation: u32,
    /// The project's folder, and the file's path in it.
    pub folder: PathBuf,
    pub path: String,
    pub mark: Mark,
    /// How many bytes, from the start.
    pub length: u64,
}

impl Reading {
    /// Opens the file, through the fence as at every lookup. `None` when it cannot be read or is not what was told of
    /// it any more. Blocking.
    pub fn open(&self, fence: &dyn Fence) -> Option<File> {
        let root = files::root(fence, &self.folder).ok()?;
        let file = files::open(&root, &self.path).ok()?;
        self.mark.holds(&Mark::of(&file).ok()?).then_some(file)
    }
}

/// `body`, the `length` bytes of `file`, for as long as the connection of `outbox` lives and the file holds: a device
/// that is removed gets no more of it, and a file that changed on the way ends as a broken answer, never a whole one.
pub fn guarded(body: Body, file: File, mark: Mark, length: u64, outbox: Outbox) -> Body {
    let broken = |why: &str| Some((Err::<Bytes, _>(io::Error::other(why.to_string())), None));
    let state = Some((body.into_data_stream(), file, mark, length, outbox));
    Body::from_stream(futures_util::stream::unfold(state, move |state| async move {
        let (mut body, file, mark, left, outbox) = state?;
        if left == 0 {
            return None;
        }
        let chunk = tokio::select! {
            biased;
            () = outbox.closed() => return broken("the connection it was asked on ended"),
            chunk = body.next() => chunk,
        };
        let Some(Ok(chunk)) = chunk else { return broken("the file could not be read to its end") };
        let left = left.saturating_sub(chunk.len() as u64);
        if left == 0 && !Mark::of(&file).is_ok_and(|now| mark.holds(&now)) {
            return broken("the file changed while it was read");
        }
        Some((Ok(chunk), Some((body, file, mark, left, outbox))))
    }))
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;
    use crate::state::{fake_state, owner};
    use crate::terminal::fake::FakeScript;

    fn outbox() -> Outbox {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        Outbox::new(owner(), s, crate::outbox::Limits::default())
    }

    /// A file on the disk, its mark, and a body of the two chunks given.
    fn sent(chunks: [&'static str; 2], out: &Outbox) -> (tempfile::NamedTempFile, axum::body::BodyDataStream) {
        let mut disk = tempfile::NamedTempFile::new().unwrap();
        disk.write_all(chunks.concat().as_bytes()).unwrap();
        let file = disk.reopen().unwrap();
        let mark = Mark::of(&file).unwrap();
        let length = mark.size;
        let body = Body::from_stream(futures_util::stream::iter(chunks.map(|c| Ok::<_, io::Error>(Bytes::from(c)))));
        (disk, guarded(body, file, mark, length, out.clone()).into_data_stream())
    }

    #[tokio::test]
    async fn a_body_comes_whole() {
        let (_disk, mut body) = sent(["one", "two"], &outbox());
        assert_eq!(body.next().await.unwrap().unwrap(), "one");
        assert_eq!(body.next().await.unwrap().unwrap(), "two");
        assert!(body.next().await.is_none());
    }

    #[tokio::test]
    async fn a_body_breaks_off_when_its_connection_ends() {
        let out = outbox();
        let (_disk, mut body) = sent(["one", "two"], &out);
        assert!(body.next().await.unwrap().is_ok());
        out.close(4403.into(), "access removed");
        assert!(body.next().await.unwrap().is_err());
        assert!(body.next().await.is_none());
    }

    #[tokio::test]
    async fn a_file_changed_on_the_way_never_arrives_whole() {
        let (disk, mut body) = sent(["one", "two"], &outbox());
        assert!(body.next().await.unwrap().is_ok());
        std::fs::write(disk.path(), "x").unwrap();
        assert!(body.next().await.unwrap().is_err());
        // One that only grew is what it was, up to there.
        let (disk, mut body) = sent(["one", "two"], &outbox());
        std::fs::OpenOptions::new().append(true).open(disk.path()).unwrap().write_all(b"three").unwrap();
        assert!(body.next().await.unwrap().is_ok() && body.next().await.unwrap().is_ok());
    }
}

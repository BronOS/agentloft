//! A file's bytes on their way to a window: what a token for reading stands for, and the body that is sent.

use std::fs::File;
use std::io;
use std::sync::Weak;

use agentloft_protocol::FileId;
use axum::body::{Body, Bytes};
use futures_util::StreamExt;

use crate::files::allowed::Spot;
use crate::files::{self, Digest, Mark};
use crate::outbox::Outbox;
use crate::plugins::ports::Fence;
use crate::state::State;

/// One read of an open file, as `files.read` answered it, or of a picture near it (`files.picture`).
#[derive(Debug, Clone)]
pub struct Reading {
    pub file: FileId,
    /// The pane's: once it shows another file, this is read no more.
    pub generation: u32,
    /// The pane's file, as the pane has it.
    pub path: String,
    /// Where the file is that is read: the pane's, or the picture.
    pub spot: Spot,
    pub mark: Mark,
    /// How many bytes, from the start.
    pub length: u64,
    /// Of those bytes.
    pub digest: [u8; 32],
    /// Of a picture alone, which is given out only while the plugin whose page asked is on: for whether it is.
    pub page: Option<Weak<State>>,
}

impl Reading {
    /// Opens the file, through the fence as at every lookup. `None` when it cannot be read or is not what was told of
    /// it any more, as far as its mark says; its bytes are checked as they are sent ([`guarded`]). Blocking.
    pub fn open(&self, fence: &dyn Fence) -> Option<File> {
        let root = self.spot.root(fence).ok()?;
        let file = files::open(&root, &self.spot.path).ok()?;
        self.mark.holds(&Mark::of(&file).ok()?).then_some(file)
    }
}

/// `body`, the bytes of `reading` out of `file`, for as long as the connection of `outbox` lives, `gives` says that they
/// may be read ([`super::Transfers::gives`]) and the file holds: a device that is removed gets no more of it, nor does
/// anybody of a folder that was taken back or a picture whose page's plugin was turned off, and a file that changed on the way ends as a broken answer, never a whole one.
/// The last chunk goes out only once all of them are the very bytes that were told of.
pub fn guarded(
    body: Body,
    file: File,
    reading: Reading,
    outbox: Outbox,
    gives: impl Fn(&Reading) -> bool + Send + 'static,
) -> Body {
    let broken = |why: &str| Some((Err::<Bytes, _>(io::Error::other(why.to_string())), None));
    let left = reading.length;
    let state = Some((body.into_data_stream(), file, reading, Digest::default(), left, outbox, gives));
    Body::from_stream(futures_util::stream::unfold(state, move |state| async move {
        let (mut body, file, reading, mut sent, left, outbox, gives) = state?;
        if left == 0 {
            return None;
        }
        let chunk = tokio::select! {
            biased;
            () = outbox.closed() => return broken("the connection it was asked on ended"),
            chunk = body.next() => chunk,
        };
        let Some(Ok(chunk)) = chunk else { return broken("the file could not be read to its end") };
        if !gives(&reading) {
            return broken("it may not be read any more");
        }
        sent.feed(&chunk);
        let left = left.saturating_sub(chunk.len() as u64);
        let holds = || Mark::of(&file).is_ok_and(|now| reading.mark.holds(&now));
        if left == 0 && !(sent.without(0) == reading.digest && holds()) {
            return broken("the file changed while it was read");
        }
        Some((Ok(chunk), Some((body, file, reading, sent, left, outbox, gives))))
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

    /// A file on the disk that was told of as "onetwo", and a body of the two chunks given.
    fn sent(chunks: [&'static str; 2], out: &Outbox) -> (tempfile::NamedTempFile, axum::body::BodyDataStream) {
        sent_while(chunks, out, |_| true)
    }

    fn sent_while(
        chunks: [&'static str; 2],
        out: &Outbox,
        gives: impl Fn(&Reading) -> bool + Send + 'static,
    ) -> (tempfile::NamedTempFile, axum::body::BodyDataStream) {
        let mut disk = tempfile::NamedTempFile::new().unwrap();
        disk.write_all(b"onetwo").unwrap();
        let file = disk.reopen().unwrap();
        let mark = Mark::of(&file).unwrap();
        let mut told = Digest::default();
        told.feed(b"onetwo");
        let (length, digest) = (mark.size, told.without(0));
        let spot = Spot::inside("/".as_ref(), "a");
        let reading =
            Reading { file: FileId(1), generation: 1, path: "a".into(), spot, mark, length, digest, page: None };
        let body = Body::from_stream(futures_util::stream::iter(chunks.map(|c| Ok::<_, io::Error>(Bytes::from(c)))));
        (disk, guarded(body, file, reading, out.clone(), gives).into_data_stream())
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
    async fn a_body_breaks_off_when_it_may_not_be_read_any_more() {
        let may = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let asked = may.clone();
        let gives = move |_: &Reading| asked.load(std::sync::atomic::Ordering::Relaxed);
        let (_disk, mut body) = sent_while(["one", "two"], &outbox(), gives);
        assert!(body.next().await.unwrap().is_ok());
        may.store(false, std::sync::atomic::Ordering::Relaxed);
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
        // One written anew is not, though it is longer: its bytes are others, all of them or from some point on.
        for chunks in [["new", "txt"], ["one", "txt"]] {
            let (disk, mut body) = sent(chunks, &outbox());
            std::fs::write(disk.path(), chunks.concat() + ", and longer").unwrap();
            assert!(body.next().await.unwrap().is_ok());
            assert!(body.next().await.unwrap().is_err(), "{chunks:?}");
            assert!(body.next().await.is_none());
        }
    }
}

//! Files' bytes over HTTP (ADRs 0014, 0058): a window asks for a token on its socket, and fetches or sends the bytes
//! with it: `GET /d/<token>` for a file open in a project, a picture near it or a download, `PUT /u/<token>` for the
//! text of a save, a piece of an upload or a picture added beside a file. A plugin's picture (ADR 0074) goes by `/d/`
//! as well.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use agentloft_protocol::{Capability, FileId, FileInfo, FileSaved, PictureAdded, Target, WireError, is_invisible};
use tokio::time::Instant;

use crate::auth::front_door::Place;
use crate::files::watch::Watching;
use crate::files::{allowed, openers};
use crate::outbox::Outbox;
use crate::plugins::pictures::PictureFile;
use crate::plugins::ports::Fence;
use crate::ports::{Fanout, FilePanes, Folders, SaveTemps};
use crate::router::ConnectionId;
use crate::state::State;

pub mod download;
pub mod drops;
pub mod own;
pub mod read;
pub mod replaced;
pub mod tokens;
pub mod upload;
pub mod write;
mod zip;

use own::{Kept, OwnReading, OwnWriting};
use read::Reading;
use tokens::{Held, Tokens};
use upload::Adding;
use write::Writing;

/// The pictures one window may be about to fetch: a page that lists every plugin asks for all of them at once.
const PICTURES_PER_CONNECTION: usize = 512;

/// A sign in a name that nobody sees, or that turns the text around it: never shown, written or typed as it is.
pub(crate) fn unseen(c: char) -> bool {
    c.is_control() || is_invisible(c)
}

pub struct Transfers {
    pub fence: Arc<dyn Fence>,
    panes: Arc<dyn FilePanes>,
    folders: Arc<dyn Folders>,
    temps: Arc<dyn SaveTemps>,
    pub watching: Watching,
    reads: Tokens<Reading>,
    /// Pictures near open files: a page that shows many leaves the other files' reads their places.
    near: Tokens<Reading>,
    writes: Tokens<Writing>,
    adding: Tokens<Adding>,
    own_reads: Tokens<OwnReading>,
    own_writes: Tokens<OwnWriting>,
    /// Each a file that is read whole, and only when its request comes.
    pub pictures: Tokens<PictureFile>,
    pub downloads: download::Downloads,
    pub uploads: upload::Uploads,
    pub drops: drops::Drops,
    saves: AtomicU32,
    pub replaced: replaced::Replaced,
}

/// Whether the holder may still use the file, and the pane still shows it, under this name: one that moved on takes its
/// tokens with it.
fn stands(panes: &dyn FilePanes, outbox: &Outbox, file: FileId, generation: u32, path: &str) -> bool {
    let shown = panes.file(file).is_some_and(|f| f.generation == generation && f.path == path);
    shown && !outbox.is_closed() && outbox.may(Capability::FileUse, &Target::File(file))
}

impl Transfers {
    pub fn new(
        fence: Arc<dyn Fence>,
        panes: Arc<dyn FilePanes>,
        folders: Arc<dyn Folders>,
        temps: Arc<dyn SaveTemps>,
        fanout: Arc<dyn Fanout>,
    ) -> Transfers {
        let watching = Watching::new(fence.clone(), panes.clone(), fanout);
        let saves = AtomicU32::new(1);
        let uploads = upload::Uploads::new(fence.clone(), temps.clone());
        Transfers {
            fence,
            panes,
            folders,
            temps,
            watching,
            reads: Tokens::default(),
            near: Tokens::default(),
            writes: Tokens::default(),
            adding: Tokens::default(),
            own_reads: Tokens::at_most(own::READS),
            own_writes: Tokens::default(),
            pictures: Tokens::at_most(PICTURES_PER_CONNECTION),
            downloads: Default::default(),
            uploads,
            drops: Default::default(),
            saves,
            replaced: Default::default(),
        }
    }

    /// A token for `reading`, for the caller on `connection`.
    pub fn offer(&self, connection: ConnectionId, outbox: &Outbox, reading: Reading) -> Result<String, WireError> {
        self.reads.mint(connection, outbox, reading, Instant::now())
    }

    /// Whether the window on `connection` may be given one more picture near an open file.
    pub fn room_near(&self, connection: ConnectionId) -> Result<(), WireError> {
        self.near.room(connection, Instant::now())
    }

    /// [`Transfers::offer`], of a picture near an open file.
    pub fn offer_near(&self, at: ConnectionId, outbox: &Outbox, picture: Reading) -> Result<String, WireError> {
        self.near.mint(at, outbox, picture, Instant::now())
    }

    /// A token for `writing`, for the caller on `connection`.
    pub fn expect(&self, connection: ConnectionId, outbox: &Outbox, writing: Writing) -> Result<String, WireError> {
        self.writes.mint(connection, outbox, writing, Instant::now())
    }

    /// A token for a picture to add, for the caller on `connection`.
    pub fn expect_picture(&self, at: ConnectionId, outbox: &Outbox, adding: Adding) -> Result<String, WireError> {
        self.adding.mint(at, outbox, adding, Instant::now())
    }

    /// Spends a token for a picture brought from `place`.
    pub fn take_picture(&self, token: &str, place: Place) -> Option<Held<Adding>> {
        let held = self.adding.take(token, place, Instant::now())?;
        self.shows(&held.outbox, &held.of.file).then_some(held)
    }

    /// Saves the picture whose bytes came for a token. `None`: it is good for nothing any more, and nothing was saved.
    /// Blocking.
    pub fn add_picture(&self, held: &Held<Adding>, bytes: &[u8]) -> Option<Result<PictureAdded, WireError>> {
        let (panes, outbox, adding) = (self.panes.clone(), held.outbox.clone(), held.of.clone());
        let may = Arc::new(move || {
            let file = &adding.file;
            // The plugin may have been removed or turned off, or show its files only, since the token was given.
            let state = adding.state.upgrade();
            let writes = || state.is_some_and(|s| openers::page_writes(&s.plugins, &file.project, &file.opener));
            stands(&*panes, &outbox, file.id, file.generation, &file.path) && writes()
        });
        let done = may().then(|| self.uploads.add_picture(held, may.clone(), bytes))?;
        // It may have ended between two looks at it.
        (done.is_ok() || may()).then_some(done)
    }

    /// [`Transfers::offer`], of a file a plugin keeps itself.
    pub fn offer_own(&self, at: ConnectionId, outbox: &Outbox, file: &FileInfo, of: Kept) -> Result<String, WireError> {
        self.own_reads.mint(at, outbox, OwnReading { file: file.clone(), of }, Instant::now())
    }

    pub fn expect_own(&self, at: ConnectionId, outbox: &Outbox, writing: OwnWriting) -> Result<String, WireError> {
        self.own_writes.mint(at, outbox, writing, Instant::now())
    }

    pub fn take_own(&self, token: &str, place: Place) -> Option<Kept> {
        let held = self.own_reads.take(token, place, Instant::now())?;
        self.shows(&held.outbox, &held.of.file).then_some(held.of.of)
    }

    pub fn take_own_write(&self, token: &str, place: Place) -> Option<Held<OwnWriting>> {
        let held = self.own_writes.take(token, place, Instant::now())?;
        self.shows(&held.outbox, &held.of.file).then_some(held)
    }

    /// Whether the pane still shows the file, for one who may use it.
    pub fn shows(&self, outbox: &Outbox, file: &FileInfo) -> bool {
        self.stands(outbox, file.id, file.generation, &file.path)
    }

    /// A save's number, unlike any other since the daemon started.
    pub fn next_save(&self) -> u32 {
        self.saves.fetch_add(1, Ordering::Relaxed)
    }

    fn stands(&self, outbox: &Outbox, file: FileId, generation: u32, path: &str) -> bool {
        stands(&*self.panes, outbox, file, generation, path)
    }

    /// Spends a token for reading brought from `place`; `true` with that of a picture near an open file.
    pub fn take(&self, token: &str, place: Place) -> Option<(Held<Reading>, bool)> {
        let now = Instant::now();
        let file = self.reads.take(token, place, now).map(|held| (held, false));
        let (held, near) = file.or_else(|| self.near.take(token, place, now).map(|held| (held, true)))?;
        let stands = self.stands(&held.outbox, held.of.file, held.of.generation, &held.of.path);
        (stands && self.gives(&held.of)).then_some((held, near))
    }

    /// Whether what `reading` is of may still be read: its pane shows that file, and neither its folder was taken back
    /// nor, for a picture, that of the file it is near, or the plugin of the page turned off. Asked for each chunk that is sent.
    pub fn gives(&self, reading: &Reading) -> bool {
        let file = self.panes.file(reading.file).filter(|f| f.generation == reading.generation);
        file.is_some_and(|f| {
            let allowed = self.folders.folders_of(&f.project);
            let on = |s: Arc<State>| openers::page(&s.plugins, &f.project, &f.opener).is_some();
            let page = reading.page.as_ref().is_none_or(|state| state.upgrade().is_some_and(on));
            page && reading.spot.still(&allowed) && allowed::asks(&allowed, &f.path).is_none()
        })
    }

    /// Spends a token for writing brought from `place`.
    pub fn take_write(&self, token: &str, place: Place) -> Option<Held<Writing>> {
        let held = self.writes.take(token, place, Instant::now())?;
        self.still(&held).then_some(held)
    }

    fn still(&self, held: &Held<Writing>) -> bool {
        let FileInfo { id, generation, path, .. } = &held.of.file;
        self.stands(&held.outbox, *id, *generation, path)
    }

    /// Saves the text that came for a token. `None`: it took so long that the token is good for nothing any more.
    /// Blocking.
    pub fn write(&self, held: &Held<Writing>, text: &str) -> Option<Result<FileSaved, WireError>> {
        self.still(held).then(|| {
            let path = held.of.spot.folder.join(&held.of.spot.path);
            let before = replaced::id_at(&path);
            let done = held.of.write(&*self.fence, &*self.temps, &self.watching, text);
            if let (Ok(_), Some(before), Some(after)) = (&done, before, replaced::id_at(&path)) {
                self.replaced.saved(before, after);
            }
            done
        })
    }

    /// Removes what the saves and uploads of an earlier run left. Called once, before the first save; it works on its own.
    pub fn sweep_left(&self) {
        let left = self.temps.temps_left();
        if left.is_empty() {
            return;
        }
        let (fence, temps) = (self.fence.clone(), self.temps.clone());
        tokio::task::spawn_blocking(move || crate::files::save::sweep(&*fence, &*temps, left));
    }

    pub fn disconnected(&self, connection: ConnectionId) {
        self.reads.forget(connection);
        self.near.forget(connection);
        self.writes.forget(connection);
        self.adding.forget(connection);
        self.own_reads.forget(connection);
        self.own_writes.forget(connection);
        self.pictures.forget(connection);
        self.downloads.disconnected(connection);
        self.uploads.disconnected(connection);
    }
}

//! A picture pasted or dropped on a file's page (ADR 0079), on its way into `images/` beside that file. Core says where
//! it goes: the page gives the bytes, and a wish for a name. It is an upload of one file whose bytes are all there when
//! it begins, so its temporary file, a name that is taken, and a folder that is moved away meanwhile are an upload's
//! ([`super`]).

use std::path::Path;
use std::sync::{PoisonError, Weak};

use agentloft_protocol::{FileInfo, FilePictureType, PictureAdded};

use super::*;
use crate::files::beside::{Near, PICTURE_MAX, by_bytes};
use crate::state::State as Daemon;

/// The folder beside the file.
const IMAGES: &str = "images";
/// What a picture is called when nothing is left of the name it was to have.
const UNNAMED: &str = "picture";
/// How often its place is looked for again when others change it in that very moment.
const TRIES: usize = 3;
/// The endings a wish for a name may have, which are not part of the name.
const ENDINGS: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"];

/// One picture, as `files.addPicture` was asked for it.
#[derive(Debug, Clone)]
pub struct Adding {
    /// The pane as it was then: once it shows another file, this is written no more.
    pub file: FileInfo,
    /// Its project's folder.
    pub root: PathBuf,
    pub name: String,
    /// In bytes.
    pub size: u32,
    /// What opens the file is a plugin that is not agentloft's own.
    pub foreign: bool,
    /// For whether that opener may still write, when the bytes are there.
    pub state: Weak<Daemon>,
}

/// Where a picture goes.
struct Target {
    /// With no link in it.
    folder: RelPath,
    /// `images` is there, and is `folder`; else `folder` is the file's own, and `images` is made in it.
    there: bool,
}

impl Target {
    /// Where `images` leads, or is made.
    fn images(&self) -> RelPath {
        if self.there { self.folder.clone() } else { self.folder.join(OsStr::new(IMAGES)) }
    }
}

impl Adding {
    /// Refuses a picture that has no chance, before its bytes are sent. Blocking.
    pub fn may_begin(&self, fence: &dyn Fence) -> Result<(), WireError> {
        if self.size == 0 {
            return Err(WireError::new(ErrorCode::BadParams, "that is no picture"));
        }
        if u64::from(self.size) > PICTURE_MAX {
            let why = format!("a picture is saved up to {} MB", PICTURE_MAX >> 20);
            return Err(WireError::new(ErrorCode::Refused, why).because(Refusal::TooBig.reason()));
        }
        self.target(fence).map(drop)
    }

    fn target(&self, fence: &dyn Fence) -> Result<Target, WireError> {
        // One outside the project was opened to be shown, and its folder is not for more files.
        if Path::new(&self.file.path).is_absolute() {
            let why = "pictures are saved only beside a file of the project";
            return Err(WireError::new(ErrorCode::Refused, why).because(Refusal::Outside.reason()));
        }
        let root = files::root(fence, &self.root)?;
        self.folder(fence, &root).map_err(|why| {
            let refused = |why: &str| WireError::new(ErrorCode::Refused, why);
            match why {
                Refusal::Denied => refused("nothing goes into that folder from outside").because(why.reason()),
                Refusal::Outside | Refusal::Loop => {
                    refused("the folder images beside the file leads out of the project").because("outside")
                }
                Refusal::NotDir => {
                    WireError::new(ErrorCode::Failed, "something else is called images there").because(why.reason())
                }
                why => Why::from(why).wire(),
            }
        })
    }

    fn folder(&self, fence: &dyn Fence, root: &Root) -> Result<Target, Refusal> {
        let (beside, _) =
            RelPath::parse(&self.file.path)?.split_leaf().map(|(f, l)| (f, l.to_owned())).ok_or(Refusal::BadPath)?;
        let dir = root.open_at(&beside, DIR)?;
        if dir.real != beside {
            // A link took the place of a folder on the way.
            return Err(Refusal::Stale);
        }
        let images = beside.join(OsStr::new(IMAGES));
        let target = match lstat_at(dir.fd.as_fd(), OsStr::new(IMAGES))?.as_ref().map(kind_of) {
            None => Target { folder: beside, there: false },
            Some(Kind::Dir) => Target { folder: images.clone(), there: true },
            // One that stays in the project, by the rule by which the page is shown what is in it.
            Some(Kind::Link) => {
                let near = Near::of(fence, &self.root, &[], &self.file.path);
                let folder = near.folder(&self.root.join(&self.file.path).with_file_name(IMAGES))?;
                if root.open_at(&folder, DIR)?.real != folder {
                    return Err(Refusal::Stale);
                }
                Target { folder, there: true }
            }
            Some(Kind::File | Kind::Other) => return Err(Refusal::NotDir),
        };
        root.refuse_never(&images)?;
        match may_go(&target.folder, self.foreign) {
            true => Ok(target),
            false => Err(Refusal::Denied),
        }
    }
}

impl Uploads {
    /// Saves a picture whose bytes are all there. `may` is asked again until it has its place, and then the bytes are
    /// there whole or nothing is, nor a folder made for them. Blocking.
    pub fn add_picture(
        &self,
        held: &Held<Adding>,
        may: Arc<dyn Fn() -> bool + Send + Sync>,
        bytes: &[u8],
    ) -> Result<PictureAdded, WireError> {
        self.add_picture_by(held, may, bytes, &mut |_| {})
    }

    pub(super) fn add_picture_by(
        &self,
        held: &Held<Adding>,
        may: Arc<dyn Fn() -> bool + Send + Sync>,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<PictureAdded, WireError> {
        let adding = &held.of;
        if bytes.len() as u64 != u64::from(adding.size) {
            return Err(Why::Size.wire());
        }
        let kind = by_bytes(bytes).ok_or_else(|| {
            let why = "only a PNG, JPEG, GIF, WebP or AVIF picture is saved here";
            WireError::new(ErrorCode::Refused, why).because("notPicture")
        })?;
        // One at a time: two that make the folder at once would only get into each other's way.
        // It guards nothing that a panic could leave half done.
        let _alone = self.0.pictures.lock().unwrap_or_else(PoisonError::into_inner);
        let leaf = called(&adding.name, kind);
        for _ in 1..TRIES {
            match self.add_to(adding.target(&*self.0.fence)?, held, &may, &leaf, bytes, step) {
                // Something took the name `images`, or its place, after the look: where it goes is looked at again.
                Err(Why::Moved) => {}
                done => return done.map_err(Why::wire),
            }
        }
        self.add_to(adding.target(&*self.0.fence)?, held, &may, &leaf, bytes, step).map_err(Why::wire)
    }

    fn add_to(
        &self,
        target: Target,
        held: &Held<Adding>,
        may: &Arc<dyn Fn() -> bool + Send + Sync>,
        leaf: &str,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<PictureAdded, Why> {
        let adding = &held.of;
        // `images` may be a link that is turned while the bytes are written: the picture would be where it led before, and
        // the file link to nothing.
        let leads = {
            let (images, adding, fence) = (target.images(), adding.clone(), self.0.fence.clone());
            move || adding.target(&*fence).is_ok_and(|now| now.images() == images)
        };
        let still = may.clone();
        let Target { folder, there } = target;
        let path = if there { leaf.to_string() } else { format!("{IMAGES}/{leaf}") };
        let names = clean(&path, adding.foreign).map_err(|why| Why::Failed(why.into()))?;
        let item = Item {
            names,
            from: None,
            size: AtomicU64::new(bytes.len() as u64),
            seen: None,
            replace: AtomicBool::new(false),
            state: Mutex::new(State::New),
        };
        let what = For::Project(adding.file.project.clone());
        let may_go = Arc::new(move || leads() && still());
        let into = Into { root: adding.root.clone(), folder, what, foreign: adding.foreign, exact: true, may: may_go };
        // In no book: it begins and ends here.
        let upload = Upload::new(0, held.connection, into, false, vec![item]);
        let done = self.0.take_whole(&upload, &held.outbox, bytes, step);
        let placed = match &*lock_of(&upload.items[0].state) {
            State::Placed(real) => Some(real.clone()),
            _ => None,
        };
        self.0.settle(&upload, false);
        // It ended, though it may go on: `images` leads elsewhere.
        done.map_err(|why| if why == Why::Ended && may() { Why::Moved } else { why })?;
        let placed = placed.ok_or(Why::Ended)?;
        let leaf = placed.names().last().map(|name| name.to_string_lossy()).unwrap_or_default();
        // The folder is called as the file links to it, wherever that leads.
        Ok(PictureAdded { path: format!("{IMAGES}/{leaf}") })
    }
}

impl Inner {
    fn take_whole(
        &self,
        upload: &Upload,
        outbox: &Outbox,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<(), Why> {
        let mut at = 0;
        for piece in bytes.chunks(UPLOAD_PIECE_MAX as usize) {
            self.take_in(upload, &upload.items[0], outbox, at, piece, step)?;
            at += piece.len() as u64;
        }
        Ok(())
    }
}

/// The name a picture gets for the wish `name`: the last part of it, with what is not seen as `_`, no dot in front,
/// which would hide it, and the ending of the picture it is. Short enough for the disk.
fn called(name: &str, kind: FilePictureType) -> String {
    let endings: &[&str] = match kind {
        FilePictureType::Png => &["png"],
        FilePictureType::Jpeg => &["jpg", "jpeg"],
        FilePictureType::Gif => &["gif"],
        FilePictureType::Webp => &["webp"],
        FilePictureType::Avif => &["avif"],
        FilePictureType::Svg => &["svg"],
    };
    let name = seen(name.rsplit(['/', '\\']).next().unwrap_or_default());
    let (stem, had) = match name.rsplit_once('.') {
        Some((stem, end)) if ENDINGS.contains(&end.to_ascii_lowercase().as_str()) => (stem, end),
        _ => (name.as_str(), ""),
    };
    let end = if endings.contains(&had.to_ascii_lowercase().as_str()) { had } else { endings[0] };
    let mut stem = stem.trim_matches(|c: char| c == '.' || c.is_whitespace());
    while stem.len() + 1 + end.len() > NAME_BYTES {
        stem = &stem[..stem.floor_char_boundary(stem.len() - 1)];
    }
    format!("{}.{end}", if stem.is_empty() { UNNAMED } else { stem })
}

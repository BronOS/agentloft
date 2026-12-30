//! A picture pasted or dropped on a file's page (ADR 0079), on its way into `images/` beside that file. Core says where
//! it goes: the page gives the bytes, and a wish for a name. It is an upload of one file whose bytes are all there when
//! it begins, so its temporary file, a name that is taken, and a folder that is moved away meanwhile are an upload's
//! ([`super`]).

use std::path::Path;
use std::sync::PoisonError;

use agentloft_protocol::{FileInfo, FilePictureType, PictureAdded};

use super::*;
use crate::files::beside::{PICTURE_MAX, by_bytes};

/// The folder beside the file.
const IMAGES: &str = "images";
/// What a picture is called when nothing is left of the name it was to have.
const UNNAMED: &str = "picture";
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
}

/// Where a picture goes.
struct Target {
    /// With no link in it.
    folder: RelPath,
    /// `images` is there, and is `folder`; else `folder` is the file's own, and `images` is made in it.
    there: bool,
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
        self.folder(&root).map_err(|why| {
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

    fn folder(&self, root: &Root) -> Result<Target, Refusal> {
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
            // One that stays in the project.
            Some(Kind::Link) => Target { folder: root.open_at(&images, DIR)?.real, there: true },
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
        let adding = &held.of;
        if bytes.len() as u64 != u64::from(adding.size) {
            return Err(Why::Size.wire());
        }
        let kind = by_bytes(bytes).ok_or_else(|| {
            let why = "only a PNG, JPEG, GIF, WebP or AVIF picture is saved here";
            WireError::new(ErrorCode::Refused, why).because("notPicture")
        })?;
        // One at a time: of two that make the folder at once, one would get a folder with a number.
        // It guards nothing that a panic could leave half done.
        let _alone = self.0.pictures.lock().unwrap_or_else(PoisonError::into_inner);
        let Target { folder, there } = adding.target(&*self.0.fence)?;
        let leaf = called(&adding.name, kind);
        let path = if there { leaf } else { format!("{IMAGES}/{leaf}") };
        let names = clean(&path, adding.foreign).map_err(|why| WireError::new(ErrorCode::Refused, why))?;
        let item = Item {
            names,
            from: None,
            size: AtomicU64::new(bytes.len() as u64),
            seen: None,
            replace: AtomicBool::new(false),
            state: Mutex::new(State::New),
        };
        let what = For::Project(adding.file.project.clone());
        let into = Into { root: adding.root.clone(), folder, what, foreign: adding.foreign, may };
        // In no book: it begins and ends here.
        let upload = Upload::new(0, held.connection, into, false, vec![item]);
        let done = self.0.take_whole(&upload, &held.outbox, bytes);
        let placed = match &*lock_of(&upload.items[0].state) {
            State::Placed(real) => Some(real.clone()),
            _ => None,
        };
        self.0.settle(&upload, false);
        done.map_err(Why::wire)?;
        let placed = placed.ok_or_else(|| Why::Ended.wire())?;
        let mut names = placed.names().iter().rev().map(|name| name.to_string_lossy());
        let leaf = names.next().unwrap_or_default();
        // One that was there is called as the file links to it, wherever that leads: also to the project's own folder,
        // which has no name. One made just now is called what it got.
        let images = if there { IMAGES.into() } else { names.next().unwrap_or_default() };
        Ok(PictureAdded { path: format!("{images}/{leaf}") })
    }
}

impl Inner {
    fn take_whole(&self, upload: &Upload, outbox: &Outbox, bytes: &[u8]) -> Result<(), Why> {
        let mut at = 0;
        for piece in bytes.chunks(UPLOAD_PIECE_MAX as usize) {
            self.take_in(upload, &upload.items[0], outbox, at, piece, &mut |_| {})?;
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

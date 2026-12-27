use std::sync::Arc;

use agentloft_protocol::{LayoutRefusal, Leaf};

use super::*;
use crate::files::allowed::Allowed;
use crate::ports::{Folders as _, Layouts as _, Projects as _};

fn new(project: &ProjectId, address: &str, place: PagePlace, by: Option<u32>) -> NewPage {
    let opened_by = by.map(TerminalId);
    let opener = opened_by.map_or(Opener::Shell, |terminal| Opener::Agent { terminal });
    NewPage { project: project.clone(), address: address.into(), place, opened_by, opener }
}

fn clock() -> Arc<dyn crate::ports::Clock> {
    Arc::new(crate::ports::SystemClock)
}

#[test]
fn a_page_and_its_place_survive_a_restart_and_its_load_does_not() {
    let (data, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    std::os::unix::fs::PermissionsExt::set_mode(&mut data.path().metadata().unwrap().permissions(), 0o700);
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let p = d.add(work.path().to_path_buf()).unwrap().id;
    let panel = d.open_page(new(&p, "mock/a.html", PagePlace::Panel, Some(3))).unwrap();
    let tab = d.open_page(new(&p, "https://a.test/", PagePlace::Tab, None)).unwrap();
    let went = |loads| PageChange::Went { loads, address: None, title: Some("A".into()), state: PageState::Loaded };
    assert_eq!(d.change_page(panel.id, went(1)).unwrap().state, PageState::Loaded);
    let again = d.change_page(panel.id, PageChange::Reload).unwrap();
    assert_eq!((again.loads, again.state.clone()), (2, PageState::Waiting));
    assert_eq!(d.change_page(panel.id, went(1)).unwrap(), again, "an earlier load's report changes nothing");
    d.allow_folder(&p, Path::new("/tmp/m"), false).unwrap();
    d.keep_page_port(Path::new("/tmp/m"), 4000);
    d.close_page(tab.id).unwrap();
    drop(d);

    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let kept = d.pages_of(&p);
    assert_eq!(kept.len(), 1);
    assert_eq!((kept[0].id, kept[0].address.as_str(), kept[0].title.as_str()), (panel.id, "mock/a.html", "A"));
    assert_eq!((&kept[0].state, kept[0].opened_by), (&PageState::Waiting, Some(TerminalId(3))));
    assert_eq!(d.layout(&p).unwrap().1.right, vec![Docked::Page { page: panel.id }]);
    assert_eq!(d.folders_of(&p), vec![Allowed { folder: "/tmp/m".into(), change: false }]);
    assert_eq!(d.page_port(Path::new("/tmp/m")), Some(4000));
    assert_ne!(d.open_page(new(&p, "", PagePlace::Tab, None)).unwrap().id, tab.id, "an id is never used again");
}

#[test]
fn a_page_moves_and_the_caps_hold() {
    let work = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(work.path().to_path_buf()).unwrap().id;
    let page = d.open_page(new(&p, "", PagePlace::Panel, None)).unwrap().id;
    let layout = || d.layout(&p).unwrap().1;
    d.place_page(page, PagePlace::Overlay, Opener::Shell).unwrap();
    assert_eq!((layout().overlays.len(), layout().right.len()), (1, 0));
    d.place_page(page, PagePlace::Tab, Opener::Shell).unwrap();
    assert_eq!(layout::leaves(&layout()), vec![Leaf::Page { page }]);
    let rev = d.layout(&p).unwrap().0;
    d.place_page(page, PagePlace::Tab, Opener::Shell).unwrap();
    assert_eq!(d.layout(&p).unwrap().0, rev, "already there");
    for _ in 1..MAX_PAGES {
        d.open_page(new(&p, "", PagePlace::Tab, None)).unwrap();
    }
    let full = d.open_page(new(&p, "", PagePlace::Tab, None)).unwrap_err();
    assert!(matches!(full, LayoutError::Refused(LayoutRefusal::Full { cap: 16 })));
    d.remove(&p).unwrap();
    assert!(d.page(page).is_none(), "a removed project's pages go");
}

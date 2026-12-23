//! What a room, a member and a document may be called, and who may read or write a document.

/// The most characters of a room's title.
pub const MAX_TITLE: usize = 80;
/// The most characters of a member's name.
pub const MAX_NAME: usize = 32;
/// The most parts of a document's path below its area, and the most characters of one.
const MAX_PARTS: usize = 4;
const MAX_PART: usize = 64;
/// Names that mean something else in a room.
const RESERVED: [&str; 5] = ["all", "plugin", "person", "user", "system"];

/// A room's title, trimmed: one line of plain text.
pub fn title(asked: &str) -> Option<String> {
    let t = asked.trim();
    let hidden = |c: char| c.is_control() || agentloft_protocol::is_invisible(c);
    (!t.is_empty() && t.chars().count() <= MAX_TITLE && !t.chars().any(hidden)).then(|| t.to_string())
}

/// A member's name: lowercase letters, digits and dashes, starting with a letter, and none of the reserved words.
pub fn member(name: &str) -> bool {
    name.len() <= MAX_NAME
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !RESERVED.contains(&name)
}

/// A document's area.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Area {
    /// `shared/…`: every member reads it, coordinators write it.
    Shared,
    /// `members/<name>/…`: that member writes and reads it, coordinators read it.
    Member(String),
}

/// The area of a document's path, or none when the path is not one a room may hold.
pub fn area(path: &str) -> Option<Area> {
    let (area, below) = match path.split_once('/')? {
        ("shared", below) => (Area::Shared, below),
        ("members", rest) => {
            let (name, below) = rest.split_once('/')?;
            if !member(name) {
                return None;
            }
            (Area::Member(name.to_string()), below)
        }
        _ => return None,
    };
    let part = |p: &str| {
        !p.is_empty()
            && p.len() <= MAX_PART
            && p != "."
            && p != ".."
            && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    let parts: Vec<&str> = below.split('/').collect();
    (parts.len() <= MAX_PARTS && parts.into_iter().all(part)).then_some(area)
}

pub fn may_read(name: &str, coordinator: bool, area: &Area) -> bool {
    match area {
        Area::Shared => true,
        Area::Member(of) => coordinator || of == name,
    }
}

pub fn may_write(name: &str, coordinator: bool, area: &Area) -> bool {
    match area {
        Area::Shared => coordinator,
        Area::Member(of) => of == name,
    }
}

/// Whether a document's text may be kept: plain text, with no control or invisible character but tab and line breaks
/// (a CR only before an LF).
pub fn is_document(text: &str) -> bool {
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let fine = match c {
            '\n' | '\t' => true,
            '\r' => chars.peek() == Some(&'\n'),
            c => !c.is_control() && !agentloft_protocol::is_invisible(c),
        };
        if !fine {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_member_s_name_is_a_plain_word_and_never_a_reserved_one() {
        for ok in ["lead", "reviewer-2", "a"] {
            assert!(member(ok), "{ok}");
        }
        for bad in ["", "2nd", "-a", "Lead", "a b", "é", "all", "plugin", "person", "user", "system", &"a".repeat(33)]
        {
            assert!(!member(bad), "{bad}");
        }
    }

    #[test]
    fn a_title_is_one_visible_line() {
        assert_eq!(title("  Webhook retries ").as_deref(), Some("Webhook retries"));
        for bad in ["", "  ", "a\nb", "a\u{202e}b", "a\u{1b}[2Jb", &"a".repeat(81)] {
            assert_eq!(title(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_document_path_stays_in_its_area() {
        assert_eq!(area("shared/plan.md"), Some(Area::Shared));
        assert_eq!(area("shared/a/b/c/d.md"), Some(Area::Shared));
        assert_eq!(area("members/tester/log.md"), Some(Area::Member("tester".into())));
        for bad in [
            "",
            "shared",
            "shared/",
            "plan.md",
            "/shared/a",
            "shared//a",
            "shared/../a",
            "shared/./a",
            "shared/a b",
            "shared/a\0",
            "shared/a/b/c/d/e",
            "members/x",
            "members/All/x",
            "members/all/x",
            "members/../x",
            "Shared/a",
            "shared/a\\b",
        ] {
            assert_eq!(area(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn who_reads_and_writes_a_document() {
        let mine = Area::Member("tester".into());
        // (name, coordinator, area, read, write)
        for (name, coord, at, read, write) in [
            ("lead", true, &Area::Shared, true, true),
            ("tester", false, &Area::Shared, true, false),
            ("tester", false, &mine, true, true),
            ("lead", true, &mine, true, false),
            ("reviewer", false, &mine, false, false),
        ] {
            assert_eq!((may_read(name, coord, at), may_write(name, coord, at)), (read, write), "{name} {at:?}");
        }
    }

    #[test]
    fn a_document_is_plain_text() {
        for ok in ["", "a\n\tb\r\nc", "привет"] {
            assert!(is_document(ok), "{ok:?}");
        }
        for bad in ["a\rb", "a\r", "\u{1b}[2J", "a\u{202e}b", "a\0"] {
            assert!(!is_document(bad), "{bad:?}");
        }
    }
}

//! Snapshots: bytes that, written to a fresh xterm.js of the same size, rebuild a terminal's state.
//!
//! A grid describes its state as a [`Model`] (the cells of both screens, cursors, modes) and [`encode`] turns that
//! into bytes. What the grid crates keep private (the scroll region, the SO/SI shift, synchronized output, the bytes
//! of a sequence the parser has only half seen) is tracked by a [`Scanner`] that reads the same stream beside the
//! grid, with xterm.js's rules.

use std::io::Write as _;

/// The most scrollback lines a snapshot carries (a reconnecting client keeps what it was reading).
pub const SCROLLBACK_LINES: usize = 1000;
/// The most bytes of an unfinished sequence a snapshot carries; past it only the head is kept, which leaves the
/// client's parser inside the same sequence (an OSC string's payload is then cut short).
pub const TAIL_CAP: usize = 4096;

/// A colour as the program set it: the 16-colour palette (SGR 30-37, 90-97), the 256-colour table (`38;5;n`) or RGB
/// (`38;2;r;g;b`). xterm.js keeps the three apart, so the snapshot does too.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Color {
    #[default]
    Default,
    Palette(u8),
    Indexed(u8),
    Rgb(u8, u8, u8),
}

/// Cell attributes, as bits.
pub mod attr {
    pub const BOLD: u16 = 1;
    pub const DIM: u16 = 1 << 1;
    pub const ITALIC: u16 = 1 << 2;
    pub const UNDERLINE: u16 = 1 << 3;
    pub const DOUBLE_UNDERLINE: u16 = 1 << 4;
    pub const CURLY_UNDERLINE: u16 = 1 << 5;
    pub const DOTTED_UNDERLINE: u16 = 1 << 6;
    pub const DASHED_UNDERLINE: u16 = 1 << 7;
    pub const BLINK: u16 = 1 << 8;
    pub const INVERSE: u16 = 1 << 9;
    pub const HIDDEN: u16 = 1 << 10;
    pub const STRIKE: u16 = 1 << 11;
    pub const OVERLINE: u16 = 1 << 12;
    pub const ANY_UNDERLINE: u16 = UNDERLINE | DOUBLE_UNDERLINE | CURLY_UNDERLINE | DOTTED_UNDERLINE | DASHED_UNDERLINE;
    /// What shows on a blank cell: a space with only these off looks like no cell at all.
    pub const VISIBLE_ON_BLANK: u16 = ANY_UNDERLINE | INVERSE | STRIKE | OVERLINE;
}

/// What a cell is drawn with, and what the cursor draws with next (SGR state).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Pen {
    pub fg: Color,
    pub bg: Color,
    pub underline: Color,
    pub attrs: u16,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Width {
    #[default]
    Narrow,
    /// The first of a two-column character.
    Wide,
    /// The second column of a wide character, or the empty last column a wide character did not fit into.
    Spacer,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cell {
    pub ch: char,
    /// Combining characters drawn on top of `ch`.
    pub combining: Option<Box<str>>,
    pub width: Width,
    pub pen: Pen,
}

impl Default for Cell {
    fn default() -> Self {
        Cell { ch: ' ', combining: None, width: Width::Narrow, pen: Pen::default() }
    }
}

impl Cell {
    /// Looks like an untouched cell: a space (or nothing) with no background or line attribute.
    pub fn is_blank(&self) -> bool {
        (self.ch == ' ' || self.ch == '\0')
            && self.combining.is_none()
            && self.width == Width::Narrow
            && self.pen.bg == Color::Default
            && self.pen.attrs & attr::VISIBLE_ON_BLANK == 0
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Line {
    pub cells: Vec<Cell>,
    /// The text continues on the next line (it was wrapped there, not broken by a newline).
    pub wrapped: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Charset {
    #[default]
    Ascii,
    /// DEC special graphics: `q` draws `─` and so on.
    DecGraphics,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    /// 0-based, on the screen.
    pub row: u16,
    pub col: u16,
    /// The last column was just written: the next character goes to the next line.
    pub pending_wrap: bool,
    pub pen: Pen,
    /// G0 to G3.
    pub charsets: [Charset; 4],
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Screen {
    /// Scrollback (oldest first, normal screen only), then the screen's rows.
    pub lines: Vec<Line>,
    pub cursor: Cursor,
    /// What DECSC saved.
    pub saved: Cursor,
    /// The scroll region, 0-based inclusive; `None` is the whole screen.
    pub region: Option<(u16, u16)>,
}

/// How the program switched to the alternate screen; the snapshot switches the same way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AltVariant {
    /// `?47`: switch only.
    Plain,
    /// `?1047`: switch, cleared on the way out.
    Clear,
    /// `?1049`: save the cursor, switch and clear.
    SaveCursor,
}

impl AltVariant {
    fn mode(self) -> u16 {
        match self {
            AltVariant::Plain => 47,
            AltVariant::Clear => 1047,
            AltVariant::SaveCursor => 1049,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MouseMode {
    #[default]
    Off,
    /// `?9`
    X10,
    /// `?1000`
    Click,
    /// `?1002`
    Drag,
    /// `?1003`
    Motion,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MouseEncoding {
    #[default]
    Default,
    /// `?1005`
    Utf8,
    /// `?1006`
    Sgr,
    /// `?1016`
    SgrPixels,
}

/// Modes that live outside the screens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Modes {
    pub show_cursor: bool,
    pub app_cursor: bool,
    pub app_keypad: bool,
    pub mouse: MouseMode,
    pub mouse_encoding: MouseEncoding,
    pub focus: bool,
    pub bracketed_paste: bool,
    pub autowrap: bool,
    pub origin: bool,
    pub insert: bool,
    pub newline: bool,
    /// `?2026`: synchronized output.
    pub sync: bool,
    /// DECSCUSR's parameter (1-6), when the program set one.
    pub cursor_style: Option<u8>,
    /// `?12`, once the program set it. In xterm.js it is the cursor-blink option, apart from DECSCUSR; until the
    /// program sets it, the person's setting is the client's.
    pub cursor_blink: Option<bool>,
    /// `?45`: a backspace at the first column goes to the end of the line above.
    pub reverse_wraparound: bool,
}

impl Default for Modes {
    fn default() -> Self {
        Modes {
            show_cursor: true,
            app_cursor: false,
            app_keypad: false,
            mouse: MouseMode::Off,
            mouse_encoding: MouseEncoding::Default,
            focus: false,
            bracketed_paste: false,
            autowrap: true,
            origin: false,
            insert: false,
            newline: false,
            sync: false,
            cursor_style: None,
            cursor_blink: None,
            reverse_wraparound: false,
        }
    }
}

/// Everything a snapshot redraws.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Model {
    pub cols: u16,
    pub rows: u16,
    pub normal: Screen,
    /// The alternate screen, when it is the active one.
    pub alt: Option<(AltVariant, Screen)>,
    pub modes: Modes,
    /// SO (G1) or SI (G0) in force.
    pub shift_out: bool,
    /// The bytes of a sequence the parser has only half seen, for the client's parser to continue from.
    pub tail: Vec<u8>,
    /// The last thing the stream did was print a character, so a zero-width one next joins it. xterm.js forgets that
    /// at any control or sequence, so the snapshot prints that character again last.
    pub joins: bool,
    /// The tab stops (columns, 0-based) when they are not the default of every 8 columns.
    pub tabs: Option<Vec<u16>>,
}

/// The most combining marks a cell carries into a snapshot; the grid keeps any number, and past a few no font
/// draws them apart anyway. It bounds a cell's bytes, and so a screen's.
pub const MAX_COMBINING: usize = 16;
/// The most bytes a snapshot sent to a viewer should take.
pub const BUDGET: usize = 8 << 20;

/// [`encode`] within `max` bytes, dropping what matters least first: the oldest scrollback lines (keeping half as
/// many each time, down to none), then, behind the alternate screen, the normal screen's rows. A screen that alone
/// is over `max` (only a program setting every attribute on every cell gets there) is sent as it is.
pub fn encode_within(model: &Model, max: usize) -> Vec<u8> {
    let history = model.normal.lines.len().saturating_sub(usize::from(model.rows));
    let mut keep = history;
    let mut bytes = encode_from(model, 0);
    while bytes.len() > max && keep > 0 {
        keep /= 2;
        bytes = encode_from(model, history - keep);
    }
    if bytes.len() > max && model.alt.is_some() {
        bytes = encode_from(model, model.normal.lines.len());
    }
    if bytes.len() > max {
        eprintln!("terminal: a snapshot of {} bytes is over its budget of {max} with no scrollback left", bytes.len());
    }
    bytes
}

/// The bytes that redraw `model` in a fresh xterm.js of `model.cols` x `model.rows`.
pub fn encode(model: &Model) -> Vec<u8> {
    encode_from(model, 0)
}

/// [`encode`] of the normal screen's lines from `first` on (the ones before it dropped).
fn encode_from(model: &Model, first: usize) -> Vec<u8> {
    let mut e = Encoder { out: Vec::with_capacity(64 * 1024), pen: Pen::default(), charsets: Default::default() };
    let normal_lines = &model.normal.lines[first.min(model.normal.lines.len())..];
    e.lines(normal_lines);
    let (active, active_lines) = match &model.alt {
        None => (&model.normal, normal_lines),
        Some((variant, alt)) => {
            // The normal screen's state behind the alternate one; `?1049h` saves the cursor itself.
            let normal = &model.normal;
            if *variant != AltVariant::SaveCursor && normal.saved != Cursor::default() {
                e.save_cursor(&normal.saved);
            }
            e.region(normal.region, model.rows);
            e.cup(normal.cursor.row, normal.cursor.col);
            e.set_pen(&normal.cursor.pen);
            e.set_charsets(&normal.cursor.charsets);
            write!(e.out, "\x1b[?{}h", variant.mode()).expect("writing to a Vec");
            e.reset_pen();
            e.cup(0, 0);
            e.lines(&alt.lines);
            (alt, &alt.lines[..])
        }
    };
    if let Some(stops) = &model.tabs {
        e.out.extend_from_slice(b"\x1b[3g");
        for stop in stops {
            write!(e.out, "\x1b[{}G\x1bH", stop + 1).expect("writing to a Vec");
        }
    }
    if active.saved != Cursor::default() {
        e.save_cursor(&active.saved);
    }
    e.region(active.region, model.rows);
    if model.modes.origin {
        e.out.extend_from_slice(b"\x1b[?6h");
    }
    let top = if model.modes.origin { active.region.map_or(0, |(t, _)| t) } else { 0 };
    let cursor = &active.cursor;
    let history = active_lines.len().saturating_sub(model.rows as usize);
    let line = active_lines.get(history + cursor.row as usize);
    // xterm.js leaves the cursor past the last column after writing there, whether or not autowrap is on (the
    // modes, autowrap among them, are set after this).
    match line.filter(|_| cursor.pending_wrap) {
        Some(line) => e.pending_wrap(line, cursor.row.saturating_sub(top), model.cols),
        None => e.cup(cursor.row.saturating_sub(top), cursor.col),
    }
    e.set_pen(&cursor.pen);
    e.set_charsets(&cursor.charsets);
    if model.shift_out {
        e.out.push(0x0e);
    }
    e.modes(&model.modes);
    if model.joins && !model.modes.insert {
        let gl = cursor.charsets[usize::from(model.shift_out)];
        e.rejoin(line, cursor, cursor.row.saturating_sub(top), gl);
    }
    e.out.extend_from_slice(&model.tail);
    e.out
}

struct Encoder {
    out: Vec<u8>,
    /// The pen xterm.js holds now.
    pen: Pen,
    charsets: [Charset; 4],
}

impl Encoder {
    fn lines(&mut self, lines: &[Line]) {
        for (i, line) in lines.iter().enumerate() {
            if i > 0 && !lines[i - 1].wrapped {
                // A newline that scrolls fills the new line with the current background: reset first.
                self.reset_pen();
                self.out.extend_from_slice(b"\r\n");
            }
            // A wrapped line is written to its end, so the next character wraps as it did for the program.
            let mut end = if line.wrapped {
                line.cells.len()
            } else {
                line.cells.iter().rposition(|c| !c.is_blank()).map_or(0, |i| i + 1)
            };
            if i > 0 && lines[i - 1].wrapped {
                // A continuation shows only once a character wraps onto it, even a blank one.
                end = end.max(1).min(line.cells.len());
            }
            for cell in &line.cells[..end] {
                self.cell(cell);
            }
        }
    }

    fn cell(&mut self, cell: &Cell) {
        if cell.width == Width::Spacer {
            return;
        }
        self.set_pen(&cell.pen);
        let ch = if cell.ch == '\0' { ' ' } else { cell.ch };
        let mut buf = [0u8; 4];
        self.out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
        if let Some(combining) = &cell.combining {
            self.out.extend_from_slice(combining.as_bytes());
        }
    }

    /// Puts the cursor past the last column, wrap pending, by writing the line's last character again.
    fn pending_wrap(&mut self, line: &Line, row: u16, cols: u16) {
        let last = line.cells.len().saturating_sub(1);
        let start = match line.cells.get(last) {
            Some(c) if c.width == Width::Spacer && last > 0 && line.cells[last - 1].width == Width::Wide => last - 1,
            _ => last,
        };
        self.cup(row, start as u16);
        match line.cells.get(start) {
            Some(cell) if cell.width != Width::Spacer => self.cell(cell),
            _ => {
                self.reset_pen();
                self.out.push(b' ');
            }
        }
        debug_assert!(start < cols as usize);
    }

    /// Prints the character before the cursor again, so xterm.js joins a zero-width character that follows to it.
    /// Skipped where printing it would change the cell (another pen, a charset that maps it).
    fn rejoin(&mut self, line: Option<&Line>, cursor: &Cursor, row: u16, gl: Charset) {
        let Some(line) = line else { return };
        let col = cursor.col as usize;
        let start = if cursor.pending_wrap {
            col
        } else if col == 0 {
            return;
        } else {
            col - 1
        };
        let start = match line.cells.get(start) {
            Some(c) if c.width == Width::Spacer && start > 0 => start - 1,
            _ => start,
        };
        let Some(cell) = line.cells.get(start) else { return };
        let mapped = gl == Charset::DecGraphics && ('\x5f'..='\x7e').contains(&cell.ch);
        if cell.width == Width::Spacer || cell.pen != self.pen || mapped {
            return;
        }
        self.cup(row, start as u16);
        self.cell(cell);
    }

    fn save_cursor(&mut self, saved: &Cursor) {
        self.cup(saved.row, saved.col);
        self.set_pen(&saved.pen);
        self.set_charsets(&saved.charsets);
        self.out.extend_from_slice(b"\x1b7");
    }

    fn region(&mut self, region: Option<(u16, u16)>, rows: u16) {
        if let Some((top, bottom)) = region.filter(|&(t, b)| (t, b) != (0, rows.saturating_sub(1))) {
            write!(self.out, "\x1b[{};{}r", top + 1, bottom + 1).expect("writing to a Vec");
        }
    }

    fn cup(&mut self, row: u16, col: u16) {
        write!(self.out, "\x1b[{};{}H", row + 1, col + 1).expect("writing to a Vec");
    }

    fn reset_pen(&mut self) {
        if self.pen != Pen::default() {
            self.out.extend_from_slice(b"\x1b[0m");
            self.pen = Pen::default();
        }
    }

    fn set_pen(&mut self, pen: &Pen) {
        if &self.pen == pen {
            return;
        }
        self.out.extend_from_slice(sgr(pen).as_bytes());
        self.pen = pen.clone();
    }

    fn set_charsets(&mut self, charsets: &[Charset; 4]) {
        for (i, (want, have)) in charsets.iter().zip(self.charsets).enumerate() {
            if *want != have {
                let g = b"()*+"[i];
                let set = if *want == Charset::DecGraphics { b'0' } else { b'B' };
                self.out.extend_from_slice(&[0x1b, g, set]);
            }
        }
        self.charsets = *charsets;
    }

    fn modes(&mut self, m: &Modes) {
        let mut set = |on: bool, seq: &str| {
            if on {
                self.out.extend_from_slice(seq.as_bytes());
            }
        };
        set(!m.show_cursor, "\x1b[?25l");
        set(m.app_cursor, "\x1b[?1h");
        set(m.app_keypad, "\x1b=");
        set(m.mouse == MouseMode::X10, "\x1b[?9h");
        set(m.mouse == MouseMode::Click, "\x1b[?1000h");
        set(m.mouse == MouseMode::Drag, "\x1b[?1002h");
        set(m.mouse == MouseMode::Motion, "\x1b[?1003h");
        set(m.mouse_encoding == MouseEncoding::Utf8, "\x1b[?1005h");
        set(m.mouse_encoding == MouseEncoding::Sgr, "\x1b[?1006h");
        set(m.mouse_encoding == MouseEncoding::SgrPixels, "\x1b[?1016h");
        set(m.reverse_wraparound, "\x1b[?45h");
        set(m.focus, "\x1b[?1004h");
        set(m.bracketed_paste, "\x1b[?2004h");
        set(!m.autowrap, "\x1b[?7l");
        set(m.insert, "\x1b[4h");
        set(m.newline, "\x1b[20h");
        set(m.sync, "\x1b[?2026h");
        // Written either way once the program set it: a client's xterm.js keeps the blink option through a reset.
        // Never before: it would turn the person's own setting off.
        if let Some(on) = m.cursor_blink {
            self.out.extend_from_slice(if on { b"\x1b[?12h" } else { b"\x1b[?12l" });
        }
        if let Some(style) = m.cursor_style {
            write!(self.out, "\x1b[{style} q").expect("writing to a Vec");
        }
    }
}

/// The SGR sequence that sets exactly `pen`.
pub fn sgr(pen: &Pen) -> String {
    let mut s = String::from("\x1b[0");
    let a = pen.attrs;
    let flags: [(u16, &str); 13] = [
        (attr::BOLD, ";1"),
        (attr::DIM, ";2"),
        (attr::ITALIC, ";3"),
        (attr::UNDERLINE, ";4"),
        (attr::DOUBLE_UNDERLINE, ";4:2"),
        (attr::CURLY_UNDERLINE, ";4:3"),
        (attr::DOTTED_UNDERLINE, ";4:4"),
        (attr::DASHED_UNDERLINE, ";4:5"),
        (attr::BLINK, ";5"),
        (attr::INVERSE, ";7"),
        (attr::HIDDEN, ";8"),
        (attr::STRIKE, ";9"),
        (attr::OVERLINE, ";53"),
    ];
    for (bit, code) in flags {
        if a & bit != 0 {
            s.push_str(code);
        }
    }
    color(&mut s, pen.fg, 30, 90, 38);
    color(&mut s, pen.bg, 40, 100, 48);
    match pen.underline {
        Color::Default => {}
        Color::Palette(n) | Color::Indexed(n) => s.push_str(&format!(";58;5;{n}")),
        Color::Rgb(r, g, b) => s.push_str(&format!(";58;2;{r};{g};{b}")),
    }
    s.push('m');
    s
}

fn color(s: &mut String, c: Color, base: u8, bright: u8, extended: u8) {
    match c {
        Color::Default => {}
        Color::Palette(n) if n < 8 => s.push_str(&format!(";{}", base + n)),
        Color::Palette(n) => s.push_str(&format!(";{}", bright + (n & 7))),
        Color::Indexed(n) => s.push_str(&format!(";{extended};5;{n}")),
        Color::Rgb(r, g, b) => s.push_str(&format!(";{extended};2;{r};{g};{b}")),
    }
}

/// A query the daemon answers for the program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Query {
    /// DA1, `CSI c`.
    PrimaryAttributes,
    /// DA2, `CSI > c`.
    SecondaryAttributes,
    /// DSR 5, `CSI 5 n`.
    Status,
    /// DSR 6, `CSI 6 n`.
    CursorPosition,
    /// DECXCPR, `CSI ? 6 n`.
    ExtendedCursorPosition,
    /// DECRQSS, `DCS $ q Pt ST`: a setting, named by `Pt`.
    Setting(String),
    /// DECRQM, `CSI ? Ps $ p` (private) or `CSI Ps $ p`.
    Mode { private: bool, mode: u16 },
    /// OSC 10, 11 or 12 with a `?` part: the foreground (10), background (11) or cursor (12) colour. The parts of one
    /// OSC go to the slots from its number on, as in xterm.js (`OSC 10 ; red ; ?` sets 10 and asks 11); `which` are
    /// the slots asked, in order. `bel`: the query ended with BEL (the answers end the same way).
    Color { which: Vec<u8>, bel: bool },
}

/// What the scanner saw that the grid around it must act on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The byte that switches to the alternate screen is next: the grid keeps the normal screen as it is now.
    AltEnter(AltVariant),
    /// The alternate screen was left by `?47l`, `?1047l` or `?1049l` (the mode given): the grid switches back as
    /// xterm.js does, and gives the normal screen its own scroll region again.
    AltLeave(u16),
    /// DECSC (`ESC 7`, `CSI s`) and DECRC (`ESC 8`, `CSI u`): xterm.js keeps the saved row in the buffer, so a
    /// restore after the screen scrolled comes back that many rows higher; alacritty keeps it on the screen.
    SaveCursor,
    RestoreCursor,
    /// HTS (`ESC H`) and TBC (`CSI g`, `CSI 3 g`; `all` for the latter): the grid keeps the tab stops, which no
    /// crate exposes.
    TabSet,
    TabClear {
        all: bool,
    },
    /// RIS (`ESC c`).
    Reset,
    Query(Query),
    /// DECOM was reset: xterm.js homes the cursor (alacritty does not).
    OriginReset,
    /// ED (`display`) or EL with mode 0, 1 or 2 (also the selective `CSI ?` forms): the grid erases as xterm.js
    /// does, which differs from alacritty at a pending wrap, in what it does to the wrapped flags, and in that it
    /// erases the normal screen in place instead of scrolling it into the scrollback.
    Erase {
        display: bool,
        mode: u16,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Ground,
    Utf8 {
        need: u8,
    },
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIntermediate,
    CsiIgnore,
    DcsEntry,
    DcsParam,
    DcsIntermediate,
    DcsPassthrough,
    Osc,
    /// SOS, PM and APC strings: ignored to their end.
    IgnoredString,
}

/// Reads the program's output beside the grid and keeps what the grid crates do not expose, with xterm.js's rules:
/// the parser's state (to carry an unfinished sequence over to a client), the scroll region of each screen, the SO/SI
/// shift and synchronized output. It also finds the queries the daemon answers and the switch to the alternate screen.
/// What an OSC asks of the colour slots 10 to 12, read as it streams, so a sequence of any length is read whole.
#[derive(Clone, Debug, Default)]
struct OscColours {
    /// The OSC's number while it is read; None once it is not 10, 11 or 12.
    ident: Option<u16>,
    /// Past the number: the part being read.
    part: Option<u16>,
    /// The part so far: empty (None), exactly `?`, or anything else.
    query: Option<bool>,
    asks: Vec<u8>,
}

impl OscColours {
    fn start() -> Self {
        OscColours { ident: Some(0), ..OscColours::default() }
    }

    fn byte(&mut self, b: u8) {
        let Some(ident) = self.ident else { return };
        match (self.part, b) {
            (None, b'0'..=b'9') => {
                self.ident = ident.checked_mul(10).map(|i| i + u16::from(b - b'0')).filter(|&i| i <= 12);
            }
            (None, b';') if (10..=12).contains(&ident) => self.part = Some(0),
            (None, _) => self.ident = None,
            (Some(part), b';') => {
                self.end_part(ident, part);
                self.part = Some(part.saturating_add(1));
                self.query = None;
            }
            (Some(_), b'?') => self.query = Some(self.query.is_none()),
            (Some(_), _) => self.query = Some(false),
        }
    }

    fn end_part(&mut self, ident: u16, part: u16) {
        let slot = ident.saturating_add(part);
        if self.query == Some(true) && slot <= 12 {
            self.asks.push(slot as u8);
        }
    }

    /// The slots asked, once the OSC has ended.
    fn finish(&mut self) -> Vec<u8> {
        if let (Some(ident), Some(part)) = (self.ident, self.part) {
            self.end_part(ident, part);
        }
        std::mem::take(&mut self.asks)
    }
}

/// The longest program title kept, in bytes; the rest of a longer one is dropped.
pub const MAX_TITLE: usize = 256;

/// OSC 0 and 2 (the window title; 0 sets the icon name too), read as it streams.
#[derive(Clone, Debug, Default)]
struct OscTitle {
    /// The OSC's number so far, once it has a digit; None once it is not 0 or 2.
    number: Option<Option<u16>>,
    /// Past the `;` of an OSC 0 or 2: the title so far.
    text: Option<Vec<u8>>,
}

impl OscTitle {
    fn start() -> Self {
        OscTitle { number: Some(None), text: None }
    }

    fn byte(&mut self, b: u8) {
        if let Some(text) = &mut self.text {
            if text.len() < MAX_TITLE {
                text.push(b);
            }
            return;
        }
        self.number = match (self.number, b) {
            (Some(n), b'0'..=b'9') => {
                let n = n.unwrap_or(0).checked_mul(10).map(|n| n + u16::from(b - b'0')).filter(|&n| n <= 2);
                n.map(Some)
            }
            (Some(Some(0 | 2)), b';') => {
                self.text = Some(Vec::new());
                self.number
            }
            _ => None,
        };
    }

    /// The title, once the OSC has ended.
    fn finish(&mut self) -> Option<String> {
        let mut text = std::mem::take(self).text?;
        // A cut inside a character drops that character.
        while std::str::from_utf8(&text).is_err() && !text.is_empty() {
            text.pop();
        }
        Some(String::from_utf8_lossy(&text).into_owned())
    }
}

#[derive(Clone, Debug)]
pub struct Scanner {
    state: State,
    /// The title of the OSC being read.
    title: OscTitle,
    /// The last title the program set, not taken yet.
    new_title: Option<String>,
    /// The unfinished sequence's bytes, without the C0 controls the parser already executed.
    tail: Vec<u8>,
    private: Option<u8>,
    params: Vec<u16>,
    intermediates: Vec<u8>,
    /// A DECRQSS's setting name.
    osc: Vec<u8>,
    /// The colour queries of the OSC being read.
    colours: OscColours,
    /// The DCS being read is DECRQSS.
    settings_query: bool,
    rows: u16,
    /// The alternate screen is active, entered this way.
    pub alt: Option<AltVariant>,
    pub normal_region: Option<(u16, u16)>,
    pub alt_region: Option<(u16, u16)>,
    pub shift_out: bool,
    pub sync: bool,
    /// Mouse reporting as xterm.js keeps it: resetting any of the tracking modes turns it off.
    pub mouse: MouseMode,
    pub mouse_encoding: MouseEncoding,
    /// `?45`.
    pub reverse_wraparound: bool,
    /// DECSCUSR and `?12`, kept as xterm.js keeps them: apart, where a grid joins them into one cursor style.
    pub cursor_style: Option<u8>,
    pub cursor_blink: Option<bool>,
    /// Modes a grid may not keep (vt100 has none of these but origin, which it keeps privately).
    pub origin: bool,
    pub autowrap: bool,
    pub focus: bool,
    pub insert: bool,
    pub newline: bool,
    /// The last thing scanned printed a character (see [`Model::joins`]).
    pub joins: bool,
}

const OSC_KEEP: usize = 16;

impl Scanner {
    pub fn new(rows: u16) -> Self {
        Scanner {
            state: State::Ground,
            tail: Vec::new(),
            private: None,
            params: Vec::new(),
            intermediates: Vec::new(),
            osc: Vec::new(),
            colours: OscColours::default(),
            title: OscTitle::default(),
            new_title: None,
            settings_query: false,
            rows,
            alt: None,
            normal_region: None,
            alt_region: None,
            shift_out: false,
            sync: false,
            mouse: MouseMode::Off,
            mouse_encoding: MouseEncoding::Default,
            reverse_wraparound: false,
            cursor_style: None,
            cursor_blink: None,
            origin: false,
            autowrap: true,
            focus: false,
            insert: false,
            newline: false,
            joins: false,
        }
    }

    /// The bytes of the sequence (or UTF-8 character) cut at the end of what was scanned.
    pub fn tail(&self) -> &[u8] {
        if self.state == State::Ground { &[] } else { &self.tail }
    }

    /// The active screen's scroll region.
    pub fn region(&self) -> Option<(u16, u16)> {
        if self.alt.is_some() { self.alt_region } else { self.normal_region }
    }

    /// xterm.js resets both screens' scroll regions on a resize.
    pub fn resize(&mut self, rows: u16) {
        self.rows = rows;
        self.normal_region = None;
        self.alt_region = None;
    }

    /// Scans `bytes` up to the first event. Returns how many bytes it consumed (the event's last byte included) and
    /// the event, if any.
    pub fn scan(&mut self, bytes: &[u8]) -> (usize, Option<Event>) {
        for (i, &b) in bytes.iter().enumerate() {
            if let Some(event) = self.byte(b) {
                return (i + 1, Some(event));
            }
        }
        (bytes.len(), None)
    }

    fn byte(&mut self, b: u8) -> Option<Event> {
        // Anywhere: CAN and SUB abort a sequence, ESC starts one (and ends a string).
        match b {
            0x18 | 0x1a => {
                self.joins = false;
                self.state = State::Ground;
                self.tail.clear();
                return None;
            }
            0x1b => {
                // In a string, the ESC of the string terminator (ESC \) ends it.
                let event = match self.state {
                    State::Osc => self.osc_end(false),
                    State::DcsPassthrough if self.settings_query => {
                        Some(Event::Query(Query::Setting(String::from_utf8_lossy(&self.osc).into_owned())))
                    }
                    _ => None,
                };
                self.settings_query = false;
                // `joins` holds until the sequence ends: REP (`CSI n b`) still repeats the character before it.
                self.state = State::Escape;
                self.tail.clear();
                self.tail.push(b);
                self.intermediates.clear();
                return event;
            }
            _ => {}
        }
        match self.state {
            State::Ground => self.ground(b),
            State::Utf8 { need } => {
                if (0x80..=0xbf).contains(&b) {
                    self.push(b);
                    self.state = if need == 1 { State::Ground } else { State::Utf8 { need: need - 1 } };
                    if self.state == State::Ground {
                        self.tail.clear();
                        self.joins = true;
                    }
                    None
                } else {
                    // Not a continuation: the character is dropped and this byte starts afresh.
                    self.state = State::Ground;
                    self.tail.clear();
                    self.ground(b)
                }
            }
            State::Escape => self.escape(b),
            State::EscapeIntermediate => {
                if self.executes(b) {
                    return None;
                }
                match b {
                    0x20..=0x2f => {
                        self.intermediates.push(b);
                        self.push(b);
                    }
                    0x30..=0x7e => self.done(),
                    _ => {}
                }
                None
            }
            State::CsiEntry | State::CsiParam | State::CsiIntermediate | State::CsiIgnore => self.csi(b),
            State::DcsEntry | State::DcsParam | State::DcsIntermediate => {
                match b {
                    0x00..=0x1f | 0x7f => return None, // ignored before the data starts
                    0x20..=0x2f => {
                        self.state = State::DcsIntermediate;
                        self.intermediates.push(b);
                    }
                    0x30..=0x3f => self.state = State::DcsParam,
                    _ => {
                        self.state = State::DcsPassthrough;
                        self.settings_query = b == b'q' && self.intermediates == b"$";
                        self.osc.clear();
                    }
                }
                self.push(b);
                None
            }
            State::DcsPassthrough | State::IgnoredString => {
                if b != 0x7f {
                    self.push(b);
                    if self.settings_query && self.osc.len() < OSC_KEEP {
                        self.osc.push(b);
                    }
                }
                None
            }
            State::Osc => {
                match b {
                    0x07 => return self.osc_end(true),
                    0x00..=0x1f => {}
                    _ => {
                        self.push(b);
                        self.colours.byte(b);
                        self.title.byte(b);
                    }
                }
                None
            }
        }
    }

    fn ground(&mut self, b: u8) -> Option<Event> {
        if b < 0x20 {
            self.joins = false;
        }
        match b {
            0x20..=0x7e => self.joins = true,
            0x0e => self.shift_out = true,
            0x0f => self.shift_out = false,
            0xc2..=0xdf => self.utf8(b, 1),
            0xe0..=0xef => self.utf8(b, 2),
            0xf0..=0xf4 => self.utf8(b, 3),
            _ => {}
        }
        None
    }

    fn utf8(&mut self, b: u8, need: u8) {
        self.state = State::Utf8 { need };
        self.tail.clear();
        self.tail.push(b);
    }

    fn escape(&mut self, b: u8) -> Option<Event> {
        if self.executes(b) {
            return None;
        }
        match b {
            b'[' => {
                self.state = State::CsiEntry;
                self.private = None;
                self.params.clear();
                self.intermediates.clear();
                self.push(b);
            }
            b']' => {
                self.state = State::Osc;
                self.colours = OscColours::start();
                self.title = OscTitle::start();
                self.push(b);
            }
            b'P' => {
                self.state = State::DcsEntry;
                self.intermediates.clear();
                self.push(b);
            }
            b'X' | b'^' | b'_' => {
                self.state = State::IgnoredString;
                self.push(b);
            }
            0x20..=0x2f => {
                self.state = State::EscapeIntermediate;
                self.intermediates.push(b);
                self.push(b);
            }
            b'c' => {
                // RIS: a full reset, but for the cursor-blink option, which xterm.js keeps.
                let (rows, blink) = (self.rows, self.cursor_blink);
                *self = Scanner::new(rows);
                self.cursor_blink = blink;
                return Some(Event::Reset);
            }
            b'H' => {
                self.done();
                return Some(Event::TabSet);
            }
            b'\\' => {
                self.done();
            }
            b'7' | b'8' => {
                self.done();
                return Some(if b == b'7' { Event::SaveCursor } else { Event::RestoreCursor });
            }
            0x30..=0x7e => self.done(),
            _ => {}
        }
        None
    }

    fn csi(&mut self, b: u8) -> Option<Event> {
        if self.executes(b) {
            return None;
        }
        if b == 0x7f {
            return None;
        }
        self.push(b);
        match (self.state, b) {
            (State::CsiIgnore, 0x40..=0x7e) => {
                self.done();
                None
            }
            (State::CsiIgnore, _) => None,
            (State::CsiEntry, 0x3c..=0x3f) => {
                self.private = Some(b);
                self.state = State::CsiParam;
                None
            }
            (State::CsiEntry | State::CsiParam, b'0'..=b'9') => {
                self.state = State::CsiParam;
                let last = match self.params.last_mut() {
                    Some(p) => p,
                    None => {
                        self.params.push(0);
                        self.params.last_mut().expect("just pushed")
                    }
                };
                *last = last.saturating_mul(10).saturating_add(u16::from(b - b'0'));
                None
            }
            (State::CsiEntry | State::CsiParam, b';') => {
                self.state = State::CsiParam;
                if self.params.is_empty() {
                    self.params.push(0);
                }
                self.params.push(0);
                None
            }
            (State::CsiEntry | State::CsiParam, b':') => {
                // Sub-parameters: none of the sequences read here use them.
                self.state = State::CsiParam;
                None
            }
            (State::CsiParam | State::CsiIntermediate, 0x3c..=0x3f) => {
                self.state = State::CsiIgnore;
                None
            }
            (State::CsiIntermediate, 0x30..=0x3f) => {
                self.state = State::CsiIgnore;
                None
            }
            (_, 0x20..=0x2f) => {
                self.state = State::CsiIntermediate;
                self.intermediates.push(b);
                None
            }
            (_, 0x40..=0x7e) => {
                self.done();
                self.csi_dispatch(b)
            }
            _ => None,
        }
    }

    fn csi_dispatch(&mut self, final_byte: u8) -> Option<Event> {
        let p = |i: usize| self.params.get(i).copied().unwrap_or(0);
        match (self.private, self.intermediates.as_slice(), final_byte) {
            (None, [], b'c') if p(0) == 0 => Some(Event::Query(Query::PrimaryAttributes)),
            (Some(b'>'), [], b'c') if p(0) == 0 => Some(Event::Query(Query::SecondaryAttributes)),
            (None, [], b's') => Some(Event::SaveCursor),
            (None, [], b'g') if p(0) == 0 || p(0) == 3 => Some(Event::TabClear { all: p(0) == 3 }),
            (None, [], b'u') => Some(Event::RestoreCursor),
            (None, [], b'n') if p(0) == 5 => Some(Event::Query(Query::Status)),
            (None, [], b'n') if p(0) == 6 => Some(Event::Query(Query::CursorPosition)),
            (Some(b'?'), [], b'n') if p(0) == 6 => Some(Event::Query(Query::ExtendedCursorPosition)),
            (private, [b'$'], b'p') if private.is_none() || private == Some(b'?') => {
                Some(Event::Query(Query::Mode { private: private.is_some(), mode: p(0) }))
            }
            (None | Some(b'?'), [], b'J' | b'K') if p(0) <= 2 => {
                Some(Event::Erase { display: final_byte == b'J', mode: p(0) })
            }
            (None, [], b'r') => {
                // DECSTBM, as xterm.js takes it: ignored unless top < bottom.
                let rows = self.rows;
                let top = p(0).max(1);
                let bottom = if p(1) == 0 { rows } else { p(1).min(rows) };
                if top < bottom {
                    let region = Some((top - 1, bottom - 1)).filter(|&r| r != (0, rows - 1));
                    if self.alt.is_some() {
                        self.alt_region = region;
                    } else {
                        self.normal_region = region;
                    }
                }
                None
            }
            (None, [b' '], b'q') => {
                // DECSCUSR: 0 (or nothing) gives the style back to the client.
                match p(0) {
                    0 => self.cursor_style = None,
                    n @ 1..=6 => self.cursor_style = Some(n as u8),
                    _ => {}
                }
                None
            }
            (None, [], b'h' | b'l') => {
                let on = final_byte == b'h';
                for i in 0..self.params.len().max(1) {
                    match p(i) {
                        4 => self.insert = on,
                        20 => self.newline = on,
                        _ => {}
                    }
                }
                None
            }
            (None, [b'!'], b'p') => {
                // DECSTR: a soft reset clears the scroll region and the shift.
                self.origin = false;
                self.reverse_wraparound = false;
                self.cursor_style = None;
                self.autowrap = true;
                self.insert = false;
                if self.alt.is_some() {
                    self.alt_region = None;
                } else {
                    self.normal_region = None;
                }
                self.shift_out = false;
                None
            }
            (Some(b'?'), [], b'h' | b'l') => {
                let on = final_byte == b'h';
                let mut event = None;
                for i in 0..self.params.len().max(1) {
                    match p(i) {
                        2026 => self.sync = on,
                        9 | 1000 | 1002 | 1003 if !on => self.mouse = MouseMode::Off,
                        9 => self.mouse = MouseMode::X10,
                        1000 => self.mouse = MouseMode::Click,
                        1002 => self.mouse = MouseMode::Drag,
                        1003 => self.mouse = MouseMode::Motion,
                        1006 if on => self.mouse_encoding = MouseEncoding::Sgr,
                        1016 if on => self.mouse_encoding = MouseEncoding::SgrPixels,
                        45 => self.reverse_wraparound = on,
                        12 => self.cursor_blink = Some(on),
                        1006 | 1016 => self.mouse_encoding = MouseEncoding::Default,
                        6 => {
                            self.origin = on;
                            if !on {
                                event = event.or(Some(Event::OriginReset));
                            }
                        }
                        7 => self.autowrap = on,
                        1004 => self.focus = on,
                        mode @ (47 | 1047 | 1049) => {
                            let variant = match mode {
                                47 => AltVariant::Plain,
                                1047 => AltVariant::Clear,
                                _ => AltVariant::SaveCursor,
                            };
                            if on && self.alt.is_none() {
                                self.alt = Some(variant);
                                event = Some(Event::AltEnter(variant));
                            } else if !on && self.alt.is_some() {
                                self.alt = None;
                                self.alt_region = None;
                                event = Some(Event::AltLeave(mode));
                            }
                        }
                        _ => {}
                    }
                }
                event
            }
            _ => None,
        }
    }

    /// The last title the program set (OSC 0 or 2) since the last call.
    pub fn take_title(&mut self) -> Option<String> {
        self.new_title.take()
    }

    fn osc_end(&mut self, bel: bool) -> Option<Event> {
        self.done();
        if let Some(title) = self.title.finish() {
            self.new_title = Some(title);
        }
        let which = self.colours.finish();
        (!which.is_empty()).then_some(Event::Query(Query::Color { which, bel }))
    }

    /// A C0 control inside an escape or a control sequence runs at once, as in xterm.js; it is not part of the tail.
    fn executes(&mut self, b: u8) -> bool {
        if b < 0x20 {
            self.joins = false;
            match b {
                0x0e => self.shift_out = true,
                0x0f => self.shift_out = false,
                _ => {}
            }
            return true;
        }
        false
    }

    fn push(&mut self, b: u8) {
        if self.tail.len() < TAIL_CAP {
            self.tail.push(b);
        }
    }

    /// A sequence ended: xterm.js forgets the character before it.
    fn done(&mut self) {
        self.state = State::Ground;
        self.tail.clear();
        self.joins = false;
    }
}

#[cfg(test)]
mod tests;

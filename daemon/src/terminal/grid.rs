//! The grids behind [`Grid`]: `alacritty_terminal` and `vt100`, each beside a [`Scanner`] that keeps what the crate
//! does not expose. Both describe their state as a snapshot [`Model`]; [`encode`] does the rest.

use super::incomplete_utf8_tail;
use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line as AlLine, Point};
use alacritty_terminal::term::cell::{Cell as AlCell, Flags};
use alacritty_terminal::term::test::TermSize;
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{self, CharsetIndex, NamedColor, Processor, StandardCharset};
use unicode_width::UnicodeWidthChar;

use super::queries::{self, Answering, Colours};
use super::snapshot::{
    self, AltVariant, Cell, Charset, Color, Cursor, Event, Line, Model, Modes, Pen, Scanner, Screen, Width, attr,
};
use super::{Capture, Grid, MIN_COLS};

/// The grid named `name` (`alacritty` or `vt100`), for tools that compare them.
pub fn by_name(name: &str, cols: u16, rows: u16) -> Option<Box<dyn Grid>> {
    match name {
        "alacritty" => Some(Box::new(AlacrittyGrid::new(cols, rows))),
        "vt100" => Some(Box::new(Vt100Grid::new(cols, rows))),
        _ => None,
    }
}

/// alacritty's events (title, bell, its own query answers) are not used: the daemon answers queries itself.
struct Silent;
impl EventListener for Silent {}

/// The normal screen while the alternate one shows.
enum Normal {
    /// In alacritty's hidden grid, read out only when a snapshot or a resize needs it: a switch to the alternate screen
    /// costs no copy of the screen and its scrollback (a program can switch thousands of times a second). `saved` is
    /// its saved cursor as it was just before the switch, which the switch overwrites.
    Hidden { saved: Cursor },
    /// Read out, and cut to every size since (alacritty reflows the hidden grid; xterm.js does not).
    Kept(Screen),
}

/// `alacritty_terminal` behind [`Grid`].
pub struct AlacrittyGrid {
    term: Term<Silent>,
    parser: Processor,
    scanner: Scanner,
    /// The normal screen while the alternate one shows. Nothing writes to it meanwhile.
    normal: Option<Normal>,
    /// The start of a character the last feed cut, held back: vte 0.15 skips the byte after a character split
    /// across two `advance` calls.
    pending: Vec<u8>,
    /// The normal screen's scrollback length when its cursor was saved (see [`Event::SaveCursor`]).
    saved_history: usize,
    /// The normal screen's saved cursor while `?47` or `?1047` shows the alternate one.
    kept_saved: Option<alacritty_terminal::grid::Cursor<AlCell>>,
    /// The tab stops, once a program changed them (alacritty keeps them private).
    tabs: Option<Vec<bool>>,
    colours: Colours,
}

impl AlacrittyGrid {
    pub fn new(cols: u16, rows: u16) -> Self {
        let config = Config { scrolling_history: snapshot::SCROLLBACK_LINES, ..Config::default() };
        AlacrittyGrid {
            term: Term::new(config, &size(cols, rows), Silent),
            parser: Processor::new(),
            scanner: Scanner::new(rows),
            normal: None,
            pending: Vec::new(),
            saved_history: 0,
            kept_saved: None,
            tabs: None,
            colours: Colours::default(),
        }
    }

    fn apply(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        let whole = self.pending.len() - incomplete_utf8_tail(&self.pending);
        // xterm.js drops bytes that are not UTF-8; vte would print U+FFFD for them, and shift the line.
        let mut marks = false;
        for chunk in self.pending[..whole].utf8_chunks() {
            let text = chunk.valid();
            marks |= !text.is_ascii() && text.chars().any(|c| !c.is_ascii() && c.width() == Some(0));
            self.parser.advance(&mut self.term, text.as_bytes());
        }
        self.pending.drain(..whole);
        if marks {
            self.cap_marks();
        }
        // alacritty holds the output of a synchronized update back (for its renderer): nothing renders here, and a
        // snapshot must see every byte, so the hold is released at once.
        self.parser.stop_sync(&mut self.term);
    }

    /// Caps every cell of the screen at [`snapshot::MAX_COMBINING`] combining marks. alacritty keeps all a cell is given,
    /// so marks piled onto one cell would grow without end (4 MB of them, 8 MB of memory, and a slow attach). They land
    /// only on the screen (the cursor's line), so one sweep after each feed that carried any keeps every cell capped:
    /// what scrolls into the scrollback was capped already.
    fn cap_marks(&mut self) {
        let grid = self.term.grid_mut();
        let (lines, cols) = (grid.screen_lines(), grid.columns());
        for line in 0..lines {
            for col in 0..cols {
                let cell = &mut grid[AlLine(line as i32)][Column(col)];
                let Some(marks) = cell.zerowidth().filter(|z| z.len() > snapshot::MAX_COMBINING) else { continue };
                let kept = marks[..snapshot::MAX_COMBINING].to_vec();
                let (underline, link) = (cell.underline_color(), cell.hyperlink());
                cell.extra = None;
                cell.set_underline_color(underline);
                cell.set_hyperlink(link);
                for mark in kept {
                    cell.push_zerowidth(mark);
                }
            }
        }
    }

    /// Where the saved cursor's row (`line`) is now, as xterm.js has it: lines that scrolled into the scrollback since
    /// the save took it up with them (to the top at most). The alternate screen has no scrollback.
    fn saved_row(&self, line: i32) -> i32 {
        if self.term.mode().contains(TermMode::ALT_SCREEN) {
            return line;
        }
        let scrolled = self.term.history_size().saturating_sub(self.saved_history);
        (line - scrolled as i32).max(0)
    }

    /// Sets alacritty's one scroll region to the active screen's (xterm.js keeps one per screen), keeping the cursor.
    fn set_region(&mut self, region: Option<(u16, u16)>) {
        let rows = self.term.screen_lines();
        let (top, bottom) = region.map_or((1, rows), |(t, b)| (usize::from(t) + 1, usize::from(b) + 1));
        let cursor = self.term.grid().cursor.clone();
        ansi::Handler::set_scrolling_region(&mut self.term, top, Some(bottom));
        self.term.grid_mut().cursor = cursor;
    }

    fn modes(&self) -> Modes {
        let m = *self.term.mode();
        Modes {
            show_cursor: m.contains(TermMode::SHOW_CURSOR),
            app_cursor: m.contains(TermMode::APP_CURSOR),
            app_keypad: m.contains(TermMode::APP_KEYPAD),
            // alacritty keeps each tracking mode apart (and has no `?9`); xterm.js has one.
            mouse: self.scanner.mouse,
            mouse_encoding: self.scanner.mouse_encoding,
            reverse_wraparound: self.scanner.reverse_wraparound,
            focus: m.contains(TermMode::FOCUS_IN_OUT),
            bracketed_paste: m.contains(TermMode::BRACKETED_PASTE),
            autowrap: m.contains(TermMode::LINE_WRAP),
            origin: m.contains(TermMode::ORIGIN),
            insert: m.contains(TermMode::INSERT),
            newline: m.contains(TermMode::LINE_FEED_NEW_LINE),
            sync: self.scanner.sync,
            cursor_style: self.scanner.cursor_style,
            cursor_blink: self.scanner.cursor_blink,
        }
    }

    /// The active screen, with `region` as its scroll region.
    fn screen(&self, region: Option<(u16, u16)>) -> Screen {
        let g = self.term.grid();
        let cols = g.columns();
        let history = g.history_size().min(snapshot::SCROLLBACK_LINES) as i32;
        let lines = (-history..g.screen_lines() as i32)
            .map(|l| {
                let row = &g[AlLine(l)];
                let cells: Vec<Cell> = (0..cols).map(|c| cell(&row[Column(c)])).collect();
                let wrapped = cols > 0 && row[Column(cols - 1)].flags.contains(Flags::WRAPLINE);
                Line { cells, wrapped }
            })
            .collect();
        let mut saved = cursor(&g.saved_cursor);
        saved.row = self.saved_row(i32::from(saved.row)) as u16;
        Screen { lines, cursor: cursor(&g.cursor), saved, region }
    }

    /// Reads the hidden normal screen out of alacritty, once: alacritty shows its inactive grid only by swapping it
    /// in. While the alternate screen shows, the hidden grid's saved cursor is its cursor (each switch sets one to
    /// the other), so the swap back, which does the same, changes nothing there; the alternate grid, which that swap
    /// clears, is put back whole.
    fn keep_normal(&mut self) {
        let Some(Normal::Hidden { saved }) = &self.normal else { return };
        let saved = saved.clone();
        if !self.term.mode().contains(TermMode::ALT_SCREEN) {
            self.normal = None;
            return;
        }
        let alt = self.term.grid().clone();
        self.term.swap_alt();
        let screen = Screen { saved, ..self.screen(None) };
        self.term.swap_alt();
        *self.term.grid_mut() = alt;
        self.normal = Some(Normal::Kept(screen));
    }

    /// Everything a snapshot redraws.
    pub fn model(&mut self) -> Model {
        self.keep_normal();
        let (cols, rows) = self.size();
        let alt_active = self.term.mode().contains(TermMode::ALT_SCREEN);
        let (normal, alt) = match (&self.normal, alt_active) {
            (Some(Normal::Kept(normal)), true) => {
                let variant = self.scanner.alt.unwrap_or(AltVariant::SaveCursor);
                let normal = Screen { region: self.scanner.normal_region, ..normal.clone() };
                (normal, Some((variant, self.screen(self.scanner.alt_region))))
            }
            _ => (self.screen(self.scanner.normal_region), None),
        };
        Model {
            cols,
            rows,
            normal,
            alt,
            modes: self.modes(),
            shift_out: self.scanner.shift_out,
            tail: self.scanner.tail().to_vec(),
            joins: self.scanner.joins,
            tabs: custom_tabs(self.tabs.as_ref()),
        }
    }

    /// ED or EL as xterm.js does them (see [`Event::Erase`]). xterm.js keeps "this line continues the one above" on
    /// the line; alacritty keeps it as a flag on the last cell of the line above, so that is the flag changed here.
    fn erase(&mut self, display: bool, mode: u16) {
        let cols = self.term.columns();
        let rows = self.term.screen_lines() as i32;
        let history = self.term.history_size() as i32;
        let grid = self.term.grid_mut();
        // xterm.js first moves the cursor back onto the last column, ending a pending wrap.
        grid.cursor.input_needs_wrap = false;
        let Point { line, column } = grid.cursor.point;
        let (y, x) = (line.0, column.0);
        let bg = grid.cursor.template.bg;
        let blank = |grid: &mut alacritty_terminal::Grid<AlCell>, y: i32, from: usize, to: usize| {
            for cell in &mut grid[AlLine(y)][Column(from)..Column(to.min(cols))] {
                *cell = bg.into();
            }
        };
        let continues = |grid: &mut alacritty_terminal::Grid<AlCell>, y: i32, on: bool| {
            if y > -history && y <= rows {
                grid[AlLine(y - 1)][Column(cols - 1)].flags.set(Flags::WRAPLINE, on);
            }
        };
        let wraps = |grid: &alacritty_terminal::Grid<AlCell>, y: i32| {
            grid[AlLine(y)][Column(cols - 1)].flags.contains(Flags::WRAPLINE)
        };
        match (display, mode) {
            (false, _) => {
                let (from, to) = match mode {
                    0 => (x, cols),
                    1 => (0, x + 1),
                    _ => (0, cols),
                };
                let next = wraps(grid, y);
                blank(grid, y, from, to);
                continues(grid, y + 1, next);
                if mode == 2 || (mode == 0 && x == 0) {
                    continues(grid, y, false);
                }
            }
            (true, 0) => {
                blank(grid, y, x, cols);
                for below in y + 1..rows {
                    blank(grid, below, 0, cols);
                }
                if x == 0 {
                    continues(grid, y, false);
                }
            }
            (true, 1) => {
                let next = wraps(grid, y) && x + 1 < cols;
                for above in 0..y {
                    blank(grid, above, 0, cols);
                }
                blank(grid, y, 0, x + 1);
                continues(grid, y + 1, next);
                continues(grid, 0, false);
                continues(grid, y, false);
            }
            _ => {
                for row in 0..rows {
                    blank(grid, row, 0, cols);
                }
                continues(grid, 0, false);
            }
        }
    }

    /// The screen's text, one line per row (for a recorder waiting for something to show).
    pub fn screen_text(&self) -> String {
        let g = self.term.grid();
        (0..g.screen_lines() as i32)
            .map(|l| (0..g.columns()).map(|c| g[AlLine(l)][Column(c)].c).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn answer(&self, query: &snapshot::Query) -> Vec<u8> {
        let modes = self.modes();
        let cursor = &self.term.grid().cursor;
        let at = Answering {
            modes: &modes,
            colours: self.colours,
            row: cursor.point.line.0.max(0) as u16,
            col: cursor.point.column.0 as u16,
            pending_wrap: cursor.input_needs_wrap,
            alt_screen: self.term.mode().contains(TermMode::ALT_SCREEN),
            region: self.scanner.region(),
            rows: self.term.grid().screen_lines() as u16,
        };
        queries::answer(query, &at)
    }
}

impl Grid for AlacrittyGrid {
    fn bracketed_paste(&self) -> bool {
        self.modes().bracketed_paste
    }

    fn set_colours(&mut self, colours: Colours) {
        self.colours = colours;
    }

    fn take_title(&mut self) -> Option<String> {
        self.scanner.take_title()
    }

    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut replies = Vec::new();
        let mut pos = 0;
        while pos < bytes.len() {
            let (n, event) = self.scanner.scan(&bytes[pos..]);
            let end = pos + n;
            match event {
                None => self.apply(&bytes[pos..end]),
                Some(Event::AltEnter(variant)) => {
                    // The normal screen stays as it is just before the byte that switches away from it; only its saved
                    // cursor, which the switch overwrites, is read now.
                    self.apply(&bytes[pos..end - 1]);
                    if !self.term.mode().contains(TermMode::ALT_SCREEN) {
                        let g = self.term.grid();
                        let mut saved = cursor(&g.saved_cursor);
                        saved.row = self.saved_row(i32::from(saved.row)) as u16;
                        self.normal = Some(Normal::Hidden { saved });
                    }
                    let kept = self.term.grid().saved_cursor.clone();
                    let history = self.term.history_size();
                    self.apply(&bytes[end - 1..end]);
                    if variant == AltVariant::SaveCursor {
                        self.saved_history = history;
                    } else if !self.term.mode().contains(TermMode::ALT_SCREEN) {
                        // alacritty knows `?1049` only; xterm.js switches the same way for `?47` and `?1047`, and
                        // keeps the normal screen's saved cursor, which alacritty's switch overwrites.
                        self.term.swap_alt();
                        self.kept_saved = Some(kept);
                    }
                    self.set_region(self.scanner.region());
                }
                Some(Event::AltLeave(mode)) => {
                    self.apply(&bytes[pos..end]);
                    if mode != 1049 && self.term.mode().contains(TermMode::ALT_SCREEN) {
                        // xterm.js leaves the cursor where it was on the alternate screen.
                        let point = self.term.grid().cursor.point;
                        self.term.swap_alt();
                        self.term.grid_mut().cursor.point = point;
                    }
                    if let Some(kept) = self.kept_saved.take() {
                        self.term.grid_mut().saved_cursor = kept;
                    }
                    self.set_region(self.scanner.region());
                }
                Some(Event::TabSet | Event::TabClear { .. }) => {
                    self.apply(&bytes[pos..end]);
                    let cols = self.term.columns();
                    let col = self.term.grid().cursor.point.column.0;
                    let tabs = self.tabs.get_or_insert_with(|| default_tabs(0, cols));
                    match event {
                        Some(Event::TabClear { all: true }) => tabs.iter_mut().for_each(|t| *t = false),
                        Some(Event::TabClear { all: false }) => tabs[col] = false,
                        _ => tabs[col] = true,
                    }
                }
                Some(Event::Reset) => {
                    self.apply(&bytes[pos..end]);
                    (self.tabs, self.saved_history, self.kept_saved) = (None, 0, None);
                }
                Some(Event::SaveCursor) => {
                    self.apply(&bytes[pos..end]);
                    self.saved_history = self.term.history_size();
                }
                Some(Event::RestoreCursor) => {
                    self.apply(&bytes[pos..end]);
                    let row = self.saved_row(self.term.grid().cursor.point.line.0);
                    self.term.grid_mut().cursor.point.line = AlLine(row);
                }
                Some(Event::Query(query)) => {
                    self.apply(&bytes[pos..end]);
                    replies.extend(self.answer(&query));
                }
                Some(Event::Erase { display, mode }) => {
                    // CAN ends the sequence in alacritty's parser without acting on it.
                    self.apply(&bytes[pos..end - 1]);
                    self.apply(b"\x18");
                    self.erase(display, mode);
                }
                Some(Event::OriginReset) => {
                    self.apply(&bytes[pos..end]);
                    let cursor = &mut self.term.grid_mut().cursor;
                    cursor.point = Point::new(AlLine(0), Column(0));
                    cursor.input_needs_wrap = false;
                }
            }
            pos = end;
        }
        if !self.term.mode().contains(TermMode::ALT_SCREEN) {
            self.normal = None;
        }
        replies
    }

    fn snapshot(&mut self) -> Vec<u8> {
        snapshot::encode(&self.model())
    }

    fn capture(&mut self) -> Capture {
        Capture::Model(Box::new(self.model()))
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        let cols = cols.max(MIN_COLS);
        // Read out before alacritty reflows it: the kept copy is cut instead, as xterm.js does.
        self.keep_normal();
        self.term.resize(size(cols, rows));
        if let Some(tabs) = &mut self.tabs {
            // As alacritty and xterm.js do: the stops kept, new columns get the default ones.
            let defaults = default_tabs(tabs.len(), usize::from(cols));
            tabs.truncate(usize::from(cols));
            tabs.extend(defaults);
        }
        self.scanner.resize(rows);
        if let Some(Normal::Kept(normal)) = &mut self.normal {
            // alacritty reflows the hidden normal screen; the kept copy is only cut to the new size.
            fit(normal, cols, rows);
        }
    }

    fn size(&self) -> (u16, u16) {
        let g = self.term.grid();
        (g.columns() as u16, g.screen_lines() as u16)
    }

    fn reset(&mut self) {
        let (cols, rows) = self.size();
        *self = AlacrittyGrid::new(cols, rows);
    }
}

/// The default tab stops of columns `from..to`: every 8 columns from the first.
fn default_tabs(from: usize, to: usize) -> Vec<bool> {
    (from..to).map(|c| c % 8 == 0).collect()
}

/// The stops of `tabs`, unless they are the default ones.
fn custom_tabs(tabs: Option<&Vec<bool>>) -> Option<Vec<u16>> {
    let tabs = tabs?;
    (*tabs != default_tabs(0, tabs.len()))
        .then(|| tabs.iter().enumerate().filter(|(_, on)| **on).map(|(c, _)| c as u16).collect())
}

fn size(cols: u16, rows: u16) -> TermSize {
    TermSize::new(usize::from(cols.max(MIN_COLS)), usize::from(rows.max(1)))
}

fn fit(screen: &mut Screen, cols: u16, rows: u16) {
    for line in &mut screen.lines {
        line.cells.resize(usize::from(cols), Cell::default());
    }
    while screen.lines.len() < usize::from(rows) {
        screen.lines.push(Line::default());
    }
    for c in [&mut screen.cursor, &mut screen.saved] {
        c.row = c.row.min(rows.saturating_sub(1));
        c.col = c.col.min(cols.saturating_sub(1));
    }
}

fn cell(c: &AlCell) -> Cell {
    let width = if c.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
        Width::Spacer
    } else if c.flags.contains(Flags::WIDE_CHAR) {
        Width::Wide
    } else {
        Width::Narrow
    };
    let combining = c
        .zerowidth()
        .filter(|z| !z.is_empty())
        .map(|z| z.iter().take(snapshot::MAX_COMBINING).collect::<String>().into_boxed_str());
    // alacritty marks where a tab started with a '\t' (for copying); xterm.js leaves those cells as they were.
    let ch = if c.c == '\t' { ' ' } else { c.c };
    Cell { ch, combining, width, pen: pen(c) }
}

fn pen(c: &AlCell) -> Pen {
    let f = c.flags;
    let pairs = [
        (Flags::BOLD, attr::BOLD),
        (Flags::DIM, attr::DIM),
        (Flags::ITALIC, attr::ITALIC),
        (Flags::UNDERLINE, attr::UNDERLINE),
        (Flags::DOUBLE_UNDERLINE, attr::DOUBLE_UNDERLINE),
        (Flags::UNDERCURL, attr::CURLY_UNDERLINE),
        (Flags::DOTTED_UNDERLINE, attr::DOTTED_UNDERLINE),
        (Flags::DASHED_UNDERLINE, attr::DASHED_UNDERLINE),
        (Flags::INVERSE, attr::INVERSE),
        (Flags::HIDDEN, attr::HIDDEN),
        (Flags::STRIKEOUT, attr::STRIKE),
    ];
    let attrs = pairs.iter().filter(|(flag, _)| f.contains(*flag)).fold(0, |a, (_, bit)| a | bit);
    Pen { fg: color(c.fg), bg: color(c.bg), underline: c.underline_color().map(color).unwrap_or_default(), attrs }
}

fn color(c: ansi::Color) -> Color {
    match c {
        ansi::Color::Named(n) if (n as usize) < 16 => Color::Palette(n as u8),
        // The dim variants stand for the dimmed palette colour.
        ansi::Color::Named(n)
            if (NamedColor::DimBlack as usize..=NamedColor::DimWhite as usize).contains(&(n as usize)) =>
        {
            Color::Palette((n as usize - NamedColor::DimBlack as usize) as u8)
        }
        ansi::Color::Named(_) => Color::Default,
        ansi::Color::Spec(rgb) => Color::Rgb(rgb.r, rgb.g, rgb.b),
        ansi::Color::Indexed(i) => Color::Indexed(i),
    }
}

fn cursor(c: &alacritty_terminal::grid::Cursor<AlCell>) -> Cursor {
    let charset = |i| match c.charsets[i] {
        StandardCharset::Ascii => Charset::Ascii,
        StandardCharset::SpecialCharacterAndLineDrawing => Charset::DecGraphics,
    };
    Cursor {
        row: c.point.line.0.max(0) as u16,
        col: c.point.column.0 as u16,
        pending_wrap: c.input_needs_wrap,
        pen: pen(&c.template),
        charsets: [
            charset(CharsetIndex::G0),
            charset(CharsetIndex::G1),
            charset(CharsetIndex::G2),
            charset(CharsetIndex::G3),
        ],
    }
}

/// `vt100` behind [`Grid`], to compare with alacritty. It keeps less than alacritty does (no autowrap or insert mode,
/// charsets, blink, strike, underline styles; the scroll region, origin mode and saved cursor are private), so the
/// scanner supplies what it can and the rest is lost.
pub struct Vt100Grid {
    parser: vt100::Parser,
    scanner: Scanner,
    normal: Option<Screen>,
    /// As for alacritty: vt100 parses with vte too.
    pending: Vec<u8>,
    colours: Colours,
}

impl Vt100Grid {
    pub fn new(cols: u16, rows: u16) -> Self {
        let size = |n: u16, min: u16| std::num::NonZeroU16::new(n.max(min)).expect("at least 1");
        Vt100Grid {
            parser: vt100::Parser::new(size(rows, 1), size(cols, MIN_COLS), snapshot::SCROLLBACK_LINES),
            scanner: Scanner::new(rows),
            normal: None,
            pending: Vec::new(),
            colours: Colours::default(),
        }
    }

    fn apply(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        let whole = self.pending.len() - incomplete_utf8_tail(&self.pending);
        self.parser.process(&self.pending[..whole]);
        self.pending.drain(..whole);
    }

    fn cursor(&self) -> (u16, u16, bool) {
        let s = self.parser.screen();
        let cols = s.size().1.get();
        let (row, col) = s.cursor_position();
        (row, col.min(cols - 1), col >= cols)
    }

    fn modes(&self) -> Modes {
        let s = self.parser.screen();
        let sc = &self.scanner;
        Modes {
            show_cursor: !s.hide_cursor(),
            app_cursor: s.application_cursor(),
            app_keypad: s.application_keypad(),
            mouse: sc.mouse,
            mouse_encoding: sc.mouse_encoding,
            reverse_wraparound: sc.reverse_wraparound,
            focus: sc.focus,
            bracketed_paste: s.bracketed_paste(),
            autowrap: sc.autowrap,
            origin: sc.origin,
            insert: sc.insert,
            newline: sc.newline,
            sync: sc.sync,
            cursor_style: sc.cursor_style,
            cursor_blink: sc.cursor_blink,
        }
    }

    fn screen(&self, region: Option<(u16, u16)>) -> Screen {
        let s = self.parser.screen();
        let (rows, cols) = (s.size().0.get(), s.size().1.get());
        let mut view = s.clone();
        let mut lines = Vec::new();
        // vt100 shows its scrollback only through a view scrolled back; row 0 of a view k lines back is the k-th
        // newest line of the scrollback.
        view.set_scrollback(usize::MAX);
        for back in (1..=view.scrollback()).rev() {
            view.set_scrollback(back);
            lines.push(vt100_line(&view, 0, cols));
        }
        lines.extend((0..rows).map(|r| vt100_line(s, r, cols)));
        let (row, col, pending_wrap) = self.cursor();
        let pen = Pen {
            fg: vt100_color(s.fgcolor()),
            bg: vt100_color(s.bgcolor()),
            underline: Color::Default,
            attrs: vt100_attrs(s.bold(), s.dim(), s.italic(), s.underline(), s.inverse()),
        };
        let cursor = Cursor { row, col, pending_wrap, pen, ..Cursor::default() };
        Screen { lines, cursor, saved: Cursor::default(), region }
    }

    pub fn model(&self) -> Model {
        let s = self.parser.screen();
        let (rows, cols) = (s.size().0.get(), s.size().1.get());
        let (normal, alt) = match (&self.normal, s.alternate_screen()) {
            (Some(normal), true) => {
                let variant = self.scanner.alt.unwrap_or(AltVariant::SaveCursor);
                let normal = Screen { region: self.scanner.normal_region, ..normal.clone() };
                (normal, Some((variant, self.screen(self.scanner.alt_region))))
            }
            _ => (self.screen(self.scanner.normal_region), None),
        };
        Model {
            cols,
            rows,
            normal,
            alt,
            modes: self.modes(),
            shift_out: self.scanner.shift_out,
            tail: self.scanner.tail().to_vec(),
            joins: self.scanner.joins,
            tabs: None,
        }
    }

    fn answer(&self, query: &snapshot::Query) -> Vec<u8> {
        let modes = self.modes();
        let s = self.parser.screen();
        let (row, col, pending_wrap) = self.cursor();
        let at = Answering {
            modes: &modes,
            colours: self.colours,
            row,
            col,
            pending_wrap,
            alt_screen: s.alternate_screen(),
            region: self.scanner.region(),
            rows: s.size().0.get(),
        };
        queries::answer(query, &at)
    }
}

impl Grid for Vt100Grid {
    fn bracketed_paste(&self) -> bool {
        self.modes().bracketed_paste
    }

    fn set_colours(&mut self, colours: Colours) {
        self.colours = colours;
    }

    fn take_title(&mut self) -> Option<String> {
        self.scanner.take_title()
    }

    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut replies = Vec::new();
        let mut pos = 0;
        while pos < bytes.len() {
            let (n, event) = self.scanner.scan(&bytes[pos..]);
            let end = pos + n;
            match event {
                Some(Event::AltEnter(_)) => {
                    self.apply(&bytes[pos..end - 1]);
                    self.normal = Some(self.screen(None));
                    self.apply(&bytes[end - 1..end]);
                }
                Some(Event::Query(query)) => {
                    self.apply(&bytes[pos..end]);
                    replies.extend(self.answer(&query));
                }
                _ => self.apply(&bytes[pos..end]),
            }
            pos = end;
        }
        if !self.parser.screen().alternate_screen() {
            self.normal = None;
        }
        replies
    }

    fn snapshot(&mut self) -> Vec<u8> {
        snapshot::encode(&self.model())
    }

    fn capture(&mut self) -> Capture {
        Capture::Model(Box::new(self.model()))
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        let size = |n: u16, min: u16| std::num::NonZeroU16::new(n.max(min)).expect("at least 1");
        self.parser.screen_mut().set_size(size(rows, 1), size(cols, MIN_COLS));
        self.scanner.resize(rows);
        if let Some(normal) = &mut self.normal {
            fit(normal, cols, rows);
        }
    }

    fn size(&self) -> (u16, u16) {
        let (rows, cols) = self.parser.screen().size();
        (cols.get(), rows.get())
    }

    fn reset(&mut self) {
        let (cols, rows) = self.size();
        *self = Vt100Grid::new(cols, rows);
    }
}

fn vt100_line(s: &vt100::Screen, row: u16, cols: u16) -> Line {
    let cells = (0..cols)
        .map(|c| match s.cell(row, c) {
            Some(cell) => vt100_cell(cell),
            None => Cell::default(),
        })
        .collect();
    Line { cells, wrapped: s.row_wrapped(row) }
}

fn vt100_cell(c: &vt100::Cell) -> Cell {
    let mut chars = c.contents().chars();
    let ch = chars.next().unwrap_or(' ');
    let rest: String = chars.take(snapshot::MAX_COMBINING).collect();
    let width = if c.is_wide_continuation() {
        Width::Spacer
    } else if c.is_wide() {
        Width::Wide
    } else {
        Width::Narrow
    };
    let pen = Pen {
        fg: vt100_color(c.fgcolor()),
        bg: vt100_color(c.bgcolor()),
        underline: Color::Default,
        attrs: vt100_attrs(c.bold(), c.dim(), c.italic(), c.underline(), c.inverse()),
    };
    Cell { ch, combining: (!rest.is_empty()).then(|| rest.into_boxed_str()), width, pen }
}

/// vt100 does not tell `SGR 31` from `SGR 38;5;1`: the first 16 are taken as the former, the commoner one.
fn vt100_color(c: vt100::Color) -> Color {
    match c {
        vt100::Color::Default => Color::Default,
        vt100::Color::Idx(i) if i < 16 => Color::Palette(i),
        vt100::Color::Idx(i) => Color::Indexed(i),
        vt100::Color::Rgb(r, g, b) => Color::Rgb(r, g, b),
    }
}

fn vt100_attrs(bold: bool, dim: bool, italic: bool, underline: bool, inverse: bool) -> u16 {
    [
        (bold, attr::BOLD),
        (dim, attr::DIM),
        (italic, attr::ITALIC),
        (underline, attr::UNDERLINE),
        (inverse, attr::INVERSE),
    ]
    .iter()
    .filter(|(on, _)| *on)
    .fold(0, |a, (_, bit)| a | bit)
}

#[cfg(test)]
mod tests;

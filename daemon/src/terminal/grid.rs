//! The grids behind [`Grid`]: `alacritty_terminal` and `vt100`, each beside a [`Scanner`] that keeps what the crate
//! does not expose. Both describe their state as a snapshot [`Model`]; [`encode`] does the rest.

use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line as AlLine};
use alacritty_terminal::term::cell::{Cell as AlCell, Flags};
use alacritty_terminal::term::test::TermSize;
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{self, CharsetIndex, CursorShape, NamedColor, Processor, StandardCharset};

use super::Grid;
use super::queries::{self, Answering};
use super::snapshot::{
    self, AltVariant, Cell, Charset, Color, Cursor, Event, Line, Model, Modes, MouseEncoding, MouseMode, Pen, Scanner,
    Screen, Width, attr,
};

/// The grid named `name` (`alacritty` or `vt100`), for tools that compare them.
pub fn by_name(name: &str, cols: u16, rows: u16) -> Option<Box<dyn Grid>> {
    match name {
        "alacritty" => Some(Box::new(AlacrittyGrid::new(cols, rows))),
        _ => None,
    }
}

/// alacritty's events (title, bell, its own query answers) are not used: the daemon answers queries itself.
struct Silent;
impl EventListener for Silent {}

/// `alacritty_terminal` behind [`Grid`].
pub struct AlacrittyGrid {
    term: Term<Silent>,
    parser: Processor,
    scanner: Scanner,
    /// The normal screen as it was when the alternate one was entered (alacritty keeps it, but privately). Nothing
    /// writes to it while the alternate screen is active.
    normal: Option<Screen>,
}

impl AlacrittyGrid {
    pub fn new(cols: u16, rows: u16) -> Self {
        let config = Config { scrolling_history: snapshot::SCROLLBACK_LINES, ..Config::default() };
        AlacrittyGrid {
            term: Term::new(config, &size(cols, rows), Silent),
            parser: Processor::new(),
            scanner: Scanner::new(rows),
            normal: None,
        }
    }

    fn apply(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.term, bytes);
        // alacritty holds the output of a synchronized update back (for its renderer): nothing renders here, and a
        // snapshot must see every byte, so the hold is released at once.
        self.parser.stop_sync(&mut self.term);
    }

    fn modes(&self) -> Modes {
        let m = *self.term.mode();
        let mouse = if m.contains(TermMode::MOUSE_MOTION) {
            MouseMode::Motion
        } else if m.contains(TermMode::MOUSE_DRAG) {
            MouseMode::Drag
        } else if m.contains(TermMode::MOUSE_REPORT_CLICK) {
            MouseMode::Click
        } else {
            MouseMode::Off
        };
        let mouse_encoding = if m.contains(TermMode::SGR_MOUSE) {
            MouseEncoding::Sgr
        } else if m.contains(TermMode::UTF8_MOUSE) {
            MouseEncoding::Utf8
        } else {
            MouseEncoding::Default
        };
        let style = self.term.cursor_style();
        let cursor_style = (style != Config::default().default_cursor_style).then(|| {
            let steady = u8::from(!style.blinking);
            match style.shape {
                CursorShape::Underline => 3 + steady,
                CursorShape::Beam => 5 + steady,
                _ => 1 + steady,
            }
        });
        Modes {
            show_cursor: m.contains(TermMode::SHOW_CURSOR),
            app_cursor: m.contains(TermMode::APP_CURSOR),
            app_keypad: m.contains(TermMode::APP_KEYPAD),
            mouse,
            mouse_encoding,
            focus: m.contains(TermMode::FOCUS_IN_OUT),
            bracketed_paste: m.contains(TermMode::BRACKETED_PASTE),
            autowrap: m.contains(TermMode::LINE_WRAP),
            origin: m.contains(TermMode::ORIGIN),
            insert: m.contains(TermMode::INSERT),
            newline: m.contains(TermMode::LINE_FEED_NEW_LINE),
            sync: self.scanner.sync,
            cursor_style,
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
        Screen { lines, cursor: cursor(&g.cursor), saved: cursor(&g.saved_cursor), region }
    }

    /// Everything a snapshot redraws.
    pub fn model(&self) -> Model {
        let (cols, rows) = self.size();
        let alt_active = self.term.mode().contains(TermMode::ALT_SCREEN);
        let (normal, alt) = match (&self.normal, alt_active) {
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
            row: cursor.point.line.0.max(0) as u16,
            col: cursor.point.column.0 as u16,
            pending_wrap: cursor.input_needs_wrap,
            alt_screen: self.term.mode().contains(TermMode::ALT_SCREEN),
        };
        queries::answer(query, &at)
    }
}

impl Grid for AlacrittyGrid {
    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut replies = Vec::new();
        let mut pos = 0;
        while pos < bytes.len() {
            let (n, event) = self.scanner.scan(&bytes[pos..]);
            let end = pos + n;
            match event {
                None => self.apply(&bytes[pos..end]),
                Some(Event::AltEnter(_)) => {
                    // Keep the normal screen as it is just before the byte that switches away from it.
                    self.apply(&bytes[pos..end - 1]);
                    self.normal = Some(self.screen(None));
                    self.apply(&bytes[end - 1..end]);
                }
                Some(Event::Query(query)) => {
                    self.apply(&bytes[pos..end]);
                    replies.extend(self.answer(&query));
                }
            }
            pos = end;
        }
        if !self.term.mode().contains(TermMode::ALT_SCREEN) {
            self.normal = None;
        }
        replies
    }

    fn snapshot(&self) -> Vec<u8> {
        snapshot::encode(&self.model())
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        self.term.resize(size(cols, rows));
        self.scanner.resize(rows);
        if let Some(normal) = &mut self.normal {
            // alacritty reflows the hidden normal screen; the kept copy is only cut to the new size.
            fit(normal, cols, rows);
        }
    }

    fn size(&self) -> (u16, u16) {
        let g = self.term.grid();
        (g.columns() as u16, g.screen_lines() as u16)
    }
}

fn size(cols: u16, rows: u16) -> TermSize {
    TermSize::new(usize::from(cols.max(1)), usize::from(rows.max(1)))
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
    let combining = c.zerowidth().filter(|z| !z.is_empty()).map(|z| z.iter().collect::<String>().into_boxed_str());
    Cell { ch: c.c, combining, width, pen: pen(c) }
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

#[cfg(test)]
mod tests;

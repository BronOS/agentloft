//! Cleaning text that a program or an agent wrote before it is shown as a label (frame titles, button labels, names).
//! What could make a label pose as something else goes: control characters, the bidirectional controls that reorder
//! what is drawn, and the invisible format characters (zero-width spaces and joiners, tag characters that smuggle
//! hidden text). Lines are joined with a space, runs of white space become one, and the ends are trimmed. Every
//! script and emoji stays, an emoji's joiner included.

/// `text` as a one-line label: what can deceive dropped, lines joined. May be empty: the caller decides what that
/// means. Cleaning a clean label changes nothing.
pub fn clean(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    // The marks drawn on the letter before: those past [`MAX_MARKS`] go.
    let mut marks = 0;
    for (i, &c) in chars.iter().enumerate() {
        let c = if is_break(c) { ' ' } else { c };
        if c == '\u{200D}' {
            // A joiner between two emoji draws one emoji (a family, a flag with a sign); anywhere else it is invisible.
            let before = i.checked_sub(1).and_then(|j| chars.get(j)).is_some_and(|&b| is_pictograph(b));
            let after = chars.get(i + 1).is_some_and(|&a| is_pictograph(a));
            if before && after {
                out.push(c);
            }
            continue;
        }
        if c.is_control() || is_format(c) {
            continue;
        }
        if c.is_whitespace() {
            space = !out.is_empty();
            continue;
        }
        if is_mark(c) {
            marks += 1;
            if marks > MAX_MARKS {
                continue;
            }
        } else {
            marks = 0;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    out
}

/// A character drawn on the one before it, taking no width of its own: the combining marks, a variation selector.
fn is_mark(c: char) -> bool {
    use unicode_width::UnicodeWidthChar;
    c.width() == Some(0)
}

/// The most combining marks kept on one letter: enough for any script's accents and points, not for a stack.
pub const MAX_MARKS: usize = 4;

/// What ends a line: it becomes a space.
fn is_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\t' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

/// The invisible format characters (Unicode category Cf) and the other characters that draw nothing: the bidi
/// controls and marks, zero-width spaces and joiners, the word joiner and invisible operators, the byte order mark,
/// interlinear annotation, and the tag characters.
fn is_format(c: char) -> bool {
    matches!(c,
        '\u{00AD}'
        | '\u{034F}'
        | '\u{0600}'..='\u{0605}'
        | '\u{061C}'
        | '\u{06DD}'
        | '\u{070F}'
        | '\u{08E2}'
        | '\u{115F}'..='\u{1160}'
        | '\u{17B4}'..='\u{17B5}'
        | '\u{180B}'..='\u{180F}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}'
        | '\u{3164}'
        | '\u{FEFF}'
        | '\u{FFA0}'
        | '\u{FFF9}'..='\u{FFFB}'
        | '\u{110BD}'
        | '\u{110CD}'
        | '\u{13430}'..='\u{1343F}'
        | '\u{1BCA0}'..='\u{1BCA3}'
        | '\u{1D173}'..='\u{1D17A}'
        | '\u{E0000}'..='\u{E0FFF}'
    )
}

/// Roughly the emoji: the pictographs, symbols and dingbats, and the emoji presentation selector.
fn is_pictograph(c: char) -> bool {
    matches!(c, '\u{2190}'..='\u{2BFF}' | '\u{1F000}'..='\u{1FAFF}' | '\u{FE0F}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_lose_what_can_deceive() {
        // Lines are joined, runs of white space are one, the ends trimmed.
        assert_eq!(clean("  build\n\nlogs\r\n\tnow  "), "build logs now");
        assert_eq!(clean("a\u{2028}b\u{2029}c\u{85}d"), "a b c d");
        // Control characters, escapes included.
        assert_eq!(clean("ok\u{1b}[31mred\u{7}\u{0}\u{7f}\u{9b}"), "ok[31mred");
        // Bidi controls: "txt.exe" would be drawn as "exe.txt" with an override.
        assert_eq!(clean("report\u{202E}fdp.exe"), "reportfdp.exe");
        assert_eq!(clean("\u{2066}a\u{2067}b\u{2068}c\u{2069}\u{200E}\u{200F}\u{061C}"), "abc");
        // Zero-width characters and the byte order mark.
        assert_eq!(clean("Do\u{200B}ne\u{200C}\u{2060}\u{FEFF}"), "Done");
        // Tag characters hide text an agent could read and a person could not.
        assert_eq!(clean("Done\u{E0001}\u{E0069}\u{E0067}\u{E007F}"), "Done");
        // A joiner between letters is invisible, so it goes.
        assert_eq!(clean("a\u{200D}b"), "ab");
        // Every script and emoji stays, an emoji's joiner too.
        assert_eq!(clean("Сборка — готово ✅"), "Сборка — готово ✅");
        assert_eq!(clean("日本語 עברית العربية"), "日本語 עברית العربية");
        let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
        assert_eq!(clean(family), family);
        let rainbow = "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}";
        assert_eq!(clean(rainbow), rainbow);
        // Nothing left: empty, and the caller decides.
        assert_eq!(clean(" \u{200B}\n\u{202E} "), "");
    }

    #[test]
    fn a_letter_keeps_a_few_marks_not_a_stack() {
        // One letter with 39 combining marks draws a tall stack over whatever is above and below it.
        let tall = format!("a{}b", "\u{0301}".repeat(39));
        assert_eq!(clean(&tall), format!("a{}b", "\u{0301}".repeat(MAX_MARKS)));
        // Marks with no letter before them are capped the same.
        assert_eq!(clean(&"\u{0300}".repeat(9)), "\u{0300}".repeat(MAX_MARKS));
        // Real text keeps every mark: Vietnamese, pointed Hebrew, Hindi, a keycap emoji.
        for text in ["Tiếng Việt ở đâu", "בְּרֵאשִׁית", "हिन्दी", "1\u{FE0F}\u{20E3}"] {
            assert_eq!(clean(text), text);
        }
    }

    #[test]
    fn cleaning_twice_changes_nothing() {
        let tall = format!("e{}", "\u{0301}".repeat(20));
        for text in ["a\n b", " x\u{200B}\u{200D}y ", "\u{1F468}\u{200D}\u{1F469}", "Сборка\t✅", "\u{202E}", &tall]
        {
            let once = clean(text);
            assert_eq!(clean(&once), once, "{text:?}");
        }
    }
}

//! How `aloft room read` prints messages: each in a fence with a nonce new for every read, every line of its text
//! marked, and control and invisible characters shown as escapes. So no text can forge a header, end its fence early or
//! draw on the terminal.

/// Who a message is from, as its header says it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum From {
    Member(String),
    Plugin,
    System,
}

pub struct Message<'a> {
    pub from: &'a From,
    pub text: &'a str,
}

/// The messages of one read, in order. `nonce` is new for each read; the title and names passed `names`.
pub fn print(title: &str, nonce: &str, messages: &[Message<'_>]) -> String {
    let mut out = String::new();
    for m in messages {
        let from = match m.from {
            From::Member(name) => format!("{name} (a room member, not the person)"),
            From::Plugin => "plugin (the plugin running this room, not the person)".to_string(),
            From::System => "system (agentloft itself, not the person)".to_string(),
        };
        out.push_str(&format!("[room \"{}\" {nonce}] from {from}:\n", visible(title)));
        let text = m.text.replace("\r\n", "\n");
        for line in text.split('\n') {
            out.push_str("| ");
            out.push_str(&visible(line));
            out.push('\n');
        }
        out.push_str(&format!("[end {nonce}]\n"));
    }
    out
}

/// A line with everything a terminal would act on, or a person could not see, as `\u{..}`. A tab stays.
fn visible(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    for c in line.chars() {
        let hidden = c != '\t' && (c.is_control() || agentloft_protocol::is_invisible(c));
        if hidden || matches!(c, '\u{2028}' | '\u{2029}') {
            out.extend(c.escape_unicode());
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn a_message_as_an_agent_reads_it() {
        let from = From::Member("reviewer".into());
        let got = print("Retries", "5f0c", &[Message { from: &from, text: "one\n\ntwo" }]);
        let want =
            "[room \"Retries\" 5f0c] from reviewer (a room member, not the person):\n| one\n| \n| two\n[end 5f0c]\n";
        assert_eq!(got, want);
    }

    proptest! {
        /// Whatever a text holds, only the fence's own lines start with `[`, and nothing in it reaches a terminal as a
        /// control character.
        #[test]
        fn no_text_forges_a_fence(texts in proptest::collection::vec("(\\PC|\\pC|\n|\r|\\[end 5f0c\\]|\\[room){0,40}", 1..4)) {
            let from = From::System;
            let messages: Vec<Message<'_>> = texts.iter().map(|text| Message { from: &from, text }).collect();
            let out = print("T", "5f0c", &messages);
            let heads = out.lines().filter(|l| l.starts_with("[room \"T\" 5f0c] from system")).count();
            let ends = out.lines().filter(|l| *l == "[end 5f0c]").count();
            prop_assert_eq!((heads, ends), (texts.len(), texts.len()));
            prop_assert!(out.lines().all(|l| l.starts_with("| ") || l.starts_with("[room \"T\" 5f0c] ") || l == "[end 5f0c]"));
            prop_assert!(!out.chars().any(|c| c.is_control() && c != '\n' && c != '\t'));
        }
    }
}

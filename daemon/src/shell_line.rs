//! A line the person wrote, run as they would type it: by their login shell, with their own aliases, functions and
//! settings (ADR 0062). Everything else that runs keeps its argv and never meets a shell.

use agentloft_protocol::Launch;

/// The longest line, in characters.
pub const MAX_LINE: usize = 4096;

/// The command that runs `line` in `shell`: a login shell that reads what an interactive one reads, where aliases are.
pub fn argv(shell: &str, line: &str) -> Vec<String> {
    let name = shell.rsplit('/').next().unwrap_or(shell);
    // csh takes `-l` only alone.
    let flags: &[&str] = if matches!(name, "csh" | "tcsh") { &["-i", "-c"] } else { &["-l", "-i", "-c"] };
    std::iter::once(shell).chain(flags.iter().copied()).chain([line]).map(String::from).collect()
}

/// The line that `argv` runs, when it is one of [`argv`]'s.
pub fn line_of(argv: &[String]) -> Option<&str> {
    match argv {
        [_, i, c, line] | [_, _, i, c, line] if i == "-i" && c == "-c" => Some(line),
        _ => None,
    }
}

/// A menu entry's command as a line: one stored as words, by an earlier version, too.
pub fn of_entry(launch: Launch) -> Launch {
    match launch {
        Launch::Command { argv } => Launch::Line { line: shell_words::join(argv) },
        other => other,
    }
}

/// `word` as one word of a line.
pub fn quoted(word: &str) -> std::borrow::Cow<'_, str> {
    shell_words::quote(word)
}

/// What a line is called: its first word when that is plainly a program, so a guest never sees more (`TOKEN=x cmd`).
pub fn name(line: &str) -> &str {
    let first = line.split_whitespace().next().unwrap_or_default();
    let plain = first.chars().all(|c| c.is_alphanumeric() || "._+-/~@".contains(c));
    first.rsplit('/').next().filter(|n| plain && !n.is_empty()).unwrap_or("command")
}

/// One line with words in it, not too long.
pub fn ok(line: &str) -> bool {
    !line.trim().is_empty() && line.chars().count() <= MAX_LINE && !line.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_runs_in_the_person_s_own_shell_and_is_found_again() {
        let zsh = argv("/bin/zsh", "brew update && brew upgrade -y");
        assert_eq!(zsh, ["/bin/zsh", "-l", "-i", "-c", "brew update && brew upgrade -y"]);
        assert_eq!(line_of(&zsh), Some("brew update && brew upgrade -y"));
        assert_eq!(line_of(&argv("/bin/tcsh", "buu")), Some("buu"));
        assert_eq!(line_of(&["sh".into(), "-c".into(), "x".into()]), None);
    }

    #[test]
    fn an_entry_stored_as_words_means_the_same_words() {
        let line = |argv: &[&str]| of_entry(Launch::Command { argv: argv.iter().map(|s| s.to_string()).collect() });
        assert_eq!(line(&["buu"]), Launch::Line { line: "buu".into() });
        assert_eq!(line(&["sh", "-c", "echo $HOME; ls"]), Launch::Line { line: "sh -c 'echo $HOME; ls'".into() });
    }

    #[test]
    fn a_line_s_name_is_its_program_and_no_more() {
        assert_eq!(["buu", "/bin/sleep 9", "~/bin/x y"].map(name), ["buu", "sleep", "x"]);
        assert_eq!(["TOKEN=x cmd", "(cd /secret)", "\"a b\" c", "/"].map(name), ["command"; 4]);
    }

    #[test]
    fn a_line_is_one_line_with_words_in_it() {
        assert!(ok("buu"));
        for bad in ["", "  ", "a\nb", "a\0b", &"x".repeat(MAX_LINE + 1)] {
            assert!(!ok(bad), "{bad:?}");
        }
    }
}

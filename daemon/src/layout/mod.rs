//! A project's layout as pure functions: no store, no locks, no I/O. The daemon keeps one document per project and
//! changes it only through these.

use agentloft_protocol::{Layout, TerminalId, Top};

/// Where a terminal sits in its project's layout, for the grant rule: guests see only `Main`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Place {
    /// The tab row: a tab, a split's pane or a group's member.
    Main,
    /// The left, right or bottom panel.
    Panel,
    /// The stack of overlays.
    Overlay,
    /// A terminal record with no place in its layout. Never expected; refused to guests if it happens.
    Nowhere,
}

/// Every terminal as a plain tab of the main area, in the order given; nothing docked, no overlay.
pub fn flat(ids: &[TerminalId]) -> Layout {
    Layout { main: ids.iter().map(|&terminal| Top::Pane { terminal }).collect(), ..Layout::default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_puts_every_terminal_in_main_in_order() {
        let ids = [TerminalId(3), TerminalId(1), TerminalId(2)];
        let layout = flat(&ids);
        let main: Vec<_> = layout
            .main
            .iter()
            .map(|t| match t {
                Top::Pane { terminal } => *terminal,
                other => panic!("not a pane: {other:?}"),
            })
            .collect();
        assert_eq!(main, ids);
        assert!(layout.left.is_empty() && layout.right.is_empty() && layout.bottom.is_empty());
        assert!(layout.overlays.is_empty());
    }
}

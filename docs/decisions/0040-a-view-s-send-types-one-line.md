# 0040. A view's send may type one line after its text

Status: accepted (2026-12-21, Step 3.4; the lead's D64, from Oleg's Annotate try-out, settled with security-chloe).
Amends the send gate's delivery (foundations, "The send gate"; ADR 0039 keeps its rules): a delivery is the paste, then
the send's typed line if it has one, then the one Enter.

## Context
Annotate sent a person's notes as one bracketed paste. Claude Code shows a paste as material someone pasted, not as
the person's own request, so it read the notes as data to look at, not as instructions to act on; the "data, not
instructions" label around them said the same. Typing the whole text instead is unsafe: each newline submits, a leading
`/` or `!` runs a command, and `@` opens a file picker.

## Decision
- **One typed line.** A send may carry `typed`, one line the gate types after the pasted text and before its Enter,
  under the viewers lock after the draft check. The paste ends with a blank line (added unless the text ends so), so
  the line starts on its own instead of running on from the text's last line. The agent reads the line as the person's
  own words and the paste as what it refers to ("These are my notes on the reply above; please address each one.").
- **The Enter goes alone, once the agent has read the rest.** Claude Code reads the keys after a paste's end, in one
  read, as typed text, and a CR among them as a newline: an Enter that reaches it with the line is not submitted. So
  the paste and the line go in one write, and the Enter in another, after the agent's output shows it read them (it
  redraws its prompt) and has then been quiet for 50 ms; at most 1 s after them, when it shows nothing (it is not
  reading). Both are queued together on the terminal's input, whose own writer does the waiting: no key of the
  person's lands between them, and no caller waits.
- **Only a view's Send to agent.** The line comes from the page's `sendToAgent` or the backend's `onSendText` answer,
  and the person sees it in the popover before Send. `agents.send` takes it only with a placement; `host.agents.send`
  refuses it (bad params), so a backend never speaks as the person unseen. A line the backend gave is kept with the
  send id the daemon minted for its text: a send under that id carries that line, or none when the backend gave none
  (bad params otherwise), so a client cannot type a line the backend never gave.
- **The button's direct press.** A view declares the line its send button types with its send default
  (`sendTo.typed`, at the open, a keyed re-open or `setSendTo`), checked then on the rules below and at most 100
  characters (bad params); the window shows it (below). A
  direct press names the line the window showed (`agents.sendText` with `press`): the daemon types the line it holds for that placement, refuses the press (`changed`, nothing sent) when
  the two differ, and fails it when the backend's `onSendText` answer gives another line; with no declared line a
  press types none. The picker keeps the backend's line as above.
- **Where the window shows it** (changed 2026-12-25, from Oleg's try-out: a sentence in the header, there all the time,
  did not look like the app). For a plugin bundled with agentloft (`agentloft.*`, an id the daemon refuses to any other)
  it is in the button's hint, on hover and on focus. For any other plugin it is a row of its own under the header, always
  in sight: those are a stranger's words sent as the person's. The picker shows it before Send for both.
- **The line's rules.** One line of at most 200 characters, counted as characters and never cut; no C0, DEL or C1
  control, no U+2028 or U+2029, no Unicode format character (bidi controls, zero-width ones, the BOM, tags):
  `control`; no `@` anywhere, and not starting with a space, `/ ! # &` or a start the adapter refuses: `prefix`; over
  200: `limited`. A refusal of the line refuses the send, text and all; the adapter's refusals run on it again at each
  try, as on the text. An empty line is bad params. The page and the backend's answer are checked on the same rules
  for every agent before the person sees them.

## Alternatives
- **Type the whole text** (not chosen): newlines submit early, and a text's first sign would run a CLI command.
- **A line inside the paste saying the notes are the person's** (not chosen): it is still read as pasted material.
- **Any sender may type a line** (not chosen): a backend could then speak as the person without their seeing it.

## Consequences
A send with a line is still one delivery under every gate rule (the person's turn, the draft, one per turn). The
queue's preview shows the text only. Tests: `a_typed_line_goes_after_the_paste_then_one_enter`,
`a_refused_typed_line_refuses_the_send`, `a_typed_line_only_on_a_view_s_send`,
`a_minted_send_types_only_the_line_its_backend_gave`,
`the_adapter_s_refusals_apply_to_a_queued_line`, `a_typed_line_s_rules`, `the_format_table_is_unicode_s`
(`daemon/src/agents/gate_tests.rs`), `a_send_text_answer_s_typed_line_is_checked_before_the_picker` (`send_tests.rs`),
`a_press_types_the_declared_line_the_window_showed`, `a_press_s_line_is_not_the_backend_s_to_change` (`send_tests.rs`),
`a_send_default_names_only_what_its_plugin_may_send_to` (`host_views_tests.rs`),
`a_backend_s_send_carries_no_typed_line` (`router.rs`), `the_next_part_waits_for_the_program_to_read_and_settle`
(`daemon/src/terminal/tests.rs`), `a_slow_reader_still_gets_its_enter_alone` (`daemon/tests/agents_deliver.rs`), `a_typed_line_goes_in_after_the_paste_before_the_enter`
(`daemon/tests/agents_deliver.rs`), and the SDK's view and deno-host tests.

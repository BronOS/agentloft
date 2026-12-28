# 0065. Notes on a plugin's page, and core's own line for them

Status: accepted (2026-12-28; Oleg approved the design of Inbox, `docs/design/022-inbox/`, and its mock-up). Extends ADR
0061 from files to any view, and holds ADR 0040's typed line to two fixed texts for such a view.

## Context
Oleg reads a mail in agentloft and wants to discuss it with an agent as he does a file. A mail is not a file: other people
wrote it, nobody can say which lines it has, and only its plugin's backend knows its text. What is typed after a pasted
text reads as the person's own request. So a mail that got one word into that line would speak to the agent as the person.

## Decision
- **`notes: true` on a view in the manifest**, for the hosts `tab` and `overlay`. The backend opens each with a `key`, the
  item's own, and a `title`. Core draws Notes and Send in the header and the panel beside the page, and keeps the notes in
  the browser by plugin and key, so an item has them in an overlay and in a tab.
- **The page marks, and learns no more.** `view.takeNotes` tells it numbers and places, never what a note says. A place is
  a range in its text, with no line numbers. `takeTextNotes` in `view.js` does it all for a page of plain HTML. The quote is
  the page's word, and the page may mark one passage and tell another. So its beginning stands in the field where the note
  is written, before a key can send it, and on the note's card, and it stays as it was when the note was written.
- **The text is asked for when it is sent** (`ctx.views.onItemText`), of the backend, by the daemon. No answer in time,
  or one that is no text, sends nothing. Over 40 KiB of UTF-8 only the beginning goes, and the text says so.
- **The item stands between two marks** with a number that is new for each send, so it cannot hold its own end. The title is
  inside them, and so is what the plugin calls the item and itself ("Kind: mail, from the plugin Gmail"): an update may
  change those words without a new approval. All around the marks is core's own ("an item") or the person's. Before them core
  says that other people wrote what is between.
- **What draws nothing is taken out** of the item, its title, those words and the quotes: control characters but tab and line
  end, and every character that Unicode calls default-ignorable or a format character (zero-width spaces, direction marks,
  fillers, variation selectors, tags). What stays is what writing needs, one at a time and only in its place: a variation
  selector after an emoji or in a keycap, a joiner between two emoji, a joiner or non-joiner after a letter of Arabic,
  Syriac and the Indic, Burmese and Khmer scripts, and the Arabic, Syriac and Kaithi signs that are drawn. Letters, accents
  and emoji stay, but the flags of England, Scotland and Wales become a black one. A mail can still hide a little in where it
  puts those few; it cannot hide a text in a row of them.
- **The typed line is one of two texts in the daemon** (`ITEM_NOTES_LINE`, `ITEM_LINE`). For such a view any other line is
  refused, and so is none. The word for the item in the window ("On the whole mail") is the view's title in the manifest,
  never the item's.
- **Such a view has no send of its own.** `sendToAgent` and `onSendText` are refused, and its plugin does not hear what
  became of a send. So it may name `sendTo: { newTab }` without the right `agents.send`, with no `typed`: core sends there,
  by the person's press alone. A terminal still needs the right.
- **A guest has none of it**: neither the buttons nor that the view takes notes.

## Alternatives
- *The plugin composes the text, as Latest reply does.* Every source of Inbox would then have to get the marks right, and
  one that did not would let a mail speak as the person.
- *A line the plugin writes, checked by rules.* A rule cannot tell a plugin's words from a mail's.

## Consequences
Gmail, Chat and Jira get notes by saying `notes: true` and answering for the text. An agent can still be misled by what it
reads: the marks tell it whose words they are, they do not make it safe. A key has to name the same item everywhere, or
notes show on another one. Notes stay in one browser, as ADR 0061 has it.

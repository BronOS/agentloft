# A plugin that sorts Inbox: `inbox-sorting` 1.0

Inbox shows what the [sources](inbox-feed.md) have, by source and newest first. A **sorter** gives each item a group, a line and a reason, and
Inbox shows the list by those. One plugin at a time provides it in a project. Secretary (`bronos.secretary`, `agentloft-secretary`) is one.

```json
{ "scope": "app", "keepRunning": true, "contributes": { "services": { "provides": { "inbox-sorting": "1.0" }, "collects": ["inbox-feed"] } } }
```

A sorter follows the sources itself, by the rules of a reader. Inbox does not send it anything but the person's own acts. The words, limits
and checks of `inbox-feed.md` hold here too: ids, revs, times, clean text, `was` and `list`, the refusal of a guest.

## Methods

| Method | Takes | Answers |
|---|---|---|
| `describe` | nothing | `{ name, groups, state }` |
| `snapshot` | `{ after? }` | `{ list, total, items, next?, state }`: verdicts, 200 a page |
| `wrong` | `{ source, id, rev, group, note?, keep? }` | `null` |
| `undo` | `{ source, id, rev }` | `null` |
| `again` | nothing | `null`: tries now what waits, for the person's click on "Try now" |

**`describe`**: `groups` is `[{ id, name }]` in the order Inbox shows them, 1 to 20; `id` as an item's, at most 32 characters, `name` at most 60. **The
first group is what needs the person now**: the number on Inbox's icon counts it. **The last of three or more is
everything else**: Inbox shows it closed until the person opens it. A `sync` follows when any of it changes.
How many it marked read today, or would mark, Inbox counts from the verdicts' `mark`.

**The state** is `{ state, text, at }`: `ok`; `setup` when the person has something to set first; `error` when it cannot sort just now. `text` is one line for
the person. **When it is not `ok`, its verdicts still stand**, and Inbox says so above the list.

**A verdict**:

| Field | | Limit | |
|---|---|---|---|
| `source` | needed | 200 | the plugin id of the source |
| `id`, `rev` | needed | 200, 100 | the item's. For another `rev` than the item has now it counts for nothing |
| `group` | needed | 32 | one of `groups`. With one that is not there the item is not sorted |
| `score` | needed | | 0 to 100: the order inside the group, the highest first. Never shown |
| `line` | needed | 200 | what it wants or what happened. Inbox shows it in place of the preview; empty: the preview |
| `why` | needed | 160 | what in the instructions decided it |
| `due` | | 80 | a deadline as the sender wrote it |
| `by` | needed | | `model`, or `person` after a correction |
| `mark` | | | `would`: it would mark it read. `did`: it did |
| `markedAt` | with `did` | | when: ISO 8601 in UTC |

An item without a verdict for its `rev` stands in "Not sorted yet", above the groups. Nothing is hidden, and an item that is read leaves the list
whatever a verdict says.

**`wrong`** is the person's correction: the item belongs in `group`, also when it is the one it is in. `keep: true` says that it should not be marked
read. `note` is at most 500 characters. It holds for this `rev`, at once; what the sorter learns from it is its own matter.

**`undo`** takes back the last act on the item: a mark the sorter made (the item is unread again, and the sorter leaves it alone from then on), else
the person's correction.

Both are refused with `notFound` when the item is gone and with `changed` when it has another `rev` by now.
`wrong` is refused with `noGroup` when the group is not there any more, `undo` with `nothing` when there is nothing to take back. Inbox shows
words of its own for each.

## Events

| Event | Data | |
|---|---|---|
| `items` | `{ was, list, items }` | new or changed verdicts, whole, at most 100 |
| `gone` | `{ was, list, items }` | `[{ source, id }]` that have none any more |
| `sync` | `{ list, state }` | read `describe` and the list again |

They are followed by the rules of `inbox-feed.md`.

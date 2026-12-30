// The editor in the app's own colours: every one is a variable the window sets on the page's root, so another theme or
// scheme takes effect by itself. Nothing here rests on `al.css`: a page may not link it.

import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, drawSelection } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

const v = (name: string) => `var(--al-${name})`
const tint = (name: string, part: number) => `color-mix(in srgb, ${v(name)} ${part}%, transparent)`
const FORCED = '@media (forced-colors: active)'

const look = EditorView.theme({
  '&': { height: '100%', color: v('term-fg'), backgroundColor: v('term-bg') },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: `var(--al-font-mono, monospace)`, fontSize: '12.5px', lineHeight: '19px', overflow: 'auto' },
  '.cm-content': { padding: '10px 0 60px', caretColor: v('term-fg') },
  '.cm-line': { padding: '0 20px 0 6px' },
  '.cm-gutters': { color: v('term-dim'), backgroundColor: v('term-bg'), border: '0' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '44px', padding: '0 12px 0 8px' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: `color-mix(in srgb, ${v('accent-soft')} 60%, transparent)` },
  '.cm-activeLineGutter': { color: v('term-fg') },
  '.cm-cursor': { borderLeftColor: v('term-fg'), borderLeftWidth: '2px' },
  // The second one is as strong as CodeMirror's own for an editor with the keys.
  '.cm-selectionBackground': { background: tint('term-fg', 12) },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { background: tint('accent', 24) },
  '.cm-content ::selection, .cm-content::selection': { backgroundColor: tint('accent', 24) },
  // Marks are outlined too, not told by a colour alone.
  '&.cm-focused .cm-matchingBracket, .cm-matchingBracket': { backgroundColor: 'transparent', outline: `1px solid ${v('term-dim')}` },
  '&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket': { backgroundColor: 'transparent', outline: `1px dashed ${v('term-red')}` },
  '.cm-searchMatch': { backgroundColor: tint('status-needs-you', 25) },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: tint('status-needs-you', 25), outline: `2px solid ${v('focus')}` },
  '.cm-searchMatch, .cm-searchMatch *': { color: `${v('term-fg')} !important` },
  // A noted passage: a tint, a line under it, and its number beside the line.
  // No tint: it would take the code's colours below 4.5:1, most of all on the line of the caret, which has its own.
  '.al-note': { borderBottom: `2px solid ${v('accent')}` },
  '.al-note.al-writing': { borderBottomStyle: 'dashed' },
  '.al-note.al-flash': { outline: `2px solid ${v('focus')}`, outlineOffset: '1px' },
  '.al-notes': { minWidth: '24px' },
  '.al-notes .cm-gutterElement > span': { display: 'flex', alignItems: 'center', gap: '1px', height: '100%', paddingLeft: '5px' },
  // Room for three in a row. `safe`: more rows than the block is high are cut off at its end, never at its start.
  '.al-notes .cm-gutterElement > span.al-rows': { flexWrap: 'wrap', alignContent: 'safe center', boxSizing: 'border-box', maxWidth: '60px' },
  '.al-num': {
    display: 'inline-grid', placeItems: 'center', minWidth: '17px', height: '17px', margin: '0', padding: '0 4px', border: '0', borderRadius: '9px',
    font: '700 10.5px/1 var(--al-font-ui, system-ui, sans-serif)', color: 'var(--al-accent-fg, #fff)', backgroundColor: v('accent'), cursor: 'pointer',
  },
  '.cm-specialChar': { color: v('term-red') },
  // Not in sight and out of reach of the keys: a click then leaves them with the page, which gives them to the text.
  '&[data-waiting] > .cm-scroller': { visibility: 'hidden' },
  '.al-wait': {
    position: 'absolute', inset: '0', display: 'grid', placeItems: 'center', padding: '20px', color: v('term-dim'),
    fontFamily: 'var(--al-font-ui, system-ui, sans-serif)', fontSize: '13px', pointerEvents: 'none',
    // Said only when it takes a while.
    animation: 'al-wait 0s 200ms both',
  },
  '@keyframes al-wait': { from: { visibility: 'hidden' }, to: { visibility: 'visible' } },
  '.cm-placeholder': { color: v('term-dim') },

  '.cm-panels': { zIndex: '2', color: v('fg'), backgroundColor: v('bg'), fontFamily: 'var(--al-font-ui, system-ui, sans-serif)', fontSize: '13px' },
  '.cm-panels-top': { borderBottom: `1px solid ${v('border')}` },
  '.cm-panels-bottom': { borderTop: `1px solid ${v('border')}` },
  '.cm-panel.cm-dialog, .al-find': { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '6px 8px' },
  '.cm-panel.cm-dialog': { justifyContent: 'space-between' },
  '.cm-panel.cm-dialog form': { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
  '.cm-panel.cm-dialog label': { display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'inherit' },
  '.cm-panels input': {
    width: '170px', height: '24px', margin: '0', padding: '0 8px', font: 'inherit', color: v('fg'),
    backgroundColor: v('surface-1'), border: `1px solid ${v('border-strong')}`, borderRadius: '5px',
  },
  '.cm-panels input::placeholder': { color: v('fg-subtle'), opacity: '1' },
  '.cm-panels input[aria-invalid=true]': { borderColor: v('status-exited') },
  '.cm-panels button': {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: '24px', minWidth: '24px', margin: '0', padding: '0 8px',
    font: 'inherit', fontSize: '12px', fontWeight: '500', color: v('fg'), backgroundColor: v('surface-2'), backgroundImage: 'none',
    border: `1px solid ${v('border-strong')}`, borderRadius: '5px', cursor: 'default',
  },
  '.cm-panels button:hover:not(:disabled)': { backgroundColor: v('surface-3') },
  '.cm-panels button:disabled': { opacity: '0.5' },
  '.cm-panels button.quiet, .cm-panels button.cm-dialog-close': { position: 'static', padding: '0', color: v('fg-muted'), backgroundColor: 'transparent', borderColor: 'transparent' },
  '.cm-panels button.quiet:hover:not(:disabled), .cm-panels button.cm-dialog-close:hover': { color: v('fg'), backgroundColor: v('surface-3') },
  '.cm-panels button[aria-pressed=true]': { color: v('fg'), backgroundColor: v('accent-soft'), borderColor: v('accent') },
  '.cm-panels :is(input, button):focus-visible': { outline: `2px solid ${v('focus')}`, outlineOffset: '-1px' },
  '.al-find svg': { width: '14px', height: '14px', fill: 'none', stroke: 'currentColor', strokeWidth: '1.6', strokeLinecap: 'round', strokeLinejoin: 'round' },
  '.al-find [role=status]': { minWidth: '76px', color: v('fg-muted'), fontSize: '12px' },
  '.al-find .grow': { flex: '1' },

  // The system's colours: a tint is gone there, so what it told is drawn as a line.
  [FORCED]: {
    '.cm-activeLineGutter': { textDecoration: 'underline' },
    '.al-num': { border: '1px solid ButtonText' },
    '.cm-searchMatch': { outline: '1px solid CanvasText' },
    '.cm-searchMatch.cm-searchMatch-selected': { outline: '3px solid Highlight' },
    '.cm-panels button[aria-pressed=true]': { borderColor: 'Highlight', outline: '2px solid Highlight' },
  },
})

const colours = HighlightStyle.define([
  { tag: [t.keyword, t.tagName, t.heading, t.operatorKeyword, t.modifier], color: v('term-red') },
  { tag: [t.string, t.special(t.string), t.regexp, t.character, t.inserted, t.monospace, t.attributeValue], color: v('term-green') },
  { tag: [t.comment, t.meta, t.quote], color: v('term-dim'), fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color, t.escape, t.special(t.variableName)], color: v('term-yellow') },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.propertyName), t.typeName, t.className, t.attributeName, t.macroName, t.labelName, t.namespace], color: v('term-blue') },
  { tag: [t.link, t.url], color: v('term-blue'), textDecoration: 'underline' },
  { tag: [t.heading, t.strong], fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.deleted, t.invalid], color: v('term-red') },
])

export const theme: Extension = [look, syntaxHighlighting(colours, { fallback: true })]

/** Our own carets and selections, several at once. Under the system's forced colours its own selection is the one that
 * can be read, and it shows a single one. */
export function carets(forced: boolean, still: boolean): Extension {
  return forced ? [] : [drawSelection({ cursorBlinkRate: still ? 0 : 1200 }), EditorState.allowMultipleSelections.of(true)]
}

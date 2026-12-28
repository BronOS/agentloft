// The editor, served at `/sdk/<major>/editor.js`: `import { createEditor } from "/sdk/1/editor.js"` (ADR 0057). Ours is
// what api.ts exports. The rest are CodeMirror 6's own modules, each under its name: an extension has to be made of
// these, since one made with another copy of them does nothing here.

export * from './api.ts'

export * as autocomplete from '@codemirror/autocomplete'
export * as commands from '@codemirror/commands'
export * as language from '@codemirror/language'
export * as lint from '@codemirror/lint'
export * as search from '@codemirror/search'
export * as state from '@codemirror/state'
export * as view from '@codemirror/view'
export * as common from '@lezer/common'
export * as highlight from '@lezer/highlight'

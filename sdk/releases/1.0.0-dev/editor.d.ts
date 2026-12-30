// agentloft editor 1.0.0-dev: the types of "/sdk/1/editor.js". Point that import at this file
// (tsconfig "paths"), with view.d.ts and the folder editor/types/ beside it.

import { EditorState, type Extension } from './editor/types/state.js';
import { EditorView } from './editor/types/view.js';
import type { OpenFile } from './view.js';
/** What an editor uses of a file. Your own may stand in for `view.file` with the parts that are not optional here; the editor uses
 * none of the others but `takeNotes`, and takes no notes without it. */
export type EditorFile = Pick<OpenFile, 'name' | 'line' | 'readOnly' | 'text' | 'edited' | 'onLine' | 'onChange'> & Partial<OpenFile>;
export interface EditorOptions {
    /** The file to show: `view.file`, of a view with the host `file`. */
    readonly file: EditorFile;
    /** CodeMirror extensions of your own, made with the modules this file exports. They go before the editor's. */
    readonly extensions?: Extension;
    /**
     * `false`: no line numbers, for a page of prose. One that wants them at times keeps CodeMirror's own in a `Compartment`
     * among its extensions (`view.lineNumbers`, `view.highlightActiveLineGutter`). The numbers of the person's notes stay.
     */
    readonly lineNumbers?: boolean;
}
/** An editor on a page. */
export interface Editor {
    /** Resolves once the text is there, also after another try. When it could not be read the editor says so and offers to
     * try again; this rejects when the person closes that instead, or the editor is destroyed before the text is there. */
    readonly ready: Promise<void>;
    /** CodeMirror's own view of it. */
    readonly view: EditorView;
    /** Gives it the keys. Only in answer to the person: a page that takes the keyboard by itself is paused. */
    focus(): void;
    /** Opens find and replace. */
    find(): void;
    /** Puts the caret on a line, from 1, and shows it. */
    goToLine(line: number): void;
    /** Takes it off the page. What was typed stays with the window. */
    destroy(): void;
}
/** Where a note of the person's is in the text, in CodeMirror's positions. */
export interface NotePlace {
    readonly from: number;
    readonly to: number;
    /** What the person knows it by, from 1. 0: they are writing it now. */
    readonly number: number;
    /** The person asks to see this one, for a moment: the editor scrolls to its lines, and you to its place in what you draw. */
    readonly shown?: true;
}
/**
 * Where the person's notes are, in the order of their text, for a page that draws lines its own way (a table in place of its
 * text): the editor's marks do not show in there, and it marks the passages itself. Never what a note says. The same list for
 * as long as neither they nor the text changed, so a `StateField` or a plugin of yours can compare two states'.
 */
export declare function notesIn(state: EditorState): readonly NotePlace[];
/**
 * An editor on `element`, which should have a height, for the page's file: read, shown in the person's colours, and
 * handed to the window as they type. Find and replace, go to line, undo, the colours of common languages and the marks of
 * the person's notes are in it.
 */
export declare function createEditor(element: HTMLElement, options: EditorOptions): Editor;
export * as autocomplete from './editor/types/autocomplete.js';
export * as commands from './editor/types/commands.js';
export * as language from './editor/types/language.js';
export * as lint from './editor/types/lint.js';
export * as search from './editor/types/search.js';
export * as state from './editor/types/state.js';
export * as view from './editor/types/view.js';
export * as common from './editor/types/common.js';
export * as highlight from './editor/types/highlight.js';

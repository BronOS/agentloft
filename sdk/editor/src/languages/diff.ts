import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { diff as mode } from '@codemirror/legacy-modes/mode/diff'

export const diff = new LanguageSupport(StreamLanguage.define(mode))

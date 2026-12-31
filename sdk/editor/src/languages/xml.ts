import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { xml as mode } from '@codemirror/legacy-modes/mode/xml'

export const xml = new LanguageSupport(StreamLanguage.define(mode))

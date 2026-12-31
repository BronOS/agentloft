import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { swift as mode } from '@codemirror/legacy-modes/mode/swift'

export const swift = new LanguageSupport(StreamLanguage.define(mode))

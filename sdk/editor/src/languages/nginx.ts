import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { nginx as mode } from '@codemirror/legacy-modes/mode/nginx'

export const nginx = new LanguageSupport(StreamLanguage.define(mode))

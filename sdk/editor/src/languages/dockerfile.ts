import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import { dockerFile as mode } from '@codemirror/legacy-modes/mode/dockerfile'

export const dockerfile = new LanguageSupport(StreamLanguage.define(mode))

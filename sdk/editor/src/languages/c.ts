// C and those written like it: one mode reads them all.

import { LanguageSupport, StreamLanguage } from '@codemirror/language'
import * as mode from '@codemirror/legacy-modes/mode/clike'

export const c = new LanguageSupport(StreamLanguage.define(mode.c))
export const cpp = new LanguageSupport(StreamLanguage.define(mode.cpp))
export const csharp = new LanguageSupport(StreamLanguage.define(mode.csharp))
export const java = new LanguageSupport(StreamLanguage.define(mode.java))
export const kotlin = new LanguageSupport(StreamLanguage.define(mode.kotlin))

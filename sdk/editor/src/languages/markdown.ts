import { markdown as language, markdownLanguage } from '@codemirror/lang-markdown'
import type { LanguageDescription, LanguageSupport } from '@codemirror/language'

/** GitHub's Markdown, with the colours of the languages its blocks of code name. */
export const markdown = (codeLanguages: readonly LanguageDescription[]): LanguageSupport => language({ base: markdownLanguage, codeLanguages })

import { php as language } from '@codemirror/lang-php'
import { Language, LanguageSupport } from '@codemirror/language'
import { Parser, type Input, type PartialParse, type TreeFragment } from '@lezer/common'

export const php = language()

const page = php.language.parser
const code = language({ plain: true }).language.parser

/**
 * PHP as one writes it in a Markdown file: a block seldom begins with `<?php`, without which the language takes all of it
 * for the text of a page. A block with a `<?` in it is a page with PHP in it, any other is PHP from its first line.
 */
class BlockParser extends Parser {
  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]): PartialParse {
    const parser = ranges.some((r) => input.read(r.from, r.to).includes('<?')) ? page : code
    // A tree from before the `<?` was typed is of the other kind.
    const top = parser === page ? 'Template' : 'Program'
    return parser.startParse(input, fragments.filter((f) => f.tree.type.name === top), ranges)
  }
}

export const phpBlock = new LanguageSupport(new Language(php.language.data, new BlockParser(), [], 'php'), php.support)

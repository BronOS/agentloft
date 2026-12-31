// The languages the editor knows. Each is a file of its own beside `editor.js`, loaded when a file, or a block of code in
// a Markdown file, needs it.

import { LanguageDescription } from '@codemirror/language'

const shell = ['sh', 'bash', 'zsh', 'ksh']

export const LANGUAGES: readonly LanguageDescription[] = [
  LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'node'], extensions: ['js', 'mjs', 'cjs', 'jsx'], load: async () => (await import('./languages/javascript.ts')).javascript }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts'], extensions: ['ts', 'mts', 'cts'], load: async () => (await import('./languages/javascript.ts')).typescript }),
  LanguageDescription.of({ name: 'TSX', extensions: ['tsx'], load: async () => (await import('./languages/javascript.ts')).tsx }),
  LanguageDescription.of({ name: 'JSON', alias: ['jsonc', 'json5'], extensions: ['json', 'jsonc', 'json5', 'webmanifest'], load: async () => (await import('./languages/json.ts')).json }),
  LanguageDescription.of({ name: 'HTML', extensions: ['html', 'htm', 'xhtml'], load: async () => (await import('./languages/html.ts')).html }),
  LanguageDescription.of({ name: 'CSS', extensions: ['css'], load: async () => (await import('./languages/css.ts')).css }),
  LanguageDescription.of({ name: 'Markdown', alias: ['md'], extensions: ['md', 'markdown', 'mkd'], load: async () => (await import('./languages/markdown.ts')).markdown(IN_BLOCKS) }),
  LanguageDescription.of({ name: 'Python', alias: ['py'], extensions: ['py', 'pyi', 'pyw'], load: async () => (await import('./languages/python.ts')).python }),
  LanguageDescription.of({ name: 'Rust', alias: ['rs'], extensions: ['rs'], load: async () => (await import('./languages/rust.ts')).rust }),
  LanguageDescription.of({ name: 'Go', alias: ['golang'], extensions: ['go'], load: async () => (await import('./languages/go.ts')).go }),
  LanguageDescription.of({ name: 'PHP', extensions: ['php', 'phtml'], load: async () => (await import('./languages/php.ts')).php }),
  LanguageDescription.of({ name: 'SQL', extensions: ['sql'], load: async () => (await import('./languages/sql.ts')).sql }),
  LanguageDescription.of({ name: 'YAML', alias: ['yml'], extensions: ['yaml', 'yml'], load: async () => (await import('./languages/yaml.ts')).yaml }),
  LanguageDescription.of({ name: 'TOML', extensions: ['toml'], filename: /^(?:cargo|poetry|uv)\.lock$/, load: async () => (await import('./languages/toml.ts')).toml }),
  LanguageDescription.of({ name: 'Shell', alias: shell, extensions: shell, filename: /^\.(?:(?:ba|z)sh(?:rc|_profile|_aliases)|zshenv|zprofile|profile|envrc)$/, load: async () => (await import('./languages/shell.ts')).shell }),
  LanguageDescription.of({ name: 'Dockerfile', alias: ['docker'], extensions: ['dockerfile'], filename: /^(?:docker|container)file(?:\..+)?$/, load: async () => (await import('./languages/dockerfile.ts')).dockerfile }),
  LanguageDescription.of({ name: 'Java', extensions: ['java'], load: async () => (await import('./languages/c.ts')).java }),
  LanguageDescription.of({ name: 'Kotlin', alias: ['kt'], extensions: ['kt', 'kts'], load: async () => (await import('./languages/c.ts')).kotlin }),
  LanguageDescription.of({ name: 'C', extensions: ['c', 'h'], load: async () => (await import('./languages/c.ts')).c }),
  LanguageDescription.of({ name: 'C++', alias: ['cpp'], extensions: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'], load: async () => (await import('./languages/c.ts')).cpp }),
  LanguageDescription.of({ name: 'C#', alias: ['csharp', 'cs'], extensions: ['cs'], load: async () => (await import('./languages/c.ts')).csharp }),
  LanguageDescription.of({ name: 'Swift', extensions: ['swift'], load: async () => (await import('./languages/swift.ts')).swift }),
  LanguageDescription.of({ name: 'Ruby', alias: ['rb'], extensions: ['rb', 'rake', 'gemspec', 'ru'], filename: /^(?:gem|rake|vagrant|pod|brew)file$/, load: async () => (await import('./languages/ruby.ts')).ruby }),
  LanguageDescription.of({ name: 'XML', extensions: ['xml', 'svg', 'xsd', 'xsl', 'xslt', 'plist', 'rss', 'csproj'], load: async () => (await import('./languages/xml.ts')).xml }),
  LanguageDescription.of({ name: 'nginx', extensions: ['nginx'], filename: /^nginx.*\.conf$/, load: async () => (await import('./languages/nginx.ts')).nginx }),
  LanguageDescription.of({ name: 'Diff', alias: ['patch'], extensions: ['diff', 'patch'], load: async () => (await import('./languages/diff.ts')).diff }),
]

/** The languages of the blocks of code in a Markdown file. */
const IN_BLOCKS: readonly LanguageDescription[] = LANGUAGES.map((l) =>
  l.name === 'PHP' ? LanguageDescription.of({ name: l.name, extensions: l.extensions, load: async () => (await import('./languages/php.ts')).phpBlock }) : l,
)

/** What runs a file whose name says nothing. */
const RUNS: readonly [RegExp, string][] = [
  [/^#!.*\b(?:ba|z|k|da)?sh\b/, 'Shell'],
  [/^#!.*\bpython/, 'Python'],
  [/^#!.*\bruby/, 'Ruby'],
  [/^#!.*\b(?:node|deno|bun)\b/, 'JavaScript'],
]

/** The language of a file: by its name in any case, else by its first line. */
export function languageOf(name: string, firstLine: string): LanguageDescription | null {
  const byName = LanguageDescription.matchFilename(LANGUAGES, name.toLowerCase())
  if (byName !== null || !firstLine.startsWith('#!')) return byName
  const runs = RUNS.find(([re]) => re.test(firstLine.slice(0, 200)))?.[1]
  return LANGUAGES.find((l) => l.name === runs) ?? null
}

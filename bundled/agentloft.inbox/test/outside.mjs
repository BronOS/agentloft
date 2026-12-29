// The one way out of this plugin's folder: what the tests need from elsewhere is in deno-test/import_map.json, for Deno and for
// node alike, so another place is a change of that file.
import { readFileSync } from 'node:fs'

const MAP = new URL('../deno-test/import_map.json', import.meta.url)
const { imports } = JSON.parse(readFileSync(MAP, 'utf8'))

/** A file of testkit/inbox-feed, as text. */
export const contract = (file) => readFileSync(new URL(file, new URL(imports['inbox-feed/'], MAP)), 'utf8')

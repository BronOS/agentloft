// What may change in the plugin API within a major: additions only. Given the `api.json` of the newest release of a
// major and the current one, `breaks` lists every change that is not an addition. Additions: a new symbol, an
// optional member, an optional parameter at the end, a new member of a type the daemon hands to plugins, a new value of
// a union marked `@open`. Everything else breaks plugins already written: a removal or rename, optional to
// required, any changed type (a narrowed one included), a new required member of a type plugins build (`@input`, or
// a name ending in `Options`). There is no way around it but the next major.
//
// The manifest is held the same way: a manifest valid under a release stays valid (`schemaBreaks`), and an entry of
// `since.json` never goes or changes (`sinceBreaks`). `frozenBreaks` compares all three with the newest release of a
// major; a cut (scripts/release.mjs) writes that release's copies, so the guard holds from the major's first release.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseVersion, sortVersions } from './release.mjs'

/** The newest release of `major` (never a `-dev` one), or `undefined` before its first. */
export function baseRelease(folders, major) {
  return sortVersions(folders)
    .filter((v) => !parseVersion(v).dev && parseVersion(v).major === major)
    .at(-1)
}

/** Every break between the newest release of `major` in `dir` and `current` ({ api, schema, since }). */
export function frozenBreaks(dir, current, major) {
  const folders = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  const base = baseRelease(folders, major)
  if (base === undefined) return { base: undefined, breaks: [] }
  const read = (f) => JSON.parse(readFileSync(join(dir, base, f), 'utf8'))
  return {
    base,
    breaks: [
      ...breaks(read('api.json'), current.api),
      ...schemaBreaks(read('manifest.schema.json'), current.schema).map((m) => `manifest: ${m}`),
      ...sinceBreaks(read('since.json'), current.since).map((m) => `since: ${m}`),
    ],
  }
}

export function breaks(base, next) {
  const out = []
  for (const mod of Object.keys(base)) {
    if (next[mod] === undefined) {
      out.push(`${mod}: the module is gone`)
      continue
    }
    for (const [name, b] of Object.entries(base[mod])) {
      const n = next[mod][name]
      if (n === undefined) out.push(`${mod}.${name}: removed`)
      else symbol(`${mod}.${name}`, b, n, out)
    }
  }
  return out
}

function symbol(at, b, n, out) {
  if (b.kind !== n.kind) return void out.push(`${at}: was a ${b.kind}, now a ${n.kind}`)
  if ((b.typeParams ?? '') !== (n.typeParams ?? '')) out.push(`${at}: type parameters ${b.typeParams} became ${n.typeParams}`)
  switch (b.kind) {
    case 'type':
      if (b.type === n.type) return
      if (b.open && n.open && b.union && n.union && b.union.every((m) => n.union.includes(m))) return
      return void out.push(`${at}: the type ${b.type} became ${n.type}`)
    case 'interface':
      for (const e of b.extends) if (!n.extends.includes(e)) out.push(`${at}: no longer extends ${e}`)
      if (b.input || n.input) for (const e of n.extends) if (!b.extends.includes(e)) out.push(`${at}: a type plugins build now extends ${e}`)
      return members(at, b.members, n.members, b.input || n.input, out)
    case 'class':
      if (b.extends !== n.extends) out.push(`${at}: extends ${b.extends}, now ${n.extends}`)
      signatures(`${at} constructor`, b.constructors, n.constructors, out)
      return members(at, b.members, n.members, false, out)
    case 'function':
      return signatures(at, b.signatures, n.signatures, out)
    default:
      if (JSON.stringify(b) !== JSON.stringify(n)) out.push(`${at}: changed`)
  }
}

function members(at, bm, nm, input, out) {
  for (const [k, b] of Object.entries(bm)) {
    const n = nm[k]
    const here = `${at}.${k}`
    if (n === undefined) {
      out.push(`${here}: removed`)
      continue
    }
    if (b.kind !== n.kind) {
      out.push(`${here}: was a ${b.kind}, now a ${n.kind}`)
      continue
    }
    if (b.optional && !n.optional) out.push(`${here}: optional became required`)
    if (!b.optional && n.optional && !input) out.push(`${here}: required became optional, so plugins reading it may get nothing`)
    if (b.kind === 'property' || b.kind === 'index') {
      if (b.type !== n.type) out.push(`${here}: the type ${b.type} became ${n.type}`)
      if (b.readonly !== n.readonly) out.push(`${here}: readonly changed`)
    } else signatures(here, b.signatures, n.signatures, out)
  }
  if (!input) return
  for (const [k, n] of Object.entries(nm)) {
    if (bm[k] === undefined && !n.optional) out.push(`${at}.${k}: a new required member of a type plugins build`)
  }
}

/** Every old signature must still be there, as it was or with optional parameters added at its end. */
function signatures(at, bs, ns, out) {
  for (const b of bs) if (!ns.some((n) => extendsSig(b, n))) out.push(`${at}: the signature ${show(b)} changed`)
}

const same = (p, q) => p.type === q.type && p.optional === q.optional && p.rest === q.rest

function extendsSig(b, n) {
  if (b.typeParams !== n.typeParams || b.returns !== n.returns || n.params.length < b.params.length) return false
  if (!b.params.every((p, i) => same(p, n.params[i]))) return false
  return n.params.slice(b.params.length).every((p) => p.optional)
}

const show = (s) => `${s.typeParams}(${s.params.map((p) => p.text).join(', ')}) => ${s.returns}`

/** The keywords the manifest's schema uses. Another one stops the check until it is taught here. */
const KEYWORDS = new Set([
  '$schema', 'title', 'description', 'default', '$defs', '$ref',
  'type', 'format', 'minimum', 'enum', 'const', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'oneOf',
])

/** Every way `next` refuses a manifest `base` accepts: a field gone, newly required, a type, value or alternative
 * narrowed, a limit raised, a format added. Additions (an optional field, a value, a wider type) pass. */
export function schemaBreaks(base, next) {
  const out = []
  compare(base, next, '', base, next, new Set(), out)
  return out
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const typesOf = (s) => (s.type === undefined ? null : Array.isArray(s.type) ? s.type : [s.type])
const alternatives = (s) => s.anyOf ?? s.oneOf
const showSchema = (s) => (s.$ref ? s.$ref.split('/').at(-1) : s.const !== undefined ? JSON.stringify(s.const) : s.type !== undefined ? [s.type].flat().join(' | ') : JSON.stringify(s).slice(0, 60))
const child = (at, k) => (at === '' ? k : `${at}.${k}`)

function known(s, at) {
  for (const k of Object.keys(s)) {
    if (!KEYWORDS.has(k)) throw new Error(`manifest.schema.json: ${at || 'the manifest'} has the keyword "${k}"; teach scripts/freeze.mjs to compare it`)
  }
}

/** A `$ref` as the definition it names, with the referring node's other keywords. */
function resolve(root, s) {
  let out = s
  for (let i = 0; out.$ref !== undefined && i < 32; i++) {
    const { $ref, ...rest } = out
    const def = root.$defs?.[$ref.replace('#/$defs/', '')]
    if (def === undefined) throw new Error(`manifest.schema.json: ${$ref} names no definition`)
    out = { ...def, ...rest }
  }
  return out
}

function compare(b0, n0, at, bRoot, nRoot, active, out) {
  known(b0, at)
  known(n0, at)
  // A pair of definitions already being compared further up: it is checked there.
  const pair = b0.$ref !== undefined && n0.$ref !== undefined ? `${b0.$ref}>${n0.$ref}` : undefined
  if (pair !== undefined && active.has(pair)) return
  if (b0.$ref !== undefined) at = `${at} (${b0.$ref.split('/').at(-1)})`
  const b = resolve(bRoot, b0)
  const n = resolve(nRoot, n0)
  known(b, at)
  known(n, at)
  const inner = pair === undefined ? active : new Set([...active, pair])
  const fits = (x, y) => {
    const sub = []
    compare(x, y, at, bRoot, nRoot, inner, sub)
    return sub.length === 0
  }

  const ba = alternatives(b)
  const na = alternatives(n)
  if (ba !== undefined || na !== undefined) {
    const { anyOf: _a, oneOf: _o, ...bRest } = b
    const { anyOf: _c, oneOf: _d, ...nRest } = n
    for (const alt of ba ?? [bRest]) {
      if (!(na ?? [nRest]).some((y) => fits(alt, y))) out.push(`${at}: the alternative ${showSchema(alt)} is no longer allowed`)
    }
    if (ba !== undefined && na !== undefined) compare(bRest, nRest, at, bRoot, nRoot, inner, out)
    return
  }

  const tb = typesOf(b)
  const tn = typesOf(n)
  if (tn !== null && (tb === null || tb.some((t) => !tn.includes(t) && !(t === 'integer' && tn.includes('number'))))) {
    out.push(`${at}: the type ${tb?.join(' | ') ?? 'any'} became ${tn.join(' | ')}`)
  }
  if (n.enum !== undefined) {
    const allowed = b.enum ?? (b.const !== undefined ? [b.const] : null)
    if (allowed === null) out.push(`${at}: now limited to ${JSON.stringify(n.enum)}`)
    else for (const v of allowed) if (!n.enum.some((w) => JSON.stringify(w) === JSON.stringify(v))) out.push(`${at}: ${JSON.stringify(v)} is no longer allowed`)
  }
  if (n.const !== undefined && (b.const === undefined || JSON.stringify(b.const) !== JSON.stringify(n.const))) {
    out.push(`${at}: const ${JSON.stringify(b.const)} became ${JSON.stringify(n.const)}`)
  }
  if (n.format !== undefined && n.format !== b.format) out.push(`${at}: format ${b.format ?? 'none'} became ${n.format}`)
  if (n.minimum !== undefined && (b.minimum === undefined || n.minimum > b.minimum)) {
    out.push(`${at}: minimum ${b.minimum ?? 'none'} became ${n.minimum}`)
  }
  for (const r of n.required ?? []) if (!(b.required ?? []).includes(r)) out.push(`${child(at, r)}: newly required`)
  for (const [k, bp] of Object.entries(b.properties ?? {})) {
    const np = n.properties?.[k]
    if (np !== undefined) compare(bp, np, child(at, k), bRoot, nRoot, inner, out)
    else if (n.additionalProperties === false) out.push(`${child(at, k)}: removed`)
    else if (isObject(n.additionalProperties)) compare(bp, n.additionalProperties, child(at, k), bRoot, nRoot, inner, out)
  }
  const bx = b.additionalProperties
  const nx = n.additionalProperties
  if (bx !== false && nx === false) out.push(`${at}: other fields are no longer allowed`)
  else if (isObject(nx)) {
    if (!isObject(bx) && bx !== false) out.push(`${at}: other fields are now limited`)
    else if (isObject(bx)) compare(bx, nx, `${at}{}`, bRoot, nRoot, inner, out)
  }
  if (n.items !== undefined) {
    if (b.items === undefined) out.push(`${at}[]: items are now limited`)
    else compare(b.items, n.items, `${at}[]`, bRoot, nRoot, inner, out)
  }
}

/** Every entry of a released `since.json` stays, with its version. */
export function sinceBreaks(base, next) {
  const out = []
  for (const [section, entries] of Object.entries(base)) {
    for (const [key, v] of Object.entries(entries)) {
      const n = next[section]?.[key]
      if (n === undefined) out.push(`${section}.${key}: removed`)
      else if (n !== v) out.push(`${section}.${key}: ${v} became ${n}`)
    }
  }
  return out
}

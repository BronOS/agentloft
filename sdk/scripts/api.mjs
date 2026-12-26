// The frozen surface of the plugin API as data: `node scripts/api.mjs` writes `plugin-api/api.json` from
// `deno doc --json` of the backend's module (`agentloft:plugin`), the page module (`view.js`) and what is ours of `editor.js`, projected into our
// own stable shape (names, kinds, optionality, and every type printed by the printer below), so a Deno update changes
// nothing unless the API did. `--check` compares instead of writing. The pinned Deno is
// `target/runtime/deno` (`scripts/fetch-deno`), or `AGENTLOFT_DENO`.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SDK = join(import.meta.dirname, '..')
export const API_JSON = join(SDK, 'plugin-api/api.json')
const MODULES = { plugin: 'src/plugin/index.ts', view: 'view/src/index.ts', editor: 'editor/src/api.ts' }

const EMPTY = Object.keys(JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')).devDependencies).filter((d) => /^@(?:codemirror|lezer)\//.test(d))

export function denoPath() {
  const candidates = [process.env.AGENTLOFT_DENO, join(SDK, '../target/runtime/deno')].filter(Boolean)
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error('no pinned Deno: run scripts/fetch-deno (it writes target/runtime/deno), or set AGENTLOFT_DENO')
  return found
}

class Unknown extends Error {}

const sigParams = (params) => params.map(param).join(', ')

function param(p) {
  switch (p.kind) {
    case 'identifier':
      return `${p.name}${p.optional ? '?' : ''}: ${type(p.tsType)}`
    case 'rest':
      return `...${p.arg.name}: ${type(p.tsType)}`
    case 'assign':
      return `${p.left.name}?: ${type(p.left.tsType ?? p.tsType)}`
    default:
      throw new Unknown(`a parameter of kind "${p.kind}"`)
  }
}

const typeParams = (tps) =>
  tps?.length
    ? `<${tps
        .map((t) => `${t.name}${t.constraint ? ` extends ${type(t.constraint)}` : ''}${t.default ? ` = ${type(t.default)}` : ''}`)
        .join(', ')}>`
    : ''

const signature = (f) => `${typeParams(f.typeParams)}(${sigParams(f.params ?? [])}) => ${f.returnType ? type(f.returnType) : 'void'}`

/** A signature as data, so the freeze test can tell an added optional parameter from a change. */
function sig(f) {
  return {
    typeParams: typeParams(f.typeParams),
    params: (f.params ?? []).map((p) => {
      const text = param(p)
      return {
        text,
        type: text.slice(text.indexOf(': ') + 2),
        optional: p.kind === 'identifier' ? !!p.optional : p.kind === 'assign',
        rest: p.kind === 'rest',
      }
    }),
    returns: f.returnType ? type(f.returnType) : 'void',
  }
}

function member(name, m) {
  return `${m.readonly ? 'readonly ' : ''}${name}${m.optional ? '?' : ''}`
}

function literalMembers(v) {
  const parts = []
  for (const s of v.callSignatures ?? []) parts.push(signature(s))
  for (const s of v.indexSignatures ?? []) parts.push(`${s.readonly ? 'readonly ' : ''}[${sigParams(s.params)}]: ${type(s.tsType)}`)
  for (const p of v.properties ?? []) parts.push(`${member(p.name, p)}: ${type(p.tsType)}`)
  for (const m of v.methods ?? []) parts.push(`${m.name}${m.optional ? '?' : ''}${typeParams(m.typeParams)}(${sigParams(m.params)}): ${type(m.returnType)}`)
  return parts
}

/** One type as canonical text. Throws on a node kind it does not know, so a new Deno cannot slip a change past. */
export function type(t) {
  if (t === undefined || t === null) return 'unknown'
  const v = t.value
  switch (t.kind) {
    case 'keyword':
      return v
    case 'literal':
      switch (v.kind) {
        case 'string':
          return JSON.stringify(v.string)
        case 'number':
          return String(v.number)
        case 'boolean':
          return String(v.boolean)
        default:
          throw new Unknown(`a literal of kind "${v.kind}"`)
      }
    case 'typeRef':
      return `${v.typeName}${v.typeParams?.length ? `<${v.typeParams.map(type).join(', ')}>` : ''}`
    case 'union':
      return v.map(type).join(' | ')
    case 'intersection':
      return v.map(type).join(' & ')
    case 'array':
      return `${wrap(v)}[]`
    case 'tuple':
      return `[${v.map(type).join(', ')}]`
    case 'typeOperator':
      return `${v.operator} ${type(v.tsType)}`
    case 'parenthesized':
      return `(${type(v)})`
    case 'fnOrConstructor':
      return `${v.constructor ? 'new ' : ''}${typeParams(v.typeParams)}(${sigParams(v.params)}) => ${type(v.tsType)}`
    case 'typeLiteral':
      return `{ ${literalMembers(v).join('; ')} }`
    case 'typePredicate':
      return `${v.asserts ? 'asserts ' : ''}${v.param.type === 'this' ? 'this' : v.param.name} is ${type(v.type)}`
    case 'indexedAccess':
      return `${wrap(v.objType)}[${type(v.indexType)}]`
    case 'conditional':
      return `${type(v.checkType)} extends ${type(v.extendsType)} ? ${type(v.trueType)} : ${type(v.falseType)}`
    case 'infer':
      return `infer ${v.typeParam.name}`
    case 'mapped':
      return `{ ${v.readonly === true ? 'readonly ' : ''}[${v.typeParam.name} in ${type(v.typeParam.constraint)}]${v.optional === true ? '?' : ''}: ${type(v.tsType)} }`
    case 'typeQuery':
      return `typeof ${v}`
    case 'this':
      return 'this'
    default:
      throw new Unknown(`a type of kind "${t.kind}"`)
  }
}

const wrap = (t) => (['union', 'intersection', 'fnOrConstructor', 'conditional'].includes(t.kind) ? `(${type(t)})` : type(t))

const hasTag = (d, tag) => (d.jsDoc?.tags ?? []).some((t) => t.value === tag) || new RegExp(`(^|\\s)${tag}\\b`).test(d.jsDoc?.doc ?? '')
const isOpen = (d) => (d.jsDoc?.tags ?? []).some((tag) => tag.value === '@open') || /(^|\s)@open\b/.test(d.jsDoc?.doc ?? '')

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

function members(def) {
  const out = {}
  for (const s of def.callSignatures ?? []) (out['()'] ??= { kind: 'call', signatures: [] }).signatures.push(sig(s))
  for (const s of def.indexSignatures ?? []) out[`[${sigParams(s.params)}]`] = { kind: 'index', readonly: !!s.readonly, type: type(s.tsType) }
  for (const p of def.properties ?? []) {
    if (p.accessibility === 'private' || p.name.startsWith('#')) continue
    out[(p.isStatic ? 'static ' : '') + p.name] = { kind: 'property', optional: !!p.optional, readonly: !!p.readonly, type: type(p.tsType) }
  }
  for (const m of def.methods ?? []) {
    if (m.accessibility === 'private' || m.name.startsWith('#')) continue
    const f = m.functionDef ?? m
    const key = (m.isStatic ? 'static ' : '') + m.name
    const entry = (out[key] ??= { kind: m.kind === 'getter' ? 'getter' : 'method', optional: !!(m.optional ?? f.optional), signatures: [] })
    entry.signatures.push(sig(f))
  }
  return sorted(out)
}

function symbol(d) {
  const def = d.def
  switch (d.kind) {
    case 'interface':
      return {
        kind: 'interface',
        typeParams: typeParams(def.typeParams),
        extends: (def.extends ?? []).map(type),
        input: d.name?.endsWith('Options') || hasTag(d, '@input'),
        members: members(def),
      }
    case 'typeAlias':
      return {
        kind: 'type',
        typeParams: typeParams(def.typeParams),
        type: type(def.tsType),
        ...(def.tsType?.kind === 'union' ? { union: def.tsType.value.map(type) } : {}),
        open: isOpen(d),
      }
    case 'function':
      return { kind: 'function', signatures: [sig(def)] }
    case 'class':
      return {
        kind: 'class',
        typeParams: typeParams(def.typeParams),
        extends: def.extends ?? null,
        constructors: (def.constructors ?? []).map((c) => sig({ ...c, returnType: undefined })),
        members: members(def),
      }
    case 'variable':
      return { kind: def.kind === 'const' ? 'const' : 'variable', type: type(def.tsType) }
    default:
      throw new Unknown(`a declaration of kind "${d.kind}"`)
  }
}

/** The projection of one module's `deno doc --json`. */
export function project(doc) {
  const out = {}
  for (const node of Object.values(doc.nodes)) {
    for (const s of node.symbols ?? []) {
      const decls = s.declarations.filter((d) => d.declarationKind === 'export')
      if (decls.length === 0) continue
      try {
        out[s.name] = decls.length === 1 ? symbol({ ...decls[0], name: s.name }) : { kind: 'merged', declarations: decls.map((d) => symbol({ ...d, name: s.name })) }
      } catch (e) {
        if (e instanceof Unknown) throw new Error(`api.json: ${s.name} has ${e.message}; teach scripts/api.mjs to print it`)
        throw e
      }
    }
  }
  return sorted(out)
}

export function current(deno = denoPath()) {
  const api = {}
  // CodeMirror's modules stand empty: a type of theirs is told by its name, and what it holds is CodeMirror's promise.
  const imports = Object.fromEntries(EMPTY.map((name) => [name, 'data:text/typescript,export{}']))
  const map = `data:application/json,${encodeURIComponent(JSON.stringify({ imports }))}`
  for (const [name, file] of Object.entries(MODULES)) {
    // No config and no package.json: the SDK's own node_modules must not leak Node's types into the projection.
    const json = execFileSync(deno, ['doc', '--no-config', '--import-map', map, '--json', join(SDK, file)], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, DENO_NO_PACKAGE_JSON: '1', DENO_NO_UPDATE_CHECK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    api[name] = project(JSON.parse(json))
  }
  return `${JSON.stringify(api, null, 2)}\n`
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const text = current()
    if (process.argv.includes('--check')) {
      if (!existsSync(API_JSON) || readFileSync(API_JSON, 'utf8') !== text) {
        console.error('plugin-api/api.json is not current: run node scripts/api.mjs and review the diff')
        process.exit(1)
      }
    } else writeFileSync(API_JSON, text)
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}

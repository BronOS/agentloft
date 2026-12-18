// The freeze as code: api.json is the projection of the public types (byte for byte), and within a major the API only
// grows. Needs the pinned Deno (scripts/fetch-deno writes target/runtime/deno; AGENTLOFT_DENO overrides it).

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_JSON, SDK, current, denoPath } from '../../scripts/api.mjs'
import { baseRelease, breaks, frozenBreaks, schemaBreaks, sinceBreaks } from '../../scripts/freeze.mjs'
import { RELEASES, parseVersion, releaseFolders, sortVersions } from '../../scripts/release.mjs'

type Api = Record<string, Record<string, unknown>>
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const committed = () => JSON.parse(readFileSync(API_JSON, 'utf8')) as Api
const SCHEMA = join(SDK, 'plugin-api/manifest.schema.json')
const SINCE = join(SDK, 'plugin-api/since.json')
const now = () => ({
  api: committed(),
  schema: JSON.parse(readFileSync(SCHEMA, 'utf8')) as Record<string, any>,
  since: JSON.parse(readFileSync(SINCE, 'utf8')) as Record<string, Record<string, string>>,
})

describe('the freeze', () => {
  it('api_json_is_current', () => {
    // Fails with the command to run when the pinned Deno is missing; never skips.
    const deno = denoPath()
    assert.equal(current(deno), readFileSync(API_JSON, 'utf8'), 'plugin-api/api.json is stale: run node scripts/api.mjs and review the diff')
  })

  it('only_additions_within_a_major', () => {
    const newest = sortVersions(releaseFolders()).at(-1)
    assert.ok(newest !== undefined, 'no release folder at all')
    // Before a major's first release there is no base, and nothing is frozen yet (the_guard_arms_at_the_cut).
    const { base, breaks: found } = frozenBreaks(RELEASES, now(), parseVersion(newest).major)
    assert.deepEqual(found, [], `not an addition to ${base}: change it back, or cut the next major`)
  })

  it('the_guard_arms_at_the_cut', { timeout: 10_000 }, () => {
    assert.equal(baseRelease(['1.0.0-dev'], 1), undefined, 'a dev release freezes nothing')
    assert.equal(baseRelease(['1.0.0', '1.1.0', '1.2.0-dev', '2.0.0-dev'], 1), '1.1.0', 'the newest release of the major')
    assert.equal(baseRelease(['1.0.0', '2.0.0-dev'], 2), undefined, 'a new major is not held to the last one')
    const dir = mkdtempSync(join(tmpdir(), 'al-freeze-'))
    try {
      mkdirSync(join(dir, '1.0.0-dev'))
      assert.deepEqual(frozenBreaks(dir, now(), 1), { base: undefined, breaks: [] })
      // The cut: releases/1.0.0 holds what was current then.
      mkdirSync(join(dir, '1.0.0'))
      cpSync(API_JSON, join(dir, '1.0.0', 'api.json'))
      cpSync(SCHEMA, join(dir, '1.0.0', 'manifest.schema.json'))
      cpSync(SINCE, join(dir, '1.0.0', 'since.json'))
      assert.deepEqual(frozenBreaks(dir, now(), 1), { base: '1.0.0', breaks: [] })
      const later = now()
      delete later.api['plugin']!['Timers']
      later.schema['required'].push('icon')
      delete later.since['manifest']!['author']
      const found = frozenBreaks(dir, later, 1).breaks.join('\n')
      assert.match(found, /plugin\.Timers: removed/)
      assert.match(found, /manifest: icon: newly required/)
      assert.match(found, /since: manifest\.author: removed/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the manifest classifier: a manifest valid under a release stays valid', () => {
    const base = now().schema
    const changed = (f: (s: Record<string, any>) => void) => {
      const next = clone(base)
      f(next)
      return schemaBreaks(base, next).join('\n')
    }
    assert.equal(changed(() => {}), '', 'no change, no break')
    assert.match(changed((s) => delete s['properties']['author']), /author: removed/, 'a removed field (no other fields allowed)')
    assert.match(changed((s) => s['required'].push('icon')), /icon: newly required/)
    assert.match(changed((s) => (s['$defs']['Access'].enum = ['read'])), /Access.*"write" is no longer allowed/, 'a narrowed enum')
    assert.match(changed((s) => (s['properties']['name'].type = 'integer')), /name: the type/, 'a changed type')
    assert.match(changed((s) => (s['properties']['api'].minimum = 2)), /api: minimum/, 'a raised minimum')
    assert.match(changed((s) => (s['properties']['main'].format = 'uri')), /main: format/, 'a new format')
    assert.match(changed((s) => (s['properties']['icon'].anyOf = [s['properties']['icon'].anyOf[0]])), /icon: .*no longer allowed/, 'a dropped alternative')
    assert.equal(
      changed((s) => {
        s['properties']['summary'] = { type: 'string' }
        s['$defs']['Access'].enum.push('admin')
        s['properties']['author'].type = ['string', 'null', 'object']
        s['properties']['icon'].anyOf.push({ type: 'string' })
      }),
      '',
      'an optional field, an enum value, a wider type and an alternative are additions',
    )
    assert.throws(() => changed((s) => (s['properties']['name'].maxLength = 40)), /maxLength.*teach scripts\/freeze\.mjs/, 'an unknown keyword stops the check')
    assert.deepEqual(sinceBreaks({ manifest: { a: '1.0' } }, { manifest: { a: '1.0', b: '1.1' } }), [], 'a new entry')
    assert.match(sinceBreaks({ manifest: { a: '1.0' } }, { manifest: { a: '1.1' } }).join(), /manifest\.a: 1\.0 became 1\.1/)
  })

  it('the classifier: each kind of break fails, an addition passes', () => {
    const base = committed()
    const changed = (f: (a: Api & Record<string, Record<string, any>>) => void) => {
      const next = clone(base) as Api & Record<string, Record<string, any>>
      f(next)
      return breaks(base, next)
    }
    assert.deepEqual(breaks(base, clone(base)), [], 'no change, no break')
    assert.match(changed((a) => delete a['plugin']!['Timers']).join(), /Timers: removed/, 'a removal')
    assert.match(
      changed((a) => {
        a['plugin']!['Ctx'].members.events = a['plugin']!['Ctx'].members.actions
        delete a['plugin']!['Ctx'].members.actions
      }).join(),
      /Ctx\.actions: removed/,
      'a rename',
    )
    assert.match(
      changed((a) => (a['plugin']!['ViewOpenOptions'].members.width = { kind: 'property', optional: false, readonly: true, type: 'number' })).join(),
      /a new required member of a type plugins build/,
      'a new required option',
    )
    assert.match(
      changed((a) => {
        a['plugin']!['ViewFocus'].type = '"take" | "mark"'
        a['plugin']!['ViewFocus'].union = ['"take"', '"mark"']
      }).join(),
      /ViewFocus: the type/,
      'a narrowed type, even of an open union',
    )
    assert.match(changed((a) => (a['plugin']!['ViewOpenOptions'].members.title.type = '"a" | "b"')).join(), /title: the type/, 'a narrowed option')
    assert.match(changed((a) => (a['plugin']!['ViewOpenOptions'].members.key.optional = false)).join(), /optional became required/)
    assert.match(
      changed((a) => a['plugin']!['Views'].members.open.signatures[0].params.push({ text: 'x: number', type: 'number', optional: false, rest: false })).join(),
      /signature/,
      'a new required parameter',
    )
    assert.match(changed((a) => (a['plugin']!['ErrorCode'].type += ' | "gone"')).join(), /ErrorCode/, 'a new error code (a closed union)')
    assert.deepEqual(
      changed((a) => {
        a['plugin']!['ViewOpenOptions'].members.width = { kind: 'property', optional: true, readonly: true, type: 'number' }
        a['plugin']!['Ctx'].members.agentsNext = { kind: 'property', optional: false, readonly: true, type: 'Agents' }
        a['plugin']!['Brand'] = { kind: 'interface', typeParams: '', extends: [], input: false, members: {} }
        a['plugin']!['Views'].members.open.signatures[0].params.push({ text: 'x?: number', type: 'number', optional: true, rest: false })
        const stop = a['plugin']!['StopReason']
        stop.union.push('"revoked"')
        stop.type += ' | "revoked"'
      }),
      [],
      'an optional option, a new namespace, a new symbol, an optional parameter, an open enum value',
    )
  })

  it('the ctx library is deno fmt and deno lint clean under deno-host/deno.json', { timeout: 60_000 }, () => {
    const host = join(SDK, '../deno-host')
    for (const args of [['fmt', '--check'], ['lint']]) {
      try {
        execFileSync(denoPath(), [...args, '--config', join(host, 'deno.json'), join(host, 'src/ctx')], {
          stdio: 'pipe',
          cwd: host,
          env: { ...process.env, DENO_NO_PACKAGE_JSON: '1', DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
        })
      } catch (e) {
        assert.fail(`deno ${args[0]}: ${String((e as { stdout?: Buffer }).stdout ?? '')}${String((e as { stderr?: Buffer }).stderr ?? e)}`)
      }
    }
  })

  it('the ctx library, its wire twin check, its fit to the host core and its tests type-check under the pinned Deno', { timeout: 60_000 }, () => {
    // deno-host runs under Deno, so the Deno that runs it checks it.
    const ctxDir = join(SDK, '../deno-host/src/ctx')
    const files = [join(ctxDir, 'index.ts'), join(ctxDir, 'twin.ts'), join(ctxDir, 'fits.ts'), join(SDK, 'test/plugin/ctx.test.ts')]
    try {
      execFileSync(denoPath(), ['check', '--no-config', '--quiet', ...files], {
        stdio: 'pipe',
        env: { ...process.env, DENO_NO_PACKAGE_JSON: '1', DENO_NO_UPDATE_CHECK: '1' },
      })
    } catch (e) {
      assert.fail(String((e as { stderr?: Buffer }).stderr ?? e))
    }
  })

  it('every release folder carries the api.json, manifest schema and since list it froze', () => {
    for (const v of releaseFolders()) {
      for (const f of ['api.json', 'manifest.schema.json', 'since.json']) assert.ok(existsSync(join(RELEASES, v, f)), `releases/${v}/${f}`)
    }
  })
})

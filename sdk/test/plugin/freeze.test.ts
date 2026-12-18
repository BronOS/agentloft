// The freeze as code: api.json is the projection of the public types (byte for byte), and within a major the API only
// grows. Needs the pinned Deno (scripts/fetch-deno writes target/runtime/deno; AGENTLOFT_DENO overrides it).

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { API_JSON, SDK, current, denoPath } from '../../scripts/api.mjs'
import { breaks } from '../../scripts/freeze.mjs'
import { RELEASES, parseVersion, releaseFolders, sortVersions } from '../../scripts/release.mjs'

type Api = Record<string, Record<string, unknown>>
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const committed = () => JSON.parse(readFileSync(API_JSON, 'utf8')) as Api

describe('the freeze', () => {
  it('api_json_is_current', () => {
    // Fails with the command to run when the pinned Deno is missing; never skips.
    const deno = denoPath()
    assert.equal(current(deno), readFileSync(API_JSON, 'utf8'), 'plugin-api/api.json is stale: run node scripts/api.mjs and review the diff')
  })

  it('only_additions_within_a_major', () => {
    const folders = sortVersions(releaseFolders())
    const newest = folders.at(-1)
    assert.ok(newest !== undefined, 'no release folder at all')
    const major = parseVersion(newest).major
    const released = folders.filter((v) => !parseVersion(v).dev && parseVersion(v).major === major)
    const base = released.at(-1)
    if (base === undefined) return // only a dev release of this major: nothing frozen yet
    const baseApi = JSON.parse(readFileSync(join(RELEASES, base, 'api.json'), 'utf8')) as Api
    assert.deepEqual(breaks(baseApi, committed()), [], `not an addition to ${base}: change it back, or cut the next major`)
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

  it('every release folder of a major carries the api.json it froze', () => {
    for (const v of releaseFolders()) assert.ok(existsSync(join(RELEASES, v, 'api.json')), `releases/${v}/api.json`)
  })
})

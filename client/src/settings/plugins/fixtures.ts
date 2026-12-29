// Test data in the protocol's shapes, and a `PluginApi` that records its calls and answers from it.

import type { Field, IndexEntry, Permission, PluginApi, PluginInfo, Staged } from './shapes.ts'
import type { JsonValue } from '@agentloft/sdk/protocol.gen.ts'

export const PERMS: Permission[] = [
  { key: 'run:gh', tone: 'run', text: ['Run ', { code: 'gh' }, ' as you, outside the sandbox'], more: 'A program it runs can do anything you can.' },
  { key: 'files:project:write', tone: 'write', text: ['Read and change files in the project'] },
  { key: 'net:api.github.com', tone: 'net', text: ['Connect to ', { code: 'api.github.com' }], new: true },
  { key: 'page', tone: 'page', text: ['Its views can send what they show to any website'] },
]

const GIT = { kind: 'git' as const, url: 'https://github.com/example-ops/aloft-reviewer', tag: 'v0.8.0', commit: '4e1d9b2' }

export function staged(over: Partial<Staged> = {}): Staged {
  return {
    stage: 'st1',
    plugin: { id: 'reviewer', name: 'Reviewer', version: '0.8.0', author: 'example-ops', icon: 'search' },
    source: GIT,
    manifestHash: 'h1',
    permissions: PERMS,
    downgrade: false,
    guestAware: false,
    ...over,
  }
}

export function plugin(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: 'reviewer',
    name: 'Reviewer',
    version: '0.8.0',
    author: 'example-ops',
    icon: 'search',
    description: 'Reviews the branch’s diff in a tab.',
    scope: 'project',
    source: GIT,
    approvedAt: '2026-12-01T10:00:00Z',
    on: ['p1'],
    guests: [],
    state: 'ok',
    guestAware: false,
    hosts: ['tab'],
    permissions: PERMS,
    grants: [],
    ...over,
  }
}

export const ENTRIES: IndexEntry[] = [
  { id: 'notes', name: 'Field notes', description: 'Notes beside your terminals.', repo: 'https://github.com/x/notes', tag: 'v1.0.0', version: '1.0.0', sdk: '^1.0', author: 'x', icon: 'pen' },
  { id: 'mail', name: 'Mail', description: 'Your inbox in a panel.', repo: 'https://github.com/x/mail', tag: 'v2.1.0', version: '2.1.0', sdk: '^1.0', author: 'x', icon: 'info' },
]

export const FIELDS: Field[] = [
  { key: 'base', label: 'Base branch', type: 'choice', options: [{ id: 'main', label: 'main' }, { id: 'develop', label: 'develop' }], perProject: true },
  { key: 'unread', label: 'Show unread only', type: 'boolean', perProject: false },
  { key: 'token', label: 'API token', type: 'secret', perProject: false },
  { key: 'ls', label: 'Language server', description: 'Found on your login shell’s PATH.', type: 'program', perProject: false },
  { key: 'args', label: 'Extra arguments', type: 'argv', perProject: false },
]

/** What the fake daemon has saved. */
const SAVED: Record<string, JsonValue> = { base: 'main', unread: true, ls: 'gopls' }

export type Call = [string, ...unknown[]]

/** A `PluginApi` that records each call; `over` replaces any answer. At most 200 calls, so a loop fails fast. */
export function fakeApi(over: Partial<PluginApi> = {}): { api: PluginApi; calls: Call[] } {
  const calls: Call[] = []
  const rec =
    <A extends unknown[], R>(name: string, f: (...a: A) => R) =>
    (...a: A): R => {
      if (calls.length >= 200) throw new Error('too many calls')
      calls.push([name, ...a])
      return f(...a)
    }
  const base: PluginApi = {
    list: async () => ({ plugins: [plugin()], secrets: { backend: 'keyfile', state: 'ready' } }),
    bundled: async () => [],
    picture: async (id, kind) => `/d/${id}-${kind}`,
    link: async () => staged({ source: { kind: 'linked', path: '~/code/aloft-todo' } }),
    stage: async () => staged(),
    approve: async () => ({ plugin: plugin() }),
    discard: async () => {},
    enable: async () => {},
    openPanel: async () => 7,
    uninstall: async () => {},
    restart: async () => {},
    status: async () => [],
    log: async () => ['12:00:01 start (pid 4711)', '12:00:01 ready in 21 ms'],
    settingsGet: async () => ({ fields: FIELDS.map((f) => (f.key in SAVED ? { ...f, value: SAVED[f.key]! } : f)) }),
    settingsSet: async () => {},
    grantPreview: async (_p, _k, v) => ({ key: 'run', tone: 'run', text: ['Run ', { code: String(v) }, ' as you, outside the sandbox'] }),
    grant: async () => {},
    setup: async () => {},
    check: async () => ({ ok: true, message: 'It works.' }),
    visibility: async () => {},
    setIndex: async () => {},
    indexList: async () => ({ entries: ENTRIES, hidden: [{ id: 'legacy', name: 'Legacy sync', needs: '0.4.3' }], fetched: '2026-12-17T10:00:00Z', source: 'https://github.com/BronOS/agentloft-plugins' }),
  }
  const merged = { ...base, ...over }
  // The bundled list is read whenever the list of installed plugins shows: not one of the calls a test checks.
  const api = Object.fromEntries(Object.entries(merged).map(([k, f]) => [k, k === 'bundled' ? f : rec(k, f as (...a: unknown[]) => unknown)])) as unknown as PluginApi
  return { api, calls }
}

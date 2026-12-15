// The window's settings come from the environment the app was started in, through a Tauri command. Opened in a
// plain browser (`npm run dev`), the page has no Tauri and runs the echo stub.

import { invoke } from '@tauri-apps/api/core'

export type Config = {
  /** The daemon's WebSocket URL; none means the local echo stub. */
  url: string | null
  token: string | null
  project: string | null
  /** The program to run instead of the login shell, for example `["cat"]` for latency runs. */
  argv: string[] | null
  /** `dom` forces the DOM renderer; anything else tries WebGL first. */
  renderer: string | null
  /** Test mode: a folder for the raw latency samples and the input log. */
  testDir: string | null
  /** Test mode only: type this many synthetic keys at start (a smoke test of the instrumentation, never the latency number). */
  selftest: number | null
  /** Test mode only: a key scenario the app plays into its own window (`dead-key`, `hold-j`). */
  synth?: string | null
  /** Whether macOS's press-and-hold accent picker is on in the app (it should be off, so held keys repeat). */
  pressAndHold?: boolean
}

const inTauri = () => '__TAURI_INTERNALS__' in window

export async function loadConfig(): Promise<Config> {
  if (!inTauri()) {
    const q = new URLSearchParams(location.search)
    return { url: null, token: null, project: null, argv: null, renderer: q.get('renderer'), testDir: null, selftest: null }
  }
  return invoke<Config>('get_config')
}

/** Writes a JSON file into the test folder (the Rust side refuses any other place). */
export function writeTestFile(name: string, value: unknown): void {
  void invoke('write_test_file', { name, json: JSON.stringify(value) }).catch((e: unknown) =>
    console.error(`cannot write ${name}:`, e),
  )
}

/** Test mode: a PNG of the page as WebKit composited it, written to the test folder as `<name>.png`. */
export function snapshot(name: string): Promise<string> {
  return invoke<string>('snapshot', { name })
}

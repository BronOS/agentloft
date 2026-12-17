// The microphone check (D13): a daemon started the way the service starts it records one second in one of its tabs,
// and this prints the loudest sample. Nothing is stored: the sound goes through a FIFO into this process, which keeps
// only the peak. A recording that is refused or hears nothing is reported as a failure with the tab's own words, never
// as silence.
//
// Linux: the daemon runs in a transient unit of the user manager (as the service would, AGENTLOFT_SERVICE=1), the tab
// runs pw-record. macOS: the daemon runs as a launchd agent of this session, the tab runs mic-probe.swift; the first
// run shows the system's prompt, which must name agentloft.
//
// Usage: node scripts/mic-probe.mjs [--daemon PATH] [--seconds 1]
// Exit 0: it heard something; 1: it did not (the reason is printed); 2: the probe itself could not run; 3: not checked,
// this computer has no input device.

import { Client } from '@agentloft/sdk/client.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d)
const daemonBin = resolve(opt('--daemon', process.env.AGENTLOFT_DAEMON ?? join(here, '../../target/debug/agentloft-daemon')))
const seconds = Number(opt('--seconds', '1'))
const mac = process.platform === 'darwin'
const RATE = 48000

/** Linux: whether PipeWire has any input at all; without one there is nothing to check. */
function hasInput() {
  if (mac) return true
  const r = spawnSync('pw-dump', [], { encoding: 'utf8', maxBuffer: 64 << 20 })
  if (r.status !== 0) return true // cannot tell: let the recording say
  const nodes = JSON.parse(r.stdout)
  return nodes.some((n) => /^Audio\/Source/.test(n?.info?.props?.['media.class'] ?? ''))
}
if (!hasInput()) {
  console.log('NOT CHECKED: no input device (PipeWire lists no Audio/Source node)')
  process.exit(3)
}

const dir = mkdtempSync('/tmp/al-mic-')
const data = join(dir, 'd')
const home = join(dir, 'h')
mkdirSync(data, { mode: 0o700 })
mkdirSync(home, { mode: 0o700 })
const label = `agentloft-mic-probe-${process.pid}`
let stopDaemon = () => {}

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => ok(port))
    })
  })
}

async function startDaemon(port) {
  if (mac) {
    const plist = join(dir, `${label}.plist`)
    const env = { AGENTLOFT_DATA_DIR: data, HOME: home, AGENTLOFT_SERVICE: '1' }
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${daemonBin}</string><string>--port</string><string>${port}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict>
</dict></plist>
`,
    )
    const domain = `gui/${process.getuid()}`
    execFileSync('launchctl', ['bootstrap', domain, plist])
    stopDaemon = () => spawnSync('launchctl', ['bootout', `${domain}/${label}`])
  } else {
    execFileSync('systemd-run', [
      '--user', '--quiet', '--collect', `--unit=${label}`,
      `--setenv=AGENTLOFT_DATA_DIR=${data}`, `--setenv=HOME=${home}`, '--setenv=AGENTLOFT_SERVICE=1',
      daemonBin, '--port', String(port),
    ])
    stopDaemon = () => spawnSync('systemctl', ['--user', 'stop', `${label}.service`])
  }
  const socket = join(data, 'run/aloft.sock')
  for (let i = 0; i < 100; i++) {
    try {
      return await Client.connect('ws://localhost/ws', '', 2000, () => new WebSocket('ws://localhost/ws', { createConnection: () => connect(socket) }))
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error(`the daemon did not answer on ${socket}`)
}

/** Reads a FIFO to its end; `each` sees every chunk, nothing is kept unless `keep`. */
function drain(path, each, keep) {
  return new Promise((ok, fail) => {
    let text = ''
    createReadStream(path)
      .on('data', (b) => {
        each?.(b)
        if (keep) text += b.toString()
      })
      .on('end', () => ok(text))
      .on('error', fail)
  })
}

let code = 2
try {
  const port = await freePort()
  const c = await startDaemon(port)
  const fifo = (n) => {
    const p = join(dir, n)
    execFileSync('mkfifo', ['-m', '600', p])
    return p
  }
  const [audio, err, status] = [fifo('audio'), fifo('err'), fifo('status')]
  let bytes = 0
  let peak = 0
  let odd = null
  const sound = drain(audio, (b) => {
    if (mac) return void (odd = (odd ?? '') + b.toString())
    // s16le: the peak of |sample|; an odd byte left over waits for the next chunk.
    const all = odd ? Buffer.concat([odd, b]) : b
    const n = all.length - (all.length % 2)
    for (let i = 0; i < n; i += 2) peak = Math.max(peak, Math.abs(all.readInt16LE(i)) / 32768)
    odd = all.length > n ? all.subarray(n) : null
    bytes += n
  })
  const said = drain(err, null, true)
  const exit = drain(status, null, true)
  const project = await c.call('project.add', { folder: dir })
  const script = mac
    ? `swift "$4" ${seconds} >"$1" 2>"$2"; echo $? >"$3"`
    : `timeout ${seconds} pw-record --raw --rate ${RATE} --channels 1 --format s16 - >"$1" 2>"$2"; echo $? >"$3"`
  await c.call('terminal.open', {
    project: project.id,
    launch: { kind: 'command', argv: ['sh', '-c', script, 'probe', audio, err, status, join(here, 'mic-probe.swift')] },
    title: 'microphone probe',
    cols: 80,
    rows: 24,
  })
  const limit = new Promise((_, fail) => setTimeout(() => fail(new Error('the probe did not finish in 20 s')), 20_000).unref())
  const [, stderr, exitText] = await Promise.race([Promise.all([sound, said, exit]), limit])
  c.close()
  if (mac) {
    // The Swift probe prints {"peak": …, "frames": …} or {"denied": true}.
    const r = JSON.parse(String(odd ?? '{}').trim() || '{}')
    peak = r.peak ?? 0
    bytes = (r.frames ?? 0) * 4
    if (r.denied) odd = 'denied'
  }
  const status_ = Number(exitText.trim())
  // timeout(1) ends pw-record with 124: the expected way for a recording of a fixed length to end.
  const ended = mac ? status_ === 0 : status_ === 0 || status_ === 124
  const report = {
    system: mac ? 'macos' : 'linux',
    started: mac ? 'launchd agent' : 'systemd user unit',
    seconds,
    bytes,
    peak: Number(peak.toFixed(5)),
    peakDbfs: peak > 0 ? Number((20 * Math.log10(peak)).toFixed(1)) : null,
    exit: status_,
    said: stderr.trim().slice(0, 500),
  }
  console.log(JSON.stringify(report))
  if (!ended || bytes === 0) {
    console.log(`FAILED: the tab could not record (${mac && odd === 'denied' ? 'access denied' : `exit ${status_}`}): ${report.said || 'no words'}`)
    code = 1
  } else if (peak === 0) {
    console.log('FAILED: it recorded only digital silence: no microphone, or one that is muted')
    code = 1
  } else {
    console.log(`HEARD: peak ${report.peakDbfs} dBFS over ${seconds} s`)
    code = 0
  }
} catch (e) {
  console.log(`COULD NOT RUN: ${e instanceof Error ? e.message : e}`)
} finally {
  stopDaemon()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(code)

// A browser that comes from elsewhere, on this machine only: a forward proxy that finds one made-up name here, so the
// browser asks for a name that is not `localhost` over real plain HTTP, and a reverse proxy that speaks HTTPS in front
// of the daemon and behaves as Caddy did when it was probed (docs/design/017-remote).

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import { createServer as createHttps } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { recordViolations, schemeFor } from '../pages.ts'
import { aloft, expect } from './helpers.ts'

/** No resolver has it, and no browser takes it for this machine. */
export const NAME = 'agentloft.test'

export interface Proxy {
  port: number
  close(): void
}

async function listening(server: Server, sockets: Set<Duplex>): Promise<Proxy> {
  server.on('connection', (s: Socket) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s)).on('error', () => {})
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      for (const s of sockets) s.destroy()
      server.close()
    },
  }
}

/** Joins an upgraded or tunnelled connection to one of the daemon's. */
function join2(a: Duplex, b: Duplex, sockets: Set<Duplex>): void {
  sockets.add(b)
  b.on('close', () => sockets.delete(b))
  a.pipe(b).pipe(a)
  a.on('error', () => b.destroy()).on('close', () => b.destroy())
  b.on('error', () => a.destroy()).on('close', () => a.destroy())
}

const head = (method: string, path: string, headers: IncomingHttpHeaders): string =>
  `${method} ${path} HTTP/1.1\r\n${Object.entries(headers)
    .flatMap(([k, v]) => [v ?? []].flat().map((x) => `${k}: ${x}`))
    .join('\r\n')}\r\n\r\n`

/** The proxy a browser is set to: `NAME` is this machine, and there is nothing else. */
export async function forwardProxy(): Promise<Proxy> {
  const sockets = new Set<Duplex>()
  const server = createServer((q, r) => {
    const u = new URL(q.url ?? '', 'http://none')
    if (u.hostname !== NAME) return void r.writeHead(502).end()
    const { 'proxy-connection': _, ...headers } = q.headers
    q.pipe(
      request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: q.method ?? 'GET', headers }, (a) => {
        r.writeHead(a.statusCode!, a.headers)
        a.pipe(r)
      }).on('error', () => r.destroy()),
    )
  })
  server.on('connect', (q, from: Duplex, first: Buffer) => {
    const [host, port] = (q.url ?? '').split(':')
    if (host !== NAME) return void from.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    const to = connect(Number(port), '127.0.0.1', () => {
      from.write('HTTP/1.1 200 OK\r\n\r\n')
      to.write(first)
      join2(from, to, sockets)
    })
    to.on('error', () => from.destroy())
  })
  server.on('upgrade', (q, from: Duplex) => {
    const u = new URL(q.url ?? '', 'http://none')
    if (u.hostname !== NAME) return void from.destroy()
    const to = connect(Number(u.port), '127.0.0.1', () => {
      to.write(head('GET', u.pathname + u.search, q.headers))
      join2(from, to, sockets)
    })
    to.on('error', () => from.destroy())
  })
  return listening(server, sockets)
}

const added = (h: IncomingHttpHeaders) => ({ ...h, via: '1.1 Caddy', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https', 'x-forwarded-host': h.host })

/** HTTPS in front of the daemon: the host name and the upgrade kept, `Via` and `X-Forwarded-*` added. */
export async function httpsProxy(to: number): Promise<Proxy> {
  const dir = mkdtempSync(join(tmpdir(), 'al-cert-'))
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${NAME}`, '-addext', `subjectAltName=DNS:${NAME}`, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const sockets = new Set<Duplex>()
  const server = createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, (q, r) => {
    q.pipe(
      request({ host: '127.0.0.1', port: to, path: q.url, method: q.method ?? 'GET', headers: added(q.headers) }, (a) => {
        r.writeHead(a.statusCode!, a.headers)
        a.pipe(r)
      }).on('error', () => r.destroy()),
    )
  })
  rmSync(dir, { recursive: true })
  server.on('upgrade', (q, from: Duplex) => {
    const up = connect(to, '127.0.0.1', () => {
      up.write(head('GET', q.url ?? '/', added(q.headers)))
      join2(from, up, sockets)
    })
    up.on('error', () => from.destroy())
  })
  return listening(server as unknown as Server, sockets)
}

/** Sets the public URL as the person does, in a terminal here; then a browser elsewhere, set to the forward proxy, opens a
 * link that starts with it. Whoever calls this closes the context. */
export async function signInElsewhere(daemon: Daemon, browser: Browser, forward: Proxy, url: string): Promise<{ context: BrowserContext; page: Page; blocked: string[] }> {
  const set = await aloft(daemon, ['remote', 'set', '--public-url', url, '--yes'])
  expect(set.code, set.err).toBe(0)
  const { link } = await (await daemon.trusted()).call('access.pairLink', { client: true })
  expect(link.startsWith(`${url}/open#`), 'links start with the public URL').toBe(true)
  const context = await browser.newContext({ proxy: { server: `http://127.0.0.1:${forward.port}` }, ignoreHTTPSErrors: true })
  try {
    await schemeFor(context, daemon)
    const page = await context.newPage()
    const blocked = await recordViolations(page)
    await page.goto(link)
    await expect(page.getByRole('banner')).toBeVisible()
    expect(page.url().startsWith(`${url}/`)).toBe(true)
    expect(page.url()).not.toContain('#')
    return { context, page, blocked }
  } catch (e) {
    await context.close()
    throw e
  }
}

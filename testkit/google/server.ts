// Google's sign-in, played on this machine for tests: the consent page, which a browser is given in the place of
// accounts.google.com, and the token address, which a test daemon is sent to for oauth2.googleapis.com. It checks what
// Google checks: the client, its secret, the code (once), PKCE. The client, the person and the tokens are made up.
//
// The consent page is no picture of Google's, which nobody here has seen for such an app. What it does is what Google writes:
// an app that asks for one thing is allowed or refused whole, "there is no checkbox in the consent screen"
// (https://developers.google.com/identity/protocols/oauth2/resources/granular-permissions), and an error there does not go
// back to the program.

import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export const CLIENT = { id: '4821-harbor.apps.googleusercontent.com', secret: 'GOCSPX-made-up-for-tests' }

type Code = { challenge: string; scope: string; redirect: string }

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

export class GoogleSignIn {
  /** How long an access token lives. Under a minute the plugin renews it at each call. */
  expiresIn = 3600
  /** The clients it knows, by ID, with their secrets. */
  readonly clients = new Map([[CLIENT.id, CLIENT.secret]])
  /** Every token given, to look for where none may be. */
  readonly tokens: string[] = []
  /** Every code given to the browser, for the same. */
  readonly codes: string[] = []
  /** What each request to the token address asked, and what it was told. */
  readonly asked: { grant: string; answer: string }[] = []
  /** The last consent page's query. */
  last: URLSearchParams | null = null
  #codes = new Map<string, Code>()
  #live = new Map<string, string>()
  #n = 0
  #server: Server

  constructor() {
    this.#server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://stand-in')
      if (req.method === 'GET' && url.pathname === '/o/oauth2/v2/auth') {
        const { status, html } = this.#consent(url.searchParams)
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(html)
      } else if (req.method === 'POST' && url.pathname === '/token') {
        let body = ''
        req.on('data', (d) => (body += d))
        req.on('end', () => {
          const { status, answer } = this.#token(new URLSearchParams(body))
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
        })
      } else res.writeHead(404).end()
    })
  }

  async start(): Promise<this> {
    await new Promise<void>((go) => this.#server.listen(0, '127.0.0.1', go))
    return this
  }

  stop() {
    this.#server.close()
    this.#server.closeAllConnections()
  }

  /** `127.0.0.1:<port>`. */
  get at(): string {
    return `127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  /** Ends every sign-in, as Google does after 7 days in "Testing". */
  end() {
    this.#live.clear()
  }

  #consent(q: URLSearchParams): { status: number; html: string } {
    this.last = q
    const page = (title: string, body: string) => `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`
    // As Google's own: an error here never goes back to the program.
    if (!this.clients.has(q.get('client_id') ?? '')) return { status: 401, html: page('Access blocked', '<p>Error 401: invalid_client</p>') }
    const code = `made-up-code-${++this.#n}`
    this.codes.push(code)
    this.#codes.set(code, { challenge: q.get('code_challenge') ?? '', scope: q.get('scope') ?? '', redirect: q.get('redirect_uri') ?? '' })
    const back = (more: Record<string, string>) =>
      escape(`${q.get('redirect_uri')}?${new URLSearchParams({ state: q.get('state') ?? '', ...more })}`)
    return {
      status: 200,
      html: page(
        'Harbor mail wants access to your Google Account',
        `<p>Read, compose, and send emails from your Gmail account</p>
        <p><a href="${back({ code })}">Continue</a> <a href="${back({ error: 'access_denied' })}">Cancel</a></p>`,
      ),
    }
  }

  #token(q: URLSearchParams): { status: number; answer: Record<string, unknown> } {
    const grant = q.get('grant_type') ?? ''
    const no = (status: number, error: string) => {
      this.asked.push({ grant, answer: error })
      return { status, answer: { error } }
    }
    const secret = this.clients.get(q.get('client_id') ?? '')
    if (secret === undefined || q.get('client_secret') !== secret) return no(401, 'invalid_client')
    let scope: string | undefined
    const answer: Record<string, unknown> = { token_type: 'Bearer', expires_in: this.expiresIn }
    if (grant === 'authorization_code') {
      const code = this.#codes.get(q.get('code') ?? '')
      this.#codes.delete(q.get('code') ?? '')
      const challenge = createHash('sha256').update(q.get('code_verifier') ?? '').digest('base64url')
      if (!code || code.challenge !== challenge || code.redirect !== q.get('redirect_uri')) return no(400, 'invalid_grant')
      scope = code.scope
      const refresh = this.#given(`RT-${++this.#n}`)
      this.#live.set(refresh, scope)
      answer.refresh_token = refresh
    } else if (grant === 'refresh_token') {
      scope = this.#live.get(q.get('refresh_token') ?? '')
      if (scope === undefined) return no(400, 'invalid_grant')
    } else return no(400, 'unsupported_grant_type')
    this.asked.push({ grant, answer: 'ok' })
    return { status: 200, answer: { ...answer, scope, access_token: this.#given(`AT-${++this.#n}`) } }
  }

  #given(token: string): string {
    this.tokens.push(token)
    return token
  }
}

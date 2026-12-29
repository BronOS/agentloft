// Gmail's sign-in and its settings page, against Google's stand-in (testkit/google): the person's own Google app, what
// can go wrong with it in plain words, and that no token, secret or address is left where it may be read.

import AxeBuilder from '@axe-core/playwright'
import type { BrowserContext, Page } from '@playwright/test'
import { CLIENT, GMAIL, googleDaemon, type GoogleDaemon } from './google.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject } from './goals/layout-helpers.ts'
import { signInTrusted, untilHosts } from './goals/plugin-helpers.ts'

test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let g: GoogleDaemon
test.beforeEach(async () => {
  g = await googleDaemon()
})
test.afterEach(async () => {
  await g?.stop()
})

const card = (page: Page) => page.locator('iframe[title$="a view from Gmail"]').contentFrame()
const button = (page: Page, name: string) => card(page).getByRole('button', { name, exact: true })
const who = (page: Page) => card(page).locator('#who')
const problem = (page: Page) => card(page).getByRole('alert')
const steps = (page: Page) => card(page).getByText('How to make your Google app', { exact: true })

/** A picture of the page in light and in dark, for a person to look at. */
async function shots(page: Page, name: string) {
  await page.mouse.move(1, 1)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(card(page).locator('html')).toHaveAttribute('data-scheme', colorScheme)
    await page.screenshot({ path: test.info().outputPath(`${name}-${colorScheme}.png`), fullPage: true })
  }
  await page.emulateMedia({ colorScheme: null })
}

async function start(context: BrowserContext, page: Page) {
  const other = await g.browse(context)
  const client = await g.daemon.trusted()
  const { project } = await freshProject(g.daemon, client, 'mail', 1)
  const { stage } = await client.call('plugin.stage', { source: { kind: 'bundled', id: GMAIL } })
  await client.call('plugin.approve', { stage, enableIn: project })
  await page.setViewportSize({ width: 1100, height: 1500 })
  await signInTrusted(context, page, g.daemon)
  await page.goto(`${g.daemon.url}/settings/plugin/${GMAIL}`)
  await expect(who(page)).toHaveText('Not signed in')
  return { client, project, other }
}

async function saveClient(page: Page, { id = CLIENT.id, secret = CLIENT.secret }: { id?: string; secret?: string } = {}) {
  const idField = page.getByRole('textbox', { name: 'Your Google app' })
  await idField.fill(id)
  await idField.press('Enter')
  await saveSecret(page, secret)
  // As a person comes to the card, which is told of no secret.
  await card(page).locator('#who').hover()
  await expect(card(page).locator('#what')).toContainText('Opens Google in your browser.')
}

async function saveSecret(page: Page, secret: string) {
  const field = page.getByLabel('Its secret', { exact: true })
  await field.fill(secret)
  await page.locator('.al-set-row', { has: field }).getByRole('button', { name: 'Save' }).click()
  await expect(field).toHaveAttribute('placeholder', 'Saved')
}

/** Presses Sign in; answers Google's page. */
async function google(context: BrowserContext, page: Page, name = 'Sign in'): Promise<Page> {
  const opened = context.waitForEvent('page')
  await button(page, name).first().click()
  const popup = await opened
  await popup.waitForLoadState()
  return popup
}

async function allow(popup: Page) {
  await popup.getByRole('link', { name: 'Continue' }).click()
  await popup.waitForURL(/127\.0\.0\.1/)
  await popup.close()
}

async function signedIn(context: BrowserContext, page: Page) {
  await saveClient(page)
  await allow(await google(context, page))
  await expect(who(page)).toHaveText('sam@harbor.example')
}

test('off until approved; then the page has the steps, and the sign-in is kept until Sign out', async ({ context, page }) => {
  test.setTimeout(90_000)
  const lines: string[] = []
  page.on('console', (m) => lines.push(m.text()))
  const { client, project, other } = await start(context, page)
  // The one who has no app yet: the steps are open, and Sign in says what is missing.
  await expect(card(page).getByText('Set it to “In production”.')).toBeVisible()
  await expect(button(page, 'Sign in')).toHaveCount(1)
  await shots(page, 'not-set-up')
  const { violations } = await new AxeBuilder({ page }).include('.sv').analyze()
  expect(violations).toEqual([])
  await button(page, 'Sign in').click()
  await expect(problem(page)).toContainText('Your Google app is missing')
  // One way to make the app, right for any account.
  await expect(card(page).locator('#steps')).toContainText('Personal cannot be changed later')
  const linked = context.waitForEvent('page')
  await card(page).getByRole('link', { name: 'Audience' }).click()
  await (await linked).close()
  expect(other).toEqual(['https://console.cloud.google.com/auth/audience'])

  await saveClient(page)
  await expect(card(page).locator('#problem')).toBeHidden()
  const popup = await google(context, page)
  await expect(who(page)).toHaveText('Waiting for Google')
  const asked = g.google.last!
  expect([asked.get('scope'), asked.get('access_type'), asked.get('prompt'), asked.get('code_challenge_method'), asked.get('response_type')]).toEqual([
    'https://www.googleapis.com/auth/gmail.modify',
    'offline',
    'consent',
    'S256',
    'code',
  ])
  expect(asked.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
  expect(popup.url()).not.toContain(CLIENT.secret)
  await allow(popup)
  await expect(who(page)).toHaveText('sam@harbor.example')
  await expect(card(page).locator('#what')).toHaveText('Signed in. Reads mail, and marks it read or unread.')
  await expect(card(page).locator('#problem')).toBeHidden()
  await page.reload()
  await expect(who(page)).toHaveText('sam@harbor.example')
  await expect(steps(page)).toBeVisible()
  await expect(card(page).getByText('Set it to “In production”.')).toBeHidden()
  // The card is as tall as what it shows.
  await expect.poll(async () => (await page.locator('.al-set-card.sv').boundingBox())!.height).toBeLessThan(150)
  await shots(page, 'signed-in')

  // After a stop of the backend it is still signed in, with a renewed token.
  await client.call('plugin.enable', { plugin: GMAIL, project, on: false })
  await untilHosts(client, GMAIL, (h) => h.every((x) => x.pid === undefined), 'the backend stops')
  await client.call('plugin.enable', { plugin: GMAIL, project, on: true })
  await expect.poll(() => g.google.asked.map((a) => `${a.grant} ${a.answer}`)).toEqual(['authorization_code ok', 'refresh_token ok'])
  await page.reload()
  await expect(who(page)).toHaveText('sam@harbor.example')

  // Nothing private is where it could be read: the files, the plugin's log, the daemon's stderr, the page and its console.
  const given = [CLIENT.secret, ...g.google.tokens, ...g.google.codes]
  const secrets = ['sam@harbor.example', ...given]
  expect([g.google.tokens.length, g.google.codes.length]).toEqual([3, 1])
  const files = g.written()
  expect(files.some(([f]) => f.endsWith('agentloft.db'))).toBe(true)
  for (const s of secrets) expect(files.filter(([, text]) => text.includes(s)).map(([f]) => f), 'a file has something private').toEqual([])
  const said = g.daemon.stderr()
  for (const s of secrets) expect(said.includes(s), 'the daemon wrote something private to stderr').toBe(false)
  const shown = [lines.join('\n'), await page.content(), await card(page).locator('html').innerHTML()].join('\n')
  for (const s of given) expect(shown.includes(s), 'the page has something private').toBe(false)

  // With the keyboard, after a click in the page: the keys stay on the button that comes in its place.
  await who(page).click()
  await button(page, 'Sign out').press('Enter')
  await expect(who(page)).toHaveText('Not signed in')
  await expect(button(page, 'Sign in')).toBeFocused()
  await page.reload()
  await expect(who(page)).toHaveText('Not signed in')
})

test('No at Google', async ({ context, page }) => {
  await start(context, page)
  await saveClient(page)
  const popup = await google(context, page)
  await popup.getByRole('link', { name: 'Cancel' }).click()
  await expect(problem(page)).toContainText('The sign-in was refused at Google')
  await expect(who(page)).toHaveText('Not signed in')
  await popup.close()
})

test('a new sign-in that fails leaves the earlier one, and has its own Sign in', async ({ context, page }) => {
  await start(context, page)
  await signedIn(context, page)
  // The person takes up another client, with a slip in its secret.
  const other = `7${CLIENT.id}`
  g.google.clients.set(other, 'GOCSPX-the-other-one')
  const idField = page.getByRole('textbox', { name: 'Your Google app' })
  await idField.fill(other)
  await idField.press('Enter')
  await expect(problem(page)).toContainText('You changed the client ID')
  await allow(await google(context, page))
  await expect(problem(page)).toContainText('Google does not accept your client ID and secret')
  await expect(who(page)).toHaveText('sam@harbor.example')
  await expect(button(page, 'Sign in')).toHaveCount(1)
  await expect(button(page, 'Sign out')).toBeVisible()
  await shots(page, 'failed-beside-an-earlier-one')

  // The secret put right, the button is still there, and is all it takes.
  await saveSecret(page, 'GOCSPX-the-other-one')
  await who(page).hover()
  await expect(problem(page)).toContainText('You changed the client ID')
  await allow(await google(context, page))
  await expect(card(page).locator('#problem')).toBeHidden()
  await expect(who(page)).toHaveText('sam@harbor.example')
})

test('a sign-in given up: Google’s page closed, Cancel, and another', async ({ context, page }) => {
  await start(context, page)
  await saveClient(page)
  await (await google(context, page)).close()
  await button(page, 'Cancel').click()
  await expect(who(page)).toHaveText('Not signed in')
  await expect(card(page).locator('#problem')).toBeHidden()
  // The page takes a second press at one place as part of a double click; a person is slower than this test.
  await page.waitForTimeout(700)
  await allow(await google(context, page))
  await expect(who(page)).toHaveText('sam@harbor.example')
})

test('a wrong client, and one that is none', async ({ context, page }) => {
  await start(context, page)
  await saveClient(page, { id: 'harbor' })
  await expect(problem(page)).toContainText('That is not a client ID')

  await saveClient(page, { secret: 'GOCSPX-another' })
  await allow(await google(context, page))
  await expect(problem(page)).toContainText('Google does not accept your client ID and secret')
  await shots(page, 'wrong-client')

  // A client ID nobody has: Google says so on its own page, which never comes back.
  await saveClient(page, { id: `0${CLIENT.id}` })
  const popup = await google(context, page)
  await expect(popup.getByRole('heading')).toHaveText('Access blocked')
  await popup.close()
  await expect(card(page).locator('#what')).toContainText('If Google shows an error there, press Cancel')
  await button(page, 'Cancel').click()

  await signedIn(context, page)
})

test('a sign-in that ends at Google, and an API that is off', async ({ context, page }) => {
  // Each call renews, so an end at Google is met at the next one.
  g.google.expiresIn = 30
  await start(context, page)
  await signedIn(context, page)

  g.gmail({ fail: { status: 403, reason: 'accessNotConfigured' } })
  await page.reload()
  await expect(problem(page)).toContainText('The Gmail API is off in your Google app')
  await expect(who(page)).toHaveText('sam@harbor.example')
  g.gmail({})
  await button(page, 'Check again').click()
  await expect(card(page).locator('#problem')).toBeHidden()

  g.google.end()
  await page.reload()
  await expect(problem(page)).toContainText('Google ended the sign-in')
  await expect(problem(page)).toContainText('In production')
  await expect(who(page)).toHaveText('Not signed in')
  await shots(page, 'ran-out')
  // The settings are kept: one press is enough.
  await expect(page.getByRole('textbox', { name: 'Your Google app' })).toHaveValue(CLIENT.id)
  await allow(await google(context, page))
  await expect(who(page)).toHaveText('sam@harbor.example')
  await expect(card(page).locator('#problem')).toBeHidden()
})

test('Gmail asks to wait: the page says until when, also once Gmail answers it again', async ({ context, page }) => {
  await start(context, page)
  await signedIn(context, page)
  g.gmail({ fail: { status: 429, reason: 'rateLimitExceeded', retryAfter: '36000' } })
  await page.reload()
  await expect(problem(page)).toContainText('Gmail asks to wait')
  await expect(problem(page)).toContainText(/agentloft looks again at .*\d\d:\d\d/)
  await shots(page, 'held-back')
  const { violations } = await new AxeBuilder({ page }).include('.sv').analyze()
  expect(violations).toEqual([])
  g.gmail({})
  await button(page, 'Check again').click()
  await page.reload()
  await expect(who(page)).toHaveText('sam@harbor.example')
  await expect(problem(page)).toContainText('agentloft looks again at')
})

test('From: Inbox, Primary only, or a label by its name; one that Gmail does not have is said, and put right', async ({ context, page }) => {
  await start(context, page)
  await signedIn(context, page)
  const from = page.getByRole('combobox', { name: 'From', exact: true })
  const label = page.getByRole('textbox', { name: 'Label', exact: true })
  await expect(from).toHaveValue('inbox')
  await expect(from.getByRole('option')).toHaveText(['Inbox', 'Inbox, Primary only', 'A label…'])
  await expect(card(page).locator('#problem')).toBeHidden()
  await shots(page, 'from-inbox')
  await from.selectOption('primary')
  await expect(card(page).locator('#problem')).toBeHidden()

  // The label is asked for in words before one is written.
  await from.selectOption('label')
  await expect(problem(page)).toContainText('Which label?')
  await label.fill('Work/Client')
  await label.press('Enter')
  await expect(problem(page)).toContainText('Gmail has no label “Work/Client”')
  await expect(who(page)).toHaveText('sam@harbor.example')
  await shots(page, 'from-missing-label')
  const { violations } = await new AxeBuilder({ page }).include('.sv').analyze()
  expect(violations).toEqual([])

  // Made in Gmail meanwhile: Check again is enough.
  g.gmail({ labels: [{ id: 'Label_7', name: 'Work/Client' }] })
  await button(page, 'Check again').click()
  await expect(card(page).locator('#problem')).toBeHidden()
  g.gmail({})
  await label.fill('Work/Clients')
  await label.press('Enter')
  // Whichever the first look finds, the list is the label's in the end, and nothing is wrong with it.
  await expect.poll(() => g.written().some(([f, text]) => f.includes('agentloft.db') && text.includes('Lunch'))).toBe(true)
  await expect(card(page).locator('#problem')).toBeHidden()
  await shots(page, 'from-label')

  // The list is kept in the plugin's storage, and a mail is in no log.
  const mail = ['Lunch on Thursday', 'tom@harbor.example', 'mira@harbor.example', 'Your invoice for December']
  for (const s of mail) {
    expect(g.daemon.stderr().includes(s), 'the daemon wrote a mail to stderr').toBe(false)
    expect(g.written().filter(([f, text]) => !f.includes('agentloft.db') && text.includes(s)).map(([f]) => f)).toEqual([])
  }
  // Sign out takes it away.
  await button(page, 'Sign out').click()
  await expect(who(page)).toHaveText('Not signed in')
  await page.reload()
  await expect(card(page).locator('#problem')).toBeHidden()
})

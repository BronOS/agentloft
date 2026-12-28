// What is wrong with the sign-in, in words for the person: what it is and what to do. The settings page shows them, and
// Inbox the title. They name no address, no account and nothing Google wrote.

/** Pages of Google's the person needs. The settings page opens them in the browser. */
export const PAGES = {
  audience: { label: 'Open Audience', url: 'https://console.cloud.google.com/auth/audience' },
  clients: { label: 'Open Clients', url: 'https://console.cloud.google.com/auth/clients' },
  gmailApi: { label: 'Open the Gmail API', url: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' },
}

/**
 * `again`: a look at Gmail may find it fixed, so the page has Check again. `signIn`: it takes a new sign-in, also when
 * one is there.
 * @type {Record<string, { title: string, text: string, tone: 'warn' | 'error', page?: keyof typeof PAGES, again?: true,
 *   signIn?: true }>}
 */
const WORDS = {
  noClient: {
    tone: 'warn',
    title: 'Your Google app is missing',
    text: 'Save its client ID and its secret in Gmail’s settings, then sign in. The steps to make the app are there too.',
  },
  badId: {
    tone: 'error',
    title: 'That is not a client ID',
    text: 'A client ID ends in .apps.googleusercontent.com. Copy it again from your client’s page at Google.',
    page: 'clients',
  },
  // Google's `invalid_client`: "The OAuth client secret is incorrect", and `deleted_client`. A client nobody used for six
  // months is deleted, and a secret is shown only when it is made:
  // https://developers.google.com/identity/protocols/oauth2/web-server#authorization-errors
  // https://support.google.com/cloud/answer/15549257
  wrongClient: {
    tone: 'error',
    title: 'Google does not accept your client ID and secret',
    text: 'Copy both again from the same client, save them, and sign in. Google shows a secret only when it is made: if you no longer have it, press Add secret on the client’s page. If the client is gone, make a new one.',
    page: 'clients',
  },
  otherClient: {
    tone: 'warn',
    title: 'You changed the client ID',
    text: 'Gmail still uses the sign-in of the earlier one. Sign in again to use the new one.',
    signIn: true,
  },
  // Why a refresh token stops: https://developers.google.com/identity/protocols/oauth2#expiration
  ended: {
    tone: 'warn',
    title: 'Google ended the sign-in',
    text: 'Sign in again: your settings are kept. If it happens every 7 days, your Google app is still in “Testing”: set it to “In production”. Google also ends it when you change your password or take the access away.',
    page: 'audience',
  },
  lost: { tone: 'warn', title: 'The sign-in is gone', text: 'It is no longer kept on this computer. Sign in again.' },
  denied: { tone: 'warn', title: 'The sign-in was refused at Google', text: 'Nothing was changed. To use Gmail, sign in again and allow it there.' },
  // A person may leave a permission out: https://developers.google.com/identity/protocols/oauth2/resources/granular-permissions
  noAccess: {
    tone: 'warn',
    title: 'Google gave no access to your mail',
    text: 'The box for Gmail was not ticked on Google’s page. Sign in again and tick it.',
    signIn: true,
  },
  apiOff: {
    tone: 'error',
    title: 'The Gmail API is off in your Google app',
    text: 'Turn it on for the app’s project, wait a few minutes, then press Check again.',
    page: 'gmailApi',
    again: true,
  },
  // 403 `domainPolicy`: https://developers.google.com/workspace/gmail/api/guides/handle-errors
  refused: {
    tone: 'error',
    title: 'Google refuses access to this mailbox',
    text: 'With a work or school account, its administrator may have to allow your app first.',
    again: true,
  },
  timeout: {
    tone: 'warn',
    title: 'The sign-in was not finished',
    text: 'agentloft waited 5 minutes for Google’s page. Sign in again. If Google shows an error there, check the client ID, and that the client’s type is “Desktop app”.',
  },
  elsewhere: {
    tone: 'warn',
    title: 'Sign in on the computer agentloft runs on',
    text: 'Google sends you back to that computer, so the sign-in has to start in a window there.',
  },
  busy: { tone: 'warn', title: 'Another sign-in is still open', text: 'Finish it in your browser, or press Sign in again.' },
  // agentloft opens at most three pages in 10 s for a plugin.
  limited: { tone: 'warn', title: 'Too many tries at once', text: 'Wait ten seconds, then press Sign in again.' },
  noClick: { tone: 'warn', title: 'Google’s page was not opened', text: 'Press Sign in again.' },
  locked: {
    tone: 'error',
    title: 'agentloft’s secret store is locked',
    text: 'The sign-in is kept there, and cannot be read or saved until it opens again. Settings › Plugins says why.',
    again: true,
  },
  failed: { tone: 'error', title: 'Google did not finish the sign-in', text: 'Check your connection, wait a minute, and sign in again.' },
  network: { tone: 'warn', title: 'Gmail cannot be reached', text: 'Check your connection, then press Check again. You are still signed in.', again: true },
  wait: { tone: 'warn', title: 'Gmail asks to wait', text: 'It has a problem, or was asked too often. Press Check again in a few minutes. You are still signed in.', again: true },
}
export const WHYS = Object.keys(WORDS)

/** The words for a reason: { why, title, text, tone, again, signIn, page? }; null for none. */
export function say(why) {
  if (!why) return null
  const { page, again = false, signIn = false, ...words } = WORDS[why] ?? WORDS.failed
  return { why, ...words, again, signIn, ...(page ? { page: PAGES[page] } : {}) }
}

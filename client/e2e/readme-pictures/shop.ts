// Harbor, the made-up shop of the README's pictures: its files, its pages, and what the agents in its tabs say.

const CSS = `
:root { --sea: #17324d; --oil: #f2b705; --foam: #eef3f5; --rope: #5b6b78 }
* { box-sizing: border-box }
body { margin: 0; background: #fff; color: var(--sea); font: 15px/1.5 "Avenir Next", Avenir, "Segoe UI", sans-serif }
header { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; background: var(--sea); color: #fff }
header b { font-size: 19px; letter-spacing: -.01em }
main { padding: 18px 24px 24px }
h1 { margin: 0 0 4px; font-size: 25px; line-height: 1.2; letter-spacing: -.02em }
p { margin: 0 0 16px; color: var(--rope) }
.item { display: grid; grid-template-columns: 56px 1fr auto; gap: 14px; align-items: center; padding: 10px 0; border-bottom: 1px solid #d9e2e7 }
.item svg { width: 56px; height: 56px; background: var(--foam); border-radius: 10px }
.item small { display: block; color: var(--rope) }
dl { display: grid; grid-template-columns: 1fr auto; gap: 4px; margin: 16px 0 }
dd { margin: 0; text-align: right }
.sum { font-weight: 700; font-size: 18px }
button { width: 100%; padding: 12px; border: 0; border-radius: 10px; background: var(--oil); color: var(--sea); font: inherit; font-weight: 700 }
`
const MUG = '<svg viewBox="0 0 56 56"><path d="M15 18h22v17a6 6 0 0 1-6 6H21a6 6 0 0 1-6-6z" fill="#17324d"/><path d="M37 23h3a5 5 0 0 1 0 10h-3" fill="none" stroke="#17324d" stroke-width="3"/><path d="M15 18h22" stroke="#f2b705" stroke-width="3"/></svg>'
const LAMP = '<svg viewBox="0 0 56 56"><path d="M20 14a8 8 0 0 1 16 0" fill="none" stroke="#17324d" stroke-width="2.5"/><rect x="18" y="15" width="20" height="5" rx="2" fill="#17324d"/><rect x="20" y="21" width="16" height="17" rx="3" fill="#f2b705"/><rect x="17" y="39" width="22" height="5" rx="2" fill="#17324d"/></svg>'
const ROPE = '<svg viewBox="0 0 56 56" fill="none" stroke="#17324d" stroke-width="4"><circle cx="28" cy="29" r="13"/><circle cx="28" cy="29" r="6.5"/><path d="M39 36l7 7" stroke="#f2b705"/></svg>'
const page = (title: string, body: string, css = '') =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>${CSS}${css}</style>${body}</html>\n`
const item = (picture: string, name: string, about: string, price: string) =>
  `<div class="item">${picture}<div><b>${name}</b><small>${about}</small></div><span>${price}</span></div>`

const CHECKOUT = page(
  'Checkout',
  `<header><b>Harbor</b><span>Cart (3)</span></header><main><h1>Checkout</h1><p>Prices are kept for 30 minutes.</p>
${item(LAMP, 'Deck lantern', 'Brass, one candle', '€48.00')}${item(MUG, 'Enamel mug', 'Navy, two of them', '€24.00')}${item(ROPE, 'Dock line', 'Cotton, 10 metres', '€19.00')}
<dl><dt>Items</dt><dd>€91.00</dd><dt>Delivery</dt><dd>€6.00</dd><dt class="sum">To pay</dt><dd class="sum">€97.00</dd></dl><button>Pay €97.00</button></main>`,
)

const card = (name: string, body: string) => `<section><h2>${name}</h2><div class="shot">${body}</div></section>`
const THANKS = page(
  'After the payment',
  `<main><h1>After the payment</h1><p>Two ways to say that the order is in. Both work on a phone.</p><div class="pair">
${card('A. The order first', `<b class="big">Thank you, your order is in</b><small>Order 1042, packed today</small>${item(LAMP, 'Deck lantern', 'Brass', '€48')}${item(MUG, 'Enamel mug', 'Two', '€24')}${item(ROPE, 'Dock line', '10 metres', '€19')}<button>See the order</button>`)}
${card('B. The delivery first', `<b class="big">It sails on Thursday</b><small>Order 1042, €97.00 paid</small><ol><li class="done">Paid</li><li class="done">Packed</li><li>On its way</li><li>At your door</li></ol><button>Follow the parcel</button>`)}
</div></main>`,
  `.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 18px } h2 { font-size: 15px; margin: 0 0 8px }
.shot { min-height: 372px; padding: 18px; border-radius: 14px; background: var(--foam); display: flex; flex-direction: column } .shot button { margin-top: auto }
.shot .item { grid-template-columns: 40px 1fr auto; gap: 10px } .shot .item svg { width: 40px; height: 40px; background: #fff } .big { font-size: 20px; line-height: 1.25 } small { color: var(--rope) }
ol { list-style: none; margin: 22px 0; padding: 0 } li { position: relative; padding: 0 0 20px 28px; color: var(--rope) } li::before { content: ""; position: absolute; left: 0; top: 4px; width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--sea); box-sizing: border-box; background: #fff }
li.done { color: var(--sea); font-weight: 600 } li.done::before { background: var(--oil) } li:not(:last-child)::after { content: ""; position: absolute; left: 6px; top: 20px; bottom: -2px; width: 2px; background: var(--sea) }`,
)

export const RETRY = `import { delay } from '../lib/time'
import type { Delivery, Send } from './types'

/** Seconds between the tries of one delivery. */
const STEPS = [1, 5, 15, 60, 300]

/** Sends a webhook until the server answers. */
export async function retry(delivery: Delivery, send: Send) {
  // One key for every try: a repeat is not a new order.
  const key = delivery.key ?? crypto.randomUUID()

  for (const seconds of STEPS) {
    const answer = await send({ ...delivery, key })
    if (answer.ok) return { ok: true }

    // A refusal is an answer too.
    if (answer.status < 500) return { ok: false }

    await delay(seconds * 1000)
  }

  return { ok: false }
}
`

export const FILES: Record<string, string> = {
  'README.md': '# Harbor\n\nThe shop: its pages, its payments and the webhooks it sends.\n',
  'package.json': '{\n  "name": "harbor",\n  "private": true\n}\n',
  'design/after-payment.html': THANKS,
  'docs/release.md': '# How we release\n',
  'docs/decisions.md': '# What we decided\n',
  'site/checkout.html': CHECKOUT,
  'src/cart/cart.ts': 'export {}\n',
  'src/cart/totals.ts': 'export {}\n',
  'src/payments/bank.ts': 'export {}\n',
  'src/payments/pay.ts': 'export {}\n',
  'src/payments/refund.ts': 'export {}\n',
  'src/webhooks/queue.ts': 'export {}\n',
  'src/webhooks/retry.test.ts': 'export {}\n',
  'src/webhooks/retry.ts': RETRY,
}

// What is on the terminals' screens. Only the terminal's own sixteen colours, so each scheme draws them in its own.
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`
const dim = (s: string) => `\x1b[90m${s}\x1b[0m`
const green = (s: string) => `\x1b[32m${s}\x1b[0m`
const red = (s: string) => `\x1b[31m${s}\x1b[0m`
const blue = (s: string) => `\x1b[34m${s}\x1b[0m`
const asked = (s: string) => `${blue('>')} ${bold(s)}`

export const SAID = {
  checkout: `${asked('The total changes while people pay. Keep the price they saw.')}

The cart asked for prices again at every step. Now it keeps
them for 30 minutes from the moment checkout opens.

  ${bold('src/cart/cart.ts')}     ${green('+18')} ${red('-6')}
  ${bold('src/cart/totals.ts')}   ${green('+9')}  ${red('-14')}

  ${green('✓')} 48 tests pass, 3 of them new

The page is open on the right. After 30 minutes it asks for
new prices, and says so before anybody pays.

${dim('Trying it on a slow connection…')}
`,
  phone: `${asked('Keep the price they saw.')}

The cart keeps its prices now, for 30
minutes from the moment checkout opens.

  ${bold('src/cart/cart.ts')}    ${green('+18')} ${red('-6')}
  ${bold('src/cart/totals.ts')}  ${green('+9')}  ${red('-14')}

  ${green('✓')} 48 tests pass, 3 of them new

Shall I put it on the test server, so that
you can try it from where you are?
`,
  payments: `${asked('Try a failed payment again, but only once.')}

A payment that failed is tried again after five seconds.
The bank gets the same key both times, so nobody pays twice.

  ${bold('src/payments/pay.ts')}   ${green('+22')} ${red('-3')}
`,
  webhooks: `${asked('Why is the webhook sent twice?')}

Each try makes a new key, so the server cannot
tell a repeat from a new order.

I make one key for each delivery now, and every
try sends it.

  ${bold('src/webhooks/retry.ts')}   ${green('+4')} ${red('-2')}

  ${green('✓')} 48 tests pass
`,
  review: `${asked('Review the change to the webhooks.')}

Reading src/webhooks/retry.ts and its tests.

  1. A 429 ends the tries. That server only
     asks us to wait.
  2. The key is made once. ${green('Good.')}

${dim('Reading the queue…')}
`,
  design: `${asked('Show me the page after a payment. Two ideas.')}

Both are in one page, open on the right:

  ${bold('A')}  the order first: what they bought
  ${bold('B')}  the delivery first: when it comes

I would take ${bold('B')}: they know what they
bought, and ask when it comes.

Which one shall I build?
`,
  lead: `${asked('Get the new checkout ready. Use a team.')}

Three agents work on it, and each has one part:

  ${bold('prices')}    the cart keeps the price people saw
  ${bold('payments')}  a failed payment is tried again, once
  ${bold('tester')}    buys with every test card

The plan is in shared/plan.md. I put the parts together
when tester is done.
`,
  server: `${dim('$')} npm run dev
  ${green('ready')}     http://localhost:4321
  ${dim('14:02:11')}  GET  /checkout        ${green('200')}  12 ms
  ${dim('14:02:15')}  POST /checkout/pay    ${green('200')}  84 ms`,
  tests: `${dim('$')} npm test -- --watch

  ${green('✓')} cart       17 tests
  ${green('✓')} payments   19 tests
  ${green('✓')} webhooks   12 tests

  48 passed in 1.9 s. ${dim('Waiting for a change…')}
`,
}

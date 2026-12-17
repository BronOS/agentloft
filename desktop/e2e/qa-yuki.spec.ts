// QA (qa-yuki) findings for Step 3.2's desktop app, written from the design and the mock-ups (`docs/ux/screens/
// desktop.html`). Red on the integration tip 9fdee03. Run: `pnpm -C desktop e2e` filtered to this file, e.g.
// `pnpm -C desktop exec playwright test e2e/qa-yuki.spec.ts` (after `node build.mjs`).

import { expect, test } from '@playwright/test'
import { launch, sandbox, windowAt } from './fixture.ts'

test('D1: the first-run window is big enough to show its heading and its button without scrolling', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    const heading = page.getByRole('heading', { name: 'Welcome to agentloft' })
    await expect(heading).toBeVisible()
    const view = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    const h = (await heading.boundingBox())!
    const b = (await page.getByRole('button', { name: 'Continue' }).boundingBox())!
    expect(h.y, 'the heading is not scrolled out of the top').toBeGreaterThanOrEqual(0)
    expect(b.y + b.height, 'Continue is inside the window').toBeLessThanOrEqual(view.h)
    expect(view.h, 'the window shows the whole page, as the mock-up does').toBeGreaterThanOrEqual(560)
  } finally {
    await app.close()
    sb.done()
  }
})

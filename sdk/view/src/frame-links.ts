// For a document nested inside a view (a mail's original in a sandboxed srcdoc frame), which cannot open links:
// load `/sdk/1/frame-links.js` in it, and a click on a link asks the view's page to open it in the person's browser.
// The click is the person's, so the page's `openUrl` needs no confirm. Files dropped on it are not opened in its place either.

import { guardDrops } from './drops.ts'

document.addEventListener(
  'click',
  (e) => {
    const target = e.target instanceof Element ? e.target.closest('a[href]') : null
    if (target === null) return
    const href = (target as HTMLAnchorElement).href
    if (!/^https?:/i.test(href)) return
    e.preventDefault()
    window.parent.postMessage({ type: 'al-link', href }, '*')
  },
  { capture: true },
)

guardDrops(window)

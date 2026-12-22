// Run alone by view.test.ts: a page whose act the window never answers, then nothing more. The process must exit.

import { harness, INIT } from '../view-harness.ts'

// The harness's ports keep nothing running; this does, until the page is set up and the act asked.
const keep = setInterval(() => {}, 1000)
const h = harness()
h.givePort()
h.send(INIT)
await h.view.ready
void h.view.copy('x').catch(() => {})
await h.next()
h.close()
clearInterval(keep)

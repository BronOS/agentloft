// A picture: fitted to the pane, and at its actual size on a click. Its bytes come from `view.file` and are drawn by an
// <img>, which runs nothing an SVG may hold.

import { view } from '/sdk/1/view.js'
import { troubleWords, typeOf } from './kinds.js'

const at = (id) => document.getElementById(id)
const stage = at('stage')
const picture = at('picture')
const zoom = at('zoom')

await view.ready
const { name } = view.file
picture.alt = name
stage.setAttribute('aria-label', `${name}: picture`)

/** Larger than the pane: only then is there another size to show it at. */
function measure() {
  if (picture.hidden) return
  const room = getComputedStyle(stage)
  const width = stage.clientWidth - parseFloat(room.paddingLeft) - parseFloat(room.paddingRight)
  const height = stage.clientHeight - parseFloat(room.paddingTop) - parseFloat(room.paddingBottom)
  const large = picture.naturalWidth > width + 1 || picture.naturalHeight > height + 1
  if (!large) stage.classList.remove('actual')
  stage.classList.toggle('large', large)
  zoom.hidden = !large
  zoom.textContent = stage.classList.contains('actual') ? 'Fit' : 'Actual size'
}

function toggle() {
  if (!stage.classList.contains('large')) return
  stage.classList.toggle('actual')
  measure()
}

function trouble(words) {
  picture.hidden = true
  at('foot').hidden = true
  at('why').textContent = words
  at('trouble').hidden = false
}

let url = null
async function show() {
  at('trouble').hidden = true
  let bytes
  try {
    bytes = await view.file.bytes({ timeoutMs: 60_000 })
  } catch (e) {
    return trouble(troubleWords(e))
  }
  if (url) URL.revokeObjectURL(url)
  url = URL.createObjectURL(new Blob([bytes], { type: typeOf(name) }))
  picture.src = url
}

picture.addEventListener('load', () => {
  picture.hidden = false
  at('foot').hidden = false
  // An SVG may have no size of its own.
  at('size').textContent = picture.naturalWidth ? `${picture.naturalWidth} × ${picture.naturalHeight}` : ''
  at('foot').hidden = !picture.naturalWidth
  if (!picture.naturalWidth) picture.style.width = '100%'
  measure()
})
picture.addEventListener('error', () => trouble('This picture can’t be drawn.'))
picture.addEventListener('click', toggle)
zoom.addEventListener('click', toggle)
at('again').addEventListener('click', () => void show())
new ResizeObserver(measure).observe(stage)
void show()

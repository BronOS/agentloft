// A picture: fitted to the pane, and at its actual size on a click. Its bytes come from `view.file` and are drawn by an
// <img>, which runs nothing an SVG may hold.

import { view } from '/sdk/1/view.js'
import { hasOwnSize, troubleWords, typeOf } from './kinds.js'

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
  // Without a size of its own it fills the pane: there is no actual size to show it at.
  const sized = !stage.classList.contains('unsized')
  const room = getComputedStyle(stage)
  const width = stage.clientWidth - parseFloat(room.paddingLeft) - parseFloat(room.paddingRight)
  const height = stage.clientHeight - parseFloat(room.paddingTop) - parseFloat(room.paddingBottom)
  const large = sized && (picture.naturalWidth > width + 1 || picture.naturalHeight > height + 1)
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
/** Counts the reads: only the last one is shown. */
let round = 0
/** Reads the picture as it is on disk now. The one on show stays until the new one can be drawn. */
async function show() {
  const mine = ++round
  let bytes
  try {
    bytes = await view.file.bytes({ timeoutMs: 60_000 })
  } catch (e) {
    if (mine === round) trouble(troubleWords(e))
    return
  }
  if (mine !== round) return
  const type = typeOf(name)
  if (url) URL.revokeObjectURL(url)
  url = URL.createObjectURL(new Blob([bytes], { type }))
  sized = type !== 'image/svg+xml' || svgHasSize(bytes)
  picture.src = url
}

/** Browsers say 300 × 150 of an SVG that names no size, so the file itself is asked. */
function svgHasSize(bytes) {
  const root = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml').documentElement
  return hasOwnSize((name) => root.getAttribute(name))
}

let sized = true
picture.addEventListener('load', () => {
  at('trouble').hidden = true
  picture.hidden = false
  stage.classList.toggle('unsized', !sized)
  at('foot').hidden = !sized
  at('size').textContent = sized ? `${picture.naturalWidth} × ${picture.naturalHeight}` : ''
  measure()
})
picture.addEventListener('error', () => trouble('This picture can’t be drawn.'))
picture.addEventListener('click', toggle)
zoom.addEventListener('click', toggle)
at('again').addEventListener('click', () => {
  // The button goes with the notice; the page keeps the keys.
  stage.focus({ preventScroll: true })
  at('trouble').hidden = true
  void show()
})
// Written again on disk, also one that was only half there before.
view.file.onBytesChange(() => void show())
new ResizeObserver(measure).observe(stage)
void show()

// What kind of picture a file is by its name, for the browser to draw it.

const TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
}

/** The type of the picture called `name`; empty for a name it does not know, and the browser then looks itself. */
export function typeOf(name) {
  const at = name.lastIndexOf('.')
  const ending = name.slice(at + 1).toLowerCase()
  return at >= 0 && Object.hasOwn(TYPES, ending) ? TYPES[ending] : ''
}

/** Whether an SVG says how large it is, by its root's attributes: both sides, or one of them and the shape. A part of
 * the room it gets (`100%`) is no size. */
export function hasOwnSize(attribute) {
  const length = (name) => /^\s*\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*(?:px|pt|pc|cm|mm|q|in|em|ex|rem|ch)?\s*$/i.test(attribute(name) ?? '')
  const [width, height] = [length('width'), length('height')]
  return (width && height) || ((width || height) && attribute('viewBox') !== null)
}

/** What a page says of a read that failed. */
export function troubleWords(e) {
  if (e?.reason === 'tooBig') return 'Above 64 MB, too big to show here.'
  if (e?.reason === 'notFound') return 'This file is gone.'
  return 'The picture could not be read.'
}

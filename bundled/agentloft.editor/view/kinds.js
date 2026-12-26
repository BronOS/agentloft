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

/** What a page says of a read that failed. */
export function troubleWords(e) {
  if (e?.reason === 'tooBig') return 'Above 64 MB, too big to show here.'
  if (e?.reason === 'notFound') return 'This file is gone.'
  return 'The picture could not be read.'
}

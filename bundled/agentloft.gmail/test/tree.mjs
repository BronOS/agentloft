// A tree of sanitize.js as a line to compare: what it would be as HTML, with only what is in it.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const attrs = (n) =>
  [...Object.entries(n.a ?? {}), ...(n.s ? [['style', Object.entries(n.s).map(([k, v]) => `${k}:${v}`).join(';')]] : [])].map(([k, v]) => ` ${k}="${v}"`).join('')
export const line = (nodes) =>
  nodes.map((n) => (typeof n === 'string' ? esc(n) : n.c ? `<${n.t}${attrs(n)}>${line(n.c)}</${n.t}>` : `<${n.t}${attrs(n)}>`)).join('')

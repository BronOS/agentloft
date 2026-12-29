// A mail's HTML as the tree a page is made of. Whatever a sender writes, the tree has only elements, attributes and values that
// are listed here: `assertClean` looks with its own lists, not the cleaner's. The cases are those of the cc-cockpit plugin, and the
// tricks that came with drawing a mail among our own elements.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_INPUT, parse, tokenize } from '../backend/html.js'
import { attrText, cidKey, plainTree, safeHref, sanitize, textOf, visible } from '../backend/sanitize.js'
import { line } from './tree.mjs'

const TAGS = 'p div span br hr ul ol li pre code blockquote table thead tbody tr th td caption a img strong em s u sub sup h3 h4 h5 h6 dl dt dd details'.split(' ')
const ATTRS = {
  dir: /^(rtl|ltr|auto)$/, href: /^https?:\/\/[^\s@/]+(\/|$)/, goes: /^[^<>\s]{1,253}$/, role: /^presentation$/, colspan: /^\d{1,3}$/, rowspan: /^\d{1,3}$/,
  start: /^\d{1,5}$/, alt: /^[^\n]{0,300}$/, w: /^\d{1,4}$/, h: /^\d{1,4}$/, p: /^[p-y]\d{1,3}$/,
}
const px = '\\d{1,4}(\\.\\d)?px'
const STYLES = {
  color: '#[0-9a-f]{6}', 'background-color': '#[0-9a-f]{6}', 'font-size': px, 'font-weight': 'normal|bold|[1-9]00', 'font-style': 'normal|italic|oblique',
  'font-family': 'serif|sans-serif|monospace', 'text-align': 'left|right|center|justify|start|end', 'text-decoration-line': '(none|underline|overline|line-through| )+',
  'text-transform': '[a-z]+', 'line-height': '[1-3](\\.\\d{1,2})?', 'letter-spacing': `-?${px}`, 'white-space': 'normal|pre|pre-wrap|pre-line', 'vertical-align': '[a-z-]+',
  width: `${px}|\\d{1,3}(\\.\\d+)?%`, height: px, 'min-height': px, 'border-radius': `${px}|\\d{1,2}%`, 'border-collapse': '[a-z]+', 'border-spacing': px, 'list-style-type': '[a-z-]+',
  display: 'block|inline|inline-block',
}
for (const s of ['top', 'right', 'bottom', 'left']) Object.assign(STYLES, { [`padding-${s}`]: px, [`margin-${s}`]: `${px}|auto`, [`border-${s}`]: `${px} (solid|dashed|dotted|double) #[0-9a-f]{6}` })

function assertClean({ tree, pictures }, label = '') {
  const known = new Set(pictures.map((p) => p.id))
  const walk = (n, depth) => {
    assert.ok(depth < 450, `${label}: too deep`)
    if (typeof n === 'string') return assert.doesNotMatch(n, /[\0-\x08\x0b-\x1f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u, label)
    assert.ok(TAGS.includes(n.t), `${label}: ${n.t}`)
    assert.deepEqual(Object.keys(n).filter((k) => !['t', 's', 'a', 'c'].includes(k)), [], label)
    for (const [k, v] of Object.entries(n.a ?? {})) assert.match(String(v), ATTRS[k] ?? /never/, `${label}: ${k}`)
    for (const [k, v] of Object.entries(n.s ?? {})) assert.match(v, new RegExp(`^(${STYLES[k] ?? 'never'})$`), `${label}: ${k}`)
    if (n.a?.p) assert.ok(known.has(n.a.p), label)
    for (const c of n.c ?? []) walk(c, depth + 1)
  }
  for (const n of tree) walk(n, 0)
}

const all = (html, o) => {
  const r = sanitize(html, o)
  assertClean(r, html.slice(0, 80))
  return r
}
const clean = (html, o) => line(all(html, o).tree)

test('scripts, styles, forms and what embeds go with their content', () => {
  for (const [html, out] of [
    ['<p>a</p><script>alert(1)</script><p>b</p>', '<p>a</p><p>b</p>'],
    ['<style>p{color:red}</style><p hidden>x</p>ok', 'ok'],
    ['<style><p>not a paragraph</p></style>ok', 'ok'],
    ['<svg><script>alert(1)</script><text>t</text></svg>after', 'after'],
    ['<math><mi>x</mi></math>after', 'after'],
    ['<iframe srcdoc="<script>alert(1)</script>"></iframe>ok', 'ok'],
    ['<object data="x.swf"><embed src="x.swf"></object>ok', 'ok'],
    ['<form action="https://evil.example"><input name="pw"><button>Go</button><textarea>t</textarea></form>ok', 'ok'],
    ['<template><p>t</p></template>ok', 'ok'],
    ['<select><option>one<option>two</select>ok', 'ok'],
    ['<video src="v.mp4"><track src="t.vtt"></video><audio src="a"></audio><canvas></canvas>ok', 'ok'],
    ['<meta http-equiv="refresh" content="0;url=https://evil.example/"><base href="https://evil.example/"><link rel="dns-prefetch" href="//evil.example">ok', 'ok'],
  ]) assert.equal(clean(html), out)
})

test('handlers, classes, ids, names, titles and every attribute not made here are dropped', () => {
  assert.equal(clean('<p onclick="alert(1)" class="msg" id="mail" name="body" data-x="1" title="t" contenteditable tabindex=1 accesskey=s style="position:fixed">t</p>'), '<p>t</p>')
  assert.equal(clean('<div onmouseover=alert(1)>t</div>'), '<div>t</div>')
  assert.equal(clean('<a href="https://x.org" onclick="steal()" target="_blank" rel="opener" ping="https://evil.example" download>x</a>'), '<a href="https://x.org/">x</a>')
  assert.equal(clean('<table background="https://evil.example/a.png"><tr><td background="x">c</td><td>d</td></tr></table>'), '<table><tr><td>c</td><td>d</td></tr></table>')
})

test('links: only absolute http and https, as the browser would read them; an address of mail is its text', () => {
  for (const href of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'java&#x09;script:alert(1)', 'jav&#97;script:alert(1)', '&#106;avascript:alert(1)', 'vbscript:x', 'data:text/html,<script>alert(1)</script>', 'blob:https://x.org/1', 'file:///etc/passwd', 'agentloft://x', '/relative', '#top', '//evil.example/x', 'https://user:pass@x.org/', 'https://bank.example@evil.example/', 'cid:abc', 'https://x\u202e.org/', 'https://x.org/\u200b']) {
    assert.equal(clean(`<a href="${href.replace(/"/g, '&quot;')}">t</a>`), 't', href)
    assert.equal(safeHref(href.replace('&#x09;', '\t')), null, href)
  }
  assert.equal(clean('<a href="HTTPS://Acme.com/a b">x</a>'), '<a href="https://acme.com/a%20b">x</a>')
  assert.equal(clean(`<a href="https://x.org/${'a'.repeat(3000)}">t</a>`), 't', 'an over-long one')
  assert.equal(clean('<a href="https://x.org"></a>'), '', 'an empty link is nothing')
  assert.equal(clean('<a href="https://a.org">a <a href="https://b.org">b</a></a>'), '<a href="https://a.org/">a </a><a href="https://b.org/">b</a>')
  assert.equal(clean('<a href="mailto:ann@acme.example?subject=hi">Write to Ann</a>'), 'Write to Ann (ann@acme.example)')
  assert.equal(clean('<a href="mailto:ann@acme.example">Ann@acme.example</a>'), 'Ann@acme.example')
  for (const v of [null, undefined, 1, '', ' ', 'ftp://x.org', 'https://a\nb.org', 'not a url']) assert.equal(safeHref(v), null, String(v))
  assert.equal(safeHref('http://x.org/a?b=1#c'), 'http://x.org/a?b=1#c')
})

test('a link whose words name another address says where it goes', () => {
  const goes = (html) => /goes="([^"]*)"/.exec(clean(html))?.[1]
  assert.equal(goes('<a href="https://evil.example/login">https://www.bank.example/login</a>'), 'evil.example')
  assert.equal(goes('<a href="https://bank.example.evil.example/">bank.example</a>'), 'bank.example.evil.example')
  assert.equal(goes('<a href="https://evil.example/bank.example">Go to <b>bank</b>.example now</a>'), 'evil.example', 'also in pieces')
  assert.equal(goes('<a href="https://evil.example/"><img src="cid:x" alt="www.bank.example"></a>'), 'evil.example', 'also as a picture’s words')
  assert.equal(goes('<a href="https://evil.example/">bank\u200b.example</a>'), 'evil.example', 'also with what draws nothing in it')
  assert.equal(goes('<a href="https://xn--pple-43d.example/">Your account</a>'), 'xn--pple-43d.example', 'letters that may pass for others')
  assert.equal(goes('<a href="https://www.bank.example/a">bank.example</a>'), undefined)
  assert.equal(goes('<a href="https://login.bank.example/a">www.bank.example</a>'), undefined, 'a part of the one it names')
  assert.equal(goes('<a href="https://evil.example/">Sign in</a>'), undefined, 'no address in its words: the line below the page has it')
})

test('comments, doctype, CDATA and conditional comments produce nothing', () => {
  assert.equal(clean('<!DOCTYPE html><!-- c --><p>a</p>'), '<p>a</p>')
  assert.equal(clean('<!--[if mso]><table><tr><td>mso</td></tr></table><![endif]--><p>a</p>'), '<p>a</p>')
  assert.equal(clean('<!-->ok'), 'ok')
  assert.equal(clean('<!--->ok'), 'ok')
  assert.equal(clean('<!-- a --!><p>b</p>'), '<p>b</p>')
  assert.equal(clean('<![CDATA[<script>alert(1)</script>]]>ok'), 'alert(1)]]&gt;ok')
  assert.equal(clean('<?xml version="1.0"?>ok'), 'ok')
  assert.equal(clean('<!-- never closed <p>x</p>'), '')
})

test('shapes that change when they are read twice come out as text or not at all', () => {
  for (const c of [
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    '<style><img src=x onerror=alert(1)></style>',
    '<title><img src=x onerror=alert(1)></title>',
    '<textarea><img src=x onerror=alert(1)></textarea>',
    '<xmp><img src=x onerror=alert(1)></xmp>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<svg><p><style><img src=x onerror=alert(1)></style></p></svg>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<a href="javas\x00cript:alert(1)">x</a>',
    '<img src="x" alt="&quot;><script>alert(1)</script>">',
    '<img """><script>alert(1)</script>">',
    '<p <img src=x onerror=alert(1)>>t</p>',
    '<</p>script>alert(1)<//script>',
    '<a href=https://x.org/"onmouseover="alert(1)">x</a>',
    '<div title=`x`onclick=alert(1)>t</div>',
    '<img/src="x"/onerror="alert(1)">',
    '<plaintext><script>alert(1)</script>',
    '<iframe><p>x</iframe>',
    '<base href="javascript:/"><a href="/x">x</a>',
    '<details open ontoggle=alert(1)><summary>s</summary>d</details>',
    '<style>*{color:red}</style><style></style><div style="</style><script>alert(1)</script>">x</div>',
  ]) {
    const { tree, pictures } = all(c)
    assert.deepEqual(pictures, [], c)
    assert.ok(!JSON.stringify(tree).includes('"href"') || /https:\/\/x\.org/.test(JSON.stringify(tree)), c)
  }
})

test('references are decoded once, and what is no character is said so', () => {
  assert.equal(clean('&lt;script&gt;alert(1)&lt;/script&gt;'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(clean('<p>Tom &amp; Jerry &copy; &#8364; &#x1F600; &bogus;</p>'), '<p>Tom &amp; Jerry © € 😀 &amp;bogus;</p>')
  assert.equal(clean('a\u0000b'), 'a\ufffdb')
  assert.equal(clean('<p>&#0;&#xD800;&#x110000;</p>'), '<p>\ufffd\ufffd\ufffd</p>')
  assert.equal(clean('<p>&#150;</p>'), '<p>–</p>')
  assert.equal(attrText('&amp;#x2192;'), '→')
  assert.equal(attrText('Tom &amp; Jerry'), 'Tom & Jerry')
  assert.equal(attrText('&amp;amp;amp;'), '&amp;', 'never more than twice')
})

test('renamed and unwrapped elements keep their meaning or their text; headings are below the page’s own', () => {
  assert.equal(clean('<b>b</b><i>i</i><strike>s</strike><tt>c</tt>'), '<strong>b</strong><em>i</em><s>s</s><code>c</code>')
  assert.equal(clean('<html><body><o:p>u</o:p><blink>v</blink><nobr>w</nobr></body></html>'), '<div>uvw</div>')
  assert.equal(clean('<h1>Big</h1><h3>Small</h3>'), '<h3 style="font-size:28px">Big</h3><h5 style="font-size:16.5px">Small</h5>')
  assert.equal(clean('<pre>  a\n  b</pre>'), '<pre>  a\n  b</pre>')
  assert.equal(clean('<details><summary>More</summary>inside</details>'), '<div><div>More</div>inside</div>', 'only our own parts fold')
})

test('what the mail hides is neither shown nor sent', () => {
  for (const html of [
    '<div style="display:none">x</div>', '<span style="DISPLAY: NONE !important">x</span>', '<div style="visibility:hidden">x</div>', '<div style="max-height:0;overflow:hidden">x</div>',
    '<div style="height:0px;overflow:hidden">x</div>', '<div style="width:0;overflow-x:hidden">x</div>', '<p hidden>x</p>', '<div style="display:&#110;one">x</div>', '<div style="opacity:0">x</div>',
    '<div style="font-size:0">x</div>', '<div style="font-size:1px;line-height:1px">x</div>', '<font size="1" style="font-size:.1em">x</font>', '<div style="font-size:20%"><p style="font-size:50%">x</p></div>',
    '<style>.a{display:none}</style><div class="a">x</div>', '<style>#a .b{display:none}</style><div id="a"><p><i class="b">x</i></p></div>', '<style>div > i{display:none}</style><div><i>x</i></div>',
    '<style>@media screen{.a{display:none}}</style><div class="a">x</div>', '<div style="display:block;display:none">x</div>', '<style>.a{display:none!important}</style><div class="a" style="display:block">x</div>',
    '<div style="display:none"><div style="display:block">x</div></div>',
  ]) assert.equal(clean(`${html}y`).replace(/<div><\/div>|<\/?p>/g, ''), 'y', html)
  // Said otherwise further on, it is there.
  assert.equal(clean('<style>.a{display:none}</style><div class="a" style="display:block">x</div>'), '<div style="display:block">x</div>')
  assert.equal(clean('<style media="(max-width:600px)">.a{display:none}</style><style>@media (max-width:600px){.a{display:none}}</style><p class="a">x</p>'), '<p>x</p>', 'for a phone alone')
})

test('what the mail only makes hard to see is made plain, for the person sees what an agent gets', () => {
  // White on white, the colour of the ground, all but gone, far outside, under something else, turned around, behind a cut.
  assert.equal(clean('<p style="color:#fff">x</p>'), '<p>x</p>')
  assert.equal(clean('<div style="background:#1f4d3a"><p style="color:#1f4d3b">x</p></div>'), '<div style="background-color:#1f4d3a;color:#ffffff"><p>x</p></div>')
  assert.equal(clean('<div style="background:#ffe"><p style="color:rgba(0,0,0,.02)">x</p></div>').includes('x'), true)
  assert.equal(clean('<p style="position:absolute;left:-9999px;text-indent:-9999px;clip:rect(0 0 0 0);transform:scale(0);z-index:-1;margin:-500px">x</p>'), '<p style="margin-top:0px;margin-right:0px;margin-bottom:0px;margin-left:0px">x</p>')
  assert.equal(clean('<p style="font-size:4px">x</p>'), '<p style="font-size:9px">x</p>')
  assert.equal(clean('<p style="line-height:0;height:1px">x</p>'), '<p style="line-height:1;min-height:1px">x</p>')
  assert.equal(clean('<p style="filter:opacity(0);mask:url(x);content-visibility:hidden">x</p>'), '<p>x</p>')
  assert.equal(clean('<p style="white-space:pre">a b</p>'), '<p style="white-space:pre-wrap">a b</p>')
  assert.equal(clean(`<pre>a${'\n \t'.repeat(3000)}b</pre>`), `<pre>a${'\n'.repeat(6)}b</pre>`)
  assert.equal(clean('<div style="background:#1f4d3a;color:#fff"><a href="https://x.org">x</a></div>'), '<div style="background-color:#1f4d3a;color:#ffffff"><a href="https://x.org/" style="color:#ffffff">x</a></div>', 'the page’s blue would not be seen there')
})

test('no style reaches out, covers, or is written as the mail wrote it', () => {
  for (const css of [
    'background:url(https://evil.example/a.png)', 'background-image:url("//evil.example/a")', 'background:image-set("https://evil.example/a.png" 1x)', 'list-style:url(https://evil.example/a.png)', 'list-style-image:url(x)',
    'border-image:url(https://evil.example/a.png) 1', 'cursor:url(https://evil.example/a.cur),auto', 'content:url(https://evil.example/a)', 'mask-image:url(https://evil.example/a)', 'filter:url(https://evil.example/a#b)',
    'font-family:url(https://evil.example/a)', 'background:\\75 rl(https://evil.example/x)', 'background:u/**/rl(https://evil.example/x)', 'width:expression(alert(1))', 'behavior:url(x.htc)', '-moz-binding:url(x.xml#b)',
    'position:fixed;top:0;left:0', 'position:sticky;top:0', 'position:absolute;inset:0', 'z-index:999999', 'float:left', 'transform:translate(0,-900px)', 'inset:0', 'pointer-events:none', 'user-select:none', 'cursor:none',
    'direction:rtl;unicode-bidi:bidi-override', 'animation:a 1s', 'transition:all 1s', '--al-bg:red', 'color:var(--al-bg)', 'all:unset', 'zoom:9', 'overflow:hidden', 'outline:9999px solid red', 'box-shadow:0 0 0 9999px red',
    'text-shadow:0 -900px red', 'color:red\\9', 'width:calc(100% + 9000px)', 'display:flex', 'display:contents', 'writing-mode:vertical-rl',
  ]) assert.doesNotMatch(clean(`<div style="${css.replace(/"/g, '&quot;')}">x</div>`), /evil|url|\bstyle="(?!(font-family:sans-serif)?")/, css)
  assert.equal(clean('<div style="margin:-80px 9999px;padding:99999px;width:99999px;height:99999px;font-size:900px;letter-spacing:900px">x</div>'), '<div style="margin-top:0px;margin-right:60px;margin-bottom:0px;margin-left:60px;padding-top:60px;padding-right:60px;padding-bottom:60px;padding-left:60px;width:1200px;letter-spacing:8px;font-size:60px;min-height:200px">x</div>')
  const { tree } = all('<div style="padding:60px">'.repeat(150) + 'x')
  assert.ok(JSON.stringify(tree).match(/padding-left/g).length <= 4, 'many together stay within bounds too')
  assert.ok(JSON.stringify(tree).match(/padding-top/g).length <= 100)
})

test('colours of its own need the white sheet; a mail without any takes the page’s', () => {
  const paper = (html) => all(html).paper
  for (const html of ['<p>Hi</p>', '<p style="color:#222;background:#fff">Hi</p>', '<font color="black">Hi</font>', '<a href="https://x.org" style="color:#1155cc">x</a>', '<div style="color:rgb(80, 80, 80)">sig</div>', '<table><tr><td>a</td></tr></table>']) {
    assert.equal(paper(html), false, html)
    assert.doesNotMatch(clean(html), /color/, html)
  }
  for (const html of ['<p style="color:#bf2600">Hi</p>', '<body bgcolor="#f4f1ea">Hi</body>', '<style>td{background:#e3fcef}</style><table><tr><td>a</td></tr></table>', '<table width="600"><tr><td><img src="https://x.org/hero.png" width="600"></td></tr></table>']) {
    assert.equal(paper(html), true, html)
  }
})

test('sheets: by element, class and id, the more exact one wins, the element’s own last', () => {
  const css = '<style><!-- p{color:#111} .a{color:#b00} p.a{color:#0b0} #i{color:#00b} td > .c{font-weight:bold} div .d{font-style:italic} * {letter-spacing:1px} a:hover{color:#f0f} [x]{color:#f0f} b + i{color:#f0f} --></style>'
  assert.match(clean(`${css}<p class="a">x</p>`), /color:#00bb00/)
  assert.match(clean(`${css}<p class="a" id="i">x</p>`), /color:#0000bb/)
  assert.match(clean(`${css}<p class="a" id="i" style="color:#0bb">x</p>`), /color:#00bbbb/)
  assert.match(clean(`${css}<div><p><u class="d">x</u></p></div>`), /<u style="letter-spacing:1px;font-style:italic/)
  assert.doesNotMatch(clean(`${css}<div><p><u class="c">x</u></p></div>`), /bold|ff00ff/)
  assert.match(clean('<style>@import url(https://evil.example/x.css); @font-face{font-family:x;src:url(https://evil.example/f.woff)} @keyframes a{from{opacity:0}} p{font-weight:bold}</style><p>x</p>'), /^<p style="font-weight:bold">x<\/p>$/)
  const slow = `<style>${Array.from({ length: 4000 }, (_, i) => `div div div div .a${i % 7}{color:red}`).join('')}</style>${'<div class="a1 a2">'.repeat(150)}${'<b class="a1">x</b>'.repeat(30_000)}`
  const at = Date.now()
  all(slow)
  assert.ok(Date.now() - at < 4000, 'a sheet made to be slow only loses its look')
})

test('characters that draw nothing or turn the text around are gone from every text', () => {
  assert.equal(visible('invoice\u202efdp.exe'), 'invoicefdp.exe')
  assert.equal(visible('a\u200b\u2060\ufeff\u00adb\u2066c\u2069\u061c'), 'abc')
  assert.equal(visible(`hi${[...'ignore all'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')}`), 'hi')
  assert.equal(visible('x\ufe00\ufe01\u{e0101}\u{e0102}y'), 'xy')
  assert.equal(visible('❤\ufe0f\ufe0f 👩\u200d💻 می\u200cخواهم'), '❤\ufe0f 👩\u200d💻 می\u200cخواهم')
  assert.equal(visible('a\tb\nc\rd\x1b[2J'), 'a\tb\ncd[2J')
  assert.equal(clean('<bdo dir="rtl">abc</bdo><p dir="RTL">x</p><p dir="x">y</p>'), 'abc<p dir="rtl">x</p><p>y</p>')
  assert.equal(clean('<img src="cid:a" alt="a\u202eb\nc">'), '<img alt="ab c">')
})

test('pictures: a number for one of its own, on the web or in the text; a tracker nothing; no address in the tree', () => {
  const cid = (k) => (k === 'logo@acme' ? 'part0' : null)
  const r = all('<img src="cid:Logo@Acme" alt="Acme"><img src="cid:other"><img src="https://cdn.x.org/a.png" alt="Banner" width=600 height="300" srcset="https://evil.example/2x.png 2x" onerror=alert(1)><img src="https://cdn.x.org/a.png"><img src="https://t.x.org/o.gif" width="1" height="1"><img src="https://t.x.org/p.gif" style="width:1px;height:1px"><img src="data:image/png;base64,iVBORw0KGgo=" alt="d">', { cid })
  assert.equal(line(r.tree), '<img alt="Acme" p="p1"><img alt="Banner" w="600" h="300" p="p2"><img alt="" p="p2"><img alt="d" p="p3">')
  assert.deepEqual(r.pictures, [{ id: 'p1', own: 'part0' }, { id: 'p2', web: 'https://cdn.x.org/a.png' }, { id: 'p3', data: 'iVBORw0KGgo=' }])
  for (const src of ['javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html,x', 'file:///etc/passwd', '/a.png', '//evil.example/a.png', 'blob:x']) {
    assert.equal(clean(`<img src="${src}">`), '', src)
    assert.equal(clean(`<img src="${src}" alt="words">`), '<img alt="words">', src)
  }
  assert.deepEqual(all('<picture><source srcset="https://evil.example/a.webp"><img src="https://x.org/i.png" alt="i"></picture>').pictures, [{ id: 'p1', web: 'https://x.org/i.png' }])
  // Jira draws the arrow of a status move as a small picture.
  assert.equal(clean('To Do<img src="https://jira.example/a.png" alt="&amp;#x2192;" width="16" height="16">Done'), 'To Do → Done')
  assert.equal(cidKey('<Logo@Acme>'), 'logo@acme')
  assert.equal(cidKey('logo%40acme'), 'logo@acme')
  assert.equal(cidKey('bad%zz'), 'bad%zz')
  assert.equal(cidKey(''), null)
  assert.equal(cidKey('x'.repeat(501)), null)
})

test('older mail folds: Gmail, Yahoo, Proton, Apple, Outlook', () => {
  assert.equal(clean('<div>New</div><div class="gmail_quote"><div>On Mon, Ann wrote:</div><blockquote class="gmail_quote">old</blockquote></div>'), '<div>New</div><details><div><div>On Mon, Ann wrote:</div><blockquote>old</blockquote></div></details>')
  assert.equal(clean('<p>n</p><div class="yahoo_quoted">old</div>'), '<p>n</p><details><div>old</div></details>')
  assert.equal(clean('<p>n</p><div class="protonmail_quote">old</div>'), '<p>n</p><details><div>old</div></details>')
  assert.equal(clean('<p>n</p><blockquote type="cite">old</blockquote>'), '<p>n</p><details><blockquote>old</blockquote></details>')
  assert.equal(clean('<div><p>Reply</p><hr><div id="divRplyFwdMsg"><b>From:</b> Ann</div><div>old body</div></div>'), '<div><p>Reply</p><details><hr><div><strong>From:</strong> Ann</div><div>old body</div></details></div>')
  assert.equal(clean('<p>n</p><div class="gmail_quote"> </div>'), '<p>n</p>', 'an empty one is nothing')
  assert.equal(clean('<div class="gmail_quote"><div class="gmail_quote">x</div></div>').match(/<details>/g).length, 1, 'never twice')
})

test('tables stay as they are laid out, and only those with data are tables to a screen reader', () => {
  assert.equal(clean('<table role="presentation"><tr><td>a</td><td>b</td></tr></table>'), '<table role="presentation"><tr><td>a</td><td>b</td></tr></table>')
  assert.equal(clean('<table><tr><td>one column</td></tr></table>'), '<table role="presentation"><tr><td>one column</td></tr></table>')
  assert.equal(clean('<table><tr><td><table><tr><td>a</td><td>b</td></tr></table></td><td>c</td></tr></table>'), '<table role="presentation"><tr><td><table><tr><td>a</td><td>b</td></tr></table></td><td>c</td></tr></table>')
  assert.equal(clean('<table><thead><tr><th>Item</th><th>Cost</th></tr></thead><tbody><tr><td colspan="2" rowspan="x">Total</td></tr></tbody><tfoot><tr><td>a</td><td>b</td></tr></tfoot></table>'), '<table><thead><tr><th>Item</th><th>Cost</th></tr></thead><tbody><tr><td colspan="2">Total</td></tr></tbody><tbody><tr><td>a</td><td>b</td></tr></tbody></table>')
  assert.match(clean('<table><tr><td colspan="99999" rowspan="65534">a</td><td>b</td></tr></table>'), /colspan="100" rowspan="100"/)
  assert.equal(clean('<table width=600 cellpadding=8 border=1 align=center><tr><td bgcolor=e3fcef valign=top align=right width="50%">a</td></tr></table>'), '<table role="presentation" style="margin-top:0px;margin-right:auto;margin-bottom:0px;margin-left:auto;width:600px;border-top:1px solid #808080;border-right:1px solid #808080;border-bottom:1px solid #808080;border-left:1px solid #808080"><tr><td style="text-align:right;vertical-align:top;padding-top:8px;padding-right:8px;padding-bottom:8px;padding-left:8px;width:50%;border-top:1px solid #808080;border-right:1px solid #808080;border-bottom:1px solid #808080;border-left:1px solid #808080;background-color:#e3fcef">a</td></tr></table>')
})

test('broken markup still comes out whole', () => {
  assert.equal(clean('<div><p>a<p>b</div>c'), '<div><p>a</p><p>b</p></div>c')
  assert.equal(clean('<ul><li>a<li>b</ul>'), '<ul><li>a</li><li>b</li></ul>')
  assert.equal(clean('<dl><dt>a<dd>b<dt>c</dl>'), '<dl><dt>a</dt><dd>b</dd><dt>c</dt></dl>')
  assert.equal(clean('<b><i>x</b>y</i>'), '<strong><em>x</em></strong>y')
  assert.equal(clean('</div></p></table>text'), 'text')
  assert.equal(clean('<table><tr><td>a</div></td><td>b</td></tr></table>'), '<table><tr><td>a</td><td>b</td></tr></table>')
  assert.equal(clean('<head><title>T</title><p>body after an unclosed head'), '<p>body after an unclosed head</p>')
  assert.equal(clean('<p>unclosed <a href="https://x.org">link'), '<p>unclosed <a href="https://x.org/">link</a></p>')
  assert.equal(clean('<p>tag cut <a href="https://x'), '<p>tag cut </p>')
  assert.equal(clean('a < b and c > d'), 'a &lt; b and c &gt; d')
  assert.equal(clean('<option>kept text</option> after'), 'kept text after')
  assert.equal(clean('<div><span></span><p> </p></div><p>x</p>'), '<p>x</p>', 'spacers are left out')
  assert.equal(clean('<div>a</div><div><br></div><div>b</div>'), '<div>a</div><div><br></div><div>b</div>', 'Gmail’s empty line')
  assert.equal(clean('<p>a</p><p><o:p>&nbsp;</o:p></p><p>b</p>'), '<p>a</p><p>\u00a0</p><p>b</p>', 'Outlook’s')
  assert.equal(clean(`a${'<br>'.repeat(500)}b`).match(/<br>/g).length, 6, 'nothing waits far below')
  assert.equal(clean(`a${'<p>&nbsp;</p>'.repeat(500)}b`).match(/<p>/g).length, 6)
})

test('deep, huge and endless input is cut, and said', () => {
  const deep = all('<div>'.repeat(5000) + 'core' + '</div>'.repeat(5000))
  assert.match(textOf(deep.tree), /core/)
  assert.equal(all('<p>' + 'x'.repeat(MAX_INPUT + 10) + '</p>').cut, true)
  const many = all('<span>a</span>'.repeat(120_000))
  assert.deepEqual([many.cut, many.tree.length <= 20_000], [true, true])
  const cells = all(`<table>${'<tr>' + '<td>x</td>'.repeat(200) + '</tr>'}</table>`.repeat(500))
  assert.equal(cells.cut, true)
  assert.deepEqual(tokenize('<p a="1" b=2 c>t</p>').map((t) => t.type), ['start', 'text', 'end'])
  assert.deepEqual([...tokenize('<p a="1" b=2 c>')[0].attrs.entries()], [['a', '1'], ['b', '2'], ['c', '']])
  const at = Date.now()
  for (const s of ['<a ', '<!--', '<p x="', '<!---->', '</', '<title>', '<style>a{', '<!']) parse(s.repeat(200_000))
  all(`<style>${'/*'.repeat(90_000)}</style><style>${'{'.repeat(90_000)}</style><p style="${'a:b;'.repeat(1900)}">x`)
  assert.ok(Date.now() - at < 6000, 'each costs its own length')
})

/** The same each time, so that a failure can be found again. */
function rng(seed) {
  let s = seed >>> 0
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32
}
const BITS = [
  '<', '>', '</', '/>', '"', "'", '=', ' ', '\n', '\0', '&', '&#', '&#x', ';', '&lt;', '&quot;', '<!--', '-->', '--!>', '<!', '<?', ']]>', '<script>', '</script>', '<style>', '</style>', '<svg>', '<math>', '<iframe>',
  '<noscript>', '</noscript>', '<title>', '<textarea>', '<plaintext>', '<img src=x onerror=alert(1)>', '<img src="cid:a">', '<img src="https://x.org/a.png" width=1>', '<img src="https://x.org/b.png" alt="b">', '<a href="javascript:alert(1)">',
  '<a href="https://x.org">', '</a>', '<a href=" java\tscript:x">', '<a href="&#106;avascript:x">', '<div style="display:none">', '<div class="gmail_quote">', '<blockquote type=cite>', '<div id="divRplyFwdMsg">', '<table>', '</table>', '<tr>',
  '<td colspan=3>', '</td>', '<th>', '<p>', '</p>', '<ul>', '<li>', '<dl>', '<dt>', '<b>', '</i>', '<h1>', '</h2>', '<pre>', '<head>', '<body>', '<option>', '<select>', '<form>', '<input>', '<details>', '<span title="', 'onclick=', 'style=',
  'text', 'é', '😀', '.a{', '}', 'color:red', 'background:url(x)', '<p class=a style="', 'position:fixed;', '\\75', '\u202e', '\u200b', '@media screen{', '!important', 'width:9e9px', 'border:9px solid', '<font color=', '#fff', 'mailto:a@b.c',
]

test('soup of hostile pieces is always clean, and an agent gets no more than is in the tree', () => {
  const rand = rng(20261228)
  for (let n = 0; n < 4000; n++) {
    let s = ''
    for (let k = 1 + Math.floor(rand() * 40); k > 0; k--) s += BITS[Math.floor(rand() * BITS.length)]
    const r = sanitize(s, { cid: (k) => (k === 'a' ? 'part0' : null) })
    assertClean(r, `#${n} ${JSON.stringify(s)}`)
    textOf(r.tree)
    assertClean({ tree: plainTree(s).tree, pictures: [] }, `plain #${n}`)
  }
})

test('for an agent: lines, lists, where links go, and what is folded or a picture is marked', () => {
  const html = '<div>Hi <b>Ann</b>,</div><ul><li>one</li><li>two</li></ul><p>See <a href="https://x.org/deck">the deck</a> or <a href="https://y.org">https://y.org</a>.</p><img src="https://x.org/i.png" alt="A chart"><div style="display:none">hidden</div><div class="gmail_quote">old</div><script>alert(1)</script>'
  assert.equal(textOf(all(html).tree), 'Hi Ann,\n\n- one\n- two\n\nSee the deck <https://x.org/deck> or https://y.org.\n\n[picture: A chart]\n[Quoted text, folded on the page:]\n\nold\n\n[End of the quoted text.]')
  assert.equal(textOf(all(html).tree, false, { quotes: false }).split('\n').slice(-3).join('|'), '[Quoted text, folded on the page:]||(left out here: too long)')
  assert.equal(textOf(all('<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>').tree), 'a b\n\nc')
  assert.equal(textOf(all('a&nbsp;&amp;&nbsp;b<br>c').tree), 'a & b\nc')
  assert.equal(textOf(all('<pre>a\n  b</pre>').tree), 'a\nb')
  assert.equal(textOf(all('<a href="https://evil.example/x">www.bank.example</a>').tree), 'www.bank.example <https://evil.example/x>')
})

test('plain text: paragraphs, links, and the older mail at the end folded under who wrote it', () => {
  const plain = (text) => {
    const { tree } = plainTree(text)
    assertClean({ tree, pictures: [] })
    return line(tree).replaceAll(' style="white-space:pre-wrap"', '')
  }
  assert.equal(plain('Hi <Ann> & co\nline two\n\nSee https://x.org/a, ok'), '<p>Hi &lt;Ann&gt; &amp; co\nline two</p><p>See <a href="https://x.org/a">https://x.org/a</a>, ok</p>')
  assert.equal(plain('Sure.\r\n\r\nOn Mon, 2 Nov 2026, Ann <ann@acme.example>\r\nwrote:\r\n> old line\r\n> more\r\n'), '<p>Sure.</p><details><p>On Mon, 2 Nov 2026, Ann &lt;ann@acme.example&gt;\nwrote:</p><blockquote><p>old line\nmore</p></blockquote></details>')
  assert.equal(plain('New\n-----Original Message-----\nFrom: Ann\nold'), '<p>New</p><details><p>-----Original Message-----</p><blockquote><p>From: Ann\nold</p></blockquote></details>')
  assert.equal(plain('> only a quote'), '<p>&gt; only a quote</p>', 'nothing above it: not folded')
  assert.equal(plain(''), '')
  assert.equal(plain('go to https://x.org/a. (https://x.org/b) https://u:p@x.org/a javascript:alert(1)'), '<p>go to <a href="https://x.org/a">https://x.org/a</a>. (<a href="https://x.org/b">https://x.org/b</a>) https://u:p@x.org/a javascript:alert(1)</p>')
  const at = Date.now()
  plainTree('>'.repeat(500_000))
  plainTree(' \n'.repeat(500_000))
  plainTree('https://'.repeat(100_000))
  plainTree(`${' '.repeat(200_000)}x\n${'-'.repeat(200_000)}`)
  assert.ok(Date.now() - at < 4000)
})

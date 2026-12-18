// What may change in the plugin API within a major: additions only. Given the `api.json` of the newest release of a
// major and the current one, `breaks` lists every change that is not an addition. Additions: a new symbol, an
// optional member, an optional parameter at the end, a new member of a type the daemon hands to plugins, a new value of
// a union marked `@open`. Everything else breaks plugins already written: a removal or rename, optional to
// required, any changed type (a narrowed one included), a new required member of a type plugins build (`@input`, or
// a name ending in `Options`). There is no way around it but the next major.

export function breaks(base, next) {
  const out = []
  for (const mod of Object.keys(base)) {
    if (next[mod] === undefined) {
      out.push(`${mod}: the module is gone`)
      continue
    }
    for (const [name, b] of Object.entries(base[mod])) {
      const n = next[mod][name]
      if (n === undefined) out.push(`${mod}.${name}: removed`)
      else symbol(`${mod}.${name}`, b, n, out)
    }
  }
  return out
}

function symbol(at, b, n, out) {
  if (b.kind !== n.kind) return void out.push(`${at}: was a ${b.kind}, now a ${n.kind}`)
  if ((b.typeParams ?? '') !== (n.typeParams ?? '')) out.push(`${at}: type parameters ${b.typeParams} became ${n.typeParams}`)
  switch (b.kind) {
    case 'type':
      if (b.type === n.type) return
      if (b.open && n.open && b.union && n.union && b.union.every((m) => n.union.includes(m))) return
      return void out.push(`${at}: the type ${b.type} became ${n.type}`)
    case 'interface':
      for (const e of b.extends) if (!n.extends.includes(e)) out.push(`${at}: no longer extends ${e}`)
      if (b.input || n.input) for (const e of n.extends) if (!b.extends.includes(e)) out.push(`${at}: a type plugins build now extends ${e}`)
      return members(at, b.members, n.members, b.input || n.input, out)
    case 'class':
      if (b.extends !== n.extends) out.push(`${at}: extends ${b.extends}, now ${n.extends}`)
      signatures(`${at} constructor`, b.constructors, n.constructors, out)
      return members(at, b.members, n.members, false, out)
    case 'function':
      return signatures(at, b.signatures, n.signatures, out)
    default:
      if (JSON.stringify(b) !== JSON.stringify(n)) out.push(`${at}: changed`)
  }
}

function members(at, bm, nm, input, out) {
  for (const [k, b] of Object.entries(bm)) {
    const n = nm[k]
    const here = `${at}.${k}`
    if (n === undefined) {
      out.push(`${here}: removed`)
      continue
    }
    if (b.kind !== n.kind) {
      out.push(`${here}: was a ${b.kind}, now a ${n.kind}`)
      continue
    }
    if (b.optional && !n.optional) out.push(`${here}: optional became required`)
    if (!b.optional && n.optional && !input) out.push(`${here}: required became optional, so plugins reading it may get nothing`)
    if (b.kind === 'property' || b.kind === 'index') {
      if (b.type !== n.type) out.push(`${here}: the type ${b.type} became ${n.type}`)
      if (b.readonly !== n.readonly) out.push(`${here}: readonly changed`)
    } else signatures(here, b.signatures, n.signatures, out)
  }
  if (!input) return
  for (const [k, n] of Object.entries(nm)) {
    if (bm[k] === undefined && !n.optional) out.push(`${at}.${k}: a new required member of a type plugins build`)
  }
}

/** Every old signature must still be there, as it was or with optional parameters added at its end. */
function signatures(at, bs, ns, out) {
  for (const b of bs) if (!ns.some((n) => extendsSig(b, n))) out.push(`${at}: the signature ${show(b)} changed`)
}

const same = (p, q) => p.type === q.type && p.optional === q.optional && p.rest === q.rest

function extendsSig(b, n) {
  if (b.typeParams !== n.typeParams || b.returns !== n.returns || n.params.length < b.params.length) return false
  if (!b.params.every((p, i) => same(p, n.params[i]))) return false
  return n.params.slice(b.params.length).every((p) => p.optional)
}

const show = (s) => `${s.typeParams}(${s.params.map((p) => p.text).join(', ')}) => ${s.returns}`

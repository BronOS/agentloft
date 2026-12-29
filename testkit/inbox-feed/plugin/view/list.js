import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
await view.ready
let presses = 0
const press = async (message) => {
  const n = ++presses
  const r = await view.request(message).catch((e) => ({ error: { code: e?.code } }))
  $('said').textContent = `${n} ${r.error ? `refused ${r.error.code}` : `ok ${JSON.stringify(r.ok)}`}`
}
const button = (text, name, run) => {
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick: run })
  b.setAttribute('aria-label', name)
  return b
}
$('sign-in').onclick = () => press({ method: 'signIn', hand: true })
$('read').onclick = async () => {
  const { ok } = await view.request({ method: 'snapshot' })
  $('items').replaceChildren(
    ...(ok?.items ?? []).map(({ id, title, read }) => {
      const li = document.createElement('li')
      const open = (where) => () => press({ method: 'open', args: { id, where, agent: $('agent').value || null }, hand: true })
      li.append(`${title} ${read ? '(read)' : '(unread)'} `, button('Overlay', `Open ${title}`, open('overlay')), button('Tab', `Open ${title} in a tab`, open('tab')))
      return li
    }),
  )
}

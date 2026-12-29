import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { resetRouter } from '../../router.ts'
import { ICONS } from '../../ui/icons.ts'
import { Discover } from './Discover.tsx'
import { fakeApi, plugin } from './fixtures.ts'
import { Installed } from './Installed.tsx'
import { groundOf, PluginCard } from './Pictures.tsx'
import { PluginPage } from './PluginPage.tsx'
import type { PluginApi } from './shapes.ts'

afterEach(() => {
  cleanup()
  resetRouter()
})

const settle = () => act(async () => {})
const envOf = (api: PluginApi) => ({ api, project: { id: 'p1', name: 'harbor' }, projects: [{ id: 'p1' }] })
const card = { width: 1280, height: 800, revision: 'a' }
const screenshot = { width: 1600, height: 1000, revision: 'b' }
const place = () => document.querySelector<HTMLElement>('.card-pic')!
const img = () => place().querySelector('img')
/** What a card made here shows. */
const made = () => place().querySelector('path')?.getAttribute('d') ?? place().querySelector('b')?.textContent

describe('a plugin’s card', () => {
  it('is its picture, its place kept until the picture is there, and a decoration', async () => {
    const f = fakeApi()
    render(<Installed plugins={[plugin({ pictures: { card } })]} env={envOf(f.api)} trusted />)
    // Neither a picture nor one made here in its place: nothing changes twice.
    expect([img(), made()]).toEqual([null, undefined])
    await settle()
    expect(img()!.getAttribute('src')).toBe('/d/reviewer-card')
    expect(img()!.getAttribute('alt')).toBe('')
    expect(f.calls).toEqual([['picture', 'reviewer', 'card']])
  })

  it('without one is made from its icon, on the same ground every time', async () => {
    const f = fakeApi()
    const { container } = render(<Installed plugins={[plugin()]} env={envOf(f.api)} trusted />)
    await settle()
    expect(made()).toBe(ICONS.search)
    expect(place().getAttribute('aria-hidden')).toBe('true')
    expect(place().style.getPropertyValue('--light')).toBe(groundOf('reviewer')[0])
    expect(container.querySelector('.pl-row img')).toBeNull()
    expect(f.calls).toEqual([])
    expect(new Set(['a.b', 'dev.x.notes', 'bronos.gmail', 'bronos.team', 'reviewer', 'x.y.z'].map((id) => groundOf(id)[0])).size).toBeGreaterThan(2)
  })

  // An adapter's without an icon, its agent's letter: section.test.tsx.

  it('that cannot be had is made here as well: refused, or no picture after all', async () => {
    const no = fakeApi({ picture: async () => Promise.reject(new Error('gone')) })
    render(<PluginCard id="reviewer" icon="search" picture={card} api={no.api} />)
    await settle()
    expect(made()).toBe(ICONS.search)
    cleanup()
    render(<PluginCard id="reviewer" icon="search" picture={card} api={fakeApi().api} />)
    await settle()
    fireEvent.error(img()!)
    expect([img(), made()]).toEqual([null, ICONS.search])
  })

  it('is asked for anew when it changed, and not when only the window connected again', async () => {
    let n = 0
    const over = { picture: async () => `/d/${++n}` }
    const { rerender } = render(<PluginCard id="reviewer" picture={card} api={fakeApi(over).api} />)
    await settle()
    fireEvent.load(img()!)
    rerender(<PluginCard id="reviewer" picture={card} api={fakeApi(over).api} />)
    await settle()
    expect([img()!.getAttribute('src'), n]).toEqual(['/d/1', 1])
    rerender(<PluginCard id="reviewer" picture={{ ...card, revision: 'c' }} api={fakeApi(over).api} />)
    await settle()
    expect(img()!.getAttribute('src')).toBe('/d/2')
    // One whose answer the lost connection took is asked for on the next.
    cleanup()
    const lost = render(<PluginCard id="reviewer" picture={card} api={fakeApi({ picture: () => new Promise(() => {}) }).api} />)
    await settle()
    expect(img()).toBeNull()
    lost.rerender(<PluginCard id="reviewer" picture={card} api={fakeApi(over).api} />)
    await settle()
    expect(img()!.getAttribute('src')).toBe('/d/3')
  })

  it('stands for a bundled plugin that waits, and for one of the index', async () => {
    const f = fakeApi({ bundled: async () => [{ id: 'agentloft.reply', name: 'Latest reply', version: '1.0.0', icon: 'info', pictures: { card } }] })
    render(<Installed plugins={[]} env={envOf(f.api)} trusted />)
    await settle()
    await settle()
    expect(img()!.getAttribute('src')).toBe('/d/agentloft.reply-card')
    cleanup()
    render(<Discover plugins={[]} env={envOf(f.api)} />)
    await settle()
    expect(screen.getByRole('button', { name: /Field notes/ }).querySelector('.card-pic path')!.getAttribute('d')).toBe(ICONS.pen)
  })
})

describe('a plugin’s page', () => {
  it('has the card at its head and the screenshot, with room for it from the start', async () => {
    render(<PluginPage p={plugin({ pictures: { card, screenshot } })} env={envOf(fakeApi().api)} />)
    const shot = document.querySelector<HTMLElement>('.shot')!
    expect(shot.style.aspectRatio).toBe('1600 / 1000')
    await settle()
    expect(document.querySelector('.phead .card-pic img')!.getAttribute('src')).toBe('/d/reviewer-card')
    expect(screen.getByRole('img', { name: 'Reviewer’s screenshot' }).getAttribute('src')).toBe('/d/reviewer-screenshot')
    expect(document.querySelector('.phead')!.textContent).toContain('Reviews the branch’s diff in a tab.')
  })

  it('of a plugin without a screenshot shows just the card', async () => {
    render(<PluginPage p={plugin({ pictures: { card } })} env={envOf(fakeApi().api)} />)
    await settle()
    expect(document.querySelector('.shot')).toBeNull()
    expect(img()).toBeTruthy()
  })
})

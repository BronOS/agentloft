// A plugin's two pictures (ADR 0074): the card beside its name, and the screenshot on its page. The daemon says which
// there are and how large, so their places are there before they are; the bytes come by a token good for one request,
// which an <img> makes. A plugin without a card gets one made here, from its icon.

import type { Picture, PictureKind } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useAgents } from '../../main/agents.ts'
import { ICONS, type IconName } from '../../ui/icons.ts'
import { Icon } from '../../ui/kit.tsx'
import type { PluginApi } from './shapes.ts'
import './plugins.css'

/** What stands for a plugin: the icon it declares; without one, an adapter's (a plugin whose agent the daemon lists) is
 * its agent's letter, and any other's the plugin icon. */
export function useSign(icon: string | undefined, plugin: string | undefined): { icon: IconName } | { letter: string } {
  const agents = useAgents()
  if (icon && icon in ICONS) return { icon: icon as IconName }
  const agent = plugin ? agents?.find((a) => a.plugin === plugin) : undefined
  return agent ? { letter: agent.mark } : { icon: 'puzzle' }
}

/** The grounds of the cards made here, from the light corner to the dark one. White on each is at least 4:1. */
const GROUNDS = [
  ['#5b6f9a', '#3d4e75'],
  ['#3b8286', '#265a5e'],
  ['#67803f', '#48602b'],
  ['#8a5f93', '#63406b'],
  ['#a8684f', '#7c4836'],
  ['#62717d', '#434f59'],
  ['#a85b74', '#7a3d53'],
  ['#8c7038', '#665024'],
] as const

/** The ground of a plugin's card: always the same one for its id (FNV-1a). */
export function groundOf(id: string): (typeof GROUNDS)[number] {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0
  return GROUNDS[hash % GROUNDS.length]!
}

/** Where an <img> gets the picture; `null` until that is known, `'none'` when it cannot be had. */
function usePicture(api: PluginApi, plugin: string, kind: PictureKind, picture: Picture | undefined) {
  const [got, setGot] = useState<{ revision: string; src: string } | null>(null)
  // A picture that is there is not asked for again when the window connects anew: its token was good for once.
  const loaded = useRef<string | null>(null)
  const revision = picture?.revision
  useEffect(() => {
    if (revision === undefined || loaded.current === revision) return
    let live = true
    api.picture(plugin, kind).then(
      (src) => live && setGot({ revision, src }),
      () => live && setGot({ revision, src: 'none' }),
    )
    return () => {
      live = false
    }
  }, [api, plugin, kind, revision])
  const src = got && got.revision === revision ? got.src : null
  return {
    src,
    onLoad: () => {
      loaded.current = revision ?? null
    },
    onError: () => revision !== undefined && setGot({ revision, src: 'none' }),
  }
}

/** The card of a plugin, a decoration beside its name. `api` is needed only for a `picture`. */
export function PluginCard({ id, icon, picture, api }: { id: string; icon?: string | undefined; picture?: Picture | undefined; api: PluginApi }): ReactNode {
  const { src, ...events } = usePicture(api, id, 'card', picture)
  if (picture && src !== 'none') return <span className="card-pic">{src ? <img src={src} alt="" {...events} /> : null}</span>
  return <MadeCard id={id} icon={icon} />
}

function MadeCard({ id, icon }: { id: string; icon: string | undefined }): ReactNode {
  const sign = useSign(icon, id)
  const [light, dark] = groundOf(id)
  return (
    <span className="card-pic made" style={{ '--light': light, '--dark': dark } as CSSProperties} aria-hidden="true">
      {'letter' in sign ? <b>{sign.letter}</b> : <Icon name={sign.icon} />}
    </span>
  )
}

/** The screenshot on a plugin's page, as wide as the page, and an upright one no higher than fits a window. */
export function Screenshot({ id, name, picture, api }: { id: string; name: string; picture: Picture; api: PluginApi }): ReactNode {
  const { src, ...events } = usePicture(api, id, 'screenshot', picture)
  if (src === 'none') return null
  const { width, height } = picture
  return (
    <div className="shot" style={{ aspectRatio: `${width} / ${height}`, maxWidth: `${Math.round((640 * width) / height)}px` }}>
      {src ? <img src={src} alt={`${name}’s screenshot`} width={width} height={height} {...events} /> : null}
    </div>
  )
}

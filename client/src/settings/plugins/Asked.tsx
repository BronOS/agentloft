// What a plugin asks of the window while Settings is in the main window's place: a link or a copy after a press on its
// settings page (a sign-in opens the provider's page so), and its notices. A view to bring to the front has no place here, but
// uses up the click that was handed on for it. The rest needs a project's window, and does nothing here.

import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useApp } from '../../context.ts'
import { noticeHere, PluginNoticeList, PluginNotices, runEffect, type Reveal } from '../../plugins/notices.tsx'
import '../../plugins/plugins.css'

const NOTHING_TO_SHOW: Reveal = { name: () => null, show: () => {} }
const HERE: ReadonlySet<string> = new Set(['open', 'copy', 'nothing', 'reveal', 'focus'])

export function PluginsAsk(): ReactNode {
  const { session, model } = useApp()
  const notices = useMemo(() => new PluginNotices(), [])
  const plugins = useRef(model.plugins)
  useEffect(() => {
    plugins.current = model.plugins
  })
  useEffect(() => {
    const names = () => new Map((plugins.current ?? []).map((p) => [p.id, p.name]))
    let off = () => {}
    const watch = (c: typeof session.client) => {
      off()
      off = () => {}
      if (!c) return
      const a = c.on('notice.show', (d) => {
        if (noticeHere(d, null)) notices.show(names().get(d.plugin) ?? d.plugin, d.text, d.level)
      })
      const b = c.on('client.effect', (d) => {
        if (HERE.has(d.effect.kind)) void runEffect(d, names(), notices, NOTHING_TO_SHOW, async () => {})
      })
      off = () => {
        a()
        b()
      }
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      off()
      stop()
    }
  }, [session, notices])
  return <PluginNoticeList notices={notices} />
}

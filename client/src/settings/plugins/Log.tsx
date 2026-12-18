// A plugin's log: what it wrote, and when agentloft started and stopped it; Restart.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { Icon } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import type { PluginApi } from './shapes.ts'

export function Log({ plugin, pluginName, linked, api }: { plugin: string; pluginName: string; linked: boolean; api: PluginApi }): ReactNode {
  const [lines, setLines] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(
    () =>
      api.log(plugin, 200).then(
        (l) => {
          setLines(l)
          setError(null)
        },
        (e: unknown) => setError(why(e)),
      ),
    [api, plugin],
  )
  useEffect(() => {
    void load()
  }, [load])
  const restart = () =>
    api.restart(plugin).then(
      () => {
        toast(`${pluginName} restarted`)
        void load()
      },
      (e: unknown) => toast(`Not restarted: ${why(e)}`, { error: true }),
    )
  return (
    <section className="al-set-group" id="log" aria-label="Log">
      <div className="al-set-head">
        <div>
          <h2>Log</h2>
          <p>What it wrote, and when agentloft started and stopped it.</p>
        </div>
      </div>
      <div className="al-set-card log-card">
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long log scrolls by keyboard too */}
        <pre className="logbox" tabIndex={0} aria-label={`${pluginName} log`}>
          {error ?? (lines === null ? '' : lines.length ? lines.join('\n') : 'Nothing yet.')}
        </pre>
        <div className="card-foot">
          <span className="grow">{linked ? 'Linked: Restart reads the folder again.' : 'The last 1 MB is kept.'}</span>
          <button type="button" className="al-small" onClick={() => void load()}>
            Refresh
          </button>
          <button type="button" className="al-small" onClick={() => void restart()}>
            <Icon name="refresh" />
            Restart
          </button>
        </div>
      </div>
    </section>
  )
}

// A locked store of the plugins' secrets, said on the Plugins page: why, and what the person can do about it (ADR 0076).

import type { SecretsInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { useApp, why as reason } from '../../context.ts'
import { Notice } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'

/** The store as the daemon last said it; null until then. */
function useSecrets(): SecretsInfo | null {
  const { session } = useApp()
  const [info, setInfo] = useState<SecretsInfo | null>(null)
  useEffect(() => {
    let live = true
    let off = () => {}
    const watch = (c: typeof session.client) => {
      off()
      off = () => {}
      if (!c) return
      // What an event said since is newer than the answer to the question.
      let heard = false
      off = c.on('secrets.changed', (d) => {
        heard = true
        setInfo(d)
      })
      session.call('plugin.list', {}).then(
        (r) => live && !heard && setInfo(r.secrets ?? null),
        () => {},
      )
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      live = false
      off()
      stop()
    }
  }, [session])
  return info
}

const WORDS = {
  asking: 'macOS is asking for your permission, on the screen of the computer agentloft runs on. Plugins get their passwords and sign-ins once you allow it there.',
  refused: 'The keychain did not give agentloft the key, so plugins cannot use their passwords and sign-ins. Nothing is lost.',
  missing: 'The key to your plugins’ passwords and sign-ins is gone, and nothing else opens them. If you have a backup of the key, put it back and try again.',
  damaged: 'The key does not open your plugins’ passwords and sign-ins, or their file is damaged. If you have a backup of agentloft’s data folder, put it back and try again.',
}

export function LockedSecrets(): ReactNode {
  const { session } = useApp()
  const info = useSecrets()
  if (info?.state !== 'locked') return null
  const why = info.why ?? 'damaged'
  const again = () => void session.call('secrets.unlock', {}).catch((e: unknown) => toast(`Not tried: ${reason(e)}`, { error: true }))
  return (
    <div className="pl-update">
      <Notice
        tone={why === 'asking' ? 'info' : 'warn'}
        icon="lock"
        title={why === 'asking' ? 'Secrets wait for you' : 'Secrets are locked'}
        actions={why === 'asking' ? [] : [{ label: 'Try again', primary: true, onClick: again }]}
      >
        {WORDS[why]}
      </Notice>
    </div>
  )
}

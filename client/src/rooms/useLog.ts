// A room's messages in this window: the latest ones when it opens, those after them as they come, and older ones when
// the person asks. The model holds no text, only the number of the latest message.

import type { RoomMessage } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useApp, why } from '../context.ts'

export interface Log {
  /** Null until the first answer. */
  messages: readonly RoomMessage[] | null
  /** There are older ones. */
  older: boolean
  error: string | null
  loadOlder(): void
}

/** Both lists by number, each message once. */
export function merge(a: readonly RoomMessage[], b: readonly RoomMessage[]): RoomMessage[] {
  const bySeq = new Map([...a, ...b].map((m) => [m.seq, m]))
  return [...bySeq.values()].toSorted((x, y) => x.seq - y.seq)
}

export function useLog(room: number, last: number): Log {
  const { session } = useApp()
  const [messages, setMessages] = useState<readonly RoomMessage[] | null>(null)
  const [older, setOlder] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const have = useRef<readonly RoomMessage[] | null>(null)
  const add = useCallback((more: readonly RoomMessage[]) => {
    have.current = merge(have.current ?? [], more)
    setMessages(have.current)
    setError(null)
  }, [])
  useEffect(() => {
    let live = true
    const fetch = async () => {
      try {
        if (have.current === null) {
          const r = await session.call('room.messages', { room })
          if (!live) return
          setOlder(r.more)
          add(r.messages)
        }
        for (;;) {
          const after = have.current?.at(-1)?.seq ?? 0
          if (after >= last) return
          const r = await session.call('room.messages', { room, after })
          if (!live) return
          add(r.messages)
          if (r.messages.length === 0) return
        }
      } catch (e) {
        if (live) setError(why(e))
      }
    }
    // Asked again on each new connection: a window draws its model before its connection takes calls.
    const off = session.onClient((c) => void (c && fetch()))
    if (session.client) void fetch()
    return () => {
      live = false
      off()
    }
  }, [session, room, last, add])
  return {
    messages,
    older,
    error,
    loadOlder: () => {
      const before = have.current?.[0]?.seq
      if (before === undefined) return
      session.call('room.messages', { room, before }).then(
        (r) => {
          setOlder(r.more)
          add(r.messages)
        },
        (e: unknown) => setError(why(e)),
      )
    },
  }
}

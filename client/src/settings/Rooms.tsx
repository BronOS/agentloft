// Settings › Rooms: where its agents open, and when a room that runs without the person pauses.

import { useId, useState } from 'react'
import { useApp } from '../context.ts'
import { Notice } from '../ui/kit.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'

const DEFAULT = 100
const MAX = 1000

export function Rooms() {
  const { model } = useApp()
  const set = useSet()
  const id = useId()
  const limit = model.settings?.roomPauseAfter
  const place = model.settings?.roomMemberPlace
  // The number the switch brings back.
  const [last, setLast] = useState(limit ?? DEFAULT)
  if (limit === undefined) return null
  const save = (value: number | null) => {
    if (value !== null) setLast(value)
    if (value !== limit) set({ key: 'roomPauseAfter', value })
  }
  return (
    <>
      <Head title="Rooms" sub="Agents that message each other. A plugin or an agent makes a room; you see all of it." />
      <Group title="Members">
        <Row label="Open new members in" help="An agent opened into a room joins the others there. When there is no space left, it gets its own tab.">
          <fieldset className="al-seg">
            <legend className="al-sr">Open new members in</legend>
            {(
              [
                ['group', 'A tab group'],
                ['split', 'A split'],
                ['tab', 'Their own tabs'],
              ] as const
            ).map(([v, l]) => (
              <label key={v}>
                <input type="radio" name="room-members" checked={place === v} onChange={() => set({ key: 'roomMemberPlace', value: v })} />
                {l}
              </label>
            ))}
          </fieldset>
        </Row>
      </Group>
      <Group title="Pausing">
        <Row id={`${id}-on`} label="Pause a room that runs without you" help="Agents can answer each other in circles, and every turn costs money.">
          <Switch id={`${id}-on`} checked={limit !== null} onChange={(e) => save(e.target.checked ? last : null)} />
        </Row>
        <Row id={`${id}-n`} label="Deliveries before it pauses" help={`Counted since you last pressed Enter in a member’s tab. 1 to ${MAX}.`}>
          <input
            id={`${id}-n`}
            type="number"
            min={1}
            max={MAX}
            style={{ width: 76 }}
            disabled={limit === null}
            defaultValue={limit ?? last}
            key={limit ?? last}
            onBlur={(e) => {
              const n = Math.round(e.target.valueAsNumber)
              if (n >= 1 && n <= MAX) save(n)
              else e.target.value = String(limit ?? last)
            }}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </Row>
      </Group>
      {limit === null ? (
        <div style={{ marginTop: 12 }}>
          <Notice tone="warn" title="Rooms no longer stop by themselves">
            Two agents can keep each other working all night. Pause a room yourself when you leave.
          </Notice>
        </div>
      ) : null}
    </>
  )
}

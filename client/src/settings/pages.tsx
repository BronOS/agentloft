// Appearance, Keyboard and Projects.

import type { ProjectColor, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type CSSProperties } from 'react'
import data from '../../theme/themes.json'
import type { Themes } from '../../theme/theme-css.ts'
import { useApp, why } from '../context.ts'
import { shortPath } from '../main/tabs.ts'
import { FONT_SUGGESTIONS, fontInstalled } from '../terminal/fonts.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'

const THEMES = (data as { themes: Themes }).themes
const COLOURS: ProjectColor[] = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'grey']

function Preview({ v }: { v: Record<string, string> }) {
  return (
    <div style={{ background: v.bg }}>
      <i style={{ background: v['bg-bar'] }} />
      <div className="lines">
        <i style={{ width: '70%', background: v.fg }} />
        <i style={{ width: '45%', background: v.accent }} />
        <i style={{ width: '55%', background: v['fg-subtle'] }} />
      </div>
    </div>
  )
}

/** The terminal font: any font this computer has, typed or picked from the suggestions. Saved on Enter or on
 * leaving the field; a name this browser cannot find says so, since the fallback would draw instead. */
export function FontRow({ id, saved, save }: { id: string; saved: string; save: (font: string) => void }) {
  const [draft, setDraft] = useState(saved)
  const [seen, setSeen] = useState(saved)
  // What was last sent: Enter then leaving the field sends it once, before the saved value comes back.
  const [sent, setSent] = useState(saved)
  if (saved !== seen) {
    // Saved, here or in another window: show the saved font.
    setSeen(saved)
    setDraft(saved)
    setSent(saved)
  }
  const name = draft.trim()
  const commit = () => {
    if (!name) setDraft(saved)
    else if (name !== saved && name !== sent) {
      setSent(name)
      save(name)
    }
  }
  const missing = name !== '' && fontInstalled(name) === false
  return (
    <Row
      id={id}
      label="Font"
      help={
        missing ? (
          <output>
            <b>Not installed on this computer.</b> The terminal draws in Menlo or the system's monospace font instead.
          </output>
        ) : (
          'Any font this computer has. Type its name, or pick one.'
        )
      }
    >
      <input
        id={id}
        list={`${id}-list`}
        value={draft}
        maxLength={100}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={missing || undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          else if (e.key === 'Escape' && draft !== saved) {
            e.stopPropagation() // Esc here undoes the typing; it does not leave Settings
            setDraft(saved)
          }
        }}
      />
      <datalist id={`${id}-list`}>
        {FONT_SUGGESTIONS.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </datalist>
    </Row>
  )
}

export function Appearance() {
  const { model } = useApp()
  const set = useSet()
  const s = model.settings
  const id = useId()
  if (!s) return null
  return (
    <>
      <Head title="Appearance" />
      <Group title="Theme" desc="Each theme has a light and a dark side.">
        <div style={{ padding: 14 }}>
          <div className="theme-cards">
            {Object.entries(THEMES).map(([tid, t]) => (
              <button
                key={tid}
                type="button"
                className="tcard"
                aria-pressed={s.theme === tid}
                onClick={() => set({ key: 'theme', value: tid as typeof s.theme })}
              >
                <div className="tprev" aria-hidden="true">
                  <Preview v={t.light} />
                  <Preview v={t.dark} />
                </div>
                <span>{t.name}</span>
              </button>
            ))}
          </div>
        </div>
        <Row label="Light or dark" help="System follows macOS, including its schedule.">
          <fieldset className="al-seg">
            <legend className="al-sr">Light or dark</legend>
            {(
              [
                ['system', 'System'],
                ['light', 'Light'],
                ['dark', 'Dark'],
              ] as const
            ).map(([v, l]) => (
              <label key={v}>
                <input type="radio" name={`${id}-sch`} checked={s.scheme === v} onChange={() => set({ key: 'scheme', value: v })} />
                {l}
              </label>
            ))}
          </fieldset>
        </Row>
      </Group>
      <Group title="Terminal">
        <FontRow id={`${id}-tf`} saved={s.termFont} save={(value) => set({ key: 'termFont', value })} />
        <Row id={`${id}-ts`} label="Size">
          <input
            id={`${id}-ts`}
            type="number"
            min={8}
            max={32}
            style={{ width: 80 }}
            defaultValue={s.termSize}
            key={s.termSize}
            onBlur={(e) => {
              const n = Math.round(Number(e.target.value))
              if (n >= 8 && n <= 32 && n !== s.termSize) set({ key: 'termSize', value: n })
            }}
          />
        </Row>
        <Row id={`${id}-tc`} label="Cursor blinks">
          <Switch id={`${id}-tc`} checked={s.cursorBlink} onChange={(e) => set({ key: 'cursorBlink', value: e.target.checked })} />
        </Row>
      </Group>
    </>
  )
}

const KEYS: [string, string[]][] = [
  ['Search all tabs', ['⇧', '⌘', 'A']],
  ['Show or hide the tab list', ['⌘', 'B']],
  ['Next tab (previous with ⇧)', ['⌃', 'Tab']],
  ['Settings', ['⌘', ',']],
  ['Search settings', ['⌘', 'F']],
  ['Back from settings', ['Esc']],
  ['Copy the terminal’s selection', ['⌘', 'C']],
  ['Clear the terminal (this window only)', ['⌘', 'K']],
]

export function Keyboard() {
  return (
    <>
      <Head title="Keyboard" sub="Everything here also works with the mouse; no chord is required to reach anything." />
      <div style={{ margin: '-8px 0 18px' }}>
        <Notice tone="info" title="Some keys belong to the browser">
          In a browser tab, keys like ⌘T, ⌘W and ⌃Tab may open, close or switch browser tabs instead. Each has a button
          here. Holding Space is never bound: it is how you dictate.
        </Notice>
      </div>
      <div className="al-set-card">
        {KEYS.map(([what, keys]) => (
          <div key={what} className="kb-row">
            <span>{what}</span>
            <span className="keys">
              {keys.map((k) => (
                <kbd key={k}>{k}</kbd>
              ))}
            </span>
          </div>
        ))}
      </div>
    </>
  )
}

function ProjectRow({ p, onRemove }: { p: ProjectInfo; onRemove: () => void }) {
  const { session } = useApp()
  const id = useId()
  const update = (change: { name?: string; color?: ProjectColor; open?: boolean }) =>
    void session.call('project.update', { project: p.id, ...change }).catch((e: unknown) => toast(why(e), { error: true }))
  return (
    <div className="proj-row">
      <div className="t">
        <input
          id={`${id}-n`}
          aria-label="Name"
          defaultValue={p.name}
          key={p.name}
          maxLength={80}
          onBlur={(e) => {
            const name = e.target.value.trim()
            if (name && name !== p.name) update({ name })
            else e.target.value = p.name
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
        <small>
          {shortPath(p.folder)}
          {p.open ? '' : ' · closed'}
        </small>
      </div>
      <fieldset className="swatches">
        <legend className="al-sr">Colour of {p.name}</legend>
        {COLOURS.map((c) => (
          <label key={c} title={c} style={{ '--c': `var(--al-project-${c})` } as CSSProperties}>
            <input type="radio" name={`${id}-c`} checked={p.color === c} onChange={() => update({ color: c })} aria-label={c} />
          </label>
        ))}
      </fieldset>
      {p.open ? null : (
        <button type="button" className="al-small" onClick={() => update({ open: true })}>
          Open
        </button>
      )}
      <button type="button" className="al-small al-danger" onClick={onRemove}>
        Remove
      </button>
    </div>
  )
}

export function Projects() {
  const { model, session } = useApp()
  const [removing, setRemoving] = useState<ProjectInfo | null>(null)
  const tabs = removing ? (model.tabs[removing.id] ?? []).length : 0
  return (
    <>
      <Head title="Projects" sub="Each project’s colour shows on its avatar and its tabs." />
      <div className="al-set-card">
        {model.projects.length === 0 ? <p className="al-subtle" style={{ padding: 14, margin: 0 }}>No projects yet.</p> : null}
        {model.projects.map((p) => (
          <ProjectRow key={p.id} p={p} onRemove={() => setRemoving(p)} />
        ))}
      </div>
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name ?? ''}?`}
        width={440}
        foot={
          <>
            <button
              type="button"
              className="al-danger"
              onClick={() => {
                if (!removing) return
                const p = removing
                setRemoving(null)
                session
                  .call('project.remove', { project: p.id })
                  .then(() => toast(`${p.name} removed`))
                  .catch((e: unknown) => toast(why(e), { error: true }))
              }}
            >
              Remove
            </button>
            <button type="button" onClick={() => setRemoving(null)}>
              Keep it
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          agentloft forgets this project{tabs ? ` and closes its ${tabs} tab${tabs === 1 ? '' : 's'}` : ''}. The folder and
          its files stay where they are; open it again any time.
        </p>
      </Dialog>
    </>
  )
}

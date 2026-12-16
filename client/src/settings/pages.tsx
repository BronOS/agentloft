// Appearance, Keyboard and Projects.

import type { ProjectColor, ProjectInfo, SettingChange } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type CSSProperties } from 'react'
import data from '../../theme/themes.json'
import type { Themes } from '../../theme/theme-css.ts'
import { useApp, why } from '../context.ts'
import { shortPath } from '../main/tabs.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'
import { useSystemFonts, type Fonts } from './system-fonts.ts'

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

/** The terminal font: a menu of the monospace fonts this computer has. A saved font it no longer has stays first in
 * the menu, marked, so the menu never shows a font that is not the one in use. */
export function FontRow({ id, saved, fonts, save }: { id: string; saved: string; fonts: Fonts; save: (font: string) => void }) {
  const families = fonts.state === 'ready' ? fonts.families : []
  const missing = fonts.state === 'ready' && !families.includes(saved)
  const help =
    fonts.state === 'failed' ? (
      'The fonts on this computer could not be listed.'
    ) : missing ? (
      <output>
        <b>Not installed on this computer.</b> The terminal draws in Menlo or the system's monospace font instead.
      </output>
    ) : (
      'The monospace fonts on this computer.'
    )
  return (
    <Row id={id} label="Font" help={help}>
      <select
        id={id}
        value={saved}
        disabled={fonts.state !== 'ready'}
        aria-invalid={missing || undefined}
        onChange={(e) => {
          if (e.target.value !== saved) save(e.target.value)
        }}
      >
        {families.includes(saved) ? null : <option value={saved}>{missing ? `${saved} (not installed)` : saved}</option>}
        {families.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </select>
    </Row>
  )
}

type OnExit = 'always' | 'success' | 'never'

const ON_EXIT_HELP: Record<OnExit, string> = {
  always: 'A tab closes when its program ends, however it ended.',
  success: 'A shell closes on Ctrl+D or exit; a command that failed stays to show its error.',
  never: "The tab stays, with the program's last output and Run again.",
}

// TODO(closeOnExit): read and set it typed once the protocol has the setting; until then it is read loosely, and
// anything else counts as the default.
function closeOnExit(s: object): OnExit {
  const v = (s as { closeOnExit?: unknown }).closeOnExit
  return v === 'always' || v === 'never' ? v : 'success'
}

export function Appearance() {
  const { model, session } = useApp()
  const set = useSet()
  const s = model.settings
  const id = useId()
  const fonts = useSystemFonts(session)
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
        <FontRow id={`${id}-tf`} saved={s.termFont} fonts={fonts} save={(value) => set({ key: 'termFont', value })} />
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
        <Row id={`${id}-ce`} label="When a program exits" help={ON_EXIT_HELP[closeOnExit(s)]}>
          <select
            id={`${id}-ce`}
            value={closeOnExit(s)}
            onChange={(e) => set({ key: 'closeOnExit', value: e.target.value } as unknown as SettingChange)}
          >
            <option value="always">Close the tab</option>
            <option value="success">Close it if it succeeded</option>
            <option value="never">Keep the tab</option>
          </select>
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

// Appearance and Projects.

import { CENTRE_HEIGHT, CENTRE_WIDTH, OVERLAY_SIZES } from '@agentloft/sdk/client-settings.ts'
import type { AskBeforeClose, CloseButton, CloseOnExit, ProjectAskBeforeClose, ProjectColor, ProjectInfo, Settings } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type CSSProperties } from 'react'
import data from '../../theme/themes.json'
import type { Themes } from '../../theme/theme-css.ts'
import './keyboard.css'
import { Folders } from '../browser/Folders.tsx'
import { useApp, why } from '../context.ts'
import { systemLook } from '../keys.ts'
import { setOwn, useOwn } from '../own.ts'
import { shortPath } from '../main/tabs.ts'
import { BUILT_IN } from '../terminal/fonts.ts'
import { Dialog } from '../ui/dialog.tsx'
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

/** The terminal font: the one the app ships first, then the monospace fonts this computer has. A saved font it no
 * longer has stays first in the menu, marked, so the menu never shows a font that is not the one in use. */
export function FontRow({ id, saved, fonts, save }: { id: string; saved: string; fonts: Fonts; save: (font: string) => void }) {
  // The system's own copy of the built-in font is the same font: listed once, as the built-in one.
  const families = fonts.state === 'ready' ? fonts.families.filter((f) => f !== BUILT_IN) : []
  const missing = fonts.state === 'ready' && saved !== BUILT_IN && !families.includes(saved)
  const help =
    fonts.state === 'failed' ? (
      'The fonts on this computer could not be listed.'
    ) : missing ? (
      <output>
        <b>Not installed on this computer.</b> The terminal draws in {BUILT_IN} instead.
      </output>
    ) : (
      `${BUILT_IN} comes with agentloft; the others are this computer's monospace fonts.`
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
        {saved === BUILT_IN || families.includes(saved) ? null : <option value={saved}>{missing ? `${saved} (not installed)` : saved}</option>}
        <option value={BUILT_IN}>{BUILT_IN} (built in)</option>
        {families.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </select>
    </Row>
  )
}

const ASK_WORDS: Record<AskBeforeClose, string> = {
  never: 'Never',
  whenRunning: 'When it’s running something',
  always: 'Always',
}
const ASK_HELP: Record<AskBeforeClose, string> = {
  never: 'A tab closes at once, whatever runs in it.',
  whenRunning: 'An agent at work or asking you something, a command still running, or a shell with something running in it, asks first; an idle shell or an agent idle at its prompt closes at once.',
  always: 'Every tab asks before it closes.',
}
const ASKS: AskBeforeClose[] = ['never', 'whenRunning', 'always']

const ON_EXIT_HELP: Record<CloseOnExit, string> = {
  always: 'A tab closes when its program ends, however it ended.',
  success: 'A shell closes on Ctrl+D or exit; a command that failed stays to show its error.',
  never: "The tab stays, with the program's last output and Run again.",
}


/** A size in pixels, within its range: one outside it is brought to its nearest end, what is no number changes nothing. */
function PixelRow({ label, range, step, value, off, set }: { label: string; range: { min: number; max: number }; step: number; value: number; off: boolean; set(v: number): void }) {
  const id = useId()
  return (
    <Row id={id} label={label} help={`In pixels, ${range.min} to ${range.max}.`}>
      <input
        id={id}
        type="number"
        {...range}
        step={step}
        disabled={off}
        style={{ width: 90 }}
        defaultValue={value}
        key={value}
        onBlur={(e) => {
          const typed = e.target.value.trim() === '' ? Number.NaN : Number(e.target.value)
          const n = Number.isFinite(typed) ? Math.min(range.max, Math.max(range.min, Math.round(typed))) : value
          e.target.value = String(n)
          if (n !== value) set(n)
        }}
      />
    </Row>
  )
}

export function Appearance() {
  const { session } = useApp()
  const s = useOwn()
  const id = useId()
  const fonts = useSystemFonts(session)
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
                onClick={() => setOwn({ theme: tid as typeof s.theme })}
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
        <Row label="Light or dark" help={systemLook()}>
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
                <input type="radio" name={`${id}-sch`} checked={s.scheme === v} onChange={() => setOwn({ scheme: v })} />
                {l}
              </label>
            ))}
          </fieldset>
        </Row>
      </Group>
      <Group title="Overlays" desc="A terminal opened over the window: the quick terminal, or one a command, plugin or Claude opens.">
        <Row label="Size" help="Of the window’s width and height. A command or plugin can open one at its own size (aloft overlay --size 60).">
          <fieldset className="al-seg">
            <legend className="al-sr">Overlay size</legend>
            {OVERLAY_SIZES.map((v) => (
              <label key={v}>
                <input type="radio" name={`${id}-ovs`} checked={s.overlaySize === v} onChange={() => setOwn({ overlaySize: v })} />
                {v}%
              </label>
            ))}
          </fieldset>
        </Row>
      </Group>
      <Group title="Panels" desc="The panels at the left, right and bottom of the window. The agent, or whatever tab you have open, is in the middle.">
        <Row
          id={`${id}-pr`}
          label="Panels make room for the agent"
          help="With too little room, a panel hides and its icons stay. Click an icon to open it over the agent, or pin it to keep it beside. It comes back by itself when there is room."
        >
          <Switch id={`${id}-pr`} checked={s.panelsMakeRoom} onChange={(e) => setOwn({ panelsMakeRoom: e.target.checked })} />
        </Row>
        <PixelRow label="The agent’s least width" range={CENTRE_WIDTH} step={20} value={s.centreWidth} off={!s.panelsMakeRoom} set={(centreWidth) => setOwn({ centreWidth })} />
        <PixelRow label="The agent’s least height" range={CENTRE_HEIGHT} step={20} value={s.centreHeight} off={!s.panelsMakeRoom} set={(centreHeight) => setOwn({ centreHeight })} />
      </Group>
      <Group title="Tabs">
        <Row id={`${id}-cb`} label="Close button" help="Which side of a tab, and of an overlay’s or a pane’s header, its ✕ sits on.">
          <select id={`${id}-cb`} value={s.closeButton} onChange={(e) => setOwn({ closeButton: e.target.value as CloseButton })}>
            <option value="left">Left</option>
            <option value="right">Right</option>
          </select>
        </Row>
      </Group>
      <Group title="Terminal">
        <FontRow id={`${id}-tf`} saved={s.termFont} fonts={fonts} save={(termFont) => setOwn({ termFont })} />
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
              if (n >= 8 && n <= 32 && n !== s.termSize) setOwn({ termSize: n })
            }}
          />
        </Row>
        <Row id={`${id}-tc`} label="Cursor blinks">
          <Switch id={`${id}-tc`} checked={s.cursorBlink} onChange={(e) => setOwn({ cursorBlink: e.target.checked })} />
        </Row>
      </Group>
    </>
  )
}

function ProjectRow({ p, onRemove }: { p: ProjectInfo; onRemove: () => void }) {
  const { session } = useApp()
  const id = useId()
  const [folders, setFolders] = useState(false)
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
      <button type="button" className="al-small" aria-haspopup="dialog" aria-label={`Folders ${p.name} may show`} title="Folders outside the project it may show files from" onClick={() => setFolders(true)}>
        Folders…
      </button>
      <button type="button" className="al-small al-danger" onClick={onRemove}>
        Remove
      </button>
      {folders ? <Folders project={p} onClose={() => setFolders(false)} /> : null}
    </div>
  )
}

/** What the daemon does with every project's tabs: rows of the General page. */
export function TabRules({ s }: { s: Settings }) {
  const set = useSet()
  const id = useId()
  return (
    <Group title="Tabs">
        <Row id={`${id}-ce`} label="When a program exits" help={ON_EXIT_HELP[s.closeOnExit]}>
          <select
            id={`${id}-ce`}
            value={s.closeOnExit}
            onChange={(e) => set({ key: 'closeOnExit', value: e.target.value as CloseOnExit })}
          >
            <option value="always">Close the tab</option>
            <option value="success">Close it if it succeeded</option>
            <option value="never">Keep the tab</option>
          </select>
        </Row>
        <Row id={`${id}-ab`} label="Ask before closing a tab" help={ASK_HELP[s.askBeforeClose]}>
          <select id={`${id}-ab`} value={s.askBeforeClose} onChange={(e) => set({ key: 'askBeforeClose', value: e.target.value as AskBeforeClose })}>
            {ASKS.map((a) => (
              <option key={a} value={a}>
                {ASK_WORDS[a]}
              </option>
            ))}
          </select>
        </Row>
    </Group>
  )
}

/** Each project's own "Ask before closing a tab", or the setting's; "Don't ask again in this project" sets Never here. */
function AskByProject({ projects, setting }: { projects: readonly ProjectInfo[]; setting: AskBeforeClose }) {
  const { session } = useApp()
  const id = useId()
  const pick = (p: ProjectInfo, value: ProjectAskBeforeClose) =>
    void session.call('project.update', { project: p.id, askBeforeClose: value }).catch((e: unknown) => toast(why(e), { error: true }))
  return (
    <Group title="Ask before closing a tab" desc="A project follows General unless it has its own. “Don’t ask again in this project” sets Never here.">
      {projects.map((p, i) => (
        <Row key={p.id} id={`${id}-${i}`} label={p.name}>
          <select id={`${id}-${i}`} value={p.askBeforeClose ?? 'global'} onChange={(e) => pick(p, e.target.value as ProjectAskBeforeClose)}>
            <option value="global">As in General ({ASK_WORDS[setting].toLowerCase()})</option>
            {ASKS.map((a) => (
              <option key={a} value={a}>
                {ASK_WORDS[a]}
              </option>
            ))}
          </select>
        </Row>
      ))}
    </Group>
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
      {model.projects.length ? <AskByProject projects={model.projects} setting={model.settings?.askBeforeClose ?? 'whenRunning'} /> : null}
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

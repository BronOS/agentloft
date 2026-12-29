// The bar core draws over every open file, whatever opens it: where the file is, what there is to know of what is shown,
// what shows it, and what can be done with the pane.

import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { useApp, useWin } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { ownOf, sizeWords, whereIs } from './names.ts'

/** How the pane is held. `over`: an overlay, whose header the bar is; `cell`: a pane of a split, with no tab of its own;
 * `panel`: a side panel, which has a head of its own. */
export type Held = 'tab' | 'cell' | 'panel' | 'over'

/** `state`: how what the person typed is kept, `aloud`: said by a screen reader, which else would talk over their
 * typing; `by`: the plugin its opener names, if one does; `cannot`: that plugin cannot show it now, so core does; `notes`: the notes' own buttons, in
 * an overlay; `onLeave`: the person closes it or moves it to a tab here. */
export function FileBar({ f, state, aloud, is, cut, by, cannot, held, titleId, extra, onDownload, onOpenWith, onClose, notes, onLeave }: { f: FileInfo; state: string; aloud: boolean; is: FilesReadResult | null; cut: string | null; by: string | null; cannot: boolean; held: Held; titleId?: string | undefined; extra?: ReactNode; onDownload?: (() => void) | undefined; onOpenWith?: () => void; onClose?: (() => void) | undefined; notes?: ReactNode; onLeave?: (how: 'closed' | 'tab') => void }): ReactNode {
  const { actions } = useWin()
  const { model } = useApp()
  const { dir, name, whole } = whereIs(f.path, model.plugins)
  const own = ownOf(f.path) !== null
  const toTab = () => {
    onLeave?.('tab')
    void actions.placeFile(f.id, 'tab')
  }
  const said = [
    ...(cannot ? [`${by} can’t show it now`] : []),
    ...(is?.bytes?.cut ? [`The first ${sizeWords(is.bytes.length)} of ${sizeWords(is.size)}`] : []),
    ...(cut ? [cut] : []),
    ...(is?.text?.utf8 === false ? ['Not UTF-8: some letters may be wrong'] : []),
  ].join('. ')
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header line of buttons, not a form's fieldset
    <div className="fbar" data-notes={notes ? '' : undefined} role="group" aria-label={titleId ? undefined : whole} aria-labelledby={titleId}>
      <span className="where" id={titleId} title={whole}>
        {dir ? <span className="dir">{dir}</span> : null}
        <b>{name}</b>
      </span>
      <output className="saved" aria-live={aloud ? 'polite' : 'off'}>
        {state}
      </output>
      {said ? (
        <span className="said" title={said}>
          {said}
        </span>
      ) : null}
      <span className="sp" />
      {extra}
      {by && !cannot ? <span className="by">{by}</span> : null}
      {onDownload ? (
        <button type="button" className="al-ghost al-icon al-small" aria-label={own ? `Save a copy of ${name}` : `Download ${name}`} title={own ? 'Save a copy…' : 'Download'} onClick={onDownload}>
          <Icon name="download" />
        </button>
      ) : null}
      {onOpenWith ? (
        <button type="button" className="al-ghost al-small wide" aria-haspopup="dialog" onClick={onOpenWith}>
          Open with…
        </button>
      ) : null}
      {held === 'over' ? (
        <button type="button" className="al-ghost al-small wide" onClick={toTab}>
          Move to a tab
        </button>
      ) : null}
      {notes ? (
        // The same two, once there is no room for them.
        <Menu
          label={`More for ${name}`}
          where="end"
          trigger={(props) => (
            <button type="button" className="al-ghost al-icon al-small few" aria-label={`More for ${name}`} title="More" {...props}>
              <Icon name="dots" />
            </button>
          )}
        >
          {onOpenWith ? <MenuItem onSelect={onOpenWith}>Open with…</MenuItem> : null}
          <MenuItem onSelect={toTab}>Move to a tab</MenuItem>
        </Menu>
      ) : null}
      {notes}
      {held === 'tab' || held === 'panel' ? null : (
        <button
          type="button"
          className="al-ghost al-icon al-small fx"
          aria-label={`Close ${name}`}
          title="Close the file"
          onClick={() => {
            onLeave?.('closed')
            onClose?.()
            actions.closeFile(f.id)
          }}
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  )
}

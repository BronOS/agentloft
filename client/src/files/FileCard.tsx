// What core shows in place of a file's content: its card (name and size), or that it is gone or cannot be read.

import type { ReactNode } from 'react'
import { Icon, Notice, type NoticeAction } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { toast } from '../ui/toast.tsx'
import { why } from '../context.ts'
import { ending, ownOf, parts, sizeWords } from './names.ts'
import { openInSystem, REVEAL, reveal } from './system.ts'

function Plain({ icon, title, foot, children }: { icon: IconName; title: string; foot?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <div className="fplain">
      <Icon name={icon} />
      <b>{title}</b>
      <span>{children}</span>
      {foot ? <div className="acts">{foot}</div> : null}
    </div>
  )
}

const failed = (e: unknown) => toast(why(e), { error: true })

/** A file that is not text, and that nothing here opens. `cannot`: the plugin that would, and cannot now; `onDownload`: in
 * a window that has no app of the system's to open it with. */
export function FileCard({ project, path, size, cannot, onDownload }: { project: string; path: string; size: number; cannot: string | null; onDownload?: (() => void) | undefined }): ReactNode {
  const { name } = parts(path)
  const end = ending(name)
  const own = ownOf(path) !== null
  return (
    <Plain
      icon="file"
      title={name}
      foot={
        openInSystem && reveal && !own ? (
          <>
            <button type="button" className="al-primary" onClick={() => void openInSystem!(project, path).catch(failed)}>
              Open in its system app
            </button>
            <button type="button" onClick={() => void reveal!(project, path).catch(failed)}>
              {REVEAL}
            </button>
          </>
        ) : onDownload ? (
          <button type="button" className="al-primary" onClick={onDownload}>
            {own ? 'Save a copy…' : 'Download'}
          </button>
        ) : null
      }
    >
      {sizeWords(size)}. This is not text, and {cannot === null ? `nothing here opens ${end ? `${end} files` : 'files like it'} yet` : `${cannot} can’t show it now`}.
    </Plain>
  )
}

/** A guest's: that a file is open, and nothing of it. */
export function GuestCard(): ReactNode {
  return (
    <Plain icon="file" title="The host has a file open here">
      Files are not shared with guests.
    </Plain>
  )
}

/** Why there is nothing to show, and the way out. */
export function FileTrouble({ title, actions, children }: { title: string; actions: NoticeAction[]; children: ReactNode }): ReactNode {
  return (
    <div className="fsay">
      <Notice tone="warn" title={title} actions={actions}>
        {children}
      </Notice>
    </div>
  )
}

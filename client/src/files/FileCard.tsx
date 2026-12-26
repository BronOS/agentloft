// What core shows in place of a file's content: its card (name and size), or that it is gone or cannot be read.

import type { ReactNode } from 'react'
import { Icon, Notice, type NoticeAction } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { ending, sizeWords } from './names.ts'

function Plain({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }): ReactNode {
  return (
    <div className="fplain">
      <Icon name={icon} />
      <b>{title}</b>
      <span>{children}</span>
    </div>
  )
}

/** A file that is not text, and that nothing here opens. `cannot`: the plugin that would, and cannot now. */
export function FileCard({ name, size, cannot }: { name: string; size: number; cannot: string | null }): ReactNode {
  const end = ending(name)
  return (
    <Plain icon="file" title={name}>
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

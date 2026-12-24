// What a page may not do by itself, done in a terminal on the daemon's computer: a dialog with the command to run.

import type { ReactNode } from 'react'
import { useState } from 'react'
import { Dialog } from '../ui/dialog.tsx'
import { copyText } from '../ui/kit.tsx'

export function CommandLine({ text }: { text: string }) {
  const [copied, setCopied] = useState<boolean | null>(null)
  return (
    <div className="cmd">
      <code>{text}</code>
      <button type="button" className="al-small" aria-label={`Copy “${text}”`} onClick={() => void copyText(text).then(setCopied)}>
        {copied ? 'Copied' : 'Copy'}
      </button>
      <output className="al-sr">
        {copied === null ? '' : copied ? 'Copied' : 'Not copied: select the text instead'}
      </output>
    </div>
  )
}

export function CommandDialog({ title, command, children, onClose }: { title: string; command: string; children: ReactNode; onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width={520}
      foot={
        <button type="button" data-autofocus onClick={onClose}>
          Done
        </button>
      }
    >
      <div className="cmd-dialog">
        <p>{children}</p>
        <CommandLine text={command} />
      </div>
    </Dialog>
  )
}

// How the window reaches the files it keeps typed text of. The rest is a chunk of its own (documents.ts), which fills
// these in once the first file opens; until then there is nothing to ask.

import type { FileId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'

export interface Held {
  /** Before a pane closes: whether it may, once what is typed in it is saved; 'opened': the file was opened again meanwhile, and
   * stays. Null: nothing is kept of it. */
  closing: ((pane: { file: FileId; generation: number }) => Promise<boolean | 'opened'> | null) | null
  /** The pane was not closed after all: it is typed in as before. */
  stays: ((file: FileId) => void) | null
  /** Before the file or the folder at `path` is read from the disk for the person: saves what is typed there, and answers the
   * files whose text is not saved all the same. */
  settled: ((project: ProjectId, path: string) => Promise<string[]>) | null
  /** Shows a file, wherever the layout has it or puts it next: in the main window; null while another screen is on show. `act`: it
   * is the person's own act; else the file came back for the text typed in it. */
  show: ((project: ProjectId, file: FileId, act?: boolean) => void) | null
}

export const held: Held = { closing: null, stays: null, settled: null, show: null }

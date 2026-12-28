// The plugin views that show open files. Each is bound to its pane's generation: once the pane shows another file, the
// view of the one before is nothing's, even before the daemon has taken it away.

import type { FileId, FileInfo, PlacementId, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Files } from './names.ts'

/** The view that shows this file now, if its opener has one. */
export function viewOfFile(views: ReadonlyMap<number, ViewInfo>, f: FileInfo): ViewInfo | null {
  const { opener } = f
  if (opener.kind !== 'plugin') return null
  for (const v of views.values()) if (v.plugin === opener.plugin && v.file?.file === f.id && v.file.generation === f.generation) return v
  return null
}

/** The placements of the views that show these files. */
export function viewsOfFiles(ids: readonly FileId[], files: Files, views: ReadonlyMap<number, ViewInfo>): PlacementId[] {
  return ids.flatMap((id) => {
    const f = files.get(id)
    return (f && viewOfFile(views, f)?.placement) ?? []
  })
}

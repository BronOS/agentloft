// A plugin's view the person asked for on another screen (Show on its page in Settings): the main window shows it once it
// draws that project and the layout holds the view.

import type { PlacementId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { lastMainRoute, navigate } from '../router.ts'

let wanted: { project: ProjectId; placement: PlacementId } | null = null

/** Goes to the project's window, to the tab it was on, and shows the view there. */
export function goToView(project: ProjectId, placement: PlacementId): void {
  wanted = { project, placement }
  const last = lastMainRoute()
  navigate(last.project === project ? last : { page: 'main', project })
}

/** The view asked for in this project, once. */
export function takeWanted(project: ProjectId): PlacementId | null {
  if (wanted?.project !== project) return null
  const { placement } = wanted
  wanted = null
  return placement
}

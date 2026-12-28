// The bridge of a window on another computer's daemon: its page comes from that computer, so it gets nothing of this
// one's folders, approvals, login item or sign-in (docs/design/017-remote §7). It tells main how its daemon is.

import { contextBridge } from 'electron'
import { appWindow, call, listen } from './shared.ts'

contextBridge.exposeInMainWorld('agentloft', {
  ...appWindow,
  report: (r: unknown) => call('report', r),
  onLeave: listen('agentloft:leave'),
  onDownloadRefused: listen('agentloft:downloadRefused'),
})

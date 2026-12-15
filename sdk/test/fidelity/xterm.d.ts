// The addons' typings import '@xterm/xterm'; here they run on '@xterm/headless', which has the same API.
declare module '@xterm/xterm' {
  export type { ITerminalAddon, Terminal } from '@xterm/headless'
}

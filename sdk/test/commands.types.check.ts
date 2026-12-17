// Compile-time checks only (run by `pnpm typecheck`, never executed): every core command needs a handler.
import type { CommandHandlers, TerminalCommand } from '../src/commands.ts'

const none = () => {}

// @ts-expect-error: closeTab (and every other command) has no handler
export const missing: CommandHandlers = { newTab: none }

// @ts-expect-error: the terminal acts on its own commands; the window has no handler for them
export const terminal: Pick<CommandHandlers, TerminalCommand> = { copy: none }

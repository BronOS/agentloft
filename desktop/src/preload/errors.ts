// A refusal from main as the page reads it: Electron wraps a handler's error in its own words ("Error invoking remote
// method 'agentloft:confirmWiden': Error: …"); the page gets main's own.

export function mainError(e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e)
  return new Error(message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''))
}

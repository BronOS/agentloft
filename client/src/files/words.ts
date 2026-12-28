// What downloads, uploads and drops on a terminal say alike.

export const LOST = 'the connection to agentloft ended'
export const AWAY = 'agentloft is not connected'

/** What a folder had that did not go along. */
export const linksOrFiles = (n: number) => (n === 1 ? 'one link or file' : `${n.toLocaleString('en-US')} links or files`)

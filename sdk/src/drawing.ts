// What a page says on its console of how its terminals are drawn, which the desktop app keeps in its log: these lines
// and no others, so nothing a program or a page writes can come into that file.

export const DRAWING = {
  lost: 'agentloft: a terminal lost its WebGL context',
  restored: 'agentloft: a terminal got its WebGL context back',
  fell: 'agentloft: a terminal draws without WebGL, its context did not come back',
  unheard: 'agentloft: a terminal had lost its WebGL context and was not told, found at a tab switch',
  refused: 'agentloft: a terminal could not make a WebGL context',
} as const

const LINES: ReadonlySet<string> = new Set(Object.values(DRAWING))

export const isDrawingLine = (message: string): boolean => LINES.has(message)

// The daemon transport, over the sdk client. Wired once the daemon has terminals; until then the page runs the
// echo stub and this refuses, so a set AGENTLOFT_URL never silently falls back to the stub.

import type { Config } from './config.ts'
import type { Transport } from './transport.ts'

export const DaemonTransport = {
  async connect(_config: Config): Promise<Transport> {
    throw new Error('the daemon transport is not wired yet; unset AGENTLOFT_URL to use the echo stub')
  },
}

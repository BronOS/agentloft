// The environment main hands on. Two rules:
// - Every process main starts (aloft, the daemon, systemctl) gets main's own environment without an agent's token:
//   run from a tab of agentloft, `aloft service` would refuse it, and a daemon would pass it on.
// - Before main starts the service, it imports an allow-list of names into the systemd user manager, so programs in
//   tabs see the session's display, SSH agent, bus and PATH (the daemon started by the unit asks the manager for the
//   same names at each start of a program). Never the whole environment: secrets and noise would stay in the manager.
//   The list is the daemon's (`daemon/src/environment.rs`, `NAMES`). On macOS the PATH is written into the launchd
//   agent at install instead.

/** The names the session hands to the service; the same list as the daemon's. */
export const NAMES = [
  'PATH',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'SSH_AUTH_SOCK',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'XDG_SESSION_TYPE',
  'XDG_SESSION_ID',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_DIRS',
  'HYPRLAND_INSTANCE_SIGNATURE',
] as const

/** What no process main starts may inherit. */
const DROPPED = ['AGENTLOFT_TOKEN', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']

export type Env = Record<string, string | undefined>

/** Main's environment for a process it starts. */
export function childEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !DROPPED.includes(k)) out[k] = v
  return out
}

/** A value that may go into the user manager: plain text, one line. */
function plain(v: string | undefined): v is string {
  return v !== undefined && v !== '' && !/[\x00-\x1f\x7f]/.test(v)
}

/**
 * The command that imports the session's names into the systemd user manager, with the environment to run it in
 * (`import-environment` reads the values from its own environment): only names on the list that are set here.
 * `null` when none is set.
 */
export function importCommand(env: Env): { program: string; args: string[]; env: Record<string, string> } | null {
  const names = NAMES.filter((n) => plain(env[n]))
  if (names.length === 0) return null
  return { program: '/usr/bin/systemctl', args: ['--user', 'import-environment', ...names], env: childEnv(env) }
}

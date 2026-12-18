// Contracts and overlay types every plugin may count on by name. Core implements none of them: with no provider,
// `ctx.services.available` answers `null`, and the caller says so ("no viewer installed").

/** The `file-opener` service, 1.0: shows a file, at a line and column when given. */
export interface FileOpener {
  open(args: FileLocation): null
}

/** The `editor` service, 1.0: the same as `file-opener`, for a plugin that edits. */
export interface Editor {
  open(args: FileLocation): null
}

/**
 * A file, and where in it.
 * @input
 */
export interface FileLocation {
  /** Absolute, or relative to the project's folder. */
  readonly path: string
  /** 1-based. */
  readonly line?: number
  /** 1-based. */
  readonly col?: number
}

/** Core's `file` overlay type: any plugin may open an overlay of it, and any may put an action on it. */
export interface FileOverlay {
  readonly type: 'file'
  readonly data: { readonly path: string }
}

/** The names of the well-known contracts, for `services.use` and the manifest. */
export const WELL_KNOWN_SERVICES = { fileOpener: 'file-opener', editor: 'editor' } as const

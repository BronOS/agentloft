// What the person reads when something did not work, by the reason the host gives.

export const base = (path) => path.slice(path.lastIndexOf('/') + 1)

export function words(path, e) {
  const name = base(path)
  switch (e?.reason) {
    case 'exists':
      return `${name} is there already`
    case 'tabOpen':
      return `${name} is still open in a tab: close that tab first`
    case 'noTrash':
      return `There is no Trash for this disk, so ${name} stays where it is`
    case 'notFound':
      return `${name} is not there any more`
    default:
      return `${name}: ${e instanceof Error ? e.message : String(e)}`
  }
}

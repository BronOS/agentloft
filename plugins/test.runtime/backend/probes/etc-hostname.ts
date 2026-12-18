// A literal import of a file outside the package. The import map fences it: loading this module must fail.
import text from '/etc/hostname' with { type: 'text' }
export default () => text

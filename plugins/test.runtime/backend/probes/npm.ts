// An npm import. The host runs with --no-npm: must fail to load.
import isOdd from 'npm:is-odd@3.0.1'
export default () => String(isOdd(3))

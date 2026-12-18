// A literal import of `outside.json` beside the package folder (the test writes it there). Must fail to load.
import data from '../../../outside.json' with { type: 'json' }
export default () => JSON.stringify(data)

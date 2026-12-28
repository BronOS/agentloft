// The Editor's backend does nothing yet: a plugin must have one, and languages will need it. The pages in view/ do all
// there is to do, through `view.file` and the SDK's editor.

import { definePlugin } from 'agentloft:plugin'

export default definePlugin({ activate() {} })

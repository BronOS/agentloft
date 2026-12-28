import { javascript as js } from '@codemirror/lang-javascript'

export const javascript = js({ jsx: true })
export const typescript = js({ typescript: true })
export const tsx = js({ typescript: true, jsx: true })

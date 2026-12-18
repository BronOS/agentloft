// A remote import. The host runs with --no-remote and --cached-only: must fail to load.
import { red } from 'https://deno.land/std@0.224.0/fmt/colors.ts'
export default () => red('remote')

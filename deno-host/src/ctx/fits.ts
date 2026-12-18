// The host's runtime core (deno-host/src/main.ts) loads this library's createContext by a dynamic import, so nothing
// checks the two against each other at run time; this file fails to compile when createContext no longer fits the
// factory the core calls (its Rpc and host.ready's answer).
// Nothing imports it at run time; the SDK's tests type-check it with the pinned Deno.

import type { CreateContext } from "../main.ts";
import { createContext } from "./index.ts";

export const fits: CreateContext = createContext;

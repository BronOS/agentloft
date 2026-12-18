# deno-host

The host library a plugin's backend runs in: the daemon starts Deno on it, one process per backend, and talks to it
over stdio. The daemon embeds this folder (`daemon/build.rs` watches it).

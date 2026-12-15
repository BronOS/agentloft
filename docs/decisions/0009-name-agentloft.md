# 0009. Name: agentloft, CLI `aloft`

Status: accepted (2026-12-15, brainstorm)

## Context
"cc" (Claude Code) no longer fits an agent-neutral product, and plain "Cockpit" is Red Hat's Linux server console.
The owner wanted a name that says "agents" plainly and "a place you work in all day".

## Decision
Owner: "ok, agentloft with aloft". Product and repo `agentloft`, CLI `aloft`. Checked on 2026-12-15: free on npm,
crates.io and Homebrew; five small GitHub repos; no product of that name found.

## Alternatives rejected
- agents studio: crowded (Google, Workato, Cloudera, Algolia and others; Anaconda Agent Studio runs agents locally);
  "studio" suggests building agents; `as` is the system assembler.
- agdesk: `@zish/agent-desk` ships an `agdesk` CLI for Claude Code agents.
- agloft: one letter from Agiloft; "ag" does not read as "agent".
- `loft` as the CLI: Loft Labs' Kubernetes CLI.

## Consequences
Bundled plugin ids use the reserved `agentloft.*` prefix; the data-dir override is `AGENTLOFT_DATA_DIR`.

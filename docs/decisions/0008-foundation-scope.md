# 0008. Scope of the foundation run

Status: accepted (2026-12-15, brainstorm)

## Context
The question was which plugins must exist before the owner moves daily work to agentloft.

## Decision
Owner's answer: "I think on this step we have to be focused on foundation, plugins become later as additional run.
But all listed will be needed in that time. I mean, the foundation has to provide API/support for future plugins".

The foundation run builds: the daemon, the Claude and Codex adapters, tabs, splits and tab groups, project windows,
the web and Tauri clients, the plugin runtime with the UI primitive, the Browser via the proxy, plus the core parts of
guests (a principal in the permission layer) and agent messaging (rooms' core). Team, the Inbox family, the editor,
Reviewer, Files and Annotate are later runs.

## Consequences
Before the plugin API freezes, paper ports of Team, Inbox with Gmail, the editor with LSP and the Reviewer check that
it serves them. The owner switches once the later runs' must-haves exist.

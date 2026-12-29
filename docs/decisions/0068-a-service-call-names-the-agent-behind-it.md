# 0068. A service call names the agent behind it

Status: accepted (2026-12-29; Oleg chose it for Vault). Adds to ADRs 0024 and 0034.

## Context
An agent runs a plugin's command, and the plugin calls another plugin's service to answer it. The provider saw only the calling
plugin. Vault has to ask the person before a plugin uses a card, name the agent it is for, and keep "for this session" to that
agent. Without the daemon's word all of that would rest on what the calling plugin says.

## Decision
`From` has `agent`: the terminal of the agent whose command began the chain of service calls. The daemon sets it from the cause of
the call, for calls and for service events, and carries it on through further plugins, as it does a guest's access.

- The principal stays the calling plugin, and `agent` grants and narrows nothing. A provider decides what it means.
- It is there only while the calling plugin's handler answers the agent. A call from a timer, a page or work left behind has none.
- What the call is for is still the calling plugin's word.

## Alternatives
- The calling plugin passes the terminal as an argument: then a plugin can name any agent.
- The agent becomes the principal: then a provider could take a plugin for the agent, and every rule about an agent's own act would
  apply to a plugin's call.

## Consequences
A plugin that answers two agents at once could make a call for one of them as part of the other's command: a plugin is trusted that
far. Between "no agent" and "an agent" it can only leave the agent out, unless it really is answering that agent.

With it, `services.collect`, `available` and `watch` name a provider as the person approved it (`name`), so that Vault can say "SSH" and
not only `bronos.ssh`. Two plugins may have one name: the id stays what tells them apart.

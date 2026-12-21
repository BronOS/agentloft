// An error with one of the SDK's codes, from the plain modules the node tests import (they cannot import
// `agentloft:plugin`); the backend gives it to the host as an `AgentloftError` with the same code and words.

/** @param {'badParams' | 'limited' | 'failed'} code @param {string} message */
export function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

// All this plugin knows of the network: Google's addresses, and the one fetch. Everything else goes through http.js (the
// Gmail API) or `ctx.oauth` (the sign-in, which the daemon makes). A test puts testkit/google/google.js in this file's
// place, so no test reaches Google.
//
// The addresses: https://developers.google.com/identity/protocols/oauth2/native-app (the sign-in) and
// https://developers.google.com/workspace/gmail/api/reference/rest (the API).

export const API = 'https://gmail.googleapis.com'
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'

/** @param {string} url @param {RequestInit} init @returns {Promise<Response>} */
export const send = (url, init) => fetch(url, init)

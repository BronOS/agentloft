// What the settings page shows for what the backend says (account.js, words.js): the texts, and which buttons there are.
// Without the page itself, so that a test goes through every state (test/states.test.mjs): no text may ask for a button that
// is not there.

const MAY = 'Reads mail, and marks it read or unread.'

/** When Gmail is asked again by itself, in the person's own time: `22:40`, or `Tue 09:15` on another day; '' once it is past. */
function nextLook(until, now) {
  const at = new Date(until ?? NaN)
  if (!(at > now)) return ''
  const day = at.toDateString() === now.toDateString() ? {} : { weekday: 'short' }
  return ` agentloft looks again at ${at.toLocaleString([], { ...day, hour: '2-digit', minute: '2-digit' })}.`
}

export function shown({ state, email, hasClient, problem }, now = new Date()) {
  const signedIn = state === 'signedIn'
  const waiting = state === 'waiting'
  const signedOut = !signedIn && !waiting
  return {
    who: waiting ? 'Waiting for Google' : signedIn ? (email ?? 'Your Google account') : 'Not signed in',
    what: waiting
      ? 'Finish the sign-in in your browser. If Google shows an error there, press Cancel. Then check the client ID, that the client’s type is “Desktop app”, and that you picked the right Google account.'
      : signedIn
        ? `Signed in. ${MAY}`
        : hasClient
          ? `Opens Google in your browser. ${MAY}`
          : 'First make your Google app: the steps are below.',
    problem: problem ? { tone: problem.tone, title: problem.title, text: problem.text + nextLook(problem.until, now) } : null,
    /** The page of Google's behind `problem-page`: { label, url }. */
    page: problem?.page ?? null,
    /** By the ids of the page's buttons. Sign in is beside the account, or with the problem while an earlier one is there. */
    buttons: {
      'sign-in': signedOut,
      cancel: waiting,
      'sign-out': signedIn,
      'problem-sign-in': signedIn && Boolean(problem?.signIn),
      'problem-again': Boolean(problem?.again),
      'problem-page': Boolean(problem?.page),
    },
  }
}

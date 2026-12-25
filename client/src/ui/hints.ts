/** The browser shows a hint (`popover="hint"`, named by `interestfor`) on hover and on focus, beside its button;
 * elsewhere `title` does. */
export const HAS_HINTS =
  typeof HTMLButtonElement !== 'undefined' && 'interestForElement' in HTMLButtonElement.prototype && typeof CSS !== 'undefined' && CSS.supports('position-area', 'inline-start')

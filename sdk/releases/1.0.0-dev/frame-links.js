/* agentloft SDK 1.0.0-dev: links in a nested frame. */
"use strict";
(() => {
  // view/src/frame-links.ts
  document.addEventListener(
    "click",
    (e) => {
      const target = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (target === null) return;
      const href = target.href;
      if (!/^https?:/i.test(href)) return;
      e.preventDefault();
      window.parent.postMessage({ type: "al-link", href }, "*");
    },
    { capture: true }
  );
})();

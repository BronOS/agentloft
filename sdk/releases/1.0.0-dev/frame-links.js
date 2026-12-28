/* agentloft SDK 1.0.0-dev: links in a nested frame. */
"use strict";
(() => {
  // view/src/drops.ts
  function guardDrops(w, taken = () => false) {
    for (const type of ["dragenter", "dragover", "drop"]) {
      w.addEventListener(type, (e) => {
        if (e.defaultPrevented || e.dataTransfer?.types.includes("Files") !== true) return;
        const at = e.composedPath()[0];
        if (!taken() && at?.tagName === "INPUT" && at.type === "file") return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
      });
    }
  }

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
  guardDrops(window);
})();

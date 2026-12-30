/* agentloft SDK 1.0.0-dev: the page module. */

// src/plugin/errors.ts
var MARK = /* @__PURE__ */ Symbol.for("agentloft.error");
var AgentloftError = class extends Error {
  code;
  reason;
  retryMs;
  constructor(code, message, init) {
    super(message);
    this.name = "AgentloftError";
    this.code = code;
    if (init?.reason !== void 0) this.reason = init.reason;
    if (init?.retryMs !== void 0) this.retryMs = init.retryMs;
    Object.defineProperty(this, MARK, { value: true });
  }
  /** True for an `AgentloftError`, even one from another copy of this module (`instanceof` is not, across copies). */
  static is(e) {
    return typeof e === "object" && e !== null && e[MARK] === true;
  }
};

// view/src/errors.ts
var CODES = ["refused", "badParams", "limited", "failed", "timeout", "cancelled", "unavailable"];
function toError(e) {
  const known = CODES.includes(e.code);
  const init = {};
  const reason = known ? e.reason : e.code;
  if (typeof reason === "string") init.reason = reason;
  if (typeof e.retryMs === "number") init.retryMs = e.retryMs;
  return new AgentloftError(known ? e.code : "failed", String(e.message ?? ""), init);
}

// view/src/blobs.ts
var MAX_BLOB = 64 * 1024 * 1024;
function blobUrl(base, ref) {
  return `${base}/${encodeURIComponent(ref.id)}`;
}
async function putBlob(fetch2, base, data, options) {
  if (typeof options?.type !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(options.type)) {
    throw new AgentloftError("badParams", "blobs.put: type must be a media type such as image/png");
  }
  const body = data instanceof ArrayBuffer ? data : data instanceof Uint8Array ? data.slice().buffer : await data.arrayBuffer();
  if (body.byteLength > MAX_BLOB) {
    throw new AgentloftError("limited", `blobs.put: ${body.byteLength} bytes; at most ${MAX_BLOB}`, { reason: "tooBig" });
  }
  const r = await fetch2(`${base}?type=${encodeURIComponent(options.type)}`, { method: "POST", body });
  const answer = await r.json().catch(() => null);
  if (answer !== null && "error" in answer && answer.error !== void 0) throw toError(answer.error);
  if (!r.ok || answer === null) throw new AgentloftError("failed", `blobs.put: the upload failed (${r.status})`);
  return answer;
}

// view/src/listeners.ts
var Listeners = class {
  #all = [];
  add(fn) {
    this.#all.push(fn);
    const dispose = () => {
      this.#all = this.#all.filter((f) => f !== fn);
    };
    return { dispose, [Symbol.dispose]: dispose };
  }
  get size() {
    return this.#all.length;
  }
  /** Newest first. */
  newest() {
    return this.#all.toReversed();
  }
  emit(...args) {
    for (const fn of [...this.#all]) {
      try {
        fn(...args);
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
      }
    }
  }
};

// view/src/taker.ts
var TELL_AFTER = 100;
var MAX_QUOTE = 4e3;
function notesSide(send, cut) {
  let taker;
  let notes = null;
  let moved;
  let timer;
  const tell = () => {
    clearTimeout(timer);
    timer = void 0;
    if (moved === void 0) return;
    send({ t: "moved", notes: moved });
    moved = void 0;
  };
  return {
    take(page) {
      taker = page;
      send({ t: "takesNotes", on: true });
      page.show(notes);
      const mine = () => taker === page && notes !== null;
      const dispose = () => {
        if (taker !== page) return;
        tell();
        taker = void 0;
        send({ t: "takesNotes", on: false });
      };
      return {
        selected(passage2, at) {
          if (!mine()) return;
          send({ t: "selected", passage: passage2 && cut(passage2), ...passage2 && at ? { at: { left: at.left, top: at.top, bottom: at.bottom } } : {} });
        },
        moved(list) {
          if (!mine()) return;
          moved = list.map((n) => "gone" in n ? { id: n.id, gone: true } : { id: n.id, ...cut(n) });
          timer ??= setTimeout(tell, TELL_AFTER);
        },
        pressed(id) {
          if (mine()) send({ t: "pressed", id });
        },
        dispose,
        [Symbol.dispose]: dispose
      };
    },
    notes(list) {
      tell();
      notes = list;
      taker?.show(list);
    },
    reveal: (id) => taker?.reveal(id),
    tell
  };
}

// view/src/file.ts
var HAND_OVER = 100;
var MAX_TEXT = 16 * 1024 * 1024;
var MAX_PATHS = 200;
var MAX_PICTURE = 20 * 1024 * 1024;
var MAX_KEPT = 1024;
var PICTURE_MS = 6e4;
var bad = (why) => new AgentloftError("badParams", why);
function fileSide(d) {
  let line;
  let kept;
  let at;
  let known;
  let typed;
  let timer;
  let unsaved = false;
  const lines = new Listeners();
  const changes = new Listeners();
  const bytes = new Listeners();
  const bolds = new Listeners();
  const notes = notesSide(d.send, ({ line: line2, column, endLine, endColumn, quote }) => ({ line: line2, column, endLine, endColumn, quote: quote.slice(0, MAX_QUOTE) }));
  const handOver = () => {
    clearTimeout(timer);
    timer = void 0;
    if (typed === void 0) return;
    const text = typed;
    typed = void 0;
    known = text;
    unsaved = true;
    d.send({ t: "edited", text, at });
  };
  const saveNow = (asked) => {
    handOver();
    unsaved = false;
    d.send({ t: "save", asked });
  };
  const file = {
    get name() {
      return d.info().name;
    },
    get line() {
      return line;
    },
    get readOnly() {
      return d.info().readOnly;
    },
    text(options) {
      handOver();
      return d.ask("view.file.text", { t: "read", form: "text" }, options);
    },
    bytes: (options) => d.ask("view.file.bytes", { t: "read", form: "bytes" }, options),
    onLine: (h) => lines.add(h),
    onChange: (h) => changes.add(h),
    onBytesChange: (h) => bytes.add(h),
    edited(text) {
      if (typeof text !== "string") throw new AgentloftError("badParams", "file.edited: text must be a string");
      if (d.info().readOnly) throw new AgentloftError("refused", "this file cannot be changed here", { reason: "readOnly" });
      if (at === void 0) {
        throw new AgentloftError("badParams", "file.edited: read view.file.text() first, so the edit has a text it is based on");
      }
      if (text.length > MAX_TEXT) {
        throw new AgentloftError("limited", "file.edited: at most 16 MiB of text", { reason: "tooBig" });
      }
      if (typed === void 0 && text === known) return;
      typed = text;
      timer ??= setTimeout(handOver, HAND_OVER);
    },
    takeNotes: notes.take,
    async picture(path, options) {
      if (typeof path !== "string") throw bad("file.picture: path must be a string");
      return d.ask("view.file.picture", { t: "picture", path }, options, PICTURE_MS);
    },
    async hasFiles(paths, options) {
      const all = [...paths];
      if (!all.every((p) => typeof p === "string")) throw bad("file.hasFiles: paths must be strings");
      if (all.length > MAX_PATHS) throw bad(`file.hasFiles: at most ${MAX_PATHS} paths at once`);
      return all.length === 0 ? [] : d.ask("view.file.hasFiles", { t: "hasFiles", paths: all }, options);
    },
    async openLink(path, options) {
      if (typeof path !== "string") throw bad("file.openLink: path must be a string");
      const at2 = options?.line;
      if (at2 !== void 0 && !(Number.isInteger(at2) && at2 >= 1 && at2 <= 2147483647)) throw bad("file.openLink: line is a whole number from 1");
      await d.acted("view.file.openLink", { t: "follow", path, ...at2 === void 0 ? {} : { line: at2 }, ...options?.split === true ? { split: true } : {} });
    },
    async savePicture(data, name) {
      if (!(data instanceof Uint8Array) || data.length === 0) throw bad("file.savePicture: bytes is a Uint8Array with a picture in it");
      if (typeof name !== "string") throw bad("file.savePicture: name must be a string");
      if (d.info().readOnly) throw new AgentloftError("refused", "this file cannot be changed here", { reason: "readOnly" });
      if (data.length > MAX_PICTURE) throw new AgentloftError("limited", "file.savePicture: at most 20 MiB", { reason: "tooBig" });
      const path = await d.acted("view.file.savePicture", { t: "addPicture", name, bytes: data.slice().buffer });
      if (path === void 0) throw new AgentloftError("failed", "the window did not say where the picture is");
      return path;
    },
    onBold: (h) => bolds.add(h),
    get kept() {
      return kept;
    },
    keep(value) {
      let text;
      try {
        text = JSON.stringify(value);
      } catch {
        text = void 0;
      }
      if (text === void 0) throw bad("file.keep: the value is not JSON");
      if (new TextEncoder().encode(text).length > MAX_KEPT) throw new AgentloftError("limited", "file.keep: at most 1 KiB as JSON", { reason: "tooBig" });
      d.send({ t: "keep", value: JSON.parse(text) });
    }
  };
  return {
    file,
    begin(l, k) {
      line = l;
      kept = k;
    },
    line(l) {
      line = l;
      lines.emit(l);
    },
    read(text, n) {
      at = n;
      known = text;
    },
    change(text, n) {
      if (at === void 0) return;
      if (typed !== void 0) return handOver();
      if (text === known) return void (at = n);
      if (changes.size === 0) return;
      at = n;
      known = text;
      changes.emit(text);
    },
    bytesChanged: () => bytes.emit(),
    notes: notes.notes,
    reveal: notes.reveal,
    flush(id) {
      handOver();
      notes.tell();
      d.send({ t: "flushed", id });
    },
    leave() {
      handOver();
      notes.tell();
      if (unsaved) saveNow(false);
    },
    save() {
      if (at === void 0 || d.info().readOnly) return false;
      saveNow(true);
      return true;
    },
    // One that throws did not use it: the next is asked, and else the key is the app's.
    bold: () => bolds.newest().some((fn) => {
      try {
        return fn() === true;
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
        return false;
      }
    })
  };
}

// view/src/keys.ts
function letterOf(e) {
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  if (/^[\x20-\x7e]$/.test(e.key)) return null;
  const m = /^Key([A-Z])$/.exec(e.code);
  return m ? m[1] : null;
}
function matches(chord, e) {
  if (chord.ctrl !== e.ctrlKey || chord.alt !== e.altKey || chord.shift !== e.shiftKey || chord.meta !== e.metaKey) {
    return false;
  }
  const letter = /^Key([A-Z])$/.exec(chord.code);
  return letter ? letterOf(e) === letter[1] : chord.code === e.code;
}
function find(chords, e) {
  return chords.find((c) => matches(c, e));
}

// view/src/queue.ts
var QUEUE_MESSAGES = 256;
var QUEUE_BYTES = 4 * 1024 * 1024;
var Queue = class {
  #items = [];
  #bytes = 0;
  /** False when the item would pass a cap; nothing is queued then. */
  push(item, bytes) {
    if (this.#items.length >= QUEUE_MESSAGES || this.#bytes + bytes > QUEUE_BYTES) return false;
    this.#items.push({ item, bytes });
    this.#bytes += bytes;
    return true;
  }
  drain() {
    const out = this.#items.map((e) => e.item);
    this.#items = [];
    this.#bytes = 0;
    return out;
  }
  get length() {
    return this.#items.length;
  }
};

// view/src/theme.ts
var NAME = /^[a-z][a-z0-9-]*$/;
function fragment(hash) {
  const m = /^#al=([A-Za-z0-9_-]+)\.([a-z][a-z0-9-]*)\.(light|dark)$/.exec(hash);
  return m ? { nonce: m[1], theme: m[2], scheme: m[3] } : null;
}
function applyNames(root, theme, scheme) {
  if (NAME.test(theme)) root.setAttribute("data-theme", theme);
  if (scheme === "light" || scheme === "dark") root.setAttribute("data-scheme", scheme);
}
function apply(root, theme) {
  applyNames(root, theme.name, theme.scheme);
  for (const [key, value] of Object.entries(theme.colors)) {
    if (NAME.test(key) && typeof value === "string") root.style.setProperty(`--al-${key}`, value);
  }
  root.style.setProperty("--al-font-mono", theme.mono.family);
  root.style.setProperty("--al-mono-size", `${theme.mono.size}px`);
}

// view/src/channel.ts
var MAX_MESSAGE = 1024 * 1024;
var MAX_SEND = 64 * 1024;
var MAX_TYPED = 200;
function typedFault(typed) {
  if (typed === "") return "the typed line is empty";
  if ([...typed].length > MAX_TYPED) return "the typed line is over 200 characters";
  if (/[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}\p{Cf}]/u.test(typed)) return "the typed line holds a control or format character";
  if (typed.includes("@")) return "the typed line holds an @";
  if (/^[\s/!#&]/u.test(typed)) return "the typed line starts with a space or a refused sign";
  return null;
}
var DEFAULT_TIMEOUT = 1e4;
var MAX_TIMEOUT = 6e4;
var ACT_TIMEOUT = 30 * 6e4;
var EARLY_MESSAGES = 256;
var S = { code: "KeyS", alt: false, shift: false };
var SAVE_KEYS = [{ ...S, ctrl: true, meta: false }, { ...S, ctrl: false, meta: true }];
var MAX_HEIGHT = 1e5;
function check(message, what) {
  if (message !== null && typeof message === "object" && !Array.isArray(message)) {
    const key = Object.keys(message).find((k) => k.startsWith("$"));
    if (key !== void 0) throw new AgentloftError("badParams", `${what}: the key "${key}" is core's; a plugin's keys cannot start with "$"`);
  }
  let text;
  try {
    text = JSON.stringify(message);
  } catch {
    text = void 0;
  }
  if (text === void 0) throw new AgentloftError("badParams", `${what}: the message is not JSON`);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_MESSAGE) {
    throw new AgentloftError("limited", `${what}: the message is ${bytes} bytes; at most ${MAX_MESSAGE}. Send bigger data as a blob`, {
      reason: "tooBig"
    });
  }
  return { text, bytes };
}
function deadline(options) {
  const ms = options?.timeoutMs ?? DEFAULT_TIMEOUT;
  if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_TIMEOUT) {
    throw new AgentloftError("badParams", `timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT}`);
  }
  return ms;
}
function createView(env) {
  const seen = fragment(env.hash);
  if (seen !== null && env.root !== null) applyNames(env.root, seen.theme, seen.scheme);
  let port = null;
  let init = null;
  let host;
  let size;
  let theme;
  let keys = { app: [], declared: [] };
  let boldHere = false;
  let backend = "up";
  let wentDown = false;
  let nextId = 1;
  let sentHeight = 0;
  const queue = new Queue();
  const early = [];
  const requests = /* @__PURE__ */ new Map();
  const acts = /* @__PURE__ */ new Map();
  const posts = /* @__PURE__ */ new Map();
  const reads = /* @__PURE__ */ new Map();
  const uploads = /* @__PURE__ */ new Map();
  const messages = new Listeners();
  const resizes = new Listeners();
  const themes = new Listeners();
  const backends = new Listeners();
  const reconnects = new Listeners();
  const keyHandlers = new Listeners();
  const escapes = new Listeners();
  let shownTab;
  const shownTabs = new Listeners();
  let targets = [];
  let ready;
  const readyPromise = new Promise((r) => ready = r);
  const send = (m) => port.postMessage(m, { includeUserActivation: true });
  const out = (m, bytes) => {
    if (init !== null) {
      send(m);
      return Promise.resolve();
    }
    if (!queue.push(m, bytes)) {
      return Promise.reject(
        new AgentloftError("limited", "the page is not connected yet and 256 messages or 4 MiB are already waiting", {
          reason: "queueFull"
        })
      );
    }
    return Promise.resolve();
  };
  const need = (value, what) => {
    if (init === null) throw new AgentloftError("unavailable", `view.${what} is known once view.ready resolves`, { reason: "notReady" });
    return value;
  };
  const reportHeight = (px) => {
    if (!Number.isFinite(px)) return;
    const whole = Math.min(MAX_HEIGHT, Math.max(1, Math.ceil(px)));
    if (whole === sentHeight) return;
    sentHeight = whole;
    send({ t: "height", px: whole });
  };
  const escape = () => escapes.newest().some((fn) => fn() === true);
  const onPort = (data) => {
    if (data === null || typeof data !== "object") return;
    const m = data;
    switch (m.t) {
      case "init": {
        if (init !== null) return;
        const i = m;
        init = i;
        host = i.host;
        size = { width: i.width, height: i.height };
        theme = i.theme;
        keys = i.keys;
        backend = i.backend;
        side.begin(i.file?.line, i.file?.kept);
        if (env.root !== null) apply(env.root, i.theme);
        if (env.hasKeys()) send({ t: "here", here: true });
        for (const q of queue.drain()) send(q);
        if (i.host === "settings") env.watchContentHeight(reportHeight);
        ready();
        return;
      }
      case "msg": {
        const re = m["re"];
        if (typeof re === "number") {
          const pending = requests.get(re);
          if (pending === void 0) return;
          requests.delete(re);
          if (m["error"] !== void 0) pending.reject(toError(m["error"]));
          else pending.resolve(m["data"] ?? null);
          return;
        }
        const msg = m["data"] ?? null;
        if (messages.size === 0) {
          if (early.length < EARLY_MESSAGES) early.push(msg);
        } else messages.emit(msg);
        return;
      }
      case "theme": {
        const t = m;
        theme = { name: t.name, scheme: t.scheme, colors: t.colors, mono: t.mono };
        if (env.root !== null) apply(env.root, theme);
        themes.emit(theme);
        return;
      }
      case "host": {
        if (typeof m["kind"] === "string") host = m["kind"];
        size = { width: Number(m["width"]), height: Number(m["height"]) };
        resizes.emit(size);
        return;
      }
      case "keys": {
        keys = { app: m["app"] ?? [], declared: m["declared"] ?? [], ...m["bold"] ? { bold: m["bold"] } : {} };
        return;
      }
      case "state": {
        const next = m["backend"] === "down" ? "down" : "up";
        if (next === backend) return;
        backend = next;
        backends.emit(next);
        if (next === "down") wentDown = true;
        else if (wentDown) {
          wentDown = false;
          reconnects.emit();
        }
        if (next === "down") {
          for (const table of [requests, posts]) {
            for (const [id, p] of table) {
              table.delete(id);
              p.reject(new AgentloftError("unavailable", "the plugin stopped before it answered", { reason: "backendDown" }));
            }
          }
        }
        return;
      }
      case "esc": {
        send({ t: "esc", handled: escape() });
        return;
      }
      case "shownTab": {
        const terminal = m["terminal"];
        if (terminal !== null && typeof terminal !== "number" || terminal === shownTab) return;
        shownTab = terminal;
        shownTabs.emit(shownTab);
        return;
      }
      case "file": {
        if (typeof m["line"] === "number") side.line(m["line"]);
        return;
      }
      case "bytes":
        side.bytesChanged();
        return;
      case "change": {
        if (typeof m["text"] === "string" && typeof m["at"] === "number") side.change(m["text"], m["at"]);
        return;
      }
      case "flush": {
        if (typeof m["id"] === "number") side.flush(m["id"]);
        return;
      }
      case "notes": {
        const notes = Array.isArray(m["notes"]) ? m["notes"] : null;
        if (init?.file !== void 0) side.notes(notes);
        else item.notes(notes);
        return;
      }
      case "toNote": {
        if (typeof m["id"] === "number") (init?.file !== void 0 ? side : item).reveal(m["id"]);
        return;
      }
      case "read": {
        const pending = typeof m["id"] === "number" ? reads.get(m["id"]) : void 0;
        if (pending === void 0) return;
        if (typeof m["text"] === "string") {
          if (typeof m["at"] === "number") side.read(m["text"], m["at"]);
          pending.resolve(m["text"]);
        } else if (m["bytes"] instanceof ArrayBuffer) pending.resolve(typeof m["type"] === "string" ? new Blob([m["bytes"]], { type: m["type"] }) : new Uint8Array(m["bytes"]));
        else if (Array.isArray(m["there"])) pending.resolve(m["there"]);
        else pending.reject(toError(m["error"] ?? { code: "failed", message: "the file could not be read" }));
        return;
      }
      case "drag": {
        const { n, x, y } = m;
        const target = targets.at(-1);
        if (typeof n !== "number" || typeof x !== "number" || typeof y !== "number") {
          target?.left();
          return;
        }
        let folder = null;
        try {
          folder = target?.over(x, y);
        } finally {
          send({ t: "place", n, folder: typeof folder === "string" ? folder : null });
        }
        return;
      }
      case "dropped": {
        const { paths, folder } = m;
        if (Array.isArray(paths) && typeof folder === "string") targets.at(-1)?.dropped?.(paths, folder);
        return;
      }
      case "progress": {
        const { id, sent, total } = m;
        if (typeof id === "number" && typeof sent === "number" && typeof total === "number") uploads.get(id)?.heard?.({ sent, total });
        return;
      }
      case "used":
        return send({ t: "heard" });
      case "done": {
        const id = m["id"];
        if (typeof id !== "number") return;
        const up = uploads.get(id);
        if (up !== void 0) {
          if (m["error"] !== void 0) up.reject(toError(m["error"]));
          else up.resolve({ paths: m["paths"] ?? [] });
          return;
        }
        const table = acts.has(id) ? acts : posts;
        const pending = table.get(id);
        if (pending === void 0) return;
        table.delete(id);
        if (m["error"] !== void 0) pending.reject(toError(m["error"]));
        else pending.resolve(typeof m["path"] === "string" ? m["path"] : void 0);
        return;
      }
    }
  };
  env.onWindowMessage((event) => {
    if (event.source === env.parent) {
      const d2 = event.data;
      if (port !== null || d2 === null || typeof d2 !== "object" || d2.type !== "al-port") return;
      if (seen === null || d2.nonce !== seen.nonce) return;
      const p = event.ports[0];
      if (p === void 0) return;
      port = p;
      p.onmessage = (e) => onPort(e.data);
      p.start?.();
      return;
    }
    const d = event.data;
    if (d === null || typeof d !== "object" || d.type !== "al-link" || typeof d.href !== "string") return;
    if (env.isOwnFrame(event.source) && env.hasGesture()) {
      void view2.openUrl(d.href).catch(() => {
      });
    }
  });
  env.onKeyDown((e) => {
    if (e.code === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      if (escape()) {
        e.preventDefault();
        return;
      }
      if (init !== null) send({ t: "esc", handled: false });
      return;
    }
    if (init === null) return;
    const app = find(keys.app, e);
    if (app !== void 0) {
      e.preventDefault();
      e.stopPropagation();
      if (keys.bold !== void 0 && matches(keys.bold, e)) {
        if (e.repeat !== true) boldHere = side.bold();
      } else boldHere = false;
      if (!boldHere) send({ t: "key", chord: app });
      return;
    }
    if (init.file !== void 0 && find(SAVE_KEYS, e) !== void 0 && side.save()) {
      e.preventDefault();
      return;
    }
    const declared = find(keys.declared, e);
    if (declared !== void 0) keyHandlers.emit(declared, e);
  });
  env.onPress((picks) => {
    if (init?.upload === true) send({ t: picks ? "picks" : "acted" });
  });
  env.onDrag(() => {
    if (init?.drop !== true || targets.length === 0) return false;
    send({ t: "drag" });
    return true;
  });
  env.onLeave(() => {
    side.leave();
    item.tell();
  });
  env.onKeys((here) => {
    if (init !== null) send({ t: "here", here });
  });
  const act = async (a) => void await acted(a.kind, (id) => ({ t: "act", id, act: a }));
  const acted = (what, message) => {
    const ms = ACT_TIMEOUT;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        acts.delete(id);
        out({ t: "cancel", id }, 0).catch(() => {
        });
        reject(new AgentloftError("timeout", `${what} had no answer in ${ms} ms`));
      }, ms);
      timer.unref?.();
      const end = () => {
        acts.delete(id);
        clearTimeout(timer);
      };
      acts.set(id, {
        resolve: (path) => {
          end();
          resolve(path);
        },
        reject: (e) => {
          end();
          reject(e);
        }
      });
      out(message(id), 0).catch((e) => {
        end();
        reject(e);
      });
    });
  };
  function waitFor(table, what, message, options, wrap) {
    let text;
    let bytes;
    let ms;
    try {
      ;
      ({ text, bytes } = check(message, what));
      ms = deadline(options);
    } catch (e) {
      return Promise.reject(e);
    }
    if (init !== null && backend === "down") {
      return Promise.reject(new AgentloftError("unavailable", "the plugin is not running; try again when it is back", { reason: "backendDown" }));
    }
    return pend(table, what, ms, options?.signal, (id) => wrap(JSON.parse(text), id), bytes);
  }
  function pend(table, what, ms, signal, message, bytes, dropped = () => {
  }) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const end = () => {
        table.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        end();
        dropped(id);
        reject(new AgentloftError("cancelled", `${what} was aborted`));
      };
      const timer = setTimeout(() => {
        end();
        dropped(id);
        reject(new AgentloftError("timeout", `${what} had no answer in ${ms} ms`));
      }, ms);
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      table.set(id, {
        resolve: (v) => {
          end();
          resolve(v);
        },
        reject: (e) => {
          end();
          reject(e);
        }
      });
      out(message(id), bytes).catch((e) => {
        end();
        reject(e);
      });
    });
  }
  const ask = (what, m, options, usual = DEFAULT_TIMEOUT) => {
    let ms;
    try {
      ms = deadline({ timeoutMs: options?.timeoutMs ?? usual });
    } catch (e) {
      return Promise.reject(e);
    }
    const drop = (id) => void out({ t: "cancel", id }, 0).catch(() => {
    });
    return pend(reads, what, ms, options?.signal, (id) => ({ ...m, id }), 0, drop);
  };
  const side = fileSide({
    info: () => init.file,
    ask,
    acted: (what, m) => acted(what, (id) => ({ ...m, id })),
    send: (m) => init !== null && send(m)
  });
  const item = notesSide(
    (m) => void out(m, 0).catch(() => {
    }),
    ({ start, end, quote }) => ({ start, end, quote: quote.slice(0, MAX_QUOTE) })
  );
  const view2 = {
    ready: readyPromise,
    get host() {
      return need(host, "host");
    },
    get size() {
      return need(size, "size");
    },
    get params() {
      return need(init ?? void 0, "params").params;
    },
    get from() {
      return pageFrom(need(init ?? void 0, "from").from);
    },
    get theme() {
      return need(theme, "theme");
    },
    get backend() {
      return backend;
    },
    get reveal() {
      return need(init ?? void 0, "reveal").reveal;
    },
    get file() {
      return need(init ?? void 0, "file").file === void 0 ? void 0 : side.file;
    },
    takeNotes: item.take,
    post(message, options) {
      return waitFor(posts, "view.post", message, options, (data, id) => ({ t: "msg", data, post: id })).then(() => {
      });
    },
    request(message, options) {
      return waitFor(requests, "view.request", message, options, (data, id) => ({ t: "msg", data, req: id }));
    },
    onMessage(handler) {
      const r = messages.add(handler);
      for (const m of early.splice(0)) messages.emit(m);
      return r;
    },
    onResize: (h) => resizes.add(h),
    onTheme: (h) => themes.add(h),
    onBackend: (h) => backends.add(h),
    onReconnect: (h) => reconnects.add(h),
    setDirty(dirty) {
      void out({ t: "dirty", dirty: dirty === true }, 0).catch(() => {
      });
    },
    onShownTab(handler) {
      const r = shownTabs.add(handler);
      if (shownTab !== void 0) handler(shownTab);
      return r;
    },
    onKey: (h) => keyHandlers.add(h),
    onEscape: (h) => escapes.add(h),
    takeDrops(target) {
      targets.push(target);
      const dispose = () => {
        targets = targets.filter((t) => t !== target);
      };
      return { dispose, [Symbol.dispose]: dispose };
    },
    openUrl(url) {
      let u;
      try {
        u = new URL(url);
      } catch {
        return Promise.reject(new AgentloftError("badParams", `openUrl: "${url}" is not a URL`));
      }
      if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "mailto:" || u.username !== "" || u.password !== "") {
        return Promise.reject(new AgentloftError("badParams", "openUrl: only http and https pages, without a user or password, and mail addresses"));
      }
      return act({ kind: "open", url: u.href });
    },
    copy(text) {
      if (typeof text !== "string") return Promise.reject(new AgentloftError("badParams", "copy: text must be a string"));
      if (new TextEncoder().encode(text).length > MAX_MESSAGE) {
        return Promise.reject(new AgentloftError("limited", "copy: at most 1 MiB of text", { reason: "tooBig" }));
      }
      return act({ kind: "copy", text });
    },
    blobUrl(ref) {
      return blobUrl(need(init ?? void 0, "blobUrl").blob, ref);
    },
    blobs: {
      async put(data, options) {
        await readyPromise;
        return putBlob(env.fetch, init.blob, data, options);
      }
    },
    sendToAgent(options) {
      const text = options?.text;
      const typed = options?.typed;
      const to = options?.to;
      if (text !== void 0 && typeof text !== "string") {
        return Promise.reject(new AgentloftError("badParams", "sendToAgent: text must be a string"));
      }
      if (text !== void 0 && new TextEncoder().encode(text).length > MAX_SEND) {
        return Promise.reject(new AgentloftError("limited", "sendToAgent: at most 64 KiB of text", { reason: "tooBig" }));
      }
      if (to !== void 0 && !(Number.isSafeInteger(to) && to > 0)) {
        return Promise.reject(new AgentloftError("badParams", "sendToAgent: to is an agent's terminal"));
      }
      if (typed !== void 0) {
        if (typeof typed !== "string") return Promise.reject(new AgentloftError("badParams", "sendToAgent: typed must be a string"));
        if (text === void 0) return Promise.reject(new AgentloftError("badParams", "sendToAgent: a typed line goes with text"));
        const fault = typedFault(typed);
        if (fault !== null) return Promise.reject(new AgentloftError("badParams", `sendToAgent: ${fault}`));
      }
      return act({
        kind: "sendToAgent",
        ...text === void 0 ? {} : { text },
        ...typed === void 0 ? {} : { typed },
        ...to === void 0 ? {} : { to }
      });
    },
    get canUpload() {
      return need(init ?? void 0, "canUpload").upload === true;
    },
    upload(files, options) {
      const bad2 = (why) => Promise.reject(new AgentloftError("badParams", `upload: ${why}`));
      if (typeof options?.folder !== "string") return bad2('folder is a folder of the project, or "" for its own');
      const items = [];
      for (const f of files) {
        const file = f instanceof File ? f : f?.file;
        if (!(file instanceof File)) return bad2("files are those the person chose, each a File or { file, path }");
        const path = f instanceof File ? f.webkitRelativePath || f.name : f.path;
        if (typeof path !== "string" || path === "") return bad2("a file has no path");
        items.push({ path, file });
      }
      const { folder, onProgress: heard, signal } = options;
      const cancelled = () => new AgentloftError("cancelled", "the upload was cancelled");
      if (signal?.aborted) return Promise.reject(cancelled());
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const end = () => {
          uploads.delete(id);
          signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
          end();
          out({ t: "cancel", id }, 0).catch(() => {
          });
          reject(cancelled());
        };
        const failed = (e) => {
          end();
          reject(e);
        };
        signal?.addEventListener("abort", abort, { once: true });
        uploads.set(id, { heard, reject: failed, resolve: (v) => (end(), resolve(v)) });
        out({ t: "upload", id, folder, files: items }, 0).catch(failed);
      });
    }
  };
  if (seen !== null) env.parent.postMessage({ type: "al-ready", nonce: seen.nonce }, "*");
  return view2;
}
function pageFrom(from2) {
  const p = from2.principal;
  const access = p.kind === "owner" ? "owner" : p.kind === "guest" ? p.access : "read";
  return { access, client: from2.client ?? 0 };
}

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

// view/src/notes.ts
var FLASH = 900;
var NAMES = { note: "al-note", writing: "al-note-writing", flash: "al-note-flash" };
var NUMBERS = "al-note-numbers";
var NO_TEXT = /* @__PURE__ */ new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "TEXTAREA", "SELECT", "IFRAME", "OBJECT", "SVG", "MATH"]);
function readText(pieces2, all = false) {
  const out = [];
  const raw = [];
  const put = (c, at) => {
    out.push(c);
    raw.push(at);
  };
  const lineEnd = (at) => {
    while (out.at(-1) === " ") {
      out.pop();
      raw.pop();
    }
    put("\n", at);
  };
  for (const p of pieces2) {
    if (!p.shown && !all) continue;
    if (p.newLine && out.length > 0 && out.at(-1) !== "\n") lineEnd(p.base);
    for (let i = 0; i < p.text.length; i++) {
      const c = p.text[i];
      const at = p.base + i;
      if (p.keeps === "all" || !/[ \t\n\r\f]/.test(c)) put(c, at);
      else if (c === "\n" && p.keeps === "lines") lineEnd(at);
      else if (out.length > 0 && !/[ \n]/.test(out.at(-1))) put(" ", at);
    }
  }
  return { text: out.join(""), raw };
}
function from(raw, at) {
  let a = 0;
  let b = raw.length;
  while (a < b) {
    const m = a + b >> 1;
    if (raw[m] < at) a = m + 1;
    else b = m;
  }
  return a;
}
function passage(t, start, end) {
  let a = from(t.raw, start);
  let b = from(t.raw, end);
  while (a < b && /\s/.test(t.text[a])) a++;
  while (b > a && /\s/.test(t.text[b - 1])) b--;
  if (a >= b) return null;
  return { start: t.raw[a], end: t.raw[b - 1] + 1, quote: beginning(t.text.slice(a, b)) };
}
function beginning(s) {
  if (s.length <= MAX_QUOTE) return s;
  const cut = s.slice(0, MAX_QUOTE);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}
function anchor(t, n) {
  const { quote } = n;
  if (quote === "") return null;
  const near = from(t.raw, n.start);
  let at = near;
  if (!t.text.startsWith(quote, near)) {
    const before = t.text.lastIndexOf(quote, near);
    const after = t.text.indexOf(quote, near);
    if (before < 0 && after < 0) return null;
    at = before < 0 || after >= 0 && after - near < near - before ? after : before;
  }
  const start = t.raw[at];
  const said = t.raw[at + quote.length - 1] + 1;
  const end = quote.length < MAX_QUOTE - 1 ? said : Math.min(Math.max(said, start + n.end - n.start), t.raw.at(-1) + 1);
  return { start, end, quote };
}
function pieces(root) {
  const out = [];
  let base = 0;
  let newLine = false;
  const walk = (el, above) => {
    if (NO_TEXT.has(el.tagName.toUpperCase()) || el.classList.contains(NUMBERS)) return;
    if (el.tagName === "BR") return void (newLine = true);
    const style = getComputedStyle(el);
    const shown = above && style.display !== "none" && (el.checkVisibility?.() ?? true);
    const line = !style.display.startsWith("inline") && style.display !== "contents";
    const space = style.whiteSpace;
    const keeps = space === "pre-line" ? "lines" : space.startsWith("pre") || space === "break-spaces" ? "all" : "none";
    newLine ||= line;
    for (const c of el.childNodes) {
      if (c instanceof Element) walk(c, shown);
      else if (c instanceof Text) {
        const text = c.data;
        out.push({ node: c, text, base, shown, newLine, keeps });
        base += text.length;
        if (/\S/.test(text)) newLine = false;
      }
    }
    newLine ||= line;
  };
  walk(root, true);
  return out;
}
function textNotes(view2, root) {
  let notes = null;
  const places = /* @__PURE__ */ new Map();
  const drawn = /* @__PURE__ */ new Map();
  let nodes = [];
  let ends = [];
  let shown = { text: "", raw: [] };
  let flashing = null;
  let flashEnds;
  let dragging = false;
  let told = "null";
  let toldPlaces = "";
  let frame = 0;
  let stale = false;
  let reports = null;
  const life = new AbortController();
  const sheet = new CSSStyleSheet();
  const numbers = document.createElement("div");
  numbers.className = NUMBERS;
  numbers.setAttribute("aria-hidden", "true");
  const rangeOf = (p) => {
    const at = (place2) => nodes[from(ends, place2 + 1)];
    const a = at(p.start);
    const b = at(p.end - 1);
    if (!a || !b) return null;
    const range = document.createRange();
    range.setStart(a.node, Math.min(p.start - a.base, a.node.length));
    range.setEnd(b.node, Math.min(p.end - b.base, b.node.length));
    return range;
  };
  const placeOf = (container, offset) => {
    const own = nodes.find((n) => n.node === container);
    if (own) return own.base + offset;
    const point = document.createRange();
    point.setStart(container, offset);
    const next = nodes.find((n) => point.comparePoint(n.node, 0) >= 0);
    return next ? next.base : ends.at(-1) ?? 0;
  };
  const boxOf = (range) => {
    const rects = range.getClientRects();
    const first = rects[0] ?? range.getBoundingClientRect();
    const all = range.getBoundingClientRect();
    return { left: Math.round(first.left), top: Math.round(all.top), bottom: Math.round(all.bottom) };
  };
  const read = () => {
    nodes = pieces(root);
    ends = nodes.map((n) => n.base + n.text.length);
    shown = readText(nodes);
    drawn.clear();
    let every = null;
    const now = [];
    for (const n of notes ?? []) {
      const was = (n.number === 0 ? void 0 : places.get(n.id)) ?? n;
      const seen = anchor(shown, was);
      const at = seen ?? anchor(every ??= readText(nodes, true), was);
      if (at) places.set(n.id, at);
      const range = seen && rangeOf(seen);
      if (range) drawn.set(n.id, range);
      if (n.number !== 0) now.push(at ? { id: n.id, ...at } : { id: n.id, gone: true });
    }
    const text = JSON.stringify(now);
    if (text !== toldPlaces) {
      toldPlaces = text;
      reports?.moved(now);
    }
    mark();
  };
  const mark = () => {
    const of = (want) => (notes ?? []).filter(want).flatMap((n) => drawn.get(n.id) ?? []);
    const groups = {
      note: of((n) => n.number !== 0 && n.id !== flashing),
      writing: of((n) => n.number === 0),
      flash: of((n) => n.number !== 0 && n.id === flashing)
    };
    const list = (notes ?? []).filter((n) => n.number !== 0 && drawn.has(n.id));
    const buttons = list.map((n) => {
      const b = document.createElement("button");
      b.type = "button";
      b.tabIndex = -1;
      b.textContent = String(n.number);
      b.title = `Note ${n.number}`;
      b.dataset["note"] = String(n.id);
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => reports?.pressed(n.id));
      return b;
    });
    const lines = [];
    for (const [kind, ranges] of Object.entries(groups)) {
      if (typeof Highlight === "function" && CSS.highlights) CSS.highlights.set(NAMES[kind], new Highlight(...ranges));
      else for (const r of ranges) for (const box of r.getClientRects()) lines.push(line(kind, box));
    }
    numbers.replaceChildren(...lines, ...buttons);
    if (notes === null) numbers.remove();
    else if (numbers.parentElement !== root) {
      if (getComputedStyle(root).position === "static") root.style.position = "relative";
      root.append(numbers);
    }
    place();
  };
  const line = (kind, box) => {
    const el = document.createElement("i");
    el.dataset["kind"] = kind;
    el.dataset["box"] = JSON.stringify([box.left, box.top, box.width, box.height]);
    return el;
  };
  const place = () => {
    if (!numbers.isConnected) return;
    const zero = numbers.getBoundingClientRect();
    const text = root.getBoundingClientRect().left + root.clientLeft + (parseFloat(getComputedStyle(root).paddingLeft) || 0);
    let last = -Infinity;
    const at = [...numbers.querySelectorAll("button")].map((b) => ({ b, top: drawn.get(Number(b.dataset["note"]))?.getClientRects()[0]?.top }));
    for (const { b, top } of at.toSorted((x, y) => (x.top ?? 0) - (y.top ?? 0))) {
      b.hidden = top === void 0;
      if (top === void 0) continue;
      last = Math.max(top + 2, last + 19);
      const left = Math.max(root.getBoundingClientRect().left + root.clientLeft + 2, text - 30);
      b.style.translate = `${left - zero.left}px ${last - zero.top}px`;
    }
    for (const el of numbers.querySelectorAll("i")) {
      const box = el.dataset["box"];
      if (box === void 0) continue;
      const [left, top, width, height] = JSON.parse(box);
      Object.assign(el.style, { translate: `${left - zero.left}px ${top - zero.top}px`, width: `${width}px`, height: `${height}px` });
      delete el.dataset["box"];
    }
  };
  const look = () => {
    if (notes === null) return;
    let got = null;
    const writing = notes.find((n) => n.number === 0);
    if (writing) {
      const range = drawn.get(writing.id);
      const at = places.get(writing.id);
      if (range && at) got = { passage: at, box: boxOf(range) };
    } else {
      const s = document.getSelection();
      if (!dragging && s !== null && s.rangeCount > 0 && !s.isCollapsed) {
        const r = s.getRangeAt(0);
        const p = r.intersectsNode(root) ? passage(shown, placeOf(r.startContainer, r.startOffset), placeOf(r.endContainer, r.endOffset)) : null;
        const range = p && rangeOf(p);
        if (range) got = { passage: p, box: boxOf(range) };
      }
    }
    const text = JSON.stringify(got);
    if (text === told) return;
    told = text;
    reports?.selected(got?.passage ?? null, got?.box);
  };
  const soon = (anew = false) => {
    stale ||= anew;
    if (frame !== 0 || notes === null) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (notes === null) return;
      if (stale) read();
      else place();
      stale = false;
      look();
    });
  };
  const style = () => {
    const { accent, "accent-fg": on2, focus } = view2.theme.colors;
    const under = (kind, rule) => `::highlight(${NAMES[kind]}){${rule}}
.${NUMBERS} i[data-kind=${kind}]{${rule.replace("text-decoration:underline", "border-bottom:solid")}}`;
    sheet.replaceSync(`
      ${under("note", `background-color:color-mix(in srgb,${accent} 26%,transparent);text-decoration:underline 2px ${accent}`)}
      ${under("writing", `background-color:color-mix(in srgb,${accent} 34%,transparent)`)}
      ${under("flash", `background-color:color-mix(in srgb,${accent} 55%,transparent);text-decoration:underline 2px ${focus}`)}
      .${NUMBERS}{position:absolute;top:0;left:0;width:0;height:0;margin:0;padding:0;user-select:none;-webkit-user-select:none}
      .${NUMBERS} i{position:absolute;top:0;left:0;box-sizing:border-box;pointer-events:none}
      .${NUMBERS} button{position:absolute;top:0;left:0;display:inline-grid;place-items:center;box-sizing:border-box;min-width:17px;height:17px;margin:0;padding:0 4px;border:0;border-radius:9px;font:700 10.5px/1 var(--al-font-ui,system-ui,sans-serif);color:${on2};background:${accent};cursor:pointer}
      .${NUMBERS} button[hidden]{display:none}
      @media (forced-colors:active){.${NUMBERS} button{border:1px solid ButtonText}}
    `);
  };
  const { signal } = life;
  const on = (target, type, run, capture = false) => target.addEventListener(type, run, { signal, passive: true, capture });
  on(document, "pointerdown", (e) => e.button === 0 && (dragging = true), true);
  for (const type of ["pointerup", "pointercancel", "blur"]) {
    on(window, type, () => {
      if (!dragging) return;
      dragging = false;
      soon();
    }, true);
  }
  on(document, "selectionchange", () => soon());
  on(document, "scroll", () => soon(), true);
  on(window, "resize", () => soon());
  const sizes = new ResizeObserver(() => soon());
  sizes.observe(root);
  const changes = new MutationObserver((list) => {
    const own = (n) => n === numbers || numbers.contains(n);
    if (list.some((m) => !own(m.target) && (m.type !== "childList" || [...m.addedNodes, ...m.removedNodes].some((n) => n !== numbers)))) soon(true);
  });
  changes.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "open", "class", "style"] });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  let themes = null;
  void view2.ready.then(() => {
    if (signal.aborted) return;
    style();
    themes = view2.onTheme(style);
  });
  reports = view2.takeNotes({
    show(list) {
      const have = new Set(list?.map((n) => n.id));
      for (const id of places.keys()) if (!have.has(id) || id === 0) places.delete(id);
      if (notes === null) told = "null";
      const added = notes?.some((n) => n.number === 0) && list?.some((n) => n.number !== 0 && !notes?.some((x) => x.id === n.id));
      notes = list;
      if (added) document.getSelection()?.removeAllRanges();
      if (list === null) {
        cancelAnimationFrame(frame);
        frame = 0;
        drawn.clear();
        mark();
        return;
      }
      soon(true);
    },
    reveal(id) {
      const at = places.get(id);
      const node = at && rangeOf(at)?.startContainer.parentElement;
      if (!node) return;
      for (let d = node.closest("details:not([open])"); d; d = node.closest("details:not([open])")) d.open = true;
      node.scrollIntoView({ block: "center" });
      clearTimeout(flashEnds);
      flashing = id;
      soon(true);
      flashEnds = setTimeout(() => {
        flashing = null;
        if (notes !== null) mark();
      }, FLASH);
    }
  });
  const dispose = () => {
    if (signal.aborted) return;
    life.abort();
    cancelAnimationFrame(frame);
    clearTimeout(flashEnds);
    sizes.disconnect();
    changes.disconnect();
    themes?.dispose();
    reports?.dispose();
    notes = null;
    drawn.clear();
    mark();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
  };
  return { dispose, [Symbol.dispose]: dispose };
}

// view/src/index.ts
var NO_ACT = /* @__PURE__ */ new Set(["Escape", "Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn"]);
var view = createView({
  hash: location.hash,
  parent: window.parent,
  root: document.documentElement,
  fetch: (url, init) => fetch(url, init),
  onWindowMessage: (listener) => window.addEventListener(
    "message",
    (e) => listener({ source: e.source, data: e.data, ports: e.ports })
  ),
  onKeyDown: (listener) => window.addEventListener("keydown", (e) => listener(e), { capture: true }),
  // The frame is on another origin, so only the page can measure itself. It measures its content, not a box: the
  // document's scroll height never drops below the frame's, and a body set to `height: 100%` is the frame, so either
  // would let a card only grow (or, with the body's margins, grow every frame).
  isOwnFrame: (source) => {
    for (let i = 0; i < window.frames.length; i++) if (window.frames[i] === source) return true;
    return false;
  },
  onPress: (listener) => {
    window.addEventListener("pointerdown", (e) => e.isTrusted && listener(false), { capture: true });
    window.addEventListener("keydown", (e) => e.isTrusted && !NO_ACT.has(e.key) && listener(false), { capture: true });
    window.addEventListener(
      "click",
      (e) => {
        const at = e.composedPath()[0];
        if (at instanceof HTMLInputElement && at.type === "file") listener(true);
      },
      { capture: true }
    );
  },
  onDrag: (listener) => guardDrops(window, listener),
  hasGesture: () => navigator.userActivation?.isActive === true,
  onLeave: (listener) => {
    window.addEventListener("blur", listener);
    window.addEventListener("pagehide", listener);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") listener();
    });
  },
  onKeys: (listener) => {
    window.addEventListener("focus", () => listener(true));
    window.addEventListener("blur", () => listener(false));
  },
  hasKeys: () => document.hasFocus(),
  watchContentHeight: (listener) => {
    const measure = () => {
      const body = document.body;
      if (body === null) return;
      const range = document.createRange();
      range.selectNodeContents(body);
      const px = (el, side) => el === null ? 0 : parseFloat(getComputedStyle(el)[side]) || 0;
      let last = body.lastElementChild;
      while (last !== null && getComputedStyle(last).display === "none") last = last.previousElementSibling;
      const below = px(last, "marginBottom") + px(body, "paddingBottom") + px(body, "borderBottomWidth") + px(body, "marginBottom");
      listener(range.getBoundingClientRect().bottom + window.scrollY + below);
    };
    let queued = false;
    const soon = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        measure();
      });
    };
    const sizes = new ResizeObserver(soon);
    const watch = () => {
      const body = document.body;
      if (body === null) return;
      sizes.observe(body);
      for (const child of body.children) sizes.observe(child);
      new MutationObserver((changes) => {
        for (const c of changes) for (const n of c.addedNodes) if (n.parentNode === body && n instanceof Element) sizes.observe(n);
        soon();
      }).observe(body, { childList: true, subtree: true, characterData: true, attributes: true });
      soon();
    };
    if (document.body !== null) watch();
    else document.addEventListener("DOMContentLoaded", watch, { once: true });
  }
});
function takeTextNotes(root) {
  return textNotes(view, root);
}
export {
  AgentloftError,
  takeTextNotes,
  view
};

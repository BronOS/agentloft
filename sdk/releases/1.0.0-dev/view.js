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

// view/src/file.ts
var HAND_OVER = 100;
var MAX_TEXT = 16 * 1024 * 1024;
var MAX_QUOTE = 4e3;
function fileSide(d) {
  let line;
  let at;
  let known;
  let typed;
  let timer;
  let unsaved = false;
  const lines = new Listeners();
  const changes = new Listeners();
  const bytes = new Listeners();
  let taker;
  let notes = null;
  let moved;
  let movedTimer;
  const tellMoved = () => {
    clearTimeout(movedTimer);
    movedTimer = void 0;
    if (moved === void 0) return;
    d.send({ t: "moved", notes: moved });
    moved = void 0;
  };
  const cut = (p) => {
    const { line: line2, column, endLine, endColumn, quote } = p;
    return { line: line2, column, endLine, endColumn, quote: quote.slice(0, MAX_QUOTE) };
  };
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
      return d.read("text", options);
    },
    bytes: (options) => d.read("bytes", options),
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
    takeNotes(page) {
      taker = page;
      d.send({ t: "takesNotes", on: true });
      page.show(notes);
      const mine = () => taker === page && notes !== null;
      const dispose = () => {
        if (taker !== page) return;
        tellMoved();
        taker = void 0;
        d.send({ t: "takesNotes", on: false });
      };
      return {
        selected(passage, at2) {
          if (!mine()) return;
          d.send({ t: "selected", passage: passage && cut(passage), ...passage && at2 ? { at: { left: at2.left, top: at2.top, bottom: at2.bottom } } : {} });
        },
        moved(list) {
          if (!mine()) return;
          moved = list.map((n) => "gone" in n ? { id: n.id, gone: true } : { id: n.id, ...cut(n) });
          movedTimer ??= setTimeout(tellMoved, HAND_OVER);
        },
        pressed(id) {
          if (mine()) d.send({ t: "pressed", id });
        },
        dispose,
        [Symbol.dispose]: dispose
      };
    }
  };
  return {
    file,
    begin: (l) => void (line = l),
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
    notes(list) {
      tellMoved();
      notes = list;
      taker?.show(list);
    },
    reveal: (id) => taker?.reveal(id),
    flush(id) {
      handOver();
      tellMoved();
      d.send({ t: "flushed", id });
    },
    leave() {
      handOver();
      tellMoved();
      if (unsaved) saveNow(false);
    },
    save() {
      if (at === void 0 || d.info().readOnly) return false;
      saveNow(true);
      return true;
    }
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
  let targets = [];
  let ready;
  const readyPromise = new Promise((r) => ready = r);
  const send = (m) => port.postMessage(m);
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
        side.begin(i.file?.line);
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
        keys = { app: m["app"] ?? [], declared: m["declared"] ?? [] };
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
        const { notes } = m;
        side.notes(Array.isArray(notes) ? notes : null);
        return;
      }
      case "toNote": {
        if (typeof m["id"] === "number") side.reveal(m["id"]);
        return;
      }
      case "read": {
        const pending = typeof m["id"] === "number" ? reads.get(m["id"]) : void 0;
        if (pending === void 0) return;
        if (typeof m["text"] === "string") {
          if (typeof m["at"] === "number") side.read(m["text"], m["at"]);
          pending.resolve(m["text"]);
        } else if (m["bytes"] instanceof ArrayBuffer) pending.resolve(new Uint8Array(m["bytes"]));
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
        else pending.resolve();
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
      send({ t: "key", chord: app });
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
  env.onLeave(() => side.leave());
  env.onKeys((here) => {
    if (init !== null) send({ t: "here", here });
  });
  const act = (a) => {
    const ms = ACT_TIMEOUT;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        acts.delete(id);
        out({ t: "cancel", id }, 0).catch(() => {
        });
        reject(new AgentloftError("timeout", `${a.kind} had no answer in ${ms} ms`));
      }, ms);
      timer.unref?.();
      const end = () => {
        acts.delete(id);
        clearTimeout(timer);
      };
      acts.set(id, {
        resolve: () => {
          end();
          resolve();
        },
        reject: (e) => {
          end();
          reject(e);
        }
      });
      out({ t: "act", id, act: a }, 0).catch((e) => {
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
  const read = (form, options) => {
    let ms;
    try {
      ms = deadline(options);
    } catch (e) {
      return Promise.reject(e);
    }
    const drop = (id) => void out({ t: "cancel", id }, 0).catch(() => {
    });
    return pend(reads, `view.file.${form}`, ms, options?.signal, (id) => ({ t: "read", id, form }), 0, drop);
  };
  const side = fileSide({ info: () => init.file, read, send: (m) => init !== null && send(m) });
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
      if (u.protocol !== "https:" && u.protocol !== "http:" || u.username !== "" || u.password !== "") {
        return Promise.reject(new AgentloftError("badParams", "openUrl: only http and https pages, without a user or password"));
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
      const bad = (why) => Promise.reject(new AgentloftError("badParams", `upload: ${why}`));
      if (typeof options?.folder !== "string") return bad('folder is a folder of the project, or "" for its own');
      const items = [];
      for (const f of files) {
        const file = f instanceof File ? f : f?.file;
        if (!(file instanceof File)) return bad("files are those the person chose, each a File or { file, path }");
        const path = f instanceof File ? f.webkitRelativePath || f.name : f.path;
        if (typeof path !== "string" || path === "") return bad("a file has no path");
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
function pageFrom(from) {
  const p = from.principal;
  const access = p.kind === "owner" ? "owner" : p.kind === "guest" ? p.access : "read";
  return { access, client: from.client ?? 0 };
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
export {
  AgentloftError,
  view
};

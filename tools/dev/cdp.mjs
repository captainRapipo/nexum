#!/usr/bin/env node
// Drives the local test build of Nexum (tools/dev/README.md) through the WebView2 DevTools
// protocol. Nothing here sends keyboard or mouse input to Windows or takes the focus: clicks
// are DOM clicks inside the page, screenshots come from the page's own surface.
//
// Usage: node tools/dev/cdp.mjs <command> [args] [--port 9333] [--timeout ms] [--settle ms]
//   wait                    wait until the app shell is ready (sidebar, fonts, no loader)
//   info                    page facts as JSON (viewport, DPR, fonts, scrollbars, user agent)
//   views                   the view ids this script can open
//   goto <view>             open a view by a DOM click on its sidebar row, wait until it is shown
//   press <view>            like goto, without waiting (to watch a transition)
//   shot <file.png>         screenshot of the page content as shown in the window
//   eval <expression>       evaluate JavaScript in the page, print the JSON result
//   click <css selector>    pointer press and release inside the page, at the centre of the element
//   hover <css selector>    pointer move inside the page to the centre of the element
//   dragmap [y,y,…]         what a press would do along horizontal lines of the page: move the
//                           window (drag area), reach a control, or nothing
//   draghandler             is Tauri's drag-area handler installed in the page?
//   media <feature> <value> emulate a CSS media feature (forced-colors active | none)
//
// `click` and `hover` are events inside the WebView (Input.dispatchMouseEvent): the real pointer
// does not move and no other window sees them. `click` refuses a point inside a window drag area:
// a press there starts the system's move loop, which follows the REAL pointer until a real click.
//
// Needs Node 22 or newer (global WebSocket and fetch). No npm packages.

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Sidebar label of every view (src-frontend/types.ts, VIEW_TITLES), in sidebar order. */
export const VIEWS = {
  dashboard: "Dashboard",
  sensors: "Sensors",
  system: "System",
  storage: "Storage",
  cooling: "Cooling",
  drivers: "Drivers",
  gaming: "Gaming",
  cleaner: "Clean caches",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = { port: 9333, timeout: 60000, settle: 1500 };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" || a === "--timeout" || a === "--settle") {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v < 0) throw new Error(`${a} needs a number`);
      opts[a.slice(2)] = v;
    } else {
      rest.push(a);
    }
  }
  return { opts, rest };
}

/** The app's page target. The DevTools port only listens on 127.0.0.1. */
async function findPage(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && /^https?:\/\/tauri\.localhost\//.test(t.url));
      if (page) return page;
      last = `targets: ${targets.map((t) => `${t.type} ${t.url}`).join(", ") || "none"}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(250);
  }
  throw new Error(`no Nexum page on DevTools port ${port} after ${timeoutMs} ms (${last})`);
}

async function connect(port, timeoutMs) {
  const page = await findPage(port, timeoutMs);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", () => fail(new Error("DevTools socket failed to open")), { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { ok, fail } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) fail(new Error(`${m.error.message} (${m.error.code})`));
      else ok(m.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const i = ++id;
      pending.set(i, { ok, fail });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  };
  return { page, send, evaluate, close: () => ws.close() };
}

/** What "ready" means: the shell is mounted, web fonts are loaded and no view is still loading. */
const READY = `(() => {
  const labels = ${JSON.stringify(Object.values(VIEWS))};
  const rows = [...document.querySelectorAll('button')].filter((b) => labels.some((l) => (b.title || '').startsWith(l)));
  const current = rows.find((b) => b.getAttribute('aria-current') === 'page');
  const loading = [...document.querySelectorAll('[role=status]')].some((s) => /^Loading /.test(s.textContent.trim()));
  return {
    ready: document.readyState === 'complete' && rows.length >= labels.length && !!current && !loading && document.fonts.status === 'loaded',
    readyState: document.readyState,
    navRows: rows.length,
    current: current ? current.title : null,
    loading,
    fonts: document.fonts.status,
  };
})()`;

async function waitReady(c, timeoutMs, want) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  let stable = 0;
  while (Date.now() < deadline) {
    state = await c.evaluate(READY);
    const ok = state.ready && (!want || (state.current ?? "").startsWith(want));
    stable = ok ? stable + 1 : 0;
    if (stable >= 3) return state;
    await sleep(150);
  }
  throw new Error(`the UI was not ready after ${timeoutMs} ms: ${JSON.stringify(state)}`);
}

const clickRow = (label) => `(() => {
  const b = [...document.querySelectorAll('button')].find((x) => (x.title || '').startsWith(${JSON.stringify(label)}) && x.textContent.trim().startsWith(${JSON.stringify(label)}));
  if (!b) return false;
  b.click();
  return true;
})()`;

/**
 * Tauri's own rule for "a press here moves the window" (tauri/src/window/scripts/drag.js, the
 * version in src-tauri/Cargo.lock), as an expression prefix that defines isDrag(element).
 */
const DRAG_RULE = `
  const CLICKABLE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']);
  const ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option']);
  const clickable = (el) => CLICKABLE.has(el.tagName)
    || (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false')
    || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1')
    || ROLES.has(el.getAttribute('role'));
  const pathOf = (el) => { const p = []; for (let n = el; n; n = n.parentNode || n.host) p.push(n); return p; };
  const isDrag = (el) => {
    const path = pathOf(el);
    for (const n of path) {
      if (!(n instanceof HTMLElement)) continue;
      const a = n.getAttribute('data-tauri-drag-region');
      if (clickable(n) && a === null) return false;
      if (a === null) continue;
      if (a === 'false') return false;
      if (a === 'deep') return true;
      if (a === '' || a === 'true') return n === path[0];
    }
    return false;
  };
  const control = (el) => { for (let n = el; n && n !== document.body; n = n.parentElement) if (n instanceof HTMLElement && clickable(n)) return n; return null; };
  const nameOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.textContent || '').trim().split(/\\s+/).join(' ').slice(0, 40) || el.tagName.toLowerCase();
`;

/** Centre of an element, and what a press at that point would hit. */
const pointOf = (selector) => `(() => {
  ${DRAG_RULE}
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return { error: 'no element matches ' + ${JSON.stringify(selector)} };
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  const top = document.elementFromPoint(x, y);
  return {
    x, y, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    name: nameOf(el),
    onTop: !!top && (top === el || el.contains(top)),
    topElement: top ? top.tagName.toLowerCase() + (top.className && typeof top.className === 'string' ? '.' + top.className.split(' ')[0] : '') : null,
    drag: !!top && isDrag(top),
    disabled: el.matches(':disabled'),
  };
})()`;

const dragMap = (ys) => `(() => {
  ${DRAG_RULE}
  const W = window.innerWidth;
  const lines = {};
  for (const y of ${JSON.stringify(ys)}) {
    const runs = [];
    for (let x = 1; x < W; x += 2) {
      const el = document.elementFromPoint(x, y);
      let what = 'nothing';
      if (el) {
        const c = control(el);
        what = isDrag(el) ? 'DRAG' : c ? 'control: ' + nameOf(c) : 'no drag';
      }
      const last = runs[runs.length - 1];
      if (last && last[2] === what) last[1] = x; else runs.push([x, x, what]);
    }
    lines['y=' + y] = runs.map(([a, b, w]) => a + '-' + b + '  ' + w);
  }
  return { viewport: [W, window.innerHeight], lines };
})()`;

const INFO = `(() => {
  const main = document.getElementById('nexum-main');
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll';
  document.body.appendChild(probe);
  const scrollbar = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  const fontOf = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).fontFamily : null; };
  return {
    url: location.href,
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio,
    inner: [window.innerWidth, window.innerHeight],
    outer: [window.outerWidth, window.outerHeight],
    visibility: document.visibilityState,
    hasFocus: document.hasFocus(),
    documentScroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, document.documentElement.clientWidth, document.documentElement.clientHeight],
    mainScroll: main ? [main.scrollWidth, main.scrollHeight, main.clientWidth, main.clientHeight] : null,
    classicScrollbarWidth: scrollbar,
    bodyFont: getComputedStyle(document.body).fontFamily,
    monoFont: fontOf('.font-mono'),
    fontsLoaded: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family + ' ' + f.weight + ' ' + f.style).sort(),
    fontsDeclared: document.fonts.size,
    activeElement: document.activeElement ? document.activeElement.tagName + (document.activeElement.id ? '#' + document.activeElement.id : '') : null,
    tauri: '__TAURI_INTERNALS__' in window,
  };
})()`;

async function main() {
  const { opts, rest } = parseArgs(process.argv.slice(2));
  const [cmd, arg] = rest;
  if (!cmd || cmd === "help") {
    console.log("commands: wait | info | views | goto <view> | press <view> | shot <file.png> | eval <expression> | click <selector> | hover <selector> | dragmap [y,…] | draghandler | media <feature> [value]");
    return;
  }
  if (cmd === "views") {
    console.log(Object.keys(VIEWS).join("\n"));
    return;
  }
  const c = await connect(opts.port, opts.timeout);
  try {
    await c.send("Runtime.enable");
    if (cmd === "wait") {
      const state = await waitReady(c, opts.timeout);
      if (opts.settle) await sleep(opts.settle);
      console.log(JSON.stringify(state));
    } else if (cmd === "info") {
      console.log(JSON.stringify(await c.evaluate(INFO), null, 2));
    } else if (cmd === "goto" || cmd === "press") {
      const label = VIEWS[arg];
      if (!label) throw new Error(`unknown view '${arg}'. Views: ${Object.keys(VIEWS).join(", ")}`);
      await waitReady(c, opts.timeout);
      if (!(await c.evaluate(clickRow(label)))) throw new Error(`no sidebar row for '${label}'`);
      if (cmd === "press") return;
      const state = await waitReady(c, opts.timeout, label);
      if (opts.settle) await sleep(opts.settle);
      console.log(JSON.stringify(state));
    } else if (cmd === "shot") {
      if (!arg) throw new Error("shot needs a file name");
      const file = resolve(arg);
      mkdirSync(dirname(file), { recursive: true });
      const r = await c.send("Page.captureScreenshot", { format: "png", fromSurface: true });
      const png = Buffer.from(r.data, "base64");
      writeFileSync(file, png);
      // PNG header: width and height are big-endian at bytes 16..23.
      console.log(JSON.stringify({ file, width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length }));
    } else if (cmd === "eval") {
      if (arg == null) throw new Error("eval needs an expression");
      console.log(JSON.stringify(await c.evaluate(arg), null, 2));
    } else if (cmd === "click" || cmd === "hover") {
      if (!arg) throw new Error(`${cmd} needs a CSS selector`);
      const at = await c.evaluate(pointOf(arg));
      if (at.error) throw new Error(at.error);
      if (cmd === "click") {
        if (at.drag) throw new Error(`refused: the point is inside a window drag area (a press would start a move loop on the real pointer): ${JSON.stringify(at)}`);
        if (!at.onTop) throw new Error(`refused: something else is on top of the element at its centre: ${JSON.stringify(at)}`);
        if (at.disabled) throw new Error(`refused: the element is disabled: ${JSON.stringify(at)}`);
      }
      const mouse = (type, extra = {}) => c.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "none", pointerType: "mouse", ...extra });
      await mouse("mouseMoved");
      if (cmd === "click") {
        await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
        await mouse("mouseReleased", { button: "left", buttons: 0, clickCount: 1 });
      }
      if (opts.settle) await sleep(opts.settle);
      console.log(JSON.stringify(at));
    } else if (cmd === "dragmap") {
      const ys = (arg ?? "2,16,26,40,50,60").split(",").map(Number).filter(Number.isFinite);
      console.log(JSON.stringify(await c.evaluate(dragMap(ys)), null, 2));
    } else if (cmd === "draghandler") {
      const doc = await c.send("Runtime.evaluate", { expression: "document" });
      const { listeners } = await c.send("DOMDebugger.getEventListeners", { objectId: doc.result.objectId });
      const down = listeners.filter((l) => l.type === "mousedown");
      await c.send("Debugger.enable");
      const tauri = [];
      for (const l of down) {
        const { scriptSource } = await c.send("Debugger.getScriptSource", { scriptId: l.scriptId });
        if (/data-tauri-drag-region/.test(scriptSource) && /start_dragging/.test(scriptSource) && /internal_toggle_maximize/.test(scriptSource)) tauri.push(l);
      }
      await c.send("Debugger.disable");
      console.log(JSON.stringify({ mousedownListenersOnDocument: down.length, tauriDragHandler: tauri.length === 1, useCapture: tauri[0]?.useCapture ?? null }));
    } else if (cmd === "media") {
      const value = rest[2];
      if (!arg) throw new Error("media needs a feature and a value, e.g. media forced-colors active");
      await c.send("Emulation.setEmulatedMedia", { features: value ? [{ name: arg, value }] : [] });
      console.log(JSON.stringify({ feature: arg, value: value ?? null, matches: await c.evaluate(`matchMedia('(${arg}: ${value ?? "none"})').matches`) }));
    } else {
      throw new Error(`unknown command '${cmd}'`);
    }
  } finally {
    c.close();
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`cdp: ${e.message}`);
    process.exit(1);
  },
);

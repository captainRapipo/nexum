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
    console.log("commands: wait | info | views | goto <view> | press <view> | shot <file.png> | eval <expression>");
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

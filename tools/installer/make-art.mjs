#!/usr/bin/env node
// Draws the two bitmaps of the Windows installer (CONTRACT §7 item 20) from the logo in
// docs/design/logo and writes them as 24-bit BMP files into src-tauri/installer:
//
//   sidebar.bmp  164 x 314  Welcome and Finish page (NSIS MUI_WELCOMEFINISHPAGE_BITMAP)
//   header.bmp   150 x 57   top of every other page, installer and uninstaller (MUI_HEADERIMAGE_BITMAP)
//
// Usage:  node tools/installer/make-art.mjs            write the bitmaps
//         node tools/installer/make-art.mjs --check    draw them again and compare with the committed files
//         node tools/installer/make-art.mjs --out DIR [--scale N]   write elsewhere / larger (for previews)
//
// Renderer: headless Microsoft Edge (or Chrome), found on this PC; nothing is downloaded and no
// window is shown. The page draws on a canvas at 4 x the final size and averages every 4 x 4
// block, so the result is plain greyscale anti-aliasing with no ClearType colour fringes.
// The tagline is set in Inter (OFL), read from node_modules/@fontsource/inter: run `npm ci` first.
// The word NEXUM is the outlined wordmark of the logo, not a font.
//
// The sizes are the ones NSIS shows 1:1 on a 100 % display. On a scaled display NSIS stretches a
// bitmap with nearest-neighbour sampling (user32 LoadImage), so a larger source would be thinned
// out on a 100 % display instead of looking sharper: see src-tauri/installer/README.md.
//
// A newer browser may anti-alias a few pixels differently. That is why --check allows a small
// difference per pixel and CI checks the committed files' format and size, not their bytes.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOGO = join(ROOT, "docs", "design", "logo");
const OUT = join(ROOT, "src-tauri", "installer");

/** The one line that presents the app. Also quoted in CONTRACT §7 item 20. */
export const TAGLINE = ["Sensors, drives and drivers", "in one clear view."];

// docs/design/tokens.css: --surface-content, --text-secondary, --border-hairline on white.
const WHITE = "#ffffff";
const TEXT_SECONDARY = "#5f5f65";
const HAIRLINE = "#ebebeb";

export const SIZES = { sidebar: [164, 314], header: [150, 57] };

// ---------------------------------------------------------------------------------------------
// Logo sources

function logoParts() {
  const glyph = readFileSync(join(LOGO, "glyph.svg"), "utf8");
  const wordmark = readFileSync(join(LOGO, "wordmark.svg"), "utf8");
  const attr = (text, re, what) => {
    const m = re.exec(text);
    if (!m) throw new Error(`docs/design/logo: ${what} not found`);
    return m[1];
  };
  const circles = [...glyph.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)].map((m) => m.slice(1, 4).map(Number));
  if (circles.length !== 2) throw new Error("docs/design/logo/glyph.svg: expected the two nodes of the mark");
  const box = attr(wordmark, /viewBox="([^"]+)"/, "wordmark viewBox").split(/\s+/).map(Number);
  return {
    glyph: {
      size: 24,
      trace: attr(glyph, /<path d="([^"]+)"/, "glyph trace"),
      stroke: Number(attr(glyph, /stroke-width="([\d.]+)"/, "glyph stroke width")),
      colour: attr(glyph, /stroke="(#[0-9a-fA-F]{6})"/, "glyph colour"),
      circles,
    },
    wordmark: {
      d: attr(wordmark, /<path d="([^"]+)"/, "wordmark outline"),
      colour: attr(wordmark, /fill="(#[0-9a-fA-F]{6})"/, "wordmark colour"),
      // Ink box of the five letters inside the viewBox: side bearings of 7.54, cap height 72.75.
      x: box[0] + 7.54,
      width: box[2] - 2 * 7.54,
      capHeight: 72.75,
    },
  };
}

function tokenCheck() {
  const css = readFileSync(join(ROOT, "docs", "design", "tokens.css"), "utf8");
  const m = /--text-secondary:\s*(#[0-9a-fA-F]{6})/.exec(css);
  if (!m || m[1].toLowerCase() !== TEXT_SECONDARY) throw new Error(`docs/design/tokens.css: --text-secondary is ${m?.[1]}, this script draws the tagline in ${TEXT_SECONDARY}`);
}

function interFont() {
  const file = join(ROOT, "node_modules", "@fontsource", "inter", "files", "inter-latin-500-normal.woff2");
  if (!existsSync(file)) throw new Error("Inter is missing (node_modules/@fontsource/inter): run `npm ci` first");
  return readFileSync(file).toString("base64");
}

// ---------------------------------------------------------------------------------------------
// The drawing, as a list of plain operations in final pixels (the page multiplies by the scale).

/** Layout of both bitmaps. Every number is a pixel of the final bitmap at scale 1. */
export function layout(parts) {
  const { glyph, wordmark } = parts;
  const mark = (x, y, size) => ({ op: "mark", x, y, k: size / glyph.size });
  // The wordmark is sized by its cap height in whole pixels and placed on a whole pixel, so the
  // tops and feet of the letters fall on the pixel grid.
  const word = (capHeight) => ({ op: "word", x: 0, y: 0, k: capHeight / wordmark.capHeight, height: capHeight, width: (capHeight / wordmark.capHeight) * wordmark.width });

  // Sidebar: the mark, the wordmark and the tagline as one centred column, a little above the
  // middle. A hairline on the right edge separates it from the page, as the app's sidebar does.
  const [sw, sh] = SIZES.sidebar;
  const markSize = 60;
  const top = 78;
  const sWord = word(17);
  sWord.x = (sw - 1 - sWord.width) / 2;
  sWord.y = top + markSize + 20;
  const sidebar = [
    { op: "fill", colour: WHITE, x: 0, y: 0, w: sw, h: sh },
    { op: "fill", colour: HAIRLINE, x: sw - 1, y: 0, w: 1, h: sh },
    mark((sw - 1 - markSize) / 2, top, markSize),
    sWord,
    ...TAGLINE.map((text, i) => ({ op: "text", text, x: (sw - 1) / 2, y: sWord.y + sWord.height + 26 + i * 15, size: 11, colour: TEXT_SECONDARY })),
  ];

  // Header: the horizontal lockup. NSIS puts this bitmap in the top left corner of the page
  // (0,0, full header height); the page title starts 8 px after its right edge. The left
  // margin is the 15 px (10 dialog units) NSIS uses for the title when there is no bitmap.
  const [hw, hh] = SIZES.header;
  const hMark = 22;
  const hWord = word(14);
  hWord.x = 15 + hMark + 9;
  hWord.y = Math.round((hh - hWord.height) / 2);
  const header = [
    { op: "fill", colour: WHITE, x: 0, y: 0, w: hw, h: hh },
    mark(15, Math.round((hh - hMark) / 2), hMark),
    hWord,
  ];
  return { sidebar, header };
}

// Runs inside the browser page (it is turned into source text with toString, so it must not
// use anything from this module). Draws every bitmap and leaves the pixels in the document.
async function drawInPage(D, fontUrl) {
  const out = document.getElementById("out");
  try {
    const font = new FontFace("NexumInter", "url(" + fontUrl + ")", { weight: "500" });
    document.fonts.add(await font.load());
    const result = {};
    for (const [name, ops] of Object.entries(D.drawings)) {
      const [w0, h0] = D.sizes[name];
      const w = w0 * D.scale, h = h0 * D.scale, k = D.scale * D.SS;
      const c = document.createElement("canvas");
      c.width = w * D.SS;
      c.height = h * D.SS;
      const g = c.getContext("2d");
      for (const o of ops) {
        g.save();
        g.scale(k, k);
        if (o.op === "fill") {
          g.fillStyle = o.colour;
          g.fillRect(o.x, o.y, o.w, o.h);
        }
        if (o.op === "mark") {
          const m = D.parts.glyph;
          g.translate(o.x, o.y);
          g.scale(o.k, o.k);
          g.strokeStyle = g.fillStyle = m.colour;
          g.lineWidth = m.stroke;
          g.lineCap = "round";
          g.lineJoin = "round";
          g.stroke(new Path2D(m.trace));
          for (const [cx, cy, r] of m.circles) {
            g.beginPath();
            g.arc(cx, cy, r, 0, Math.PI * 2);
            g.fill();
          }
        }
        if (o.op === "word") {
          const m = D.parts.wordmark;
          g.translate(o.x, o.y + o.height);
          g.scale(o.k, o.k);
          g.translate(-m.x, 0);
          g.fillStyle = m.colour;
          g.fill(new Path2D(m.d));
        }
        if (o.op === "text") {
          g.font = "500 " + o.size + "px NexumInter";
          g.textAlign = "center";
          g.textBaseline = "alphabetic";
          g.fillStyle = o.colour;
          g.fillText(o.text, o.x, o.y);
        }
        g.restore();
      }
      // Average every SS x SS block: greyscale anti-aliasing, the same on every PC.
      const src = g.getImageData(0, 0, c.width, c.height).data;
      const rgb = new Uint8Array(w * h * 3);
      const n = D.SS * D.SS;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let r = 0, gr = 0, b = 0;
          for (let dy = 0; dy < D.SS; dy++) {
            for (let dx = 0; dx < D.SS; dx++) {
              const i = ((y * D.SS + dy) * c.width + x * D.SS + dx) * 4;
              r += src[i];
              gr += src[i + 1];
              b += src[i + 2];
            }
          }
          const j = (y * w + x) * 3;
          rgb[j] = Math.round(r / n);
          rgb[j + 1] = Math.round(gr / n);
          rgb[j + 2] = Math.round(b / n);
        }
      }
      let s = "";
      for (let i = 0; i < rgb.length; i += 0x8000) s += String.fromCharCode.apply(null, rgb.subarray(i, i + 0x8000));
      result[name] = { w, h, rgb: btoa(s) };
    }
    out.textContent = "NEXUMART" + btoa(JSON.stringify(result)) + "NEXUMART";
  } catch (e) {
    out.textContent = "NEXUMARTERROR " + btoa(String(e)) + "NEXUMART";
  }
}

function page(parts, drawings, scale, fontBase64) {
  const data = { parts, drawings, sizes: SIZES, scale, SS: 4 };
  return [
    '<!doctype html><meta charset="utf-8"><title>Nexum installer artwork</title>',
    '<pre id="out">pending</pre>',
    "<script>",
    drawInPage.toString(),
    `drawInPage(${JSON.stringify(data)}, "data:font/woff2;base64,${fontBase64}");`,
    "</script>",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Browser

function findBrowser() {
  const env = process.env;
  const candidates = [
    env.NEXUM_ART_BROWSER,
    env["ProgramFiles(x86)"] && join(env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
    env.ProgramFiles && join(env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    env.ProgramFiles && join(env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"),
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("no Edge or Chrome found; set NEXUM_ART_BROWSER to a Chromium-based browser");
  return found;
}

/** Draws both bitmaps: { sidebar: { w, h, rgb: Buffer }, header: { w, h, rgb: Buffer } }. */
export function render(scale = 1) {
  tokenCheck();
  const parts = logoParts();
  const dir = mkdtempSync(join(tmpdir(), "nexum-art-"));
  try {
    const html = join(dir, "art.html");
    writeFileSync(html, page(parts, layout(parts), scale, interFont()));
    const dom = execFileSync(
      findBrowser(),
      [
        "--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", "--disable-extensions",
        `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=20000", "--dump-dom", pathToFileURL(html).href,
      ],
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    const m = /NEXUMART(ERROR )?([A-Za-z0-9+/=]*)NEXUMART/.exec(dom);
    if (!m) throw new Error("the browser did not return the drawing");
    const text = Buffer.from(m[2], "base64").toString("utf8");
    if (m[1]) throw new Error(`drawing failed in the browser: ${text}`);
    const out = JSON.parse(text);
    for (const v of Object.values(out)) v.rgb = Buffer.from(v.rgb, "base64");
    return out;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* the browser may hold its profile folder for a moment; it is in the temp folder */
    }
  }
}

// ---------------------------------------------------------------------------------------------
// BMP: BITMAPINFOHEADER, 24 bits per pixel, bottom-up, no compression, no alpha, no colour profile.

export function encodeBmp({ w, h, rgb }) {
  const row = (w * 3 + 3) & ~3;
  const b = Buffer.alloc(54 + row * h);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(0, 30);
  b.writeUInt32LE(row * h, 34);
  b.writeInt32LE(3780, 38); // 96 dpi
  b.writeInt32LE(3780, 42);
  for (let y = 0; y < h; y++) {
    const o = 54 + (h - 1 - y) * row;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      b[o + x * 3] = rgb[i + 2];
      b[o + x * 3 + 1] = rgb[i + 1];
      b[o + x * 3 + 2] = rgb[i];
    }
  }
  return b;
}

function main(argv) {
  const check = argv.includes("--check");
  const at = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const scale = Number(at("--scale") ?? 1);
  const outDir = at("--out") ? resolve(at("--out")) : OUT;
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) throw new Error("--scale must be 1, 2, 3 or 4");
  if (check && (scale !== 1 || outDir !== OUT)) throw new Error("--check compares the committed bitmaps: no --scale, no --out");
  const drawn = render(scale);
  let failed = false;
  mkdirSync(outDir, { recursive: true });
  for (const [name, image] of Object.entries(drawn)) {
    const file = join(outDir, `${name}.bmp`);
    const bytes = encodeBmp(image);
    if (!check) {
      writeFileSync(file, bytes);
      console.log(`${file}: ${image.w} x ${image.h}, 24-bit BMP, ${bytes.length} bytes`);
      continue;
    }
    if (!existsSync(file)) {
      console.error(`${file}: missing`);
      failed = true;
      continue;
    }
    const have = readFileSync(file);
    if (have.length !== bytes.length || have.compare(bytes, 0, 54, 0, 54) !== 0) {
      console.error(`${file}: size or header differs from a fresh drawing`);
      failed = true;
      continue;
    }
    let worst = 0, differing = 0;
    for (let i = 54; i < bytes.length; i++) {
      const d = Math.abs(bytes[i] - have[i]);
      if (d) differing++;
      if (d > worst) worst = d;
    }
    // Up to 24 of 255 per channel: another browser version rounding an edge pixel the other way.
    const ok = worst <= 24;
    console.log(`${file}: ${ok ? "matches a fresh drawing" : "DIFFERS from a fresh drawing"} (${differing} of ${bytes.length - 54} bytes differ, largest difference ${worst} of 255)`);
    if (!ok) failed = true;
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`make-art: ${e.message}`);
    process.exit(2);
  }
}

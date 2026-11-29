#!/usr/bin/env node
// CONTRACT §7 item 20: the setup program carries Nexum's logo and texts, and nothing in
// src-tauri/installer can run code.
//
// Source mode (policy job):   node .github/scripts/check-installer.mjs [repoRoot]
//   * src-tauri/tauri.conf.json wires the wizard artwork, the icon, the texts file and the
//     language file, uses Tauri's own NSIS template and one language (English);
//   * sidebar.bmp is 164 x 314 and header.bmp 150 x 57, both plain 24-bit BMP files (no
//     alpha, no compression, bottom-up) with a white corner: the format NSIS loads and the
//     sizes it shows 1:1 on a 100 % display;
//   * hooks.nsh holds page texts and the company name and nothing else (no code);
//   * English.nsh holds LangString lines only, each name once;
//   * no text of the wizard contains a banned word of CONTRACT §4.8;
//   * against the Tauri CLI that is installed (node_modules/@tauri-apps/cli-*): the NSIS
//     template still includes the texts file before it declares the Welcome page, defines
//     none of the names hooks.nsh defines, still takes the two bitmaps, and its own
//     English texts have exactly the names English.nsh has. This is what fails when a CLI
//     update changes the template.
//
// Built mode (build job):     node .github/scripts/check-installer.mjs --built
//                               --setup <Nexum_x_x64-setup.exe> --app <Nexum.exe> [--inspect <dir>] [repoRoot]
//   * the setup program and Nexum.exe carry exactly the images of src-tauri/icons/icon.ico;
//   * their file properties: product name, description, company, copyright and a version;
//   * with --inspect (the folder expand-installers.ps1 wrote): the two bitmaps inside the
//     unpacked installer are byte for byte the committed ones.
//
// Exit code 0 = clean, 1 = finding, 2 = script error.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BANNED } from "./lib/copy-words.mjs";

export const ART = {
  sidebarImage: { file: "installer/sidebar.bmp", w: 164, h: 314, inInstaller: "modern-wizard.bmp" },
  headerImage: { file: "installer/header.bmp", w: 150, h: 57, inInstaller: "modern-header.bmp" },
};
const HOOKS = "installer/hooks.nsh";
const LANGUAGE = "installer/English.nsh";
const ICON = "icons/icon.ico";

// The only lines hooks.nsh may hold besides comments: a Modern UI page text, or the company name.
const HOOK_DEFINE = /^!define (MUI_(?:WELCOMEPAGE|FINISHPAGE)_(?:TITLE|TEXT)) "((?:[^"$]|\$\\[rn]|\$\$)*)"$/;
const HOOK_COMPANY = /^VIAddVersionKey "CompanyName" "([^"$]*)"$/;
const LANG_LINE = /^LangString ([A-Za-z][A-Za-z0-9]*) \$\{LANG_ENGLISH\} "((?:[^"]|\$\\")*)"$/;

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

// ------------------------------------------------------------------ BMP

/** Findings for the bytes of a wizard bitmap. */
export function checkBmp(bytes, w, h) {
  const b = Buffer.from(bytes);
  if (b.length < 54 || b.toString("latin1", 0, 2) !== "BM") return ["not a BMP file"];
  const problems = [];
  const info = { headerSize: b.readUInt32LE(14), w: b.readInt32LE(18), h: b.readInt32LE(22), planes: b.readUInt16LE(26), bits: b.readUInt16LE(28), compression: b.readUInt32LE(30), offset: b.readUInt32LE(10) };
  if (info.headerSize !== 40) problems.push(`header of ${info.headerSize} bytes: expected the plain 40-byte BITMAPINFOHEADER (no alpha masks, no colour profile)`);
  if (info.bits !== 24) problems.push(`${info.bits} bits per pixel: expected 24 (no alpha channel, no palette)`);
  if (info.compression !== 0) problems.push(`compression ${info.compression}: expected none (BI_RGB)`);
  if (info.h < 0) problems.push("stored top-down: expected bottom-up");
  if (info.w !== w || Math.abs(info.h) !== h) problems.push(`${info.w} x ${Math.abs(info.h)}: expected ${w} x ${h}, the size NSIS shows 1:1 on a 100 % display`);
  if (problems.length) return problems;
  const row = (w * 3 + 3) & ~3;
  if (info.offset !== 54 || b.length !== 54 + row * h) return [`${b.length} bytes: expected ${54 + row * h} (54-byte header and ${w} x ${h} pixels)`];
  // The wizard pages are white (MUI_BGCOLOR FFFFFF), so the artwork must start white: the top
  // left pixel is the first pixel of the last row.
  const o = 54 + (h - 1) * row;
  if (b[o] !== 255 || b[o + 1] !== 255 || b[o + 2] !== 255) problems.push("the top left pixel is not white: the wizard pages are white");
  return problems;
}

// ------------------------------------------------------------------ texts

/** The texts a user can read in hooks.nsh and English.nsh: [{ file, line, name, text }], plus findings. */
export function readWizardTexts(hooksText, languageText) {
  const texts = [];
  const problems = [];
  const names = new Set();
  let company = null;
  String(hooksText).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith(";")) return;
    const d = HOOK_DEFINE.exec(line);
    const c = HOOK_COMPANY.exec(line);
    if (d) {
      if (names.has(d[1])) problems.push({ file: HOOKS, line: i + 1, text: `${d[1]} is defined twice` });
      names.add(d[1]);
      texts.push({ file: HOOKS, line: i + 1, name: d[1], text: d[2].replace(/\$\\r\$\\n|\$\\n/g, "\n") });
    } else if (c) {
      if (company !== null) problems.push({ file: HOOKS, line: i + 1, text: "the company name is set twice" });
      company = c[1];
    } else {
      problems.push({ file: HOOKS, line: i + 1, text: `only page texts (!define MUI_WELCOMEPAGE_… / MUI_FINISHPAGE_… TITLE or TEXT) and the company name are allowed here, no code: ${line.slice(0, 100)}` });
    }
  });
  const keys = new Set();
  String(languageText).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith(";")) return;
    const m = LANG_LINE.exec(line);
    if (!m) {
      problems.push({ file: LANGUAGE, line: i + 1, text: `only LangString <name> \${LANG_ENGLISH} "<text>" lines are allowed here: ${line.slice(0, 100)}` });
      return;
    }
    if (keys.has(m[1])) problems.push({ file: LANGUAGE, line: i + 1, text: `${m[1]} is defined twice` });
    keys.add(m[1]);
    texts.push({ file: LANGUAGE, line: i + 1, name: m[1], text: m[2] });
  });
  for (const t of texts) {
    for (const [label, re] of BANNED) {
      if (re.test(t.text)) problems.push({ file: t.file, line: t.line, text: `banned word "${label}" in ${t.name} (CONTRACT §4.8)` });
    }
  }
  return { texts, problems, defines: [...names], keys: [...keys], company };
}

// ------------------------------------------------------------------ the installed Tauri CLI

function findCliBinaries(root) {
  const dir = join(root, "node_modules", "@tauri-apps");
  if (!existsSync(dir)) return [];
  const found = [];
  for (const name of readdirSync(dir).filter((n) => n.startsWith("cli-")).sort()) {
    for (const file of readdirSync(join(dir, name)).filter((n) => n.endsWith(".node")).sort()) found.push(join(dir, name, file));
  }
  return found;
}

/** Findings for the NSIS template and English texts built into a Tauri CLI binary. */
export function checkCliTemplate(bytes, { defines, keys }) {
  const text = Buffer.from(bytes).toString("latin1");
  const problems = [];
  const include = text.indexOf('!include "{{installer_hooks}}"');
  const welcome = text.indexOf("!insertmacro MUI_PAGE_WELCOME");
  const mui = text.indexOf("!include MUI2.nsh");
  if (include < 0 || welcome < 0 || mui < 0) {
    return ["the NSIS template was not found in the Tauri CLI (or it no longer includes an installer hooks file): hooks.nsh may have no effect"];
  }
  if (!(mui < include && include < welcome)) problems.push("the NSIS template no longer includes the hooks file between MUI2.nsh and the Welcome page: the page texts of hooks.nsh would have no effect");
  // makensis stops on a second !define of the same name, and a template that sets one of these
  // itself would also mean hooks.nsh no longer decides the text. The template is the only NSIS
  // script inside the CLI, so the whole file is searched.
  for (const name of defines) {
    if (new RegExp(`!define\\s+(?:/\\w+\\s+)*${name}\\b`).test(text)) problems.push(`the NSIS template now defines ${name} itself: remove it from hooks.nsh or the build stops`);
  }
  if (/VIAddVersionKey\s+"CompanyName"/.test(text)) problems.push("the NSIS template now sets CompanyName itself: remove it from hooks.nsh or the build stops");
  if (!text.includes('!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"')) problems.push("the NSIS template no longer takes sidebarImage as the Welcome / Finish bitmap");
  if (!text.includes('!define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"')) problems.push("the NSIS template no longer takes headerImage as the header bitmap");
  if (/!define\s+MUI_HEADERIMAGE_RIGHT\b/.test(text)) problems.push("the NSIS template now puts the header bitmap on the right: header.bmp is drawn for the left");
  const theirs = new Set([...text.matchAll(/LangString ([A-Za-z][A-Za-z0-9]*) \$\{LANG_ENGLISH\}/g)].map((m) => m[1]));
  if (theirs.size === 0) {
    problems.push("the English texts of the Tauri bundler were not found in the Tauri CLI");
  } else {
    const ours = new Set(keys);
    const missing = [...theirs].filter((k) => !ours.has(k)).sort();
    const extra = [...ours].filter((k) => !theirs.has(k)).sort();
    if (missing.length) problems.push(`English.nsh lacks ${missing.join(", ")}: the installer would show an empty text there`);
    if (extra.length) problems.push(`English.nsh defines ${extra.join(", ")}, which the Tauri bundler no longer uses`);
  }
  return problems;
}

// ------------------------------------------------------------------ source mode

/** Findings for the source tree at `root`: [{ file, line, text }]. */
export function checkSources(root) {
  const problems = [];
  const add = (file, text, line = 1) => problems.push({ file, line, text });
  const tauriDir = join(root, "src-tauri");
  const confRel = "src-tauri/tauri.conf.json";
  let conf = null;
  try {
    conf = JSON.parse(readFileSync(join(root, confRel), "utf8"));
  } catch (e) {
    add(confRel, `missing or not valid JSON: ${e.message}`);
    return problems;
  }
  const nsis = conf.bundle?.windows?.nsis ?? {};
  const expectPath = (key, value, want) => {
    if (value !== want) add(confRel, `bundle.windows.nsis.${key} is ${JSON.stringify(value)}, expected "${want}"`);
  };
  for (const [key, art] of Object.entries(ART)) expectPath(key, nsis[key], art.file);
  expectPath("installerIcon", nsis.installerIcon, ICON);
  expectPath("uninstallerIcon", nsis.uninstallerIcon, ICON);
  expectPath("installerHooks", nsis.installerHooks, HOOKS);
  if (nsis.template !== undefined) add(confRel, "bundle.windows.nsis.template is set: Nexum uses Tauri's own NSIS template");
  // Without this key the uninstaller shows the installer's header bitmap (Modern UI default).
  if (nsis.uninstallerHeaderImage !== undefined && nsis.uninstallerHeaderImage !== ART.headerImage.file) {
    add(confRel, `bundle.windows.nsis.uninstallerHeaderImage is ${JSON.stringify(nsis.uninstallerHeaderImage)}: the uninstaller shows the same header as the installer`);
  }
  if (JSON.stringify(nsis.languages) !== '["English"]') add(confRel, `bundle.windows.nsis.languages is ${JSON.stringify(nsis.languages)}, expected ["English"]`);
  if (JSON.stringify(nsis.customLanguageFiles) !== JSON.stringify({ English: LANGUAGE })) add(confRel, `bundle.windows.nsis.customLanguageFiles is ${JSON.stringify(nsis.customLanguageFiles)}, expected {"English":"${LANGUAGE}"}`);
  if (nsis.displayLanguageSelector !== false) add(confRel, "bundle.windows.nsis.displayLanguageSelector must be false (one language)");
  if (!Array.isArray(conf.bundle?.icon) || !conf.bundle.icon.includes(ICON)) add(confRel, `bundle.icon does not list ${ICON}`);
  for (const key of ["publisher", "copyright", "shortDescription"]) {
    if (typeof conf.bundle?.[key] !== "string" || conf.bundle[key].trim() === "") add(confRel, `bundle.${key} is empty: it is shown in the file properties and in Windows' list of installed apps`);
  }

  for (const art of Object.values(ART)) {
    const rel = `src-tauri/${art.file}`;
    if (!existsSync(join(tauriDir, art.file))) {
      add(rel, "missing (node tools/installer/make-art.mjs draws it)");
      continue;
    }
    for (const p of checkBmp(readFileSync(join(tauriDir, art.file)), art.w, art.h)) add(rel, p);
  }
  if (!existsSync(join(tauriDir, ICON))) add(`src-tauri/${ICON}`, "missing");

  const hooksPath = join(tauriDir, HOOKS);
  const languagePath = join(tauriDir, LANGUAGE);
  if (!existsSync(hooksPath)) add(`src-tauri/${HOOKS}`, "missing");
  if (!existsSync(languagePath)) add(`src-tauri/${LANGUAGE}`, "missing");
  if (!existsSync(hooksPath) || !existsSync(languagePath)) return problems;
  const wizard = readWizardTexts(readFileSync(hooksPath, "utf8"), readFileSync(languagePath, "utf8"));
  for (const p of wizard.problems) add(`src-tauri/${p.file}`, p.text, p.line);
  for (const name of ["MUI_WELCOMEPAGE_TITLE", "MUI_WELCOMEPAGE_TEXT", "MUI_FINISHPAGE_TITLE", "MUI_FINISHPAGE_TEXT"]) {
    if (!wizard.defines.includes(name)) add(`src-tauri/${HOOKS}`, `${name} is not defined: that text would be the stock NSIS one`);
  }
  if (wizard.company !== conf.bundle?.publisher) add(`src-tauri/${HOOKS}`, `the company name is ${JSON.stringify(wizard.company)}, bundle.publisher is ${JSON.stringify(conf.bundle?.publisher)}: they are one name`);

  const cli = findCliBinaries(root);
  if (cli.length === 0) {
    add("node_modules/@tauri-apps", "the Tauri CLI is not installed (run npm ci): the NSIS template could not be compared");
  } else {
    for (const file of cli) {
      for (const p of checkCliTemplate(readFileSync(file), wizard)) add(file.slice(root.length + 1).split("\\").join("/"), p);
    }
  }
  return problems;
}

// ------------------------------------------------------------------ built mode: PE resources

/** Icon images and version strings of a PE file. Reads the resource table only; executes nothing. */
export function readPe(bytes) {
  const b = Buffer.from(bytes);
  const peOff = b.readUInt32LE(0x3c);
  if (b.toString("latin1", peOff, peOff + 4) !== "PE\0\0") throw new Error("not a PE file");
  const nSec = b.readUInt16LE(peOff + 6);
  const opt = peOff + 24;
  const ddOff = opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96);
  const rsrcRva = b.readUInt32LE(ddOff + 2 * 8);
  const secs = [];
  for (let i = 0, so = opt + b.readUInt16LE(peOff + 20); i < nSec; i++, so += 40) {
    secs.push({ va: b.readUInt32LE(so + 12), vsize: b.readUInt32LE(so + 8), raw: b.readUInt32LE(so + 20), rsize: b.readUInt32LE(so + 16) });
  }
  const off = (rva) => {
    const s = secs.find((x) => rva >= x.va && rva < x.va + Math.max(x.vsize, x.rsize));
    if (!s) throw new Error("resource address outside every section");
    return rva - s.va + s.raw;
  };
  if (!rsrcRva) return { icons: [], version: {} };
  const base = off(rsrcRva);
  const dir = (o) => {
    const n = b.readUInt16LE(o + 12) + b.readUInt16LE(o + 14);
    const out = [];
    for (let i = 0; i < n; i++) {
      const e = o + 16 + i * 8;
      const d = b.readUInt32LE(e + 4);
      out.push({ id: b.readUInt32LE(e), sub: Boolean(d & 0x80000000), o: base + (d & 0x7fffffff) });
    }
    return out;
  };
  const data = (o) => {
    const f = off(b.readUInt32LE(o));
    return b.subarray(f, f + b.readUInt32LE(o + 4));
  };
  const res = {};
  for (const t of dir(base)) {
    if (!t.sub) continue;
    for (const n of dir(t.o)) for (const l of n.sub ? dir(n.o) : []) (res[t.id] ??= []).push({ id: n.id, data: data(l.o) });
  }
  // RT_GROUP_ICON (14) names RT_ICON (3) images by id: the first group is the file's icon.
  const images = new Map((res[3] ?? []).map((r) => [r.id, r.data]));
  const group = (res[14] ?? [])[0];
  const icons = [];
  if (group) {
    for (let i = 0, n = group.data.readUInt16LE(4); i < n; i++) {
      const e = 6 + i * 14;
      const image = images.get(group.data.readUInt16LE(e + 12));
      icons.push({ w: group.data[e] || 256, h: group.data[e + 1] || 256, sha256: image ? sha256(image) : null });
    }
  }
  // RT_VERSION (16): VS_VERSIONINFO > StringFileInfo > StringTable > String. Every block is
  // { length, valueLength, type, key (UTF-16, zero-terminated) }, then its value and its
  // children, each aligned to 4 bytes.
  const version = {};
  const v = (res[16] ?? [])[0]?.data;
  if (v) {
    const block = (p) => {
      let k = p + 6;
      while (k + 1 < v.length && v.readUInt16LE(k) !== 0) k += 2;
      return { end: Math.min(v.length, p + Math.max(v.readUInt16LE(p), 8)), valueLength: v.readUInt16LE(p + 2), key: v.toString("utf16le", p + 6, k), value: (k + 2 + 3) & ~3 };
    };
    const children = (from, end) => {
      const out = [];
      for (let p = from; p + 8 <= end; ) {
        const n = block(p);
        out.push(n);
        p = (n.end + 3) & ~3;
      }
      return out;
    };
    const root = block(0);
    if (root.key === "VS_VERSION_INFO") {
      for (const info of children((root.value + root.valueLength + 3) & ~3, root.end).filter((n) => n.key === "StringFileInfo")) {
        for (const table of children(info.value, info.end)) {
          for (const str of children(table.value, table.end)) {
            version[str.key] = v.toString("utf16le", str.value, Math.min(str.value + str.valueLength * 2, str.end)).replace(/ +$/, "");
          }
        }
      }
    }
  }
  return { icons, version };
}

/** The images of an .ico file: [{ w, h, sha256 }]. */
export function readIco(bytes) {
  const b = Buffer.from(bytes);
  const out = [];
  for (let i = 0, n = b.readUInt16LE(4); i < n; i++) {
    const e = 6 + i * 16;
    const size = b.readUInt32LE(e + 8), o = b.readUInt32LE(e + 12);
    out.push({ w: b[e] || 256, h: b[e + 1] || 256, sha256: sha256(b.subarray(o, o + size)) });
  }
  return out;
}

/** Findings for a built .exe: its icon is the given .ico and its file properties are filled in. */
export function checkExeProperties(exeBytes, icoBytes, expected) {
  const problems = [];
  let pe;
  try {
    pe = readPe(exeBytes);
  } catch (e) {
    return [`could not be read: ${e.message}`];
  }
  const want = readIco(icoBytes).map((i) => i.sha256).sort();
  const have = pe.icons.map((i) => i.sha256 ?? "missing").sort();
  if (have.length === 0) problems.push("has no icon");
  else if (JSON.stringify(want) !== JSON.stringify(have)) problems.push(`its icon is not src-tauri/${ICON} (${have.length} image(s) in the file, ${want.length} in the .ico, compared by SHA-256)`);
  for (const [key, value] of Object.entries(expected)) {
    if (pe.version[key] !== value) problems.push(`file property ${key} is ${JSON.stringify(pe.version[key])}, expected ${JSON.stringify(value)}`);
  }
  for (const key of ["FileVersion", "ProductVersion"]) {
    if (!/^\d+\.\d+\.\d+/.test(pe.version[key] ?? "")) problems.push(`file property ${key} is ${JSON.stringify(pe.version[key])}, expected a version`);
  }
  return problems;
}

function checkBuilt(root, { setup, app, inspect }) {
  const problems = [];
  const notes = [];
  const add = (file, text) => problems.push({ file, line: 1, text });
  const tauriDir = join(root, "src-tauri");
  const conf = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
  const ico = readFileSync(join(tauriDir, ICON));
  const expected = { ProductName: conf.productName, FileDescription: conf.productName, CompanyName: conf.bundle.publisher, LegalCopyright: conf.bundle.copyright };
  for (const [label, file] of [["setup program", setup], ["application", app]]) {
    if (!file || !existsSync(file)) {
      add(file ?? `(${label})`, `the ${label} was not found`);
      continue;
    }
    const found = checkExeProperties(readFileSync(file), ico, expected);
    for (const p of found) add(file, p);
    if (found.length === 0) notes.push(`${file}: icon = ${ICON}, ${Object.entries(expected).map(([k, v]) => `${k} "${v}"`).join(", ")}`);
  }
  if (inspect) {
    const unpacked = existsSync(inspect) ? readdirSync(inspect, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("nsis-")).map((e) => join(inspect, e.name)) : [];
    if (unpacked.length === 0) {
      console.log(`::warning::no unpacked NSIS installer under ${inspect}: the bitmaps inside the installer were not compared`);
    }
    for (const dir of unpacked) {
      for (const art of Object.values(ART)) {
        const inside = join(dir, "$PLUGINSDIR", art.inInstaller);
        if (!existsSync(inside)) {
          add(inside, `not in the unpacked installer: the wizard would show the stock NSIS artwork instead of src-tauri/${art.file}`);
          continue;
        }
        const a = readFileSync(inside), b = readFileSync(join(tauriDir, art.file));
        if (!a.equals(b)) add(inside, `differs from src-tauri/${art.file} (SHA-256 ${sha256(a).slice(0, 16)}… instead of ${sha256(b).slice(0, 16)}…)`);
        else notes.push(`${inside}: byte for byte src-tauri/${art.file} (${art.w} x ${art.h})`);
      }
    }
  }
  return { problems, notes };
}

// ------------------------------------------------------------------ main

function main(argv) {
  const at = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const flags = new Set(["--setup", "--app", "--inspect"]);
  const positional = argv.filter((a, i) => !a.startsWith("--") && !flags.has(argv[i - 1]));
  const root = positional[0] ?? process.cwd();
  if (!existsSync(join(root, "src-tauri"))) {
    console.error("check-installer: no src-tauri folder");
    return 2;
  }
  if (argv.includes("--built")) {
    let result;
    try {
      result = checkBuilt(root, { setup: at("--setup"), app: at("--app"), inspect: at("--inspect") });
    } catch (e) {
      console.error(`check-installer: ${e.message}`);
      return 2;
    }
    for (const n of result.notes) console.log(n);
    if (result.problems.length) {
      console.log(`Installer branding check FAILED: ${result.problems.length} finding(s).`);
      for (const p of result.problems) console.log(`::error file=${p.file}::${p.text}`);
      return 1;
    }
    console.log("Installer branding check OK: icon, file properties and wizard bitmaps of the built files.");
    return 0;
  }
  const problems = checkSources(root);
  if (problems.length) {
    console.log(`Installer branding check FAILED: ${problems.length} finding(s).`);
    for (const p of problems) console.log(`::error file=${p.file},line=${p.line}::${p.text}`);
    return 1;
  }
  console.log("Installer branding check OK: wizard artwork, texts and the NSIS template of the installed Tauri CLI agree.");
  return 0;
}

// Run only as a script (selftest.mjs imports the functions).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

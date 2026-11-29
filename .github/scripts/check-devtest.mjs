#!/usr/bin/env node
// CONTRACT §7 item 19: the local test build ("devtest", tools/dev/README.md) can never ship.
//
// The devtest build is a debug build with the cargo feature `devtest`: it runs as a standard
// user (asInvoker manifest), has its own identifier and data folders, and keeps the WebView2
// DevTools port. None of that may reach a release. This script checks both ends.
//
// Source mode (policy job):   node .github/scripts/check-devtest.mjs [repoRoot]
//   * src-tauri/tauri.conf.json is the shipped identity: identifier net.nexum.monitor,
//     mainBinaryName and productName Nexum, no build.features;
//   * tools/dev/tauri.devtest.conf.json (when present) uses another identifier and binary name
//     and is the only place that turns the feature on; if it redefines the window, that window
//     is the shipped one except for its title and `focus: false`;
//   * src-tauri/Cargo.toml does not enable `devtest` by default;
//   * src-tauri/build.rs links the application with requireAdministrator, and asInvoker only
//     behind the feature, which it refuses in a release profile;
//   * src-tauri/src/devtest.rs does not compile without debug assertions, and every use of it
//     in the other sources sits behind `#[cfg(feature = "devtest")]`;
//   * no workflow, CI script or npm script passes cargo features (long or short form), sets the
//     Tauri config from the environment, or names the test rig or the feature in any way.
//
// Binary mode (build job):    node .github/scripts/check-devtest.mjs --exe <Nexum.exe>
//   * every requestedExecutionLevel in the file is requireAdministrator (there is at least one);
//   * the shipped identifier is in the file; the devtest identifier, binary name and data
//     folder name are not.
//
// Exit code 0 = clean, 1 = finding, 2 = script error.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SHIPPED_IDENTIFIER = "net.nexum.monitor";
export const DEVTEST_IDENTIFIER = "net.nexum.monitor.devtest";
export const DEVTEST_MARKERS = [DEVTEST_IDENTIFIER, "NexumDevTest", "[nexum devtest]"];

/** Findings for a built executable (the bytes of Nexum.exe). */
export function checkExe(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  const problems = [];
  const levels = [...text.matchAll(/requestedExecutionLevel\s+level=['"]([A-Za-z]+)['"]/g)].map((m) => m[1]);
  if (levels.length === 0) problems.push("no requestedExecutionLevel in the embedded manifest (expected requireAdministrator)");
  for (const level of levels) {
    if (level !== "requireAdministrator") problems.push(`the embedded manifest asks for '${level}', the shipped Nexum.exe must ask for 'requireAdministrator'`);
  }
  if (!text.includes(SHIPPED_IDENTIFIER)) problems.push(`the identifier ${SHIPPED_IDENTIFIER} is not in the file`);
  for (const marker of DEVTEST_MARKERS) {
    if (text.includes(marker)) problems.push(`'${marker}' is in the file: this is the local test build, not a release build`);
  }
  return { problems, levels };
}

/** Findings for the source tree at `root`: [{ file, line, text }]. */
export function checkSources(root) {
  const problems = [];
  const add = (file, text, line = 1) => problems.push({ file, line, text });
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null);
  const lineOf = (text, index) => text.slice(0, index).split("\n").length;

  // 1. The shipped identity.
  const confRel = "src-tauri/tauri.conf.json";
  const confText = read(confRel);
  let shipped = null;
  if (confText == null) {
    add(confRel, "missing");
  } else {
    let conf = null;
    try {
      conf = JSON.parse(confText);
    } catch (e) {
      add(confRel, `not valid JSON: ${e.message}`);
    }
    shipped = conf;
    if (conf) {
      if (conf.identifier !== SHIPPED_IDENTIFIER) add(confRel, `identifier is '${conf.identifier}', the shipped identifier is '${SHIPPED_IDENTIFIER}'`);
      if (conf.mainBinaryName !== "Nexum") add(confRel, `mainBinaryName is '${conf.mainBinaryName}', expected 'Nexum'`);
      if (conf.productName !== "Nexum") add(confRel, `productName is '${conf.productName}', expected 'Nexum'`);
      if (conf.build && conf.build.features !== undefined) add(confRel, "build.features is set: the shipped config passes no cargo features");
    }
  }

  // 2. The test rig's config override.
  const devRel = "tools/dev/tauri.devtest.conf.json";
  const devText = read(devRel);
  if (devText != null) {
    let dev = null;
    try {
      dev = JSON.parse(devText);
    } catch (e) {
      add(devRel, `not valid JSON: ${e.message}`);
    }
    if (dev) {
      if (dev.identifier !== DEVTEST_IDENTIFIER) add(devRel, `identifier is '${dev.identifier}', expected '${DEVTEST_IDENTIFIER}'`);
      if (!dev.mainBinaryName || dev.mainBinaryName === "Nexum") add(devRel, "mainBinaryName must differ from the shipped 'Nexum'");
      if (dev.bundle !== undefined || dev.plugins !== undefined) add(devRel, "the test config must not touch bundle or plugins");
      // The test window is the shipped window. A config override replaces the whole window list,
      // so a copy could drift: only the title and `focus` may differ (tools/dev/README.md, "Focus").
      if (dev.app !== undefined) {
        const keys = Object.keys(dev.app ?? {});
        if (keys.length !== 1 || keys[0] !== "windows") add(devRel, "the test config may set app.windows and nothing else under app");
        const testWindows = dev.app?.windows;
        const shippedWindows = shipped?.app?.windows;
        if (!Array.isArray(testWindows) || testWindows.length !== 1 || !Array.isArray(shippedWindows) || shippedWindows.length !== 1) {
          add(devRel, "app.windows must hold exactly one window, like the shipped config");
        } else {
          const { title: testTitle, focus: testFocus, ...testRest } = testWindows[0];
          const { title: shippedTitle, ...shippedRest } = shippedWindows[0];
          if (typeof testTitle !== "string" || testTitle === "" || testTitle === shippedTitle) add(devRel, "the test window needs a title of its own (not the shipped one)");
          if (testFocus !== false) add(devRel, "the test window must be created with focus: false");
          const names = [...new Set([...Object.keys(testRest), ...Object.keys(shippedRest)])].sort();
          for (const name of names) {
            if (JSON.stringify(testRest[name]) !== JSON.stringify(shippedRest[name])) {
              add(devRel, `app.windows[0].${name} is ${JSON.stringify(testRest[name])}, the shipped window has ${JSON.stringify(shippedRest[name])}: the test window may differ in title and focus only`);
            }
          }
        }
      }
    }
  }

  // 3. The feature is never on by default.
  const cargoRel = "src-tauri/Cargo.toml";
  const cargo = read(cargoRel);
  if (cargo == null) {
    add(cargoRel, "missing");
  } else {
    let section = "";
    cargo.split(/\r?\n/).forEach((text, i) => {
      const head = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(text);
      if (head) {
        section = head[1].trim();
        return;
      }
      const code = text.replace(/#.*$/, "");
      if (section === "features" && /^\s*default\s*=/.test(code) && /devtest/.test(code)) add(cargoRel, "`devtest` is a default feature", i + 1);
      if (section !== "features" && /features\s*=\s*\[[^\]]*["']devtest["']/.test(code)) add(cargoRel, "`devtest` is enabled outside the [features] table", i + 1);
    });
  }

  // 4. The manifest switch.
  const buildRel = "src-tauri/build.rs";
  const build = read(buildRel);
  if (build == null) {
    add(buildRel, "missing");
  } else {
    if (!build.includes("cargo:rustc-link-arg-bins=/MANIFESTUAC:level='requireAdministrator' uiAccess='false'")) {
      add(buildRel, "the application binary is no longer linked with /MANIFESTUAC:level='requireAdministrator'");
    }
    const invoker = [...build.matchAll(/MANIFESTUAC:level='asInvoker'/g)];
    if (invoker.length > 1) add(buildRel, "more than one asInvoker manifest switch", lineOf(build, invoker[1].index));
    if (invoker.length === 1) {
      if (!/CARGO_FEATURE_DEVTEST/.test(build)) add(buildRel, "an asInvoker manifest without the CARGO_FEATURE_DEVTEST switch", lineOf(build, invoker[0].index));
      if (!/if\s+devtest\s+&&\s+std::env::var\("PROFILE"\)\.as_deref\(\)\s*!=\s*Ok\("debug"\)\s*\{\s*panic!/.test(build)) {
        add(buildRel, "the devtest feature is no longer refused outside the debug profile", lineOf(build, invoker[0].index));
      }
      const before = build.slice(0, invoker[0].index);
      if (!/if\s+devtest\s*\{\s*(?:\/\/[^\n]*\n\s*)*println!\(\s*"cargo:rustc-link-arg-bins=\/$/.test(before)) {
        add(buildRel, "the asInvoker manifest is not inside `if devtest { … }`", lineOf(build, invoker[0].index));
      }
    }
  }

  // 5. The Rust side of the feature.
  const srcDir = join(root, "src-tauri", "src");
  const devtestRs = read("src-tauri/src/devtest.rs");
  if (devtestRs != null && !/#\[cfg\(not\(debug_assertions\)\)\]\s*\r?\ncompile_error!\(/.test(devtestRs)) {
    add("src-tauri/src/devtest.rs", "missing `#[cfg(not(debug_assertions))] compile_error!(…)`: the module must not compile in a release build");
  }
  if (existsSync(srcDir)) {
    for (const name of readdirSync(srcDir).filter((n) => n.endsWith(".rs") && n !== "devtest.rs").sort()) {
      const rel = `src-tauri/src/${name}`;
      const lines = readFileSync(join(srcDir, name), "utf8").split(/\r?\n/);
      lines.forEach((text, i) => {
        const code = text.replace(/\/\/.*$/, "");
        if (!/\bdevtest::|\bmod\s+devtest\b/.test(code)) return;
        let j = i - 1;
        while (j >= 0 && lines[j].trim() === "") j--;
        if (j < 0 || lines[j].trim() !== '#[cfg(feature = "devtest")]') {
          add(rel, 'a use of the devtest module without `#[cfg(feature = "devtest")]` on the line before it', i + 1);
        }
      });
    }
  }

  // 6. CI and npm never build or name the test rig.
  // The last two close the gaps the long-form pattern leaves: cargo's `-F devtest`, the Tauri
  // CLI's `-f devtest`, and a features list inside an inline `--config` or in TAURI_CONFIG.
  // (`-f` alone cannot be banned: too many other tools use it.) This script's own name is the
  // one place where the word may appear.
  const BANNED = [
    [/--(?:all-)?features\b/, "passes cargo features"],
    [/tauri\.devtest\.conf/, "names the test config"],
    [/\btools[\\/]dev\b/, "names the test rig"],
    [/NEXUM_DEVTEST|CARGO_FEATURE_DEVTEST/, "names a test-build variable"],
    [/\bTAURI_CONFIG\b/, "sets the Tauri config from the environment"],
    [/(?<!check-)devtest/i, "names the test build or its cargo feature"],
  ];
  const scan = (rel, text) => {
    text.split(/\r?\n/).forEach((line, i) => {
      for (const [re, what] of BANNED) if (re.test(line)) add(rel, `${what}: ${line.trim().slice(0, 140)}`, i + 1);
    });
  };
  const wfDir = join(root, ".github", "workflows");
  if (existsSync(wfDir)) {
    for (const name of readdirSync(wfDir).filter((n) => /\.ya?ml$/.test(n)).sort()) scan(`.github/workflows/${name}`, readFileSync(join(wfDir, name), "utf8"));
  }
  const scriptDir = join(root, ".github", "scripts");
  if (existsSync(scriptDir)) {
    for (const name of readdirSync(scriptDir).filter((n) => /\.(mjs|js|ps1|sh)$/.test(n) && n !== "check-devtest.mjs" && n !== "selftest.mjs").sort()) {
      scan(`.github/scripts/${name}`, readFileSync(join(scriptDir, name), "utf8"));
    }
  }
  const pkg = read("package.json");
  if (pkg != null) {
    try {
      for (const [name, cmd] of Object.entries(JSON.parse(pkg).scripts ?? {})) scan(`package.json (script ${name})`, String(cmd));
    } catch (e) {
      add("package.json", `not valid JSON: ${e.message}`);
    }
  }
  return problems;
}

function main(argv) {
  if (argv[0] === "--exe") {
    const file = argv[1];
    if (!file || !existsSync(file)) {
      console.error(`check-devtest: no such file: ${file ?? "(missing argument)"}`);
      return 2;
    }
    const { problems, levels } = checkExe(readFileSync(file));
    if (problems.length) {
      console.log(`Release identity check FAILED for ${file}: ${problems.length} finding(s).`);
      for (const p of problems) console.log(`::error file=${file}::${p}`);
      return 1;
    }
    console.log(`Release identity check OK: ${file} asks for ${levels[0]}, carries ${SHIPPED_IDENTIFIER} and nothing of the local test build.`);
    return 0;
  }
  const root = argv[0] ?? process.cwd();
  if (!existsSync(join(root, "src-tauri"))) {
    console.error("check-devtest: no src-tauri folder");
    return 2;
  }
  const problems = checkSources(root);
  if (problems.length) {
    console.log(`Local-test-build check FAILED: ${problems.length} finding(s).`);
    for (const p of problems) console.log(`::error file=${p.file},line=${p.line}::${p.text}`);
    return 1;
  }
  console.log("Local-test-build check OK: the shipped config, manifest switch and CI never use the devtest build.");
  return 0;
}

// Run only as a script (selftest.mjs imports the functions).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

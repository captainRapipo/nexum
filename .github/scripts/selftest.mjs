#!/usr/bin/env node
// Tests for the CI policy and release scripts themselves ("who checks the checkers").
// No network, no secrets: signatures are made with a throw-away key generated here, and
// the minisign verifier is checked against the published test vectors of the
// minisign-verify crate (the library the app uses).
//
// Usage: node .github/scripts/selftest.mjs      (from the repository root, after npm ci)
// Exit code 0 = all passed, 1 = a test failed.

import { generateKeyPairSync, sign as edSign, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { lexRust, inRanges, enclosingCalls } from "./lib/rust-lex.mjs";
import { parseSemver, compareSemver } from "./lib/semver.mjs";
import { decodePublicKey, decodeSignature, verifyMinisign, trustedFields } from "./lib/minisign.mjs";
import { checkExe, checkSources } from "./check-devtest.mjs";
import { checkBmp, checkExeProperties, readIco, readPe } from "./check-installer.mjs";
import {
  parseTag, installerName, changelogNotes, checkNotes, verifyInstaller, buildManifest,
  checkManifestShape, planRelease, gateDecision, updaterConfig, cmdMake, cmdVerify, CheckError,
  rehearseManifest, isRehearsalTag,
} from "./updater-manifest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
  }
}
function eq(actual, expected, what = "value") {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}
function ok(cond, what) {
  if (!cond) throw new Error(what);
}
function throws(fn, pattern, what) {
  try {
    fn();
  } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`${what}: wrong error "${e.message}"`);
    return;
  }
  throw new Error(`${what}: expected an error`);
}

// ------------------------------------------------------------------ SemVer

test("semver: the preview channel order", () => {
  const order = ["1.1.0", "1.2.0-preview.1", "1.2.0-preview.2", "1.2.0-preview.10", "1.2.0", "1.2.1", "1.3.0-preview.1", "1.3.0"];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      eq(compareSemver(order[i], order[j]), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
    }
  }
});
test("semver: spec examples and rejects", () => {
  const spec = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  for (let i = 1; i < spec.length; i++) eq(compareSemver(spec[i - 1], spec[i]), -1, `${spec[i - 1]} < ${spec[i]}`);
  eq(compareSemver("1.0.0+a", "1.0.0+b"), 0, "build metadata is ignored");
  for (const bad of ["1.2", "v1.2.0", "1.2.0-", "01.2.0", "1.2.0-preview.01", "", "1.2.0.0"]) {
    eq(parseSemver(bad), null, `"${bad}"`);
  }
});

// ------------------------------------------------------------------ minisign

// Test vectors from https://github.com/jedisct1/rust-minisign-verify (MIT): the 4 bytes
// "test", signed in legacy mode ("Ed") and in pre-hashed mode ("ED").
const VEC_PUB = Buffer.from("untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n").toString("base64");
const VEC_LEGACY = Buffer.from(
  "untrusted comment: signature from minisign secret key\n" +
  "RWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\n" +
  "trusted comment: timestamp:1555779966\tfile:test\n" +
  "QtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==\n").toString("base64");
const VEC_PREHASHED = Buffer.from(
  "untrusted comment: signature from minisign secret key\n" +
  "RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\n" +
  "trusted comment: timestamp:1556193335\tfile:test\n" +
  "y/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==\n").toString("base64");

test("minisign: published vectors verify (legacy and pre-hashed)", () => {
  const a = verifyMinisign(Buffer.from("test"), VEC_LEGACY, VEC_PUB);
  eq([a.prehashed, a.keyIdHex, a.fields.file], [false, "E7620F1842B4E81F", "test"]);
  const b = verifyMinisign(Buffer.from("test"), VEC_PREHASHED, VEC_PUB);
  eq([b.prehashed, b.fields.timestamp], [true, "1556193335"]);
});
test("minisign: changed file, changed trusted comment and wrong key are refused", () => {
  throws(() => verifyMinisign(Buffer.from("tesT"), VEC_PREHASHED, VEC_PUB), /does not match the file/, "changed file");
  const text = Buffer.from(VEC_PREHASHED, "base64").toString("utf8").replace("file:test", "file:tesu");
  throws(() => verifyMinisign(Buffer.from("test"), Buffer.from(text).toString("base64"), VEC_PUB), /trusted comment was changed/, "changed comment");
  const other = makeKey();
  throws(() => verifyMinisign(Buffer.from("test"), VEC_PREHASHED, other.pubkey), /signed with key/, "wrong key");
  throws(() => decodeSignature("not base64!"), /base64/, "garbage");
});
test("minisign: trusted comment fields", () => {
  eq(trustedFields("timestamp:1\tfile:Nexum_1.2.0_x64-setup.exe\tversion:1.2.0"), { timestamp: "1", file: "Nexum_1.2.0_x64-setup.exe", version: "1.2.0" });
  eq(trustedFields("timestamp:1\tfile:a-version:2.zip").version, undefined, "a version inside the file name is not a field");
});

// A throw-away signer that writes what `tauri signer sign` writes (CLI 2.12).
function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const keyId = randomBytes(8);
  const line = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
  const pubkey = Buffer.from(`untrusted comment: minisign public key: TEST\n${line}\n`).toString("base64");
  const signFile = (data, trusted) => {
    const sig = edSign(null, createHash("blake2b512").update(data).digest(), privateKey);
    const global = edSign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
    const sigLine = Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64");
    return Buffer.from(`untrusted comment: signature from tauri secret key\n${sigLine}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`).toString("base64");
  };
  return { pubkey, signFile };
}

const PREFIX = "https://github.com/captainRapipo/nexum/releases/download/";
test("manifest: build, shape check and installer verification", () => {
  const key = makeKey();
  const data = randomBytes(4096);
  const version = "1.2.0-preview.3";
  const signature = key.signFile(data, `timestamp:1764273600\tfile:${installerName(version)}\tversion:${version}`);
  const sig = verifyInstaller({ data, signature, pubkey: key.pubkey, version });
  eq(sig.fields.version, version);
  const url = `${PREFIX}v${version}/Nexum_${version}_x64-setup-UNSIGNED-PREVIEW.exe`;
  const m = buildManifest({ version, notes: "- One\n- Two", pubDate: "2026-11-27T20:00:00Z", url, signature });
  eq(Object.keys(m), ["version", "notes", "pub_date", "platforms"]);
  eq(Object.keys(m.platforms), ["windows-x86_64", "windows-x86_64-nsis"]);
  eq(checkManifestShape(m, { version, prefix: PREFIX }).url, url);

  const bad = (patch, re, what) => throws(() => checkManifestShape({ ...structuredClone(m), ...patch }, { version, prefix: PREFIX }), re, what);
  bad({ version: "1.2.0" }, /expected "1\.2\.0-preview\.3"/, "wrong version");
  bad({ pub_date: "27 Nov 2026" }, /RFC 3339/, "bad date");
  bad({ notes: "The agent restarts faster." }, /copy rules/, "banned word in notes");
  const p = structuredClone(m.platforms);
  p["windows-x86_64"].url = `https://example.org/Nexum_${version}_x64-setup.exe`;
  bad({ platforms: p }, /differ|does not start with/, "foreign url");
  const q = structuredClone(m.platforms);
  for (const k of Object.keys(q)) q[k].url = `${PREFIX}v1.1.0/Nexum_1.1.0_x64-setup.exe`;
  bad({ platforms: q }, /does not point into release v1\.2\.0-preview\.3/, "url of another release");
  const r = structuredClone(m.platforms);
  delete r["windows-x86_64-nsis"];
  bad({ platforms: r }, /no platforms\["windows-x86_64-nsis"\]/, "missing platform key");
});
test("manifest: anti-rollback (an older signed installer under a newer version is refused)", () => {
  const key = makeKey();
  const data = randomBytes(1024);
  const old = key.signFile(data, `timestamp:1\tfile:${installerName("1.1.0")}\tversion:1.1.0`);
  throws(() => verifyInstaller({ data, signature: old, pubkey: key.pubkey, version: "1.2.0" }), /made for a file named "Nexum_1\.1\.0_x64-setup\.exe"/, "old file name");
  const noVersion = key.signFile(data, `timestamp:1\tfile:${installerName("1.2.0")}`);
  throws(() => verifyInstaller({ data, signature: noVersion, pubkey: key.pubkey, version: "1.2.0" }), /carries no version/, "no version field");
  const otherVersion = key.signFile(data, `timestamp:1\tfile:${installerName("1.2.0")}\tversion:1.1.0`);
  throws(() => verifyInstaller({ data, signature: otherVersion, pubkey: key.pubkey, version: "1.2.0" }), /bound to version "1\.1\.0"/, "version mismatch");
  const tampered = Buffer.from(data);
  tampered[10] ^= 1;
  const good = key.signFile(data, `timestamp:1\tfile:${installerName("1.2.0")}\tversion:1.2.0`);
  throws(() => verifyInstaller({ data: tampered, signature: good, pubkey: key.pubkey, version: "1.2.0" }), /signature check failed/, "tampered bytes");
});
test("manifest: a rehearsal (local files, nothing published) passes the same checks", () => {
  const key = makeKey();
  const data = randomBytes(2048);
  const version = "1.2.0-preview.0";
  const signature = key.signFile(data, `timestamp:1\tfile:${installerName(version)}\tversion:${version}`);
  const args ={ data, signature, pubkey: key.pubkey, prefix: PREFIX, notes: "- One", pubDate: "2026-11-28T10:00:00Z" };
  const r = rehearseManifest({ ...args, tag: `v${version}` });
  eq(r.channels, "preview");
  eq(r.manifest.version, version);
  eq(r.manifest.platforms["windows-x86_64-nsis"].url, `${PREFIX}v${version}/${installerName(version)}`);
  throws(() => rehearseManifest({ ...args, tag: "v1.3.0-preview.0" }), /made for a file named/, "signature of another version");
  throws(() => rehearseManifest({ ...args, tag: "main" }), /not a release tag/, "not a tag");
  // A rehearsal never produces the manifest of a version a release can have.
  for (const real of ["v1.2.0", "v1.2.0-preview.1"]) {
    const realVersion = real.slice(1);
    const realSig = key.signFile(data, `timestamp:1\tfile:${installerName(realVersion)}\tversion:${realVersion}`);
    throws(() => rehearseManifest({ ...args, signature: realSig, tag: real }), /must use a tag of the form vX\.Y\.Z-preview\.0/, `rehearsal of ${real}`);
  }
  const other = makeKey();
  throws(() => rehearseManifest({ ...args, pubkey: other.pubkey, tag: `v${version}` }), /signature check failed/, "wrong key");
});
test("manifest: the repository's public key is a minisign key", () => {
  const cfg = updaterConfig({ plugins: { updater: {
    pubkey: "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNENzc3OERFRDk0Qzc0QTYKUldTbWRFelozbmgzUFh5azMwYUR6bjF6MUNIU3dGNVRsRURvQnVVclZEL1FUc05PMVF1eTJKU2UK",
    endpoints: ["https://github.com/captainRapipo/nexum/releases/download/updates/stable.json"],
  } } });
  eq(cfg.prefix, PREFIX);
  eq(decodePublicKey(cfg.pubkey).keyIdHex, "3D7778DED94C74A6");
  eq(updaterConfig({ plugins: { updater: { pubkey: "x", endpoints: ["https://example.org/updates/stable.json"] } } }).prefix, null);
});

// ------------------------------------------------------------------ plan, notes, gate

test("plan: tags, channels and the key", () => {
  const base = { confVersion: "1.2.0", otherVersions: { "package.json": "1.2.0" }, hasPubkey: true, cliVersion: "2.12.6" };
  eq(planRelease({ ...base, ref: "refs/heads/main", hasKey: true }).release, false);
  eq(planRelease({ ...base, ref: "refs/pull/7/merge", hasKey: false }).updater, false);
  const p = planRelease({ ...base, ref: "refs/tags/v1.2.0-preview.1", hasKey: true });
  eq([p.release, p.version, p.channel, p.updater], [true, "1.2.0-preview.1", "preview", true]);
  const s = planRelease({ ...base, ref: "refs/tags/v1.2.0", hasKey: true });
  eq([s.version, s.channel, s.updater], ["1.2.0", "stable", true]);
  const f = planRelease({ ...base, ref: "refs/tags/v1.2.0", hasKey: false });
  eq([f.release, f.version, f.channel, f.updater, f.warnings.length], [true, "1.2.0", "", false, 1]);
  throws(() => planRelease({ ...base, ref: "refs/tags/v1.2.0-rc1", hasKey: true }), /not a release tag/, "rc tag");
  throws(() => planRelease({ ...base, ref: "refs/tags/v1.3.0", hasKey: true }), /does not match the committed version/, "version drift");
  throws(() => planRelease({ ...base, otherVersions: { "src-tauri/Cargo.toml": "1.1.0" }, ref: "refs/tags/v1.2.0", hasKey: true }), /must be equal/, "Cargo.toml drift");
  throws(() => planRelease({ ...base, hasPubkey: false, ref: "refs/tags/v1.2.0", hasKey: true }), /no plugins\.updater\.pubkey/, "key without pubkey");
  throws(() => planRelease({ ...base, cliVersion: "2.9.3", ref: "refs/tags/v1.2.0", hasKey: true }), /older than 2\.12\.0/, "old CLI");
  eq(parseTag("v1.2.0-preview.1").base, "1.2.0");
  eq(parseTag("updates"), null);
});
test("plan: preview number 0 is for rehearsals, and rehearsals use nothing else", () => {
  const base = { confVersion: "1.2.0", otherVersions: { "package.json": "1.2.0" }, hasPubkey: true, cliVersion: "2.12.6", hasKey: true };
  eq([parseTag("v1.2.0-preview.0").previewNumber, parseTag("v1.2.0-preview.12").previewNumber, parseTag("v1.2.0").previewNumber], [0, 12, null]);
  eq([isRehearsalTag(parseTag("v1.2.0-preview.0")), isRehearsalTag(parseTag("v1.2.0-preview.1")), isRehearsalTag(parseTag("v1.2.0")), isRehearsalTag(null)], [true, false, false, false]);
  // A rehearsal: planned exactly like a preview tag, signed, on the preview channel.
  const r = planRelease({ ...base, ref: "refs/tags/v1.2.0-preview.0", rehearsal: true });
  eq([r.release, r.version, r.channel, r.updater], [true, "1.2.0-preview.0", "preview", true]);
  // The real update key never signs a version a release can have outside a release.
  throws(() => planRelease({ ...base, ref: "refs/tags/v1.2.0", rehearsal: true }), /must use a tag of the form vX\.Y\.Z-preview\.0/, "rehearsal of a stable version");
  throws(() => planRelease({ ...base, ref: "refs/tags/v1.2.0-preview.1", rehearsal: true }), /must use a tag of the form vX\.Y\.Z-preview\.0/, "rehearsal of a real preview");
  // And a pushed tag never uses the rehearsal number.
  throws(() => planRelease({ ...base, ref: "refs/tags/v1.2.0-preview.0" }), /kept for rehearsals/, "pushed preview.0 tag");
  // A branch build stays a branch build, rehearsal flag or not.
  eq(planRelease({ ...base, ref: "refs/heads/main", rehearsal: false }).release, false);
});
test("notes: changelog section as plain text", () => {
  const md = "# Changelog\n\n## 1.3.0\n\n- Later\n\n## 1.2.0\n\n### New\n\n- A **new** look, see [the docs](https://example.org).\n* Updates from `inside` the app.\n\n\n\n## 1.1.0\n\n- Old\n";
  eq(changelogNotes(md, "1.2.0-preview.4"), "New\n\n- A new look, see the docs.\n- Updates from inside the app.");
  eq(changelogNotes(md, "1.1.0"), "- Old");
  // Source lines are hard-wrapped; a bullet or a paragraph becomes one line.
  const wrapped = "## 2.0.0\n\n### Head\n\n- A bullet that is\n  wrapped in the source.\n- Next.\n\nA paragraph\nover two lines.\n";
  eq(changelogNotes(wrapped, "2.0.0"), "Head\n\n- A bullet that is wrapped in the source.\n- Next.\n\nA paragraph over two lines.");
  eq(changelogNotes(md, "9.9.9"), null);
  ok(checkNotes("Clean and tidy.").length === 0, "clean notes");
  ok(checkNotes("x".repeat(4001)).length === 1, "too long");
  ok(checkNotes("Restart the agent").length === 1, "banned word");
});
test("gate: never replace a newer manifest with an older one", () => {
  eq(gateDecision("1.2.0", null, false).upload, true);
  eq(gateDecision("1.2.0", '{"version":"1.2.0-preview.2"}', false).upload, true);
  eq(gateDecision("1.2.0", '{"version":"1.2.0"}', false).upload, true);
  eq(gateDecision("1.2.1", '{"version":"1.3.0-preview.1"}', false).upload, false);
  eq(gateDecision("1.2.1", '{"version":"1.3.0-preview.1"}', true).upload, true);
  eq(gateDecision("1.2.0", "<html>not json", false).upload, true);
});

// ------------------------------------------------------------------ Rust lexer

const RUST = `
// a comment with "agent" in it and an unbalanced quote "
/* block /* nested "agent" */ still comment */
const A: &str = "Hardware agent offline";
const B: &str = r#"raw "agent" text"#;
const C: char = '"';
fn f<'a>(x: &'a str) -> &'a str { x }
fn g() {
    eprintln!("[nexum] agent pipe error: {}", 1);
    let _ = format!("Could not talk to the hardware agent: {}", 2);
    if x.starts_with("Hardware agent starting") {}
    let e = '\\'';
    let s = "two \\
             lines agent";
}
#[cfg(test)]
mod tests {
    #[test]
    fn t() { assert_eq!(x, "the agent is down"); let y = "test agent text"; }
}
#[serde(rename = "agent status")]
struct S;
`;
test("rust lexer: strings, comments, chars, lifetimes, tests", () => {
  const { code, strings, tests } = lexRust(RUST);
  eq(code.length, RUST.length, "code keeps its length");
  ok(!/agent/.test(code.replace(/hardware_agent/g, "")), "no string or comment text is left in code");
  const values = strings.map((s) => s.value);
  ok(values.includes("Hardware agent offline"), "plain string");
  ok(values.includes('raw "agent" text'), "raw string");
  ok(values.includes("two lines agent"), "line continuation");
  ok(!values.some((v) => v.includes("comment")), "comments are not strings");
  eq(strings.find((s) => s.value === "Hardware agent offline").line, 4, "line number");
  const inTest = strings.filter((s) => inRanges(s.start, tests)).map((s) => s.value);
  eq(inTest, ["the agent is down", "test agent text"], "strings inside #[cfg(test)]");
  const call = (v) => enclosingCalls(code, strings.find((s) => s.value.startsWith(v)).start);
  eq(call("[nexum] agent pipe")[0], { name: "eprintln", macro: true, attribute: false });
  eq(call("Could not talk")[0], { name: "format", macro: true, attribute: false });
  eq(call("Hardware agent starting")[0].name, "starts_with");
  eq(call("agent status").at(-1).attribute, true);
  eq(call("Hardware agent offline"), []);
});

// ------------------------------------------------------------------ the checks, on fixtures

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "nexum-selftest-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
function run(script, dir) {
  const r = spawnSync(process.execPath, [join(here, script), dir], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const CSP = "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'";
const UPDATER_CONF = { pubkey: "x", endpoints: ["https://github.com/captainRapipo/nexum/releases/download/updates/stable.json"], requireSignedVersion: true };
const confWith = (updater) => JSON.stringify({ app: { security: { csp: CSP } }, plugins: { updater } });
const UPDATER_RS = 'use tauri_plugin_updater::UpdaterExt;\nconst URL: &str = "https://github.com/captainRapipo/nexum/releases/download/updates/stable.json";\n';
const baseTree = (extra = {}) => ({
  "src-tauri/src/lib.rs": "mod updater;\nfn main() {\n    builder\n        .plugin(tauri_plugin_updater::Builder::new().build())\n        .run();\n}\n",
  "src-tauri/src/updater.rs": 'use tauri_plugin_updater::UpdaterExt;\nconst URL: &str = "https://github.com/captainRapipo/nexum/releases/download/updates/stable.json";\nfn c(app: &App) { let _ = app.updater_builder(); }\n#[cfg(test)]\nmod tests { const BAD: &str = "https://evil.example/x.exe"; }\n',
  "src-tauri/capabilities/default.json": '{ "permissions": ["core:default"] }',
  "src-tauri/tauri.conf.json": JSON.stringify({ app: { security: { csp: CSP } }, plugins: { updater: UPDATER_CONF } }),
  "nexum-agent/Program.cs": "class P {}\n",
  "src-frontend/main.ts": "export const x = 1;\n",
  "package.json": '{ "dependencies": {} }',
  ".github/network-allowlist.txt": "src-tauri/src/updater.rs\nsrc-tauri/src/lib.rs:4   # registration\n",
  ...extra,
});

test("check-network: the updater module and its registration line pass", () => {
  const dir = fixture(baseTree());
  const r = run("check-network.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 0, r.out);
});
test("check-network: switches spelled out as off, comments, strings and tests are not findings", () => {
  const dir = fixture(baseTree({
    "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, allowDowngrades: false, dangerousAcceptInvalidCerts: false }),
    "src-tauri/src/lib.rs": "mod updater;\nfn main() {\n    builder\n        .plugin(tauri_plugin_updater::Builder::new().build()) // the only line\n        .run();\n}\n",
    "src-tauri/src/updater.rs": UPDATER_RS +
      "// The plugin's own `install` and download_and_install are never called.\n" +
      'const T: &str = "never .install( or .pubkey( here";\n' +
      "fn install_dir() {}\nfn f() { install_dir(); provider().install_default(); }\n" +
      "#[cfg(test)]\nmod tests { fn t(u: Update) { let _ = u.install(vec![]); } }\n",
  }));
  const r = run("check-network.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 0, r.out);
});
const netCases = [
  ["a moved registration line", { ".github/network-allowlist.txt": "src-tauri/src/updater.rs\nsrc-tauri/src/lib.rs:3\n" }, /list it as "src-tauri\/src\/lib\.rs:4"/],
  ["another whole file in the allow-list", { ".github/network-allowlist.txt": "src-tauri/src/updater.rs\nsrc-tauri/src/lib.rs:4\nsrc-tauri/src/agent.rs\n" }, /cannot be allow-listed/],
  ["a frontend line in the allow-list", { ".github/network-allowlist.txt": "src-tauri/src/updater.rs\nsrc-tauri/src/lib.rs:4\nsrc-frontend/main.ts:1\n" }, /cannot be allow-listed/],
  ["fetch( in the frontend", { "src-frontend/main.ts": 'export const x = fetch("https://example.org");\n' }, /network API "fetch\("/],
  ["the updater plugin used outside the module", { "src-tauri/src/agent.rs": "use tauri_plugin_updater::UpdaterExt;\n" }, /network API "tauri_plugin_updater"/],
  ["an HTTP client in the sidecar", { "nexum-agent/Program.cs": "var c = new HttpClient();\n" }, /network API "HttpClient"/],
  ["an updater: permission", { "src-tauri/capabilities/default.json": '{ "permissions": ["core:default", "updater:default"] }' }, /"updater:" permission/],
  ["the JS updater package", { "package.json": '{ "dependencies": { "@tauri-apps/plugin-updater": "^2" } }' }, /@tauri-apps\/plugin-updater/],
  ["a wider CSP", { "src-tauri/tauri.conf.json": JSON.stringify({ app: { security: { csp: "connect-src 'self' ipc: http://ipc.localhost https://github.com" } } }) }, /CSP connect-src/],
  ["a foreign endpoint", { "src-tauri/tauri.conf.json": JSON.stringify({ app: { security: { csp: CSP } }, plugins: { updater: { endpoints: ["https://example.org/stable.json"] } } }) }, /updater endpoint/],
  ["an updater that does not require the signed version", { "src-tauri/tauri.conf.json": confWith({ pubkey: "x", endpoints: UPDATER_CONF.endpoints }) }, /requireSignedVersion must be true/],
  ["requireSignedVersion switched off", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, requireSignedVersion: false }) }, /requireSignedVersion must be true/],
  ["downgrades allowed in the configuration", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, allowDowngrades: true }) }, /allowDowngrades must stay off/],
  ["certificate checks switched off in the configuration", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, dangerousAcceptInvalidCerts: true }) }, /dangerousAcceptInvalidCerts must stay off/],
  ["plain http allowed in the configuration", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, dangerousInsecureTransportProtocol: true }) }, /dangerousInsecureTransportProtocol must stay off/],
  ["a kebab-case spelling of a switch", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, "allow-downgrades": true }) }, /plugins\.updater\.allow-downgrades is not allowed/],
  ["installer arguments in the configuration", { "src-tauri/tauri.conf.json": confWith({ ...UPDATER_CONF, windows: { installerArgs: ["/D=C:\\x"] } }) }, /plugins\.updater\.windows is not allowed/],
  ["another public key at registration", { "src-tauri/src/lib.rs": 'mod updater;\nfn main() {\n    builder\n        .plugin(tauri_plugin_updater::Builder::new().pubkey("other").build())\n        .run();\n}\n' }, /registered as \.plugin\(tauri_plugin_updater::Builder::new\(\)\.build\(\)\)/],
  ["the plugin's own installer", { "src-tauri/src/updater.rs": UPDATER_RS + "async fn i(u: Update) { let _ = u.download_and_install(|_, _| {}, || {}).await; }\n" }, /must not use "download_and_install"/],
  ["the plugin's install()", { "src-tauri/src/updater.rs": UPDATER_RS + "fn i(u: Update, b: Vec<u8>) { let _ = u.install(b); }\n" }, /must not use "\.install\("/],
  ["a public key set in code", { "src-tauri/src/updater.rs": UPDATER_RS + 'fn c(app: &App) { let _ = app.updater_builder().pubkey("other"); }\n' }, /must not use "\.pubkey\("/],
  ["certificate checks switched off in code", { "src-tauri/src/updater.rs": UPDATER_RS + "fn c(b: ClientBuilder) -> ClientBuilder { b.danger_accept_invalid_certs(true) }\n" }, /must not use "danger_accept_invalid_certs"/],
  ["another host in the updater", { "src-tauri/src/updater.rs": 'use tauri_plugin_updater::UpdaterExt;\nconst M: &str = "https://objects.githubusercontent.com/x";\n' }, /the only host it may name/],
];
for (const [name, patch, re] of netCases) {
  test(`check-network: fails on ${name}`, () => {
    const dir = fixture(baseTree(patch));
    const r = run("check-network.mjs", dir);
    rmSync(dir, { recursive: true, force: true });
    ok(r.code === 1, `exit ${r.code}: ${r.out}`);
    ok(re.test(r.out), `message not found in: ${r.out}`);
  });
}

const wf = (uses) => ({ ".github/workflows/build.yml": `jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v5\n${uses}` });
test("check-actions-pinned: commits, GitHub's own actions and local workflows pass", () => {
  const dir = fixture(wf('      - uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3\n      - name: Sign\n        uses: "signpath/github-action-submit-signing-request@c92b958760219087e01f8d67a1669ed57afe2627"\n  manifest:\n    uses: ./.github/workflows/update-manifest.yml\n'));
  const r = run("check-actions-pinned.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 0 && /2 third-party reference\(s\)/.test(r.out), r.out);
});
for (const [name, line] of [
  ["a tag", "      - uses: Swatinem/rust-cache@v2\n"],
  ["a branch", "      - uses: dtolnay/rust-toolchain@stable\n"],
  ["a short commit", "      - uses: softprops/action-gh-release@8a0cd65\n"],
  ["a container image", "      - uses: docker://alpine:3\n"],
  ["a tag inside a named step", "      - name: Release\n        uses: softprops/action-gh-release@v3\n"],
]) {
  test(`check-actions-pinned: fails on ${name}`, () => {
    const dir = fixture(wf(line));
    const r = run("check-actions-pinned.mjs", dir);
    rmSync(dir, { recursive: true, force: true });
    ok(r.code === 1 && /not pinned to a commit/.test(r.out), `exit ${r.code}: ${r.out}`);
  });
}

// CONTRACT §7 item 19: the local test build cannot ship.
const DEVTEST_BUILD_RS = [
  "fn main() {",
  '    let devtest = std::env::var_os("CARGO_FEATURE_DEVTEST").is_some();',
  '    if devtest && std::env::var("PROFILE").as_deref() != Ok("debug") {',
  '        panic!("debug only");',
  "    }",
  "    if devtest {",
  "        println!(\"cargo:rustc-link-arg-bins=/MANIFESTUAC:level='asInvoker' uiAccess='false'\");",
  "    } else {",
  "        println!(",
  "            \"cargo:rustc-link-arg-bins=/MANIFESTUAC:level='requireAdministrator' uiAccess='false'\"",
  "        );",
  "    }",
  "}",
  "",
].join("\n");
const SHIPPED_WINDOW = { label: "main", title: "Nexum", width: 1600, height: 960, decorations: false, shadow: true, visible: false };
const DEVTEST_WINDOW = { ...SHIPPED_WINDOW, title: "Nexum test build", focus: false };
const DEVTEST_CONF = { identifier: "net.nexum.monitor.devtest", mainBinaryName: "NexumDevTest", build: { features: ["devtest"] } };
const devtestTree = (extra = {}) => ({
  "src-tauri/tauri.conf.json": JSON.stringify({ productName: "Nexum", mainBinaryName: "Nexum", identifier: "net.nexum.monitor", build: { frontendDist: "../dist" }, app: { withGlobalTauri: false, windows: [SHIPPED_WINDOW] } }),
  "tools/dev/tauri.devtest.conf.json": JSON.stringify({ ...DEVTEST_CONF, app: { windows: [DEVTEST_WINDOW] } }),
  "src-tauri/Cargo.toml": '[package]\nname = "nexum"\n\n[features]\ndevtest = ["windows/Win32_UI_WindowsAndMessaging"]\n\n[dependencies]\ntauri = { version = "2", features = ["tray-icon"] }\n',
  "src-tauri/build.rs": DEVTEST_BUILD_RS,
  "src-tauri/src/devtest.rs": '#[cfg(not(debug_assertions))]\ncompile_error!("debug only");\npub fn guard() {}\n',
  "src-tauri/src/lib.rs": '#[cfg(feature = "devtest")]\nmod devtest;\npub fn run() {\n    // devtest::guard is debug only\n    #[cfg(feature = "devtest")]\n    devtest::guard();\n}\n',
  ".github/workflows/build.yml": "jobs:\n  build:\n    steps:\n      - run: node .github/scripts/check-devtest.mjs\n      - run: npm run tauri -- build\n",
  ".github/scripts/smoke.ps1": "Write-Host 'ok'\n",
  "package.json": '{ "scripts": { "tauri": "tauri", "build": "tsc -b && vite build" } }',
  ...extra,
});
test("check-devtest: a test config that leaves the window alone passes", () => {
  const dir = fixture(devtestTree({ "tools/dev/tauri.devtest.conf.json": JSON.stringify(DEVTEST_CONF) }));
  const problems = checkSources(dir);
  rmSync(dir, { recursive: true, force: true });
  eq(problems, [], "findings");
});
test("check-devtest: the shipped tree with the test rig next to it passes", () => {
  const dir = fixture(devtestTree());
  const problems = checkSources(dir);
  const r = run("check-devtest.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  eq(problems, [], "findings");
  ok(r.code === 0 && /check OK/.test(r.out), `exit ${r.code}: ${r.out}`);
});
for (const [name, patch, re] of [
  ["the test identifier in the shipped config", { "src-tauri/tauri.conf.json": JSON.stringify({ productName: "Nexum", mainBinaryName: "Nexum", identifier: "net.nexum.monitor.devtest" }) }, /shipped identifier/],
  ["another binary name in the shipped config", { "src-tauri/tauri.conf.json": JSON.stringify({ productName: "Nexum", mainBinaryName: "NexumDevTest", identifier: "net.nexum.monitor" }) }, /mainBinaryName/],
  ["cargo features in the shipped config", { "src-tauri/tauri.conf.json": JSON.stringify({ productName: "Nexum", mainBinaryName: "Nexum", identifier: "net.nexum.monitor", build: { features: ["devtest"] } }) }, /build\.features/],
  ["a test config with the shipped identifier", { "tools/dev/tauri.devtest.conf.json": JSON.stringify({ identifier: "net.nexum.monitor", mainBinaryName: "NexumDevTest" }) }, /expected 'net\.nexum\.monitor\.devtest'/],
  ["devtest as a default feature", { "src-tauri/Cargo.toml": '[features]\ndefault = ["devtest"]\ndevtest = []\n' }, /default feature/],
  ["a build script without requireAdministrator", { "src-tauri/build.rs": DEVTEST_BUILD_RS.replace("requireAdministrator", "asInvoker") }, /no longer linked with/],
  ["an asInvoker manifest outside the feature", { "src-tauri/build.rs": DEVTEST_BUILD_RS.replace("    if devtest {\n", "    if true {\n") }, /not inside `if devtest/],
  ["a build script that accepts the feature in release", { "src-tauri/build.rs": DEVTEST_BUILD_RS.replace('Ok("debug")', 'Ok("release")') }, /refused outside the debug profile/],
  ["a devtest module that compiles in release", { "src-tauri/src/devtest.rs": "pub fn guard() {}\n" }, /compile_error/],
  ["a use of the module without the cfg", { "src-tauri/src/lib.rs": '#[cfg(feature = "devtest")]\nmod devtest;\npub fn run() {\n    devtest::guard();\n}\n' }, /without `#\[cfg\(feature = "devtest"\)\]`/],
  ["a workflow that passes cargo features", { ".github/workflows/build.yml": "jobs:\n  build:\n    steps:\n      - run: npm run tauri -- build --features devtest\n" }, /passes cargo features/],
  ["a workflow that uses the test config", { ".github/workflows/release.yml": "jobs:\n  build:\n    steps:\n      - run: npm run tauri -- build --config tools/dev/tauri.devtest.conf.json\n" }, /names the test config/],
  ["a CI script that runs the test rig", { ".github/scripts/smoke.ps1": "pwsh tools/dev/devtest.ps1 build\n" }, /names the test rig/],
  ["a workflow that passes the feature in cargo's short form", { ".github/workflows/build.yml": "jobs:\n  build:\n    steps:\n      - run: cargo build -F devtest\n" }, /names the test build or its cargo feature/],
  ["a workflow that passes the feature in the Tauri CLI's short form", { ".github/workflows/build.yml": "jobs:\n  build:\n    steps:\n      - run: npm run tauri -- build --debug -f devtest\n" }, /names the test build or its cargo feature/],
  ["an npm script with the feature in an inline config", { "package.json": JSON.stringify({ scripts: { rig: 'tauri build --debug --config {"build":{"features":["devtest"]}}' } }) }, /names the test build or its cargo feature/],
  ["a workflow that sets the Tauri config from the environment", { ".github/workflows/build.yml": "jobs:\n  build:\n    env:\n      TAURI_CONFIG: '{}'\n    steps:\n      - run: npm run tauri -- build\n" }, /Tauri config from the environment/],
  ["a test window that is not the shipped window", { "tools/dev/tauri.devtest.conf.json": JSON.stringify({ ...DEVTEST_CONF, app: { windows: [{ ...DEVTEST_WINDOW, decorations: true }] } }) }, /app\.windows\[0\]\.decorations/],
  ["a test window with the shipped title", { "tools/dev/tauri.devtest.conf.json": JSON.stringify({ ...DEVTEST_CONF, app: { windows: [{ ...DEVTEST_WINDOW, title: "Nexum" }] } }) }, /title of its own/],
  ["a test window that takes the focus", { "tools/dev/tauri.devtest.conf.json": JSON.stringify({ ...DEVTEST_CONF, app: { windows: [{ ...SHIPPED_WINDOW, title: "Nexum test build" }] } }) }, /focus: false/],
  ["a test config that changes more of the app than the window", { "tools/dev/tauri.devtest.conf.json": JSON.stringify({ ...DEVTEST_CONF, app: { withGlobalTauri: true, windows: [DEVTEST_WINDOW] } }) }, /nothing else under app/],
  ["an npm script that sets a test-build variable", { "package.json": '{ "scripts": { "tauri": "cross-env NEXUM_DEVTEST_SHOW=background tauri" } }' }, /names a test-build variable/],
]) {
  test(`check-devtest: fails on ${name}`, () => {
    const dir = fixture(devtestTree(patch));
    const r = run("check-devtest.mjs", dir);
    rmSync(dir, { recursive: true, force: true });
    ok(r.code === 1, `exit ${r.code}: ${r.out}`);
    ok(re.test(r.out), `message not found in: ${r.out}`);
  });
}
const exeManifest = (level) => `MZ\u0000<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level='${level}' uiAccess='false'/></requestedPrivileges></security></trustInfo></assembly>\u0000`;
test("check-devtest --exe: a requireAdministrator exe with the shipped identifier passes", () => {
  eq(checkExe(Buffer.from(`${exeManifest("requireAdministrator")}net.nexum.monitor\u0000Nexum`, "latin1")).problems, [], "findings");
});
for (const [name, body, re] of [
  ["an asInvoker manifest", `${exeManifest("asInvoker")}net.nexum.monitor\u0000`, /asks for 'asInvoker'/],
  ["a second, weaker manifest", `${exeManifest("requireAdministrator")}${exeManifest("highestAvailable")}net.nexum.monitor\u0000`, /asks for 'highestAvailable'/],
  ["no manifest", "MZ\u0000net.nexum.monitor\u0000", /no requestedExecutionLevel/],
  ["the test identifier", `${exeManifest("requireAdministrator")}net.nexum.monitor.devtest\u0000`, /local test build/],
  ["the test data folder name", `${exeManifest("requireAdministrator")}net.nexum.monitor\u0000NexumDevTest\u0000`, /local test build/],
  ["a missing shipped identifier", `${exeManifest("requireAdministrator")}com.example.app\u0000`, /is not in the file/],
]) {
  test(`check-devtest --exe: fails on ${name}`, () => {
    const { problems } = checkExe(Buffer.from(body, "latin1"));
    ok(problems.some((p) => re.test(p)), `message not found in: ${JSON.stringify(problems)}`);
  });
}

// ------------------------------------------------------------------ check-installer

// A plain bottom-up BMP, all white; `corner` is the top left pixel.
function bmp(w, h, { bits = 24, corner = [255, 255, 255] } = {}) {
  const row = (w * (bits / 8) + 3) & ~3;
  const b = Buffer.alloc(54 + row * h, 255);
  b.fill(0, 0, 54);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(bits, 28);
  b.writeUInt32LE(row * h, 34);
  const top = 54 + (h - 1) * row; // the top row is stored last
  b[top] = corner[2];
  b[top + 1] = corner[1];
  b[top + 2] = corner[0];
  return b;
}
const INSTALLER_HOOKS = [
  "; texts",
  '!define MUI_WELCOMEPAGE_TITLE "Welcome to Nexum"',
  '!define MUI_WELCOMEPAGE_TEXT "Nexum shows what your PC is doing.$\\r$\\n$\\r$\\nClick Next to continue."',
  '!define MUI_FINISHPAGE_TITLE "Nexum is installed"',
  '!define MUI_FINISHPAGE_TEXT "Click Finish to close Setup."',
  'VIAddVersionKey "CompanyName" "Nexum"',
  "",
].join("\n");
const INSTALLER_LANG = [
  "; texts",
  'LangString appRunning ${LANG_ENGLISH} "{{product_name}} is running. Close it, then try again."',
  'LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"',
  "",
].join("\n");
// What the check looks for inside the Tauri CLI: its NSIS template and its English texts.
const CLI_TEMPLATE = [
  "\u0000Unicode true",
  "!include MUI2.nsh",
  "{{#if installer_hooks}}",
  '!include "{{installer_hooks}}"',
  "{{/if}}",
  '!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"',
  '!define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"',
  "!insertmacro MUI_PAGE_WELCOME",
  "!define MUI_FINISHPAGE_RUN",
  "!insertmacro MUI_PAGE_FINISH\u0000",
  'LangString appRunning ${LANG_ENGLISH} "{{product_name}} is running!"',
  'LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"\u0000',
].join("\n");
const CLI_FILE = "node_modules/@tauri-apps/cli-test/cli.test.node";
const INSTALLER_CONF = {
  productName: "Nexum",
  bundle: {
    publisher: "Nexum",
    copyright: "Copyright © 2026 Nexum",
    shortDescription: "PC telemetry",
    icon: ["icons/icon.ico"],
    windows: {
      nsis: {
        installerIcon: "icons/icon.ico",
        uninstallerIcon: "icons/icon.ico",
        sidebarImage: "installer/sidebar.bmp",
        headerImage: "installer/header.bmp",
        installerHooks: "installer/hooks.nsh",
        languages: ["English"],
        customLanguageFiles: { English: "installer/English.nsh" },
        displayLanguageSelector: false,
      },
    },
  },
};
const installerConf = (patch) => {
  const conf = JSON.parse(JSON.stringify(INSTALLER_CONF));
  patch(conf.bundle.windows.nsis, conf);
  return JSON.stringify(conf);
};
const installerTree = (extra = {}) => ({
  "src-tauri/tauri.conf.json": JSON.stringify(INSTALLER_CONF),
  "src-tauri/icons/icon.ico": "ico",
  "src-tauri/installer/sidebar.bmp": bmp(164, 314),
  "src-tauri/installer/header.bmp": bmp(150, 57),
  "src-tauri/installer/hooks.nsh": INSTALLER_HOOKS,
  "src-tauri/installer/English.nsh": INSTALLER_LANG,
  [CLI_FILE]: CLI_TEMPLATE,
  ...extra,
});
test("check-installer: the wired artwork, texts and a matching CLI template pass", () => {
  const dir = fixture(installerTree());
  const r = run("check-installer.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 0, `exit ${r.code}: ${r.out}`);
});
for (const [name, patch, re] of [
  ["a sidebar bitmap of another size", { "src-tauri/installer/sidebar.bmp": bmp(328, 628) }, /328 x 628: expected 164 x 314/],
  ["a bitmap with an alpha channel", { "src-tauri/installer/header.bmp": bmp(150, 57, { bits: 32 }) }, /32 bits per pixel/],
  ["a bitmap that does not start white", { "src-tauri/installer/header.bmp": bmp(150, 57, { corner: [239, 239, 242] }) }, /top left pixel is not white/],
  ["a file that is not a bitmap", { "src-tauri/installer/sidebar.bmp": "PNG" }, /not a BMP file/],
  ["a bitmap that is not wired in the config", { "src-tauri/tauri.conf.json": installerConf((n) => delete n.sidebarImage) }, /nsis\.sidebarImage is undefined/],
  ["a custom NSIS template", { "src-tauri/tauri.conf.json": installerConf((n) => (n.template = "installer/installer.nsi")) }, /nsis\.template is set/],
  ["another header for the uninstaller", { "src-tauri/tauri.conf.json": installerConf((n) => (n.uninstallerHeaderImage = "installer/other.bmp")) }, /uninstaller shows the same header/],
  ["a second language", { "src-tauri/tauri.conf.json": installerConf((n) => (n.languages = ["English", "German"])) }, /nsis\.languages/],
  ["a publisher that is not the company name", { "src-tauri/tauri.conf.json": installerConf((n, c) => (c.bundle.publisher = "Someone")) }, /they are one name/],
  ["a hook macro in the texts file", { "src-tauri/installer/hooks.nsh": `${INSTALLER_HOOKS}!macro NSIS_HOOK_POSTINSTALL\n  ExecWait "x.exe"\n!macroend\n` }, /no code/],
  ["a function in the texts file", { "src-tauri/installer/hooks.nsh": `${INSTALLER_HOOKS}Function .onGUIEnd\nFunctionEnd\n` }, /no code/],
  ["a variable in a page text", { "src-tauri/installer/hooks.nsh": INSTALLER_HOOKS.replace("Click Finish to close Setup.", "Installed in $INSTDIR.") }, /no code/],
  ["a setting of the template in the texts file", { "src-tauri/installer/hooks.nsh": `${INSTALLER_HOOKS}!define MUI_FINISHPAGE_RUN_NOTCHECKED\n` }, /no code/],
  ["a missing page text", { "src-tauri/installer/hooks.nsh": INSTALLER_HOOKS.replace(/^!define MUI_FINISHPAGE_TEXT.*\n/m, "") }, /MUI_FINISHPAGE_TEXT is not defined/],
  ["a banned word on the Welcome page", { "src-tauri/installer/hooks.nsh": INSTALLER_HOOKS.replace("shows what your PC is doing", "can boost your PC") }, /banned word "boost" in MUI_WELCOMEPAGE_TEXT/],
  ['the word "agent" in an installer message', { "src-tauri/installer/English.nsh": INSTALLER_LANG.replace("{{product_name}} is running.", "The Nexum agent is running.") }, /banned word "agent" in appRunning/],
  ["code in the language file", { "src-tauri/installer/English.nsh": `${INSTALLER_LANG}!include "other.nsh"\n` }, /only LangString/],
  ["a text the bundler has and the language file lacks", { "src-tauri/installer/English.nsh": INSTALLER_LANG.replace(/^LangString createDesktop.*\n/m, "") }, /English\.nsh lacks createDesktop/],
  ["a text the bundler no longer has", { "src-tauri/installer/English.nsh": `${INSTALLER_LANG}LangString gone \${LANG_ENGLISH} "x"\n` }, /English\.nsh defines gone/],
  ["a template that sets a page text itself", { [CLI_FILE]: CLI_TEMPLATE.replace("!insertmacro MUI_PAGE_WELCOME", '!define MUI_WELCOMEPAGE_TITLE "x"\n!insertmacro MUI_PAGE_WELCOME') }, /now defines MUI_WELCOMEPAGE_TITLE itself/],
  ["a template that includes the texts file after the Welcome page", { [CLI_FILE]: CLI_TEMPLATE.replace('!include "{{installer_hooks}}"\n', "").replace("!define MUI_FINISHPAGE_RUN", '!include "{{installer_hooks}}"\n!define MUI_FINISHPAGE_RUN') }, /no longer includes the hooks file between/],
  ["a template that sets the company name itself", { [CLI_FILE]: CLI_TEMPLATE.replace("!insertmacro MUI_PAGE_WELCOME", 'VIAddVersionKey "CompanyName" "${MANUFACTURER}"\n!insertmacro MUI_PAGE_WELCOME') }, /sets CompanyName itself/],
  ["a template without the sidebar bitmap", { [CLI_FILE]: CLI_TEMPLATE.replace('!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"\n', "") }, /no longer takes sidebarImage/],
  ["a template that moves the header bitmap to the right", { [CLI_FILE]: CLI_TEMPLATE.replace("!insertmacro MUI_PAGE_WELCOME", "!define MUI_HEADERIMAGE_RIGHT\n!insertmacro MUI_PAGE_WELCOME") }, /header bitmap on the right/],
  ["a CLI without an NSIS template", { [CLI_FILE]: "\u0000nothing here\u0000" }, /NSIS template was not found/],
]) {
  test(`check-installer: fails on ${name}`, () => {
    const dir = fixture(installerTree(patch));
    const r = run("check-installer.mjs", dir);
    rmSync(dir, { recursive: true, force: true });
    ok(r.code === 1, `exit ${r.code}: ${r.out}`);
    ok(re.test(r.out), `message not found in: ${r.out}`);
  });
}
test("check-installer: fails when the Tauri CLI is not installed", () => {
  const tree = installerTree();
  delete tree[CLI_FILE];
  const dir = fixture(tree);
  const r = run("check-installer.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 1 && /Tauri CLI is not installed/.test(r.out), `exit ${r.code}: ${r.out}`);
});
test("check-installer: a wizard bitmap must have the exact size and format", () => {
  eq(checkBmp(bmp(164, 314), 164, 314), [], "a good sidebar");
  ok(checkBmp(bmp(164, 313), 164, 314).length === 1, "one row short");
  ok(checkBmp(Buffer.concat([bmp(150, 57), Buffer.alloc(4)]), 150, 57).length === 1, "trailing bytes");
});

// A minimal PE file with one icon group and a version resource, built here, and the .ico
// that holds the same images.
function peWithResources({ images, strings }) {
  const align4 = (n) => (n + 3) & ~3;
  const wide = (s) => Buffer.from(`${s}\u0000`, "utf16le");
  const pad = (b) => Buffer.concat([b, Buffer.alloc(align4(b.length) - b.length)]);
  // A version block: length, value length, type, key, then value and children, 4-byte aligned.
  const vblock = (key, value, type, children) => {
    let body = Buffer.concat([pad(Buffer.concat([Buffer.alloc(6), wide(key)])), value]);
    for (const c of children) body = Buffer.concat([pad(body), c]);
    body.writeUInt16LE(body.length, 0);
    body.writeUInt16LE(type === 1 ? value.length / 2 : value.length, 2);
    body.writeUInt16LE(type, 4);
    return body;
  };
  const strs = Object.entries(strings).filter(([, v]) => v !== undefined).map(([k, v]) => vblock(k, wide(v), 1, []));
  const versionData = vblock("VS_VERSION_INFO", Buffer.alloc(52), 0, [
    vblock("StringFileInfo", Buffer.alloc(0), 1, [vblock("040904b0", Buffer.alloc(0), 1, strs)]),
    vblock("VarFileInfo", Buffer.alloc(0), 1, [vblock("Translation", Buffer.from([0x09, 0x04, 0xb0, 0x04]), 0, [])]),
  ]);
  const group = Buffer.alloc(6 + images.length * 14);
  group.writeUInt16LE(1, 2);
  group.writeUInt16LE(images.length, 4);
  images.forEach((img, i) => {
    const e = 6 + i * 14;
    group[e] = group[e + 1] = 16 * (i + 1);
    group.writeUInt32LE(img.length, e + 8);
    group.writeUInt16LE(i + 1, e + 12);
  });
  const types = [
    [3, images.map((data, i) => ({ id: i + 1, data }))],
    [14, [{ id: 1, data: group }]],
    [16, [{ id: 1, data: versionData }]],
  ];
  // The resource section: a directory per type, per name and per language, then the data
  // entries, then the data.
  const RVA = 0x1000;
  const dirs = [];
  const entries = [];
  const links = [];
  const dir = (count) => {
    const d = { at: 0, buf: Buffer.alloc(16 + count * 8) };
    d.buf.writeUInt16LE(count, 14);
    dirs.push(d);
    return d;
  };
  const root = dir(types.length);
  types.forEach(([type, items], ti) => {
    const typeDir = dir(items.length);
    links.push([root, ti, type, typeDir]);
    items.forEach((item, ii) => {
      const nameDir = dir(1);
      links.push([typeDir, ii, item.id, nameDir]);
      const entry = { at: 0, data: item.data, dataAt: 0 };
      entries.push(entry);
      links.push([nameDir, 0, 1033, entry]);
    });
  });
  let at = 0;
  for (const d of dirs) {
    d.at = at;
    at += d.buf.length;
  }
  for (const e of entries) {
    e.at = at;
    at += 16;
  }
  for (const e of entries) {
    e.dataAt = at;
    at = align4(at + e.data.length);
  }
  const rsrc = Buffer.alloc(at);
  for (const [parent, index, id, child] of links) {
    parent.buf.writeUInt32LE(id, 16 + index * 8);
    parent.buf.writeUInt32LE(child.buf ? (child.at | 0x80000000) >>> 0 : child.at, 16 + index * 8 + 4);
  }
  for (const d of dirs) d.buf.copy(rsrc, d.at);
  for (const e of entries) {
    rsrc.writeUInt32LE(RVA + e.dataAt, e.at);
    rsrc.writeUInt32LE(e.data.length, e.at + 4);
    e.data.copy(rsrc, e.dataAt);
  }
  const pe = Buffer.alloc(0x200 + rsrc.length);
  pe.write("MZ", 0, "latin1");
  pe.writeUInt32LE(0x40, 0x3c);
  pe.write("PE\u0000\u0000", 0x40, "latin1");
  pe.writeUInt16LE(1, 0x46); // one section
  pe.writeUInt16LE(240, 0x54); // size of the optional header (PE32+)
  const opt = 0x58;
  pe.writeUInt16LE(0x20b, opt);
  pe.writeUInt32LE(RVA, opt + 112 + 2 * 8); // data directory 2: the resource table
  pe.writeUInt32LE(rsrc.length, opt + 112 + 2 * 8 + 4);
  const sec = opt + 240;
  pe.write(".rsrc", sec, "latin1");
  pe.writeUInt32LE(rsrc.length, sec + 8);
  pe.writeUInt32LE(RVA, sec + 12);
  pe.writeUInt32LE(rsrc.length, sec + 16);
  pe.writeUInt32LE(0x200, sec + 20);
  rsrc.copy(pe, 0x200);
  return pe;
}
function icoWith(images) {
  const head = Buffer.alloc(6 + images.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let at = head.length;
  images.forEach((img, i) => {
    const e = 6 + i * 16;
    head[e] = head[e + 1] = 16 * (i + 1);
    head.writeUInt32LE(img.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += img.length;
  });
  return Buffer.concat([head, ...images]);
}
const ICON_IMAGES = [Buffer.from("first icon image"), Buffer.from("second, larger icon image")];
const EXE_STRINGS = { CompanyName: "Nexum", FileDescription: "Nexum", FileVersion: "1.2.0", LegalCopyright: "Copyright © 2026 Nexum", ProductName: "Nexum", ProductVersion: "1.2.0" };
const EXE_EXPECTED = { ProductName: "Nexum", FileDescription: "Nexum", CompanyName: "Nexum", LegalCopyright: "Copyright © 2026 Nexum" };
test("check-installer --built: reads the icon and the file properties of an exe", () => {
  const exe = peWithResources({ images: ICON_IMAGES, strings: EXE_STRINGS });
  const pe = readPe(exe);
  eq(pe.version, EXE_STRINGS, "version strings");
  eq(pe.icons.map((i) => i.sha256), readIco(icoWith(ICON_IMAGES)).map((i) => i.sha256), "icon images");
  eq(checkExeProperties(exe, icoWith(ICON_IMAGES), EXE_EXPECTED), [], "findings");
});
for (const [name, exe, re] of [
  ["another icon", peWithResources({ images: [Buffer.from("stock NSIS icon")], strings: EXE_STRINGS }), /its icon is not src-tauri\/icons\/icon\.ico/],
  ["a missing company name", peWithResources({ images: ICON_IMAGES, strings: { ...EXE_STRINGS, CompanyName: undefined } }), /file property CompanyName/],
  ["another copyright line", peWithResources({ images: ICON_IMAGES, strings: { ...EXE_STRINGS, LegalCopyright: "Copyright (c) 2026 Nexum" } }), /file property LegalCopyright/],
  ["an empty version", peWithResources({ images: ICON_IMAGES, strings: { ...EXE_STRINGS, ProductVersion: "" } }), /file property ProductVersion/],
  ["a file that is not a program", Buffer.from("MZ not a program".padEnd(80, " ")), /could not be read/],
]) {
  test(`check-installer --built: fails on ${name}`, () => {
    const problems = checkExeProperties(exe, icoWith(ICON_IMAGES), EXE_EXPECTED);
    ok(problems.some((p) => re.test(p)), `message not found in: ${JSON.stringify(problems)}`);
  });
}

// ------------------------------------------------------------------ check-copy

const copyTree = (extra = {}) => ({
  "src-frontend/a.tsx": 'export const A = () => <p title="Not available right now">Sensors</p>;\nexport const id = "agent-status";\nif (x === "agent offline") {}\n',
  "src-frontend/lib/t.ts": 'export const EVENT = "agentOffline";\nexport type T = "agent offline";\nexport const ok = "Try again";\n',
  "src-tauri/src/a.rs": 'const N: &str = "nexum-agent.exe";\nfn f() { eprintln!("agent exited: {}", 1); let _ = x.contains("agent text"); }\n#[cfg(test)]\nmod t { const X: &str = "Hardware agent offline"; }\n',
  ...extra,
});
test("check-copy: identifiers, comparisons, logs and tests pass", () => {
  const dir = fixture(copyTree());
  const r = run("check-copy.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 0, r.out);
});
const copyCases = [
  ["JSX text", { "src-frontend/b.tsx": "export const B = () => <p>Agent offline</p>;\n" }, /b\.tsx,line=1::banned word "agent"/],
  ["a JSX attribute", { "src-frontend/b.tsx": 'export const B = () => <p title="Agent">x</p>;\n' }, /banned word "agent"/],
  ["a .ts string", { "src-frontend/lib/s.ts": 'export const T = "Restart the hardware agent";\n' }, /s\.ts,line=1::banned word "agent"/],
  ["an older banned word in .ts", { "src-frontend/lib/s.ts": 'export const T = "Empty the trash now";\n' }, /banned word "trash"/],
  ["a Rust error string", { "src-tauri/src/b.rs": 'fn f() -> Result<(), String> {\n    Err("Hardware agent is not running".to_string())\n}\n' }, /b\.rs,line=2::banned word "agent"/],
  ["a Rust format! payload", { "src-tauri/src/b.rs": 'fn f() { s.message = format!("Agent: {}", m); }\n' }, /banned word "agent"/],
  ["an allow-list entry for agent", { "src-frontend/b.tsx": "export const B = () => <p>Agent offline</p>;\n", ".github/copy-allowlist.txt": "src-frontend/b.tsx:1:agent\n" }, /has no exceptions/],
];
for (const [name, patch, re] of copyCases) {
  test(`check-copy: fails on ${name}`, () => {
    const dir = fixture(copyTree(patch));
    const r = run("check-copy.mjs", dir);
    rmSync(dir, { recursive: true, force: true });
    ok(r.code === 1, `exit ${r.code}: ${r.out}`);
    ok(re.test(r.out), `message not found in: ${r.out}`);
  });
}
test("check-copy: a line allow-list entry does not excuse agent", () => {
  const dir = fixture(copyTree({ "src-frontend/b.tsx": "export const B = () => <p>Agent junk</p>;\n", ".github/copy-allowlist.txt": "src-frontend/b.tsx:1\n" }));
  const r = run("check-copy.mjs", dir);
  rmSync(dir, { recursive: true, force: true });
  ok(r.code === 1 && /banned word "agent"/.test(r.out) && !/banned word "junk"/.test(r.out), r.out);
});

// ------------------------------------------------------------------ make + verify, with a fake GitHub

async function testAsync(name, fn) {
  const log = console.log;
  console.log = () => {};
  try {
    await fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
  } finally {
    console.log = log;
  }
}
async function rejects(promise, pattern, what) {
  try {
    await promise;
  } catch (e) {
    if (!(e instanceof CheckError)) throw new Error(`${what}: not a check failure: ${e.message}`);
    if (!pattern.test(e.message)) throw new Error(`${what}: wrong error "${e.message}"`);
    return;
  }
  throw new Error(`${what}: expected a failure`);
}

function releaseFixture({ tag, prerelease, draft = false, sign = true, tamper = false, suffix = "" }) {
  const version = tag.slice(1);
  const key = makeKey();
  const data = randomBytes(8192);
  const signature = key.signFile(data, `timestamp:1764273600\tfile:${installerName(version)}\tversion:${version}`);
  const asset = `Nexum_${version}_x64-setup${suffix}.exe`;
  const base = `${PREFIX}${tag}/`;
  const served = new Map([[`${base}${asset}`, tamper ? randomBytes(8192) : data]]);
  if (sign) served.set(`${base}${asset}.sig`, Buffer.from(signature));
  const dir = fixture({
    "tauri.conf.json": JSON.stringify({ plugins: { updater: { pubkey: key.pubkey, endpoints: [`${PREFIX}updates/stable.json`] } } }),
    "CHANGELOG.md": "# Changelog\n\n## 1.2.0\n\n- Something new.\n",
    "release.json": JSON.stringify({
      tag_name: tag, draft, prerelease, published_at: "2026-11-27T20:00:00Z",
      assets: [...served.keys()].map((u) => ({ name: u.slice(base.length), browser_download_url: u })),
    }),
  });
  const fetchImpl = async (url) => (served.has(String(url)) ? new Response(served.get(String(url))) : new Response("not found", { status: 404 }));
  const args = { release: join(dir, "release.json"), out: join(dir, "out"), config: join(dir, "tauri.conf.json"), changelog: join(dir, "CHANGELOG.md") };
  return { dir, args, fetchImpl, version };
}

const realFetch = globalThis.fetch;
const savedOutput = process.env.GITHUB_OUTPUT;
delete process.env.GITHUB_OUTPUT;
delete process.env.NEXUM_UPDATE_VERIFY_PUBKEY;

await testAsync("make + verify: a published preview becomes a manifest that verifies", async () => {
  const f = releaseFixture({ tag: "v1.2.0-preview.2", prerelease: true, suffix: "-UNSIGNED-PREVIEW" });
  globalThis.fetch = f.fetchImpl;
  await cmdMake(f.args);
  const manifest = JSON.parse(readFileSync(join(f.args.out, "manifest.json"), "utf8"));
  eq([manifest.version, manifest.notes, manifest.pub_date], ["1.2.0-preview.2", "- Something new.", "2026-11-27T20:00:00Z"]);
  ok(manifest.platforms["windows-x86_64-nsis"].url.endsWith("/v1.2.0-preview.2/Nexum_1.2.0-preview.2_x64-setup-UNSIGNED-PREVIEW.exe"), "url");
  await cmdVerify({ manifest: join(f.args.out, "manifest.json"), tag: "v1.2.0-preview.2", config: f.args.config });
  await rejects(cmdVerify({ manifest: join(f.args.out, "manifest.json"), tag: "v1.2.0", config: f.args.config }), /manifest version/, "wrong tag");
  rmSync(f.dir, { recursive: true, force: true });
});
await testAsync("make: a stable release goes to both channels", async () => {
  const f = releaseFixture({ tag: "v1.2.0", prerelease: false });
  globalThis.fetch = f.fetchImpl;
  const out = join(f.dir, "gh-output");
  process.env.GITHUB_OUTPUT = out;
  try {
    await cmdMake(f.args);
  } finally {
    delete process.env.GITHUB_OUTPUT;
  }
  ok(/^channels=stable preview$/m.test(readFileSync(out, "utf8")), "channels output");
  rmSync(f.dir, { recursive: true, force: true });
});
const makeFailures = [
  ["a draft", { tag: "v1.2.0", prerelease: false, draft: true }, /is a draft/],
  ["a preview tag that is not a pre-release", { tag: "v1.2.0-preview.1", prerelease: false, suffix: "-UNSIGNED-PREVIEW" }, /not marked as a pre-release/],
  ["a stable tag marked pre-release", { tag: "v1.2.0", prerelease: true }, /marked as a pre-release/],
  ["a release without .sig", { tag: "v1.2.0", prerelease: false, sign: false }, /has no Nexum_1\.2\.0_x64-setup\.exe\.sig/],
  ["an installer that was replaced after signing", { tag: "v1.2.0", prerelease: false, tamper: true }, /signature check failed/],
];
for (const [name, opts, re] of makeFailures) {
  await testAsync(`make: refuses ${name}`, async () => {
    const f = releaseFixture(opts);
    globalThis.fetch = f.fetchImpl;
    await rejects(cmdMake(f.args), re, name);
    ok(!existsSync(join(f.args.out, "manifest.json")), "no manifest may be written");
    rmSync(f.dir, { recursive: true, force: true });
  });
}
await testAsync("key rotation: NEXUM_UPDATE_VERIFY_PUBKEY replaces the config key for the checks", async () => {
  const f = releaseFixture({ tag: "v1.2.0", prerelease: false });
  globalThis.fetch = f.fetchImpl;
  const conf = JSON.parse(readFileSync(f.args.config, "utf8"));
  const oldKey = conf.plugins.updater.pubkey;
  conf.plugins.updater.pubkey = makeKey().pubkey; // the config already carries the NEW key
  writeFileSync(f.args.config, JSON.stringify(conf));
  await rejects(cmdMake(f.args), /signed with key/, "new key in config, old signature");
  process.env.NEXUM_UPDATE_VERIFY_PUBKEY = oldKey;
  try {
    await cmdMake(f.args);
  } finally {
    delete process.env.NEXUM_UPDATE_VERIFY_PUBKEY;
  }
  rmSync(f.dir, { recursive: true, force: true });
});

globalThis.fetch = realFetch;
if (savedOutput !== undefined) process.env.GITHUB_OUTPUT = savedOutput;

// ------------------------------------------------------------------ result

if (failures.length) {
  console.log(`CI script self-test FAILED: ${failures.length} of ${passed + failures.length}`);
  for (const f of failures) console.log(`::error::${f}`);
  process.exit(1);
}
console.log(`CI script self-test OK: ${passed} tests.`);

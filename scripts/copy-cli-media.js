#!/usr/bin/env node
/**
 * Copy the agent-profile media from the CLI (the single source of truth) into
 * this extension's `media/profile/` before bundling. The profile section files
 * live in `autodev-cli/media/profile/`; the extension bundles the CLI's
 * profileBuilder, which reads media relative to the running bundle
 * (`<bundle>/../media/profile`), so the files must be present on disk here at
 * package time. This dir is gitignored — it is generated, never edited here.
 *
 * DRIFT GUARD: the destination is cleaned first (so a section removed upstream
 * does not linger) and, after copying, every file named in the CLI's
 * `PROFILE_SECTIONS` must be present — otherwise the build FAILS. This makes a
 * stale/incomplete profile snapshot (e.g. missing the 00a–00i pillars) shipping
 * silently impossible: if the bundled profileBuilder knows about a section, its
 * markdown must have been copied here too.
 */
const fs = require('fs');
const path = require('path');

// Read the media from the installed autodev-cli package (the exact version
// pinned in package.json devDependencies), the same package esbuild bundles the
// shared core from. Local release builds and CI therefore ship identical media.
let cliRoot;
try {
  cliRoot = path.dirname(require.resolve('autodev-cli/package.json'));
} catch (err) {
  console.error(`copy-cli-media: autodev-cli is not installed — run \`npm ci\` first (${err.message})`);
  process.exit(1);
}
const cliVersion = require(path.join(cliRoot, 'package.json')).version;
// A release must ship the pinned CLI. After a `npm install --no-save ../autodev-cli`
// try-out, a forgotten `npm ci` would otherwise bundle the sibling checkout.
const pinned = require('../package.json').devDependencies['autodev-cli'];
// A linked checkout can carry the pinned version number with unpublished changes.
let linked = false;
try { linked = fs.lstatSync(path.resolve(__dirname, '..', 'node_modules', 'autodev-cli')).isSymbolicLink(); } catch { linked = true; }
if ((cliVersion !== pinned || linked) && process.env.AUTODEV_ALLOW_UNPINNED_CLI !== '1') {
  console.error(`copy-cli-media: installed autodev-cli@${cliVersion}${linked ? ' (a linked checkout)' : ''} is not the pinned ${pinned} from npm; run \`npm ci\` (or set AUTODEV_ALLOW_UNPINNED_CLI=1 for a local try-out)`);
  process.exit(1);
}
const src = path.join(cliRoot, 'media', 'profile');
const dest = path.resolve(__dirname, '..', 'media', 'profile');

if (!fs.existsSync(src)) {
  console.error(`copy-cli-media: source not found: ${src} — the installed autodev-cli@${cliVersion} ships no media/profile/`);
  process.exit(1);
}

// Start clean so sections removed upstream do not persist as stale artifacts.
if (fs.existsSync(dest)) {
  for (const f of fs.readdirSync(dest)) {
    if (f.endsWith('.md')) { fs.rmSync(path.join(dest, f)); }
  }
}
fs.mkdirSync(dest, { recursive: true });

let n = 0;
for (const f of fs.readdirSync(src)) {
  if (f.endsWith('.md')) { fs.copyFileSync(path.join(src, f), path.join(dest, f)); n++; }
}
console.log(`copy-cli-media: copied ${n} profile section(s) from autodev-cli@${cliVersion} → media/profile/`);

// Parity check against the bundled profileBuilder's section list. Every section
// the extension will try to deploy at runtime must have its md on disk here.
let sections;
try {
  ({ PROFILE_SECTIONS: sections } = require('autodev-cli/profileBuilder'));
} catch (err) {
  console.error(`copy-cli-media: could not load autodev-cli/profileBuilder for the parity check — ${err.message}`);
  process.exit(1);
}
const missing = sections
  .map((s) => s.file)
  .filter((file) => !fs.existsSync(path.join(dest, file)));
if (missing.length > 0) {
  console.error(
    `copy-cli-media: FAIL — ${missing.length} profile section file(s) named in PROFILE_SECTIONS are missing from media/profile/:\n  ${missing.join('\n  ')}\n` +
      `The installed autodev-cli@${cliVersion} ships profile media that does not match its PROFILE_SECTIONS.`,
  );
  process.exit(1);
}
console.log(`copy-cli-media: parity OK — all ${sections.length} PROFILE_SECTIONS present in media/profile/`);

// ---------------------------------------------------------------------------
// Skills — sync the CLI's bundled Agent Skills (media/skills/<slug>/SKILL.md)
// into this extension's media/skills/ so the bundled profileBuilder/protocolSections
// deploy them at runtime (applyAllSkills reads <bundle>/../media/skills). This is
// ADDITIVE (per-slug overwrite): we copy every skill dir the CLI provides but do
// NOT wipe skills the extension already carries, so the new master `autodev` skill
// ships without disturbing pre-existing bundled skills.
// ---------------------------------------------------------------------------
const skillsSrc = path.join(cliRoot, 'media', 'skills');
const skillsDest = path.resolve(__dirname, '..', 'media', 'skills');
let skillCount = 0;
if (fs.existsSync(skillsSrc)) {
  fs.mkdirSync(skillsDest, { recursive: true });
  for (const slug of fs.readdirSync(skillsSrc)) {
    const srcSkill = path.join(skillsSrc, slug, 'SKILL.md');
    if (!fs.existsSync(srcSkill)) { continue; }
    const destSlugDir = path.join(skillsDest, slug);
    fs.mkdirSync(destSlugDir, { recursive: true });
    fs.copyFileSync(srcSkill, path.join(destSlugDir, 'SKILL.md'));
    skillCount++;
  }
  console.log(`copy-cli-media: copied ${skillCount} skill(s) from CLI → media/skills/`);
} else {
  console.log('copy-cli-media: no CLI media/skills/ dir — skipping skills sync');
}

// Parity: the master `autodev` skill MUST be present after sync, or the keyword-
// triggered protocol router would silently not ship in the extension bundle.
const masterSkill = path.join(skillsDest, 'autodev', 'SKILL.md');
if (!fs.existsSync(masterSkill)) {
  console.error(
    'copy-cli-media: FAIL — the master skill media/skills/autodev/SKILL.md is missing after sync. ' +
      `The installed autodev-cli@${cliVersion} does not ship it; pin a CLI release that does.`,
  );
  process.exit(1);
}
console.log('copy-cli-media: parity OK — master skill media/skills/autodev/SKILL.md present.');

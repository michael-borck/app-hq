#!/usr/bin/env node
// Writes latest.json, the file a Tauri app's updater reads, for one release.
//
// Why this exists: tauri-action can write latest.json itself, but every
// platform job then reads the file, adds its own entries, deletes the old copy
// and uploads a new one. Two jobs finishing in the same second collide: one
// fails with "Not Found", or one job's entries are lost without a word. So the
// build jobs upload only their installers and signatures, and this script
// writes latest.json once, after all of them, from what is on the release.
//
// Usage:
//   node compose-latest-json.mjs <owner/repo> <tag>            write and upload
//   node compose-latest-json.mjs <owner/repo> <tag> --dry-run  print, upload nothing
//   node compose-latest-json.mjs <owner/repo> <tag> --check    compare with the
//                                  latest.json already on the release (a self-test)
// Options: --version 1.2.3 (default: the tag without its leading "v"),
//          --prefer-nsis (use the setup.exe, not the .msi, as Windows' main entry).
// Needs the gh CLI, signed in (GH_TOKEN in GitHub Actions).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [repo, tag] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--version');
if (!repo || !tag) {
  console.error('Usage: compose-latest-json.mjs <owner/repo> <tag> [--dry-run | --check] [--version x.y.z] [--prefer-nsis]');
  process.exit(2);
}
const version = option('--version') ?? tag.replace(/^[^0-9]*/, '');
const preferNsis = flag('--prefer-nsis');

const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** What kind of updater file a name is, or null when it is not one. Zipped forms are Tauri 1's. */
function kindOf(name) {
  if (name.endsWith('.app.tar.gz')) return { os: 'darwin', bundle: 'app', rank: 100 };
  if (name.endsWith('.AppImage') || name.endsWith('.AppImage.tar.gz')) return { os: 'linux', bundle: 'appimage', rank: 100 };
  if (name.endsWith('.deb')) return { os: 'linux', bundle: 'deb', rank: 2 };
  if (name.endsWith('.rpm')) return { os: 'linux', bundle: 'rpm', rank: 1 };
  if (name.endsWith('.msi') || name.endsWith('.msi.zip')) return { os: 'windows', bundle: 'msi', rank: preferNsis ? 99 : 100 };
  if (name.endsWith('.exe') || name.endsWith('.nsis.zip')) return { os: 'windows', bundle: 'nsis', rank: preferNsis ? 100 : 99 };
  return null;
}

/** The processor a file is for, read from its name, in the updater's spelling. */
function archOf(name) {
  const found = /(?:^|[_.-])(aarch64|arm64|x86_64|amd64|x64|i686|i386|x86|armhf|armv7|arm|universal)(?=[_.-])/.exec(name)?.[1];
  if (!found) return null;
  if (['x86_64', 'amd64', 'x64'].includes(found)) return 'x86_64';
  if (['i686', 'i386', 'x86'].includes(found)) return 'i686';
  if (['armhf', 'armv7', 'arm'].includes(found)) return 'armv7';
  if (found === 'arm64') return 'aarch64';
  return found;
}

const release = JSON.parse(gh('release', 'view', tag, '--repo', repo, '--json', 'assets,body'));
const names = release.assets.map((a) => a.name);
const signatures = names.filter((n) => n.endsWith('.sig'));
if (signatures.length === 0) {
  console.error(`No .sig files on ${repo} ${tag}. Was the app built with the updater key?`);
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), 'latest-json-'));
gh('release', 'download', tag, '--repo', repo, '--pattern', '*.sig', '--dir', dir);

const problems = [];
const entries = [];
for (const sig of signatures) {
  const file = sig.slice(0, -'.sig'.length);
  const kind = kindOf(file);
  if (!kind) continue; // a signature for something the updater does not install
  const arch = archOf(file);
  if (!names.includes(file)) problems.push(`${sig} is on the release but ${file} is not.`);
  else if (!arch) problems.push(`Cannot tell which processor ${file} is for from its name.`);
  else {
    entries.push({
      ...kind,
      arch,
      file,
      signature: readFileSync(join(dir, sig), 'utf8'),
      url: `https://github.com/${repo}/releases/download/${tag}/${file}`,
    });
  }
}
if (problems.length > 0 || entries.length === 0) {
  for (const p of problems) console.error(p);
  if (entries.length === 0) console.error('No updater files found.');
  process.exit(1);
}

const platforms = {};
const put = (key, e, keep = false) => {
  if (keep && platforms[key]) return;
  platforms[key] = { signature: e.signature, url: e.url };
};
// Best file first, so the plain "<os>-<arch>" entry is the main installer for that computer.
entries.sort((a, b) => b.rank - a.rank);
// A universal macOS build serves both processors, but never in place of a build made for one.
const universal = entries.filter((e) => e.arch === 'universal');
for (const e of entries.filter((x) => x.arch !== 'universal')) {
  put(`${e.os}-${e.arch}`, e, true);
  put(`${e.os}-${e.arch}-${e.bundle}`, e);
}
for (const e of universal) {
  for (const arch of ['aarch64', 'x86_64', 'universal']) {
    put(`${e.os}-${arch}`, e, true);
    put(`${e.os}-${arch}-${e.bundle}`, e, true);
  }
}

const latest = { version, notes: release.body ?? '', pub_date: new Date().toISOString(), platforms };
const text = JSON.stringify(latest, null, 2);

if (flag('--check')) {
  if (!names.includes('latest.json')) {
    console.error(`${repo} ${tag} has no latest.json to compare with.`);
    process.exit(1);
  }
  gh('release', 'download', tag, '--repo', repo, '--pattern', 'latest.json', '--dir', dir);
  const theirs = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'));
  const differences = [];
  if (theirs.version !== version) differences.push(`version: theirs ${theirs.version}, ours ${version}`);
  for (const key of new Set([...Object.keys(theirs.platforms), ...Object.keys(platforms)])) {
    const a = theirs.platforms[key];
    const b = platforms[key];
    if (!a) differences.push(`${key}: only ours`);
    else if (!b) differences.push(`${key}: only theirs`);
    else if (a.url !== b.url) differences.push(`${key}: url ${a.url} / ${b.url}`);
    else if (a.signature !== b.signature) differences.push(`${key}: signature differs`);
  }
  console.log(`${repo} ${tag}: ${Object.keys(platforms).length} entries, ${differences.length === 0 ? 'same as the published latest.json' : 'DIFFERENT'}`);
  for (const d of differences) console.log(`  ${d}`);
  process.exit(differences.length === 0 ? 0 : 1);
}

if (flag('--dry-run')) {
  console.log(text);
  process.exit(0);
}

const out = join(dir, 'latest.json');
writeFileSync(out, text);
gh('release', 'upload', tag, out, '--repo', repo, '--clobber');
console.log(`Wrote latest.json for ${repo} ${tag}: ${Object.keys(platforms).sort().join(', ')}`);

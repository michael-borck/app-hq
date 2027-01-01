#!/usr/bin/env node
// Makes the one draft release that every platform's build adds its files to, and checks that
// they all arrived before it is published.
//
// Why this exists: tauri-action makes the release itself when there is none. Two builds that
// finish in the same second each find none, and each make a draft for the same tag. Only one
// is then published, without the files in the other (Panelwright v0.1.1).
//
// Usage:
//   node draft-release.mjs prepare <owner/repo> <tag>   make the draft, or find it after a re-run
//       RELEASE_TITLE, RELEASE_BODY   what it says
//       prints its id, and sets the step output "id" in GitHub Actions
//   node draft-release.mjs check <owner/repo> <tag>     is there one release, with every platform?
//       MATRIX   the builds, as the JSON array of {platform,target,args} given to the workflow
//                (default: macOS on both processors, Linux as .deb and .AppImage, Windows)
// "check" changes nothing, and also works by hand on a release that is already public.
// Needs the gh CLI, signed in with write access (GH_TOKEN in GitHub Actions): drafts are hidden
// from everyone else.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const USUAL = [
  { platform: 'macos-15', target: 'aarch64-apple-darwin' },
  { platform: 'macos-15-intel', target: 'x86_64-apple-darwin' },
  { platform: 'ubuntu-22.04', args: '--bundles deb,appimage' },
  { platform: 'windows-latest' },
];

const [command, repo, tag] = process.argv.slice(2);
if (!['prepare', 'check'].includes(command) || !repo || !tag) {
  console.error('Usage: draft-release.mjs prepare|check <owner/repo> <tag>');
  process.exit(2);
}

function fail(...lines) {
  for (const line of lines) console.error(process.env.GITHUB_ACTIONS ? `::error::${line}` : line);
  process.exit(1);
}

const gh = (args, input) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
/** Every item of a list that comes in pages. */
const all = (path) => JSON.parse(gh(['--paginate', '--slurp', `${path}?per_page=100`])).flat();
const describe = (r) => `${r.html_url} (id ${r.id}, ${r.draft ? 'draft' : 'public'})`;

const releases = all(`repos/${repo}/releases`).filter((r) => r.tag_name === tag);
if (releases.length > 1) {
  fail(`${repo} has ${releases.length} releases for ${tag}. Keep one, and delete the rest by id:`, ...releases.map(describe));
}

/** The files one build has to leave on the release, each as [what it is, how its name looks]. */
function expected({ platform = '', target = '', args = '' }) {
  const named = `${target} ${platform}`;
  if (/darwin|macos/.test(named)) {
    if (target.startsWith('universal')) return [['macOS, universal (.dmg)', /universal.*\.dmg$/]];
    if (target.startsWith('x86_64')) return [['macOS, Intel (.dmg)', /(x64|x86_64).*\.dmg$/]];
    return [['macOS, Apple silicon (.dmg)', /(aarch64|arm64).*\.dmg$/]];
  }
  if (/windows/.test(named)) return [['Windows (.exe or .msi)', /\.(exe|msi)$/]];
  if (/linux|ubuntu/.test(named)) {
    const kinds = { deb: /\.deb$/, appimage: /\.AppImage$/, rpm: /\.rpm$/ };
    const asked = /--bundles[ =](\S+)/.exec(args)?.[1].split(',').filter((k) => kinds[k]) ?? [];
    return asked.length ? asked.map((k) => [`Linux (${k})`, kinds[k]]) : [['Linux', /\.(deb|AppImage|rpm)$/]];
  }
  console.log(`No check for ${named.trim()}.`);
  return [];
}

if (command === 'prepare') {
  let [release] = releases;
  if (release && !release.draft) {
    fail(`${tag} is already public: ${release.html_url}`, 'Release a new version instead of building this one again.');
  }
  if (release) console.log(`Using the draft that is there: ${describe(release)}`);
  else {
    const body = { tag_name: tag, name: process.env.RELEASE_TITLE || tag, body: process.env.RELEASE_BODY || '', draft: true };
    release = JSON.parse(gh(['-X', 'POST', `repos/${repo}/releases`, '--input', '-'], JSON.stringify(body)));
    console.log(`Made ${describe(release)}`);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `id=${release.id}\n`);
} else {
  const [release] = releases;
  if (!release) fail(`${repo} has no release for ${tag}.`);
  const names = all(`repos/${repo}/releases/${release.id}/assets`).filter((a) => a.state === 'uploaded').map((a) => a.name);
  const builds = process.env.MATRIX ? JSON.parse(process.env.MATRIX) : USUAL;
  const missing = builds.flatMap(expected).filter(([, looks]) => !names.some((n) => looks.test(n))).map(([what]) => what);
  if (missing.length) fail(`${repo} ${tag} has no file for: ${missing.join('; ')}.`, `It has: ${names.join(', ') || 'nothing'}`);
  console.log(`${repo} ${tag} has every platform: ${names.length} files.`);
}

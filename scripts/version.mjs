#!/usr/bin/env node
/**
 * One place for the app version.
 *
 *   node scripts/version.mjs                 print every version
 *   node scripts/version.mjs --check [tag]   exit 1 unless all versions agree (and match `tag`, e.g. v0.1.8)
 *   node scripts/version.mjs 0.1.8           write 0.1.8 to every file
 *
 * Files: package.json, package-lock.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock,
 * src-tauri/tauri.conf.json, and the newest <release> in the Flatpak metainfo (read-only here:
 * add that release entry by hand when you bump).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const path = (p) => join(root, p);
const read = (p) => readFileSync(path(p), 'utf8');

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const jsonFile = (file, get, set) => ({
  file,
  get: () => get(JSON.parse(read(file))),
  set: (v) => {
    const data = JSON.parse(read(file));
    set(data, v);
    writeFileSync(path(file), `${JSON.stringify(data, null, 2)}\n`);
  },
});

const regexFile = (file, re, replacement) => ({
  file,
  get: () => read(file).match(re)?.[1] ?? null,
  set: (v) => {
    const text = read(file);
    if (!re.test(text)) throw new Error(`${file}: version line not found`);
    writeFileSync(path(file), text.replace(re, (m, _old) => replacement(m, v)));
  },
});

const targets = [
  jsonFile('package.json', (d) => d.version, (d, v) => { d.version = v; }),
  jsonFile(
    'package-lock.json',
    (d) => `${d.version}|${d.packages?.['']?.version}`,
    (d, v) => {
      d.version = v;
      if (d.packages?.['']) d.packages[''].version = v;
    },
  ),
  regexFile('src-tauri/Cargo.toml', /^version = "([^"]+)"/m, (m, v) => `version = "${v}"`),
  regexFile(
    'src-tauri/Cargo.lock',
    /name = "cloudbreak-files"\r?\nversion = "([^"]+)"/,
    (m, v) => m.replace(/version = "[^"]+"/, `version = "${v}"`),
  ),
  jsonFile('src-tauri/tauri.conf.json', (d) => d.version, (d, v) => { d.version = v; }),
];

const metainfo = () => read('flatpak/com.cloudbreak.files.metainfo.xml').match(/<release version="([^"]+)"/)?.[1] ?? null;

const current = () => {
  const rows = targets.map((t) => ({ file: t.file, version: t.get() }));
  // package-lock.json reports "root|packages[''] version"; both halves must match.
  for (const row of rows) {
    if (row.file === 'package-lock.json') {
      const [a, b] = String(row.version).split('|');
      row.version = a === b ? a : `${a} / ${b}`;
    }
  }
  rows.push({ file: 'flatpak/com.cloudbreak.files.metainfo.xml (newest release)', version: metainfo() });
  return rows;
};

const [arg, tag] = process.argv.slice(2);

if (arg === '--check') {
  const rows = current();
  const expected = tag ? tag.replace(/^v/, '') : rows[0].version;
  const bad = rows.filter((r) => r.version !== expected);
  for (const r of rows) console.log(`${r.version === expected ? 'ok  ' : 'FAIL'} ${r.version ?? '(missing)'}  ${r.file}`);
  if (tag && !SEMVER.test(expected)) bad.push({ file: `tag ${tag}`, version: expected });
  if (bad.length) {
    console.error(`\nVersions disagree${tag ? ` with tag ${tag}` : ''}. Run: node scripts/version.mjs <version>, and add a <release> entry to the Flatpak metainfo.`);
    process.exit(1);
  }
  console.log(`\nAll versions are ${expected}.`);
} else if (arg) {
  if (!SEMVER.test(arg)) {
    console.error(`"${arg}" is not a version like 0.1.8`);
    process.exit(2);
  }
  for (const t of targets) t.set(arg);
  console.log(`Set ${arg} in ${targets.length} files.`);
  if (metainfo() !== arg) console.log(`Reminder: add <release version="${arg}" ...> to flatpak/com.cloudbreak.files.metainfo.xml.`);
} else {
  for (const r of current()) console.log(`${r.version ?? '(missing)'}  ${r.file}`);
}

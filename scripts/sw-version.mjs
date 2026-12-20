// Sets the service worker's cache VERSION to a fingerprint of the shell
// files it caches, so any change to the shell makes browsers fetch a new
// copy (and the old cache is deleted on activate).
//   node scripts/sw-version.mjs          rewrite web/sw.js
//   node scripts/sw-version.mjs --check  exit 1 if it is out of date
// tests/refinement.test.mjs runs the same check.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const web = p => new URL('../web/' + p, import.meta.url);
export function shellFingerprint() {
  const sw = readFileSync(web('sw.js'), 'utf8');
  const SHELL = runInNewContext(sw.replace(/self\.addEventListener[\s\S]*/, '') + ';SHELL', { self: {} });
  const h = createHash('sha256');
  for (const f of SHELL) {
    if (f === './') continue;
    h.update(f + '\0');
    h.update(readFileSync(web(f.slice(2))));
  }
  return 'kanpan-shell-' + h.digest('hex').slice(0, 12);
}
export function currentVersion() {
  return /const VERSION = '([^']+)'/.exec(readFileSync(web('sw.js'), 'utf8'))[1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const want = shellFingerprint(), have = currentVersion();
  if (process.argv.includes('--check')) {
    if (want !== have) { console.error(`sw.js VERSION is ${have}; the shell now fingerprints as ${want}. Run: node scripts/sw-version.mjs`); process.exit(1); }
    console.log('sw.js VERSION is up to date:', have);
  } else {
    const sw = readFileSync(web('sw.js'), 'utf8').replace(/const VERSION = '[^']+'/, `const VERSION = '${want}'`);
    writeFileSync(web('sw.js'), sw);
    console.log(have === want ? 'unchanged: ' + want : `${have} -> ${want}`);
  }
}

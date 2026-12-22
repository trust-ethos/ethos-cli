// Runs the built updater for real: asks GitHub for the latest release, then
// downloads, verifies and unpacks it into a temporary folder, never ~/.ethos.
// Used by .github/workflows/install-script.yml; on a laptop:
//   bun run build && node test/e2e/real-update.mjs
import { lstatSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { activateVersion, checkForUpdate, installRelease, setEthosHome } from '../../dist/lib/update/index.js';

const API_URL = 'https://api.github.com/repos/trust-ethos/ethos-cli/releases/latest';
const MAX_ATTEMPTS = 5;
const PAUSE_MS = Number(process.env.REAL_INSTALL_PAUSE_SECONDS ?? 60) * 1000;
const ALLOWED_TOP_LEVEL = new Set(['bin', 'cache', 'current', 'updates', 'versions']);

const home = mkdtempSync(join(tmpdir(), 'ethos-real-update-'));
setEthosHome(home);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  // Runners share GitHub's unauthenticated API limit, and checkForUpdate does
  // not say why it has nothing to offer. Only a refusal by the API (403 or 429)
  // is tried again; anything else fails at once. Nothing after this loop is
  // retried: a failed or mismatching download fails the run.
  let info;
  for (let attempt = 1; ; attempt++) {
    info = await checkForUpdate();
    if (info.digest && info.downloadUrl) break;

    const { status } = await fetch(API_URL, { headers: { 'User-Agent': 'ethos-cli' } });
    check(
      status === 403 || status === 429,
      `checkForUpdate gave no digest or download URL, and GitHub's API answers ${status}, which is not a rate limit`,
    );
    check(attempt < MAX_ATTEMPTS, `GitHub's API still refused the request (HTTP ${status}) after ${MAX_ATTEMPTS} attempts`);
    console.log(`GitHub's API refused the request (HTTP ${status}) on attempt ${attempt} of ${MAX_ATTEMPTS}. Trying again in ${PAUSE_MS / 1000}s.`);
    await pause(PAUSE_MS);
  }

  console.log(`Latest release: v${info.latestVersion}\n  ${info.downloadUrl}\n  ${info.digest}`);

  const dir = await installRelease({ digest: info.digest, downloadUrl: info.downloadUrl, version: info.latestVersion });
  check(dir === join(home, 'versions', `v${info.latestVersion}`), `installRelease returned ${dir}`);
  check(lstatSync(dir).isDirectory(), `${dir} is not a folder`);

  activateVersion(info.latestVersion);
  check(readlinkSync(join(home, 'current')) === dir, 'current does not point at the installed version');

  // Temporary files stay in updates/ and are gone by now; only the cache of the check is left.
  const stray = readdirSync(home).filter(name => !ALLOWED_TOP_LEVEL.has(name));
  check(stray.length === 0, `unexpected entries at the top level: ${stray.join(', ')}`);
  const leftovers = readdirSync(join(home, 'updates')).filter(name => name !== 'version-cache.json');
  check(leftovers.length === 0, `temporary files left in updates/: ${leftovers.join(', ')}`);

  console.log(`OK: the updater installed v${info.latestVersion} with a verified SHA-256 into ${dir}`);
} finally {
  rmSync(home, { force: true, recursive: true });
}

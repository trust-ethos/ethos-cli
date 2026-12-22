import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  activateVersion,
  applyPendingUpdate,
  checkForUpdate,
  getPendingUpdate,
  installPendingUpdate,
  installRelease,
  rerunWithNewVersion,
  setEthosHome,
} from '../../../src/lib/update/index.js';

// Every test gets its own temporary home; the real ~/.ethos is never touched.
let home: string;
let ethos: string;
const realFetch = globalThis.fetch;

const OLD = '0.0.1';
const NEW = '0.0.2';
const ASSET_URL = `https://github.com/trust-ethos/ethos-cli/releases/download/v${NEW}/ethos-v${NEW}-abc1234-linux-x64.tar.gz`;
const STORAGE_URL = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sig=1';

// A stand-in for a version's bin/run.js: records what it was given, exits as told.
const RUN_SCRIPT = (version: string) => `
const fs = require('fs');
if (process.env.FAKE_SIGNAL) process.kill(process.pid, process.env.FAKE_SIGNAL);
fs.writeFileSync(process.env.ARGS_OUT, JSON.stringify({
  args: process.argv.slice(2),
  skip: process.env.ETHOS_SKIP_UPDATE_CHECK,
  version: ${JSON.stringify(version)},
}));
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

function versionPath(version: string): string {
  return join(ethos, 'versions', `v${version}`);
}

function makeVersion(version: string): string {
  const dir = versionPath(version);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  symlinkSync(process.execPath, join(dir, 'bin', 'node'));
  writeFileSync(join(dir, 'bin', 'run.js'), RUN_SCRIPT(version));
  return dir;
}

function makeTarball(version: string): Buffer {
  const src = mkdtempSync(join(home, 'pack-'));
  mkdirSync(join(src, 'ethos', 'bin'), { recursive: true });
  writeFileSync(join(src, 'ethos', 'bin', 'run.js'), RUN_SCRIPT(version));
  writeFileSync(join(src, 'ethos', 'package.json'), JSON.stringify({ version }));
  // Padding so that half the file is certainly a broken archive.
  writeFileSync(join(src, 'ethos', 'padding.bin'), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251)));
  const out = join(src, 'out.tar.gz');
  const tar = spawnSync('tar', ['-czf', out, '-C', src, 'ethos']);
  expect(tar.status).toBe(0);
  return readFileSync(out);
}

function sha256(data: Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

function fakeFetch(routes: Record<string, () => Response>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const impl = async (input: unknown): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return route();
  };

  return Object.assign(impl, { calls }) as unknown as typeof fetch & { calls: string[] };
}

const redirect = (location: string) => () => new Response(null, { headers: { location }, status: 302 });
const ok = (body: Buffer) => () => new Response(body, { status: 200 });

function expectOldInstallUntouched(): void {
  expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(OLD));
  expect(existsSync(join(ethos, 'current', 'bin', 'run.js'))).toBe(true);
  expect(readdirSync(join(ethos, 'versions'))).toEqual([`v${OLD}`]);
  expect(existsSync(join(ethos, 'updates', 'pending.json'))).toBe(false);
  // nothing left behind by the failed attempt
  const leftovers = existsSync(join(ethos, 'updates')) ? readdirSync(join(ethos, 'updates')) : [];
  expect(leftovers.filter(name => name.startsWith('download-'))).toEqual([]);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-update-test-'));
  ethos = join(home, '.ethos');
  expect(ethos.startsWith(homedir())).toBe(false);
  setEthosHome(ethos);
  makeVersion(OLD);
  symlinkSync(versionPath(OLD), join(ethos, 'current'));
  mkdirSync(join(ethos, 'updates'), { recursive: true });
  process.env.ARGS_OUT = join(home, 'args.json');
  delete process.env.FAKE_EXIT;
  delete process.env.FAKE_SIGNAL;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.ARGS_OUT;
  delete process.env.FAKE_EXIT;
  delete process.env.FAKE_SIGNAL;
  rmSync(home, { force: true, recursive: true });
});

afterAll(() => {
  setEthosHome(join(homedir(), '.ethos'));
});

describe('re-running the command after a pending update', () => {
  function stagePending(): string {
    makeVersion(NEW);
    writeFileSync(join(ethos, 'updates', 'pending.json'), JSON.stringify({ path: versionPath(NEW), version: NEW }));
    // what process.execPath is in a managed install: the old version's bundled node
    return join(versionPath(OLD), 'bin', 'node');
  }

  test('arguments reach the new version as exact plain text and nothing is executed', () => {
    const oldNode = stagePending();
    const marker = join(home, 'marker');
    const args = [
      'user',
      `$(touch ${marker})`,
      `\`touch ${marker}\``,
      `"; touch ${marker}; echo "`,
      'it\'s "quoted"',
      'two words',
      '',
      '$HOME',
      'a\\b',
      '*',
      'line\nbreak',
      '--json',
    ];

    expect(applyPendingUpdate(oldNode)).toBe(true);
    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(NEW));
    // the old version's folder is gone by now, as in a real update
    expect(existsSync(versionPath(OLD))).toBe(false);

    expect(rerunWithNewVersion(args)).toBe(0);

    const seen = JSON.parse(readFileSync(join(home, 'args.json'), 'utf8'));
    expect(seen.args).toEqual(args);
    expect(seen.version).toBe(NEW);
    expect(seen.skip).toBe('1');
    expect(existsSync(marker)).toBe(false);
  });

  test('the new version\'s exit status is passed on', () => {
    const oldNode = stagePending();
    expect(applyPendingUpdate(oldNode)).toBe(true);

    process.env.FAKE_EXIT = '0';
    expect(rerunWithNewVersion(['xp', 'rank'])).toBe(0);
    process.env.FAKE_EXIT = '3';
    expect(rerunWithNewVersion(['xp', 'rank'])).toBe(3);
  });

  test('a child killed by a signal gives a non-zero exit', () => {
    const oldNode = stagePending();
    expect(applyPendingUpdate(oldNode)).toBe(true);

    process.env.FAKE_SIGNAL = 'SIGKILL';
    expect(rerunWithNewVersion(['xp', 'rank'])).toBe(1);
    expect(existsSync(join(home, 'args.json'))).toBe(false);
  });

  test('a child that cannot start gives a non-zero exit', () => {
    const oldNode = stagePending();
    expect(applyPendingUpdate(oldNode)).toBe(true);

    rmSync(join(versionPath(NEW), 'bin', 'node'));
    expect(rerunWithNewVersion(['xp', 'rank'])).toBe(1);

    symlinkSync(process.execPath, join(versionPath(NEW), 'bin', 'node'));
    rmSync(join(versionPath(NEW), 'bin', 'run.js'));
    expect(rerunWithNewVersion(['xp', 'rank'])).toBe(1);
    expect(existsSync(join(home, 'args.json'))).toBe(false);
  });

  test('a pending update is only applied to a managed install', () => {
    stagePending();
    expect(applyPendingUpdate('/usr/local/bin/node')).toBe(false);
    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(OLD));
  });
});

describe('switching current to another version', () => {
  test('the temporary link is made in updates/ and current ends on the new version', () => {
    makeVersion(NEW);
    // updates/ does not have to exist beforehand
    rmSync(join(ethos, 'updates'), { force: true, recursive: true });
    // `current` as a real folder cannot be replaced by a rename, so the first
    // attempt fails and its error names the link it tried to move into place.
    rmSync(join(ethos, 'current'));
    mkdirSync(join(ethos, 'current', 'bin'), { recursive: true });

    let failure: undefined | { dest?: string; path?: string };
    try {
      activateVersion(NEW);
    } catch (error) {
      failure = error as { dest?: string; path?: string };
    }

    expect(failure?.dest).toBe(join(ethos, 'current'));
    expect(failure?.path).toMatch(new RegExp(`^${join(ethos, 'updates')}/current-[0-9a-f]{12}\\.tmp$`));
    // the failed attempt cleaned up after itself and left nothing at the top level
    expect(readdirSync(join(ethos, 'updates'))).toEqual([]);
    expect(readdirSync(ethos).sort()).toEqual(['current', 'updates', 'versions']);

    rmSync(join(ethos, 'current'), { recursive: true });
    symlinkSync(versionPath(OLD), join(ethos, 'current'));
    activateVersion(NEW);

    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(NEW));
    expect(readlinkSync(join(ethos, 'bin', 'ethos'))).toBe(join(ethos, 'current', 'bin', 'ethos'));
    expect(readdirSync(join(ethos, 'updates'))).toEqual([]);
    expect(readdirSync(ethos).sort()).toEqual(['bin', 'current', 'updates', 'versions']);
  });

  test('applying an update removes work folders left in updates/ more than a day ago, and nothing else', () => {
    const updates = join(ethos, 'updates');
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const age = (name: string): void => utimesSync(join(updates, name), twoDaysAgo, twoDaysAgo);

    for (const name of ['download-old111', 'install.old222', 'download-recent', 'install.recent', 'something-else']) {
      mkdirSync(join(updates, name, 'staging'), { recursive: true });
      writeFileSync(join(updates, name, 'ethos.tar.gz'), 'partial');
    }

    writeFileSync(join(updates, 'version-cache.json'), JSON.stringify({ checkedAt: 1, latestVersion: NEW }));
    writeFileSync(join(updates, 'download-notes'), 'a file, not a folder');
    for (const name of ['download-old111', 'install.old222', 'something-else', 'version-cache.json', 'download-notes']) age(name);

    makeVersion(NEW);
    writeFileSync(join(updates, 'pending.json'), JSON.stringify({ path: versionPath(NEW), version: NEW }));
    expect(applyPendingUpdate(join(versionPath(OLD), 'bin', 'node'))).toBe(true);

    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(NEW));
    expect(readdirSync(updates).sort()).toEqual([
      'download-notes',
      'download-recent',
      'install.recent',
      'something-else',
      'version-cache.json',
    ]);
  });
});

describe('pending.json is not trusted', () => {
  function expectRejected(pending: unknown): void {
    writeFileSync(join(ethos, 'updates', 'pending.json'), JSON.stringify(pending));
    expect(getPendingUpdate()).toBeNull();
    expect(applyPendingUpdate(join(versionPath(OLD), 'bin', 'node'))).toBe(false);
    expectOldInstallUntouched();
  }

  test('a path outside ~/.ethos/versions is refused', () => {
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(join(elsewhere, 'bin'), { recursive: true });
    expectRejected({ path: elsewhere, version: NEW });
    expectRejected({ path: join(ethos, 'versions', '..', '..', 'elsewhere'), version: NEW });
  });

  test('a link in versions/ that points elsewhere is refused', () => {
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(join(elsewhere, 'bin'), { recursive: true });
    symlinkSync(elsewhere, versionPath(NEW));
    writeFileSync(join(ethos, 'updates', 'pending.json'), JSON.stringify({ path: versionPath(NEW), version: NEW }));
    expect(getPendingUpdate()).toBeNull();
    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(OLD));
  });

  test('a malformed version is refused', () => {
    for (const version of ['../../elsewhere', '1.2.3; touch x', 'v0.0.2', '$(id)', '', 2]) {
      expectRejected({ path: join(ethos, 'versions', `v${version}`), version });
    }
  });
});

describe('downloading an update', () => {
  test('a good download with a matching digest installs', async () => {
    const tarball = makeTarball(NEW);
    const fetcher = fakeFetch({ [ASSET_URL]: redirect(STORAGE_URL), [STORAGE_URL]: ok(tarball) });

    await installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version: NEW }, fetcher);

    expect(fetcher.calls).toEqual([ASSET_URL, STORAGE_URL]);
    expect(existsSync(join(versionPath(NEW), 'bin', 'run.js'))).toBe(true);
    expect(JSON.parse(readFileSync(join(ethos, 'updates', 'pending.json'), 'utf8'))).toEqual({
      path: versionPath(NEW),
      version: NEW,
    });
    // still on the old version until the next run applies it
    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(OLD));
    expect(readdirSync(join(ethos, 'updates')).filter(name => name.startsWith('download-'))).toEqual([]);

    expect(applyPendingUpdate(join(versionPath(OLD), 'bin', 'node'))).toBe(true);
    expect(readlinkSync(join(ethos, 'current'))).toBe(versionPath(NEW));
    // nothing temporary is left, in updates/ or at the top level of ~/.ethos
    expect(readdirSync(join(ethos, 'updates'))).toEqual([]);
    expect(readdirSync(ethos).sort()).toEqual(['bin', 'current', 'updates', 'versions']);
  });

  test('a redirect to http is refused', async () => {
    const tarball = makeTarball(NEW);
    const plain = STORAGE_URL.replace('https:', 'http:');
    const fetcher = fakeFetch({ [ASSET_URL]: redirect(plain), [plain]: ok(tarball) });

    await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version: NEW }, fetcher))
      .rejects.toThrow(/not HTTPS/);
    expect(fetcher.calls).toEqual([ASSET_URL]);
    expectOldInstallUntouched();
  });

  test('a redirect to a host that is not on the list is refused', async () => {
    const tarball = makeTarball(NEW);
    const other = 'https://downloads.example.com/ethos.tar.gz';
    const fetcher = fakeFetch({ [ASSET_URL]: redirect(other), [other]: ok(tarball) });

    await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version: NEW }, fetcher))
      .rejects.toThrow(/not a GitHub release host/);
    expect(fetcher.calls).toEqual([ASSET_URL]);
    expectOldInstallUntouched();
  });

  test('a download URL that is not this version\'s release asset is refused', async () => {
    const tarball = makeTarball(NEW);
    const fetcher = fakeFetch({});
    for (const downloadUrl of [
      ASSET_URL.replace('https:', 'http:'),
      'https://downloads.example.com/ethos.tar.gz',
      'https://github.com/someone-else/ethos-cli/releases/download/v0.0.2/ethos.tar.gz',
      'not a url',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl, version: NEW }, fetcher)).rejects.toThrow();
    }

    expect(fetcher.calls).toEqual([]);
    expectOldInstallUntouched();
  });

  test('a response that is not a 200 is refused', async () => {
    const tarball = makeTarball(NEW);
    for (const status of [404, 500, 206, 203]) {
      const fetcher = fakeFetch({
        [ASSET_URL]: redirect(STORAGE_URL),
        [STORAGE_URL]: () => new Response(tarball, { status }),
      });
      // eslint-disable-next-line no-await-in-loop
      await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version: NEW }, fetcher))
        .rejects.toThrow(`HTTP ${status}`);
      expectOldInstallUntouched();
    }
  });

  test('a missing digest is refused before anything is downloaded', async () => {
    const tarball = makeTarball(NEW);
    const fetcher = fakeFetch({ [ASSET_URL]: ok(tarball) });
    for (const digest of [undefined, null, '', 'sha256:', sha256(tarball).slice(7), 'md5:d41d8cd98f00b204e9800998ecf8427e']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(installPendingUpdate({ digest: digest as string, downloadUrl: ASSET_URL, version: NEW }, fetcher))
        .rejects.toThrow(/no SHA-256 digest/);
    }

    expect(fetcher.calls).toEqual([]);
    expectOldInstallUntouched();
  });

  test('a wrong digest is refused', async () => {
    const tarball = makeTarball(NEW);
    const fetcher = fakeFetch({ [ASSET_URL]: redirect(STORAGE_URL), [STORAGE_URL]: ok(tarball) });

    await expect(installPendingUpdate({ digest: sha256(Buffer.from('something else')), downloadUrl: ASSET_URL, version: NEW }, fetcher))
      .rejects.toThrow(/SHA-256 mismatch/);
    expectOldInstallUntouched();
  });

  test('a malformed version is refused before anything is downloaded', async () => {
    const tarball = makeTarball(NEW);
    const fetcher = fakeFetch({ [ASSET_URL]: ok(tarball) });
    for (const version of ['0.0.2; touch x', '../../x', 'v0.0.2', '$(id)', '0.0', '']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version }, fetcher))
        .rejects.toThrow(/malformed version/);
    }

    expect(fetcher.calls).toEqual([]);
    expectOldInstallUntouched();
  });

  test('a truncated tarball is refused, by its digest and by extraction', async () => {
    const tarball = makeTarball(NEW);
    const half = tarball.subarray(0, Math.floor(tarball.length / 2));
    const fetcher = fakeFetch({ [ASSET_URL]: redirect(STORAGE_URL), [STORAGE_URL]: ok(half) });

    await expect(installPendingUpdate({ digest: sha256(tarball), downloadUrl: ASSET_URL, version: NEW }, fetcher))
      .rejects.toThrow(/SHA-256 mismatch/);
    expectOldInstallUntouched();

    // Even if the digest were of the broken file, a failed extraction installs nothing.
    await expect(installPendingUpdate({ digest: sha256(half), downloadUrl: ASSET_URL, version: NEW }, fetcher))
      .rejects.toThrow(/could not extract/);
    expectOldInstallUntouched();
  });

  test('reinstalling the running version keeps it in place when the download fails', async () => {
    const url = ASSET_URL.replaceAll(NEW, OLD);
    const fetcher = fakeFetch({ [url]: () => new Response('nope', { status: 503 }) });

    await expect(installRelease({ digest: sha256(Buffer.from('x')), downloadUrl: url, version: OLD }, fetcher)).rejects.toThrow();
    expectOldInstallUntouched();
  });
});

describe('checkForUpdate', () => {
  const target = `${process.platform}-${process.arch}`;
  const digest = sha256(Buffer.from('release'));
  const release = (asset: Record<string, unknown>, tag = 'v99.0.0') => ({
    assets: [{ browser_download_url: `https://github.com/trust-ethos/ethos-cli/releases/download/${tag}/ethos-${tag}-abc1234-${target}.tar.gz`, name: `ethos-${tag}-abc1234-${target}.tar.gz`, ...asset }],
    tag_name: tag,
  });
  const serve = (body: unknown) => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      calls.push(String(input));
      return Response.json(body);
    }) as unknown as typeof fetch;
    return calls;
  };

  test('a cache written by an older CLI has no digest: it is stale and fetched again', async () => {
    writeFileSync(join(ethos, 'updates', 'version-cache.json'), JSON.stringify({
      checkedAt: Date.now(),
      downloadUrl: 'https://github.com/trust-ethos/ethos-cli/releases/download/v98.0.0/ethos.tar.gz',
      latestVersion: '98.0.0',
    }));
    const calls = serve(release({ digest }));

    const info = await checkForUpdate();
    expect(calls).toHaveLength(1);
    expect(info.latestVersion).toBe('99.0.0');
    expect(info.digest).toBe(digest);

    // the cache written now carries the digest and is used next time
    const again = await checkForUpdate();
    expect(calls).toHaveLength(1);
    expect(again.digest).toBe(digest);
    expect(again.downloadUrl).toBe(info.downloadUrl);
  });

  test('a cached version that is not x.y.z is never used', async () => {
    writeFileSync(join(ethos, 'updates', 'version-cache.json'), JSON.stringify({
      checkedAt: Date.now(),
      digest,
      downloadUrl: 'https://github.com/trust-ethos/ethos-cli/releases/download/v98.0.0/ethos.tar.gz',
      latestVersion: '98.0.0\'; touch x; \'',
    }));
    const calls = serve(release({ digest }));

    const info = await checkForUpdate();
    expect(calls).toHaveLength(1);
    expect(info.latestVersion).toBe('99.0.0');
  });

  test('an asset without a digest is not offered for download', async () => {
    serve(release({ digest: null }));
    const info = await checkForUpdate();
    expect(info.updateAvailable).toBe(true);
    expect(info.downloadUrl).toBeUndefined();
    expect(info.digest).toBeUndefined();
  });

  test('a release tag that is not vX.Y.Z is ignored', async () => {
    serve(release({ digest }, 'v99.0.0$(touch x)'));
    const info = await checkForUpdate();
    expect(info.updateAvailable).toBe(false);
    expect(existsSync(join(ethos, 'updates', 'version-cache.json'))).toBe(false);
  });
});

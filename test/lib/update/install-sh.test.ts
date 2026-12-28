import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// scripts/install.sh run with HOME in a temporary folder and a fake curl or
// wget on a PATH that holds nothing else but the tools the script needs.
const SCRIPT = join(import.meta.dir, '..', '..', '..', 'scripts', 'install.sh');
const TOOLS = ['sh', 'uname', 'tr', 'grep', 'sed', 'awk', 'tar', 'gzip', 'mkdir', 'rm', 'ln', 'mv', 'mktemp', 'basename', 'cat', 'head', 'cut'];
const PLATFORM = `${process.platform}-${process.arch}`;
const TAG = 'v9.9.9';
const ASSET = `ethos-${TAG}-abc1234-${PLATFORM}.tar.gz`;
const ALLOWED_TOP_LEVEL = ['bin', 'cache', 'current', 'updates', 'versions'];

const FAKE_CURL = `#!/bin/sh
echo "curl $*" >> "$FAKE_DIR/calls.log"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "$url" in
  https://api.github.com/repos/trust-ethos/ethos-cli/releases/latest) cat "$FAKE_DIR/release.json" > "$out" ;;
  https://github.com/trust-ethos/ethos-cli/releases/download/${TAG}/${ASSET}) cat "$FAKE_DIR/asset.tar.gz" > "$out" ;;
  *) exit 22 ;;
esac
`;

// Behaves like wget -S --max-redirect=0: a redirect is reported on stderr and fails.
const FAKE_WGET = `#!/bin/sh
echo "wget $*" >> "$FAKE_DIR/calls.log"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -O) out="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "$url" in
  https://api.github.com/repos/trust-ethos/ethos-cli/releases/latest) cat "$FAKE_DIR/release.json" > "$out" ;;
  https://github.com/trust-ethos/ethos-cli/releases/download/${TAG}/${ASSET})
    printf '  HTTP/1.1 302 Found\\r\\n  Location: %s\\r\\n0 redirections exceeded.\\n' "$(cat "$FAKE_DIR/redirect")" >&2
    exit 8 ;;
  https://release-assets.githubusercontent.com/asset) cat "$FAKE_DIR/asset.tar.gz" > "$out" ;;
  *) exit 8 ;;
esac
`;

let home: string;
let fake: string;
let bin: string;

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeTarball(): Buffer {
  const src = mkdtempSync(join(fake, 'pack-'));
  mkdirSync(join(src, 'ethos', 'bin'), { recursive: true });
  writeFileSync(join(src, 'ethos', 'bin', 'ethos'), '#!/bin/sh\necho "fake ethos 9.9.9"\n', { mode: 0o755 });
  const out = join(src, 'out.tar.gz');
  expect(spawnSync('tar', ['-czf', out, '-C', src, 'ethos']).status).toBe(0);
  return readFileSync(out);
}

// The shape GitHub's release API answers with, pretty-printed or on one line.
function writeRelease(digest: null | string, { compact = false, tag = TAG } = {}): void {
  const asset = (name: string, d: null | string) => ({
    url: 'https://api.github.com/repos/trust-ethos/ethos-cli/releases/assets/1',
    name,
    label: '',
    uploader: { login: 'github-actions[bot]', id: 1, type: 'Bot' },
    content_type: 'application/gzip',
    size: 1,
    digest: d,
    browser_download_url: `https://github.com/trust-ethos/ethos-cli/releases/download/${tag}/${name}`,
  });
  const release = {
    url: 'https://api.github.com/repos/trust-ethos/ethos-cli/releases/1',
    author: { login: 'github-actions[bot]' },
    tag_name: tag,
    name: tag,
    assets: [
      asset(`ethos-${tag}-abc1234-other-arch.tar.gz`, `sha256:${'1'.repeat(64)}`),
      asset(ASSET, digest),
      asset(ASSET.replace('.tar.gz', '.tar.xz'), `sha256:${'2'.repeat(64)}`),
    ],
    body: 'notes, with "name": "ethos-v9.9.9-abc1234-x.tar.gz" in them',
  };
  writeFileSync(join(fake, 'release.json'), compact ? JSON.stringify(release) : JSON.stringify(release, null, 2));
}

function setup({ client = 'curl', hashTool = true } = {}): void {
  for (const tool of TOOLS) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`${tool} is needed to run install.sh`);
    symlinkSync(path, join(bin, tool));
  }

  if (hashTool) {
    const name = Bun.which('sha256sum') ? 'sha256sum' : 'shasum';
    symlinkSync(Bun.which(name)!, join(bin, name));
  }

  writeFileSync(join(bin, client), client === 'curl' ? FAKE_CURL : FAKE_WGET);
  chmodSync(join(bin, client), 0o755);
}

function runInstall(): { calls: string; status: null | number; stderr: string; stdout: string } {
  const result = spawnSync(join(bin, 'sh'), [SCRIPT], {
    encoding: 'utf8',
    env: { FAKE_DIR: fake, HOME: home, PATH: bin, SHELL: '/bin/sh' },
  });
  const log = join(fake, 'calls.log');
  return { calls: existsSync(log) ? readFileSync(log, 'utf8') : '', status: result.status, stderr: result.stderr, stdout: result.stdout };
}

function earlierInstall(): string {
  const dir = join(home, '.ethos', 'versions', 'v0.0.1');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'ethos'), '#!/bin/sh\necho "fake ethos 0.0.1"\n', { mode: 0o755 });
  symlinkSync(dir, join(home, '.ethos', 'current'));
  return dir;
}

// The agreed ~/.ethos layout: nothing else at the top level, and the
// temporary folder in updates/ is gone once the script has ended.
function expectNoTemporaryFilesLeft(): void {
  const stray = readdirSync(join(home, '.ethos')).filter(name => !ALLOWED_TOP_LEVEL.includes(name));
  expect(stray).toEqual([]);
  const updates = join(home, '.ethos', 'updates');
  expect(existsSync(updates) ? readdirSync(updates) : []).toEqual([]);
}

function expectEarlierInstallUntouched(dir: string): void {
  expect(readlinkSync(join(home, '.ethos', 'current'))).toBe(dir);
  expect(readdirSync(join(home, '.ethos', 'versions'))).toEqual(['v0.0.1']);
  expect(spawnSync(join(home, '.ethos', 'current', 'bin', 'ethos'), { encoding: 'utf8' }).stdout).toContain('0.0.1');
  expectNoTemporaryFilesLeft();
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-install-home-'));
  fake = mkdtempSync(join(tmpdir(), 'ethos-install-fake-'));
  bin = join(fake, 'bin');
  mkdirSync(bin);
});

afterEach(() => {
  rmSync(home, { force: true, recursive: true });
  rmSync(fake, { force: true, recursive: true });
});

describe('scripts/install.sh', () => {
  for (const compact of [false, true]) {
    test(`a good digest installs (${compact ? 'one-line' : 'pretty-printed'} API answer)`, () => {
      setup();
      const tarball = makeTarball();
      writeFileSync(join(fake, 'asset.tar.gz'), tarball);
      writeRelease(`sha256:${sha256(tarball)}`, { compact });

      const result = runInstall();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`Verified SHA-256 ${sha256(tarball)}`);
      expect(readlinkSync(join(home, '.ethos', 'current'))).toBe(join(home, '.ethos', 'versions', TAG));
      expect(spawnSync(join(home, '.ethos', 'bin', 'ethos'), { encoding: 'utf8' }).stdout).toContain('fake ethos 9.9.9');
      expect(readdirSync(join(home, '.ethos')).sort()).toEqual(['bin', 'current', 'updates', 'versions']);
      expectNoTemporaryFilesLeft();
      // HTTPS is required of curl on the first request and on every redirect
      expect(result.calls).toContain('--proto =https --proto-redir =https');
      // both downloads go to a private, randomly named folder in ~/.ethos/updates, not a fixed /tmp name
      const work = `${home}/\\.ethos/updates/install\\.[A-Za-z0-9]{6}`;
      expect(result.calls).toMatch(new RegExp(`-o ${work}/release\\.json`));
      expect(result.calls).toMatch(new RegExp(`-o ${work}/ethos\\.tar\\.gz`));
      // and never to the top level of ~/.ethos or anywhere else
      expect(result.calls.match(/-o \S+/g)!.every(arg => arg.startsWith(`-o ${home}/.ethos/updates/install.`))).toBe(true);
    });
  }

  test('a wrong digest stops non-zero with the earlier install untouched', () => {
    setup();
    const earlier = earlierInstall();
    writeFileSync(join(fake, 'asset.tar.gz'), makeTarball());
    writeRelease(`sha256:${sha256(Buffer.from('something else'))}`);

    const result = runInstall();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('SHA-256 mismatch');
    expectEarlierInstallUntouched(earlier);
  });

  test('a missing digest stops non-zero with the earlier install untouched', () => {
    for (const digest of [null, 'sha256:abc', '']) {
      rmSync(home, { force: true, recursive: true });
      rmSync(bin, { force: true, recursive: true });
      mkdirSync(home);
      mkdirSync(bin);
      setup();
      const earlier = earlierInstall();
      writeFileSync(join(fake, 'asset.tar.gz'), makeTarball());
      writeRelease(digest);

      const result = runInstall();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('no SHA-256 digest');
      expect(result.calls).not.toContain('releases/download');
      expectEarlierInstallUntouched(earlier);
    }
  });

  test('a truncated tarball stops non-zero with the earlier install untouched', () => {
    setup();
    const earlier = earlierInstall();
    const tarball = makeTarball();
    const half = tarball.subarray(0, Math.floor(tarball.length / 2));
    writeFileSync(join(fake, 'asset.tar.gz'), half);
    writeRelease(`sha256:${sha256(half)}`);

    const result = runInstall();
    expect(result.status).not.toBe(0);
    expectEarlierInstallUntouched(earlier);
  });

  test('a release tag that is not vX.Y.Z stops before anything is downloaded', () => {
    setup();
    const earlier = earlierInstall();
    writeRelease(`sha256:${'3'.repeat(64)}`, { tag: 'v9.9.9/../../x' });

    const result = runInstall();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unexpected release tag');
    expect(result.calls).not.toContain('releases/download');
    expectEarlierInstallUntouched(earlier);
  });

  test('without sha256sum or shasum it stops with a clear message and downloads nothing', () => {
    setup({ hashTool: false });
    const earlier = earlierInstall();
    writeRelease(`sha256:${'3'.repeat(64)}`);

    const result = runInstall();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('sha256sum or shasum is required');
    expect(result.calls).toBe('');
    expectEarlierInstallUntouched(earlier);
  });

  test('with wget, an https redirect is followed and the digest checked', () => {
    setup({ client: 'wget' });
    const tarball = makeTarball();
    writeFileSync(join(fake, 'asset.tar.gz'), tarball);
    writeFileSync(join(fake, 'redirect'), 'https://release-assets.githubusercontent.com/asset');
    writeRelease(`sha256:${sha256(tarball)}`);

    const result = runInstall();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(spawnSync(join(home, '.ethos', 'bin', 'ethos'), { encoding: 'utf8' }).stdout).toContain('fake ethos 9.9.9');
    expect(result.calls).toMatch(new RegExp(`-O ${home}/\\.ethos/updates/install\\.[A-Za-z0-9]{6}/ethos\\.tar\\.gz`));
    expectNoTemporaryFilesLeft();
  });

  test('with wget, a redirect to http is refused', () => {
    setup({ client: 'wget' });
    const earlier = earlierInstall();
    const tarball = makeTarball();
    writeFileSync(join(fake, 'asset.tar.gz'), tarball);
    writeFileSync(join(fake, 'redirect'), 'http://release-assets.githubusercontent.com/asset');
    writeRelease(`sha256:${sha256(tarball)}`);

    const result = runInstall();
    expect(result.status).not.toBe(0);
    expect(result.calls).not.toContain('http://');
    expectEarlierInstallUntouched(earlier);
  });
});

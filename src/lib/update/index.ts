import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GITHUB_REPO = 'trust-ethos/ethos-cli';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const STALE_WORK_DIR_MS = 24 * 60 * 60 * 1000;
// Work folders in ~/.ethos/updates: installRelease's mkdtemp and install.sh's mktemp.
const WORK_DIR_PATTERN = /^(download-|install\.)/;

// Hosts a GitHub release download is served from: github.com answers with a
// redirect to its asset storage host. Nothing else is followed.
export const DOWNLOAD_HOSTS: readonly string[] = [
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
];

const VERSION_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

let ethosHome = join(homedir(), '.ethos');

/** Tests point the updater at a temporary folder instead of the real ~/.ethos. */
export function setEthosHome(dir: string): void {
  ethosHome = dir;
}

function updateDir(): string {
  return join(ethosHome, 'updates');
}

function versionsDir(): string {
  return join(ethosHome, 'versions');
}

function versionDir(version: string): string {
  return join(versionsDir(), `v${version}`);
}

function currentLink(): string {
  return join(ethosHome, 'current');
}

function cacheFile(): string {
  return join(updateDir(), 'version-cache.json');
}

function pendingFile(): string {
  return join(updateDir(), 'pending.json');
}

/** Only plain x.y.z is ever used in a path or passed to a command. */
export function isValidVersion(version: unknown): version is string {
  return typeof version === 'string' && VERSION_PATTERN.test(version);
}

export function isValidDigest(digest: unknown): digest is string {
  return typeof digest === 'string' && DIGEST_PATTERN.test(digest);
}

export interface VersionCache {
  checkedAt: number;
  digest?: string;
  downloadUrl?: string;
  latestVersion: string;
}

export interface UpdateInfo {
  currentVersion: string;
  digest?: string;
  downloadUrl?: string;
  latestVersion: string;
  updateAvailable: boolean;
}

export interface ReleaseAsset {
  browser_download_url: string;
  digest?: null | string;
  name: string;
}

/** A release tarball and the SHA-256 GitHub recorded for it. */
export interface ReleaseDownload {
  digest: string;
  downloadUrl: string;
  version: string;
}

export interface GitHubRelease {
  assets: ReleaseAsset[];
  tag_name: string;
}

export function getCurrentVersion(): string {
  try {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(dirname(dirname(dirname(currentDir))), 'package.json');
    if (existsSync(pkgPath)) {
      return JSON.parse(readFileSync(pkgPath, 'utf8')).version;
    }
  } catch {}

  return '0.0.0';
}

function getPlatformTarget(): string {
  const os = platform();
  const architecture = arch();
  
  const targetMap: Record<string, string> = {
    'darwin-arm64': 'darwin-arm64',
    'darwin-x64': 'darwin-x64',
    'linux-arm64': 'linux-arm64',
    'linux-x64': 'linux-x64',
    'win32-x64': 'win32-x64',
  };

  return targetMap[`${os}-${architecture}`] || `${os}-${architecture}`;
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

export function refreshEthosBinSymlink(): void {
  const safeBinDir = join(ethosHome, 'bin');
  ensureDir(safeBinDir);
  const symlinkPath = join(safeBinDir, 'ethos');
  const target = join(currentLink(), 'bin', 'ethos');
  try {
    if (existsSync(symlinkPath)) unlinkSync(symlinkPath);
    symlinkSync(target, symlinkPath);
  } catch {}
}

function loadCache(): null | VersionCache {
  try {
    if (!existsSync(cacheFile())) return null;
    const cache = JSON.parse(readFileSync(cacheFile(), 'utf8')) as Partial<VersionCache>;
    if (typeof cache?.checkedAt !== 'number' || !isValidVersion(cache.latestVersion)) return null;
    // A cache written by an older CLI has a download URL but no digest: stale, fetch again.
    if (cache.downloadUrl !== undefined && (typeof cache.downloadUrl !== 'string' || !isValidDigest(cache.digest))) {
      return null;
    }

    return cache as VersionCache;
  } catch {}

  return null;
}

function saveCache(cache: VersionCache): void {
  ensureDir(updateDir());
  writeFileSync(cacheFile(), JSON.stringify(cache, null, 2));
}

function isCacheValid(cache: null | VersionCache): boolean {
  if (!cache) return false;
  return Date.now() - cache.checkedAt < CACHE_TTL_MS;
}

export function compareVersions(a: string, b: string): number {
  const partsA = a.replace(/^v/, '').split('.').map(Number);
  const partsB = b.replace(/^v/, '').split('.').map(Number);
  
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }

  return 0;
}

async function fetchLatestRelease(): Promise<GitHubRelease | null> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'ethos-cli',
        },
      }
    );
    
    if (!response.ok) return null;
    return await response.json() as GitHubRelease;
  } catch {
    return null;
  }
}

function findAssetForPlatform(assets: ReleaseAsset[]): ReleaseAsset | undefined {
  const target = getPlatformTarget();
  return assets.find(a => a.name.includes(target) && a.name.endsWith('.tar.gz'));
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  const currentVersion = getCurrentVersion();
  const cache = loadCache();
  
  if (isCacheValid(cache) && cache) {
    return {
      currentVersion,
      digest: cache.digest,
      downloadUrl: cache.downloadUrl,
      latestVersion: cache.latestVersion,
      updateAvailable: compareVersions(cache.latestVersion, currentVersion) > 0,
    };
  }
  
  const release = await fetchLatestRelease();
  if (!release || typeof release.tag_name !== 'string' || !isValidVersion(release.tag_name.replace(/^v/, ''))) {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
    };
  }
  
  const latestVersion = release.tag_name.replace(/^v/, '');
  const asset = findAssetForPlatform(Array.isArray(release.assets) ? release.assets : []);
  // Without GitHub's SHA-256 for the asset there is nothing to verify a download against,
  // so it is not offered at all.
  const verified = asset && isValidDigest(asset.digest) && typeof asset.browser_download_url === 'string'
    ? { digest: asset.digest, downloadUrl: asset.browser_download_url }
    : {};
  
  const newCache: VersionCache = {
    checkedAt: Date.now(),
    ...verified,
    latestVersion,
  };
  try { saveCache(newCache); } catch {}
  
  return {
    currentVersion,
    ...verified,
    latestVersion,
    updateAvailable: compareVersions(latestVersion, currentVersion) > 0,
  };
}

function checkDownloadUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Refusing download: not a valid URL');
  }

  if (url.protocol !== 'https:') {
    throw new Error(`Refusing download: ${url.protocol}//${url.host} is not HTTPS`);
  }

  if (!DOWNLOAD_HOSTS.includes(url.hostname) || url.port !== '' || url.username !== '' || url.password !== '') {
    throw new Error(`Refusing download: ${url.host} is not a GitHub release host`);
  }

  return url;
}

/**
 * Downloads the tarball to `dest`: HTTPS and a known GitHub host on every hop,
 * a final 200, and a SHA-256 equal to the digest GitHub's release API gave.
 */
async function downloadVerified(release: ReleaseDownload, dest: string, fetchImpl: typeof fetch): Promise<void> {
  let url = checkDownloadUrl(release.downloadUrl);
  if (url.hostname !== 'github.com' || !url.pathname.startsWith(`/${GITHUB_REPO}/releases/download/v${release.version}/`)) {
    throw new Error('Refusing download: not a release asset of this version');
  }

  let response: Response;
  for (let hop = 0; ; hop++) {
    // eslint-disable-next-line no-await-in-loop -- redirect hops are followed one at a time, each checked first
    response = await fetchImpl(url, {
      headers: { 'User-Agent': 'ethos-cli' },
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (response.status < 300 || response.status >= 400) break;

    const location = response.headers.get('location');
    if (!location) throw new Error(`Download failed: HTTP ${response.status} without a location`);
    if (hop >= MAX_REDIRECTS) throw new Error('Download failed: too many redirects');
    // eslint-disable-next-line no-await-in-loop -- see above
    await response.body?.cancel().catch(() => {});
    url = checkDownloadUrl(new URL(location, url).href);
  }

  if (response.status !== 200 || !response.body) {
    throw new Error(`Download failed: HTTP ${response.status}`);
  }

  const hash = createHash('sha256');
  const fd = openSync(dest, 'wx', 0o600);
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) throw new Error('Download failed: the file is too large');
      hash.update(chunk);
      writeSync(fd, chunk);
    }
  } finally {
    closeSync(fd);
  }

  const actual = `sha256:${hash.digest('hex')}`;
  if (actual !== release.digest) {
    throw new Error(`Refusing update: SHA-256 mismatch (expected ${release.digest}, got ${actual})`);
  }
}

/**
 * Downloads, verifies and unpacks a release into ~/.ethos/versions/v<version>.
 * Everything happens in a private folder under ~/.ethos/updates; the version
 * folder appears only once the tarball has verified and extracted completely.
 * Throws on any failure, leaving the installed version and `current` as they were.
 */
export async function installRelease(release: ReleaseDownload, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!isValidVersion(release.version)) throw new Error('Refusing update: malformed version');
  if (!isValidDigest(release.digest)) {
    throw new Error('Refusing update: the release has no SHA-256 digest to verify the download against');
  }

  if (typeof release.downloadUrl !== 'string') throw new Error('Refusing download: not a valid URL');

  const target = versionDir(release.version);
  mkdirSync(updateDir(), { recursive: true });
  mkdirSync(versionsDir(), { recursive: true });

  // mkdtemp: random name, mode 0700, on the same filesystem as versions/ so the final move is a rename.
  const work = mkdtempSync(join(updateDir(), 'download-'));
  try {
    const tarball = join(work, 'ethos.tar.gz');
    await downloadVerified(release, tarball, fetchImpl);

    const staging = join(work, 'staging');
    mkdirSync(staging);
    const tar = spawnSync('tar', ['-xzf', tarball, '-C', staging, '--strip-components=1'], { stdio: 'ignore' });
    if (tar.error || tar.status !== 0) throw new Error('Update failed: could not extract the download');
    if (!runScript(staging)) throw new Error('Update failed: the download is not a complete Ethos CLI');

    const previous = join(work, 'previous');
    const hadPrevious = existsSync(target);
    if (hadPrevious) renameSync(target, previous);
    try {
      renameSync(staging, target);
    } catch (error) {
      if (hadPrevious) renameSync(previous, target);
      throw error;
    }

    return target;
  } finally {
    rmSync(work, { force: true, recursive: true });
  }
}

export function writePendingUpdate(version: string): void {
  if (!isValidVersion(version)) throw new Error('Refusing update: malformed version');
  const tmp = `${pendingFile()}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify({ path: versionDir(version), version }));
  renameSync(tmp, pendingFile());
}

/** What the detached downloader does: install, and only then leave pending.json for the next run. */
export async function installPendingUpdate(release: ReleaseDownload, fetchImpl: typeof fetch = fetch): Promise<void> {
  await installRelease(release, fetchImpl);
  writePendingUpdate(release.version);
}

/**
 * Starts the detached downloader (background.js next to this file). The URL,
 * version and digest travel as arguments, never inside code or a shell string.
 */
export function downloadUpdateInBackground(release: ReleaseDownload): void {
  if (!isValidVersion(release.version) || !isValidDigest(release.digest)) return;

  try {
    const script = fileURLToPath(new URL('background.js', import.meta.url));
    const child = spawn(process.execPath, [script, release.version, release.downloadUrl, release.digest], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

export function getPendingUpdate(): null | { path: string; version: string; } {
  const file = pendingFile();
  try {
    if (!existsSync(file)) return null;
  } catch {
    return null;
  }

  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    // Only the folder installRelease would have made for that version is accepted,
    // and it has to be a real folder there, not a link pointing somewhere else.
    if (
      data !== null
      && typeof data === 'object'
      && isValidVersion(data.version)
      && data.path === versionDir(data.version)
      && lstatSync(data.path).isDirectory()
    ) {
      return { path: data.path, version: data.version };
    }
  } catch {}

  try { unlinkSync(file); } catch {}
  return null;
}

/**
 * Points ~/.ethos/current at an installed version. The new link is made under
 * ~/.ethos/updates (the one folder that holds temporary files, on the same
 * disk) and replaces `current` in one rename.
 */
export function activateVersion(version: string): void {
  if (!isValidVersion(version)) throw new Error('Refusing update: malformed version');
  const target = versionDir(version);
  if (!lstatSync(target).isDirectory()) throw new Error(`v${version} is not installed`);

  const link = currentLink();
  mkdirSync(updateDir(), { recursive: true });
  const tmp = join(updateDir(), `current-${randomBytes(6).toString('hex')}.tmp`);
  symlinkSync(target, tmp);
  try {
    renameSync(tmp, link);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }

  refreshEthosBinSymlink();
}

export function applyPendingUpdate(execPath: string = process.execPath): boolean {
  const pending = getPendingUpdate();
  if (!pending) return false;
  
  // Check managed install FIRST (bundled node path contains 'node')
  const isManagedInstall = execPath.startsWith(ethosHome);
  if (!isManagedInstall) {
    try { unlinkSync(pendingFile()); } catch {}
    return false;
  }
  
  try {
    activateVersion(pending.version);
    unlinkSync(pendingFile());
    cleanupOldVersions(pending.version);
    return true;
  } catch {
    return false;
  }
}

function runScript(versionRoot: string): null | string {
  // oclif's tarball ships our bin/run.js; its own launchers call it as bin/run.
  for (const name of ['run.js', 'run']) {
    const candidate = join(versionRoot, 'bin', name);
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

/**
 * Runs the user's command again on the version `current` now points to, with
 * that version's bundled node (bin/node, bin/node.exe on Windows) and run
 * script. Arguments go as an argv array with no shell, so they arrive as typed.
 * Returns the exit status to pass on: the child's own, or 1 when it was killed
 * by a signal or could not be started.
 */
export function rerunWithNewVersion(args: string[]): number {
  const root = currentLink();
  const node = join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  const script = runScript(root);
  if (!script) return 1;

  const result = spawnSync(node, [script, ...args], {
    env: { ...process.env, ETHOS_SKIP_UPDATE_CHECK: '1' },
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  });

  if (result.error || result.signal || typeof result.status !== 'number') return 1;
  return result.status;
}

function cleanupOldVersions(keepVersion: string): void {
  try {
    if (!existsSync(versionsDir())) return;
    
    const versions = readdirSync(versionsDir());
    for (const ver of versions) {
      if (ver !== `v${keepVersion}` && ver !== keepVersion) {
        const verPath = join(versionsDir(), ver);
        rmSync(verPath, { force: true, recursive: true });
      }
    }
  } catch {}

  cleanupStaleWorkDirs();
}

/**
 * Removes work folders that an interrupted download (download-*) or install.sh
 * run (install.*) left in ~/.ethos/updates. Only folders with those names that
 * are more than a day old: a download still running, pending.json and
 * version-cache.json are never touched.
 */
function cleanupStaleWorkDirs(): void {
  try {
    if (!existsSync(updateDir())) return;

    for (const name of readdirSync(updateDir())) {
      if (!WORK_DIR_PATTERN.test(name)) continue;
      const path = join(updateDir(), name);
      try {
        const stat = lstatSync(path);
        if (stat.isDirectory() && Date.now() - stat.mtimeMs > STALE_WORK_DIR_MS) {
          rmSync(path, { force: true, recursive: true });
        }
      } catch {}
    }
  } catch {}
}

export function clearUpdateData(): void {
  try {
    if (existsSync(cacheFile())) unlinkSync(cacheFile());
    if (existsSync(pendingFile())) unlinkSync(pendingFile());
  } catch {}
}

export function getInstallPath(): string {
  return ethosHome;
}

export type InstallMethod = 'curl' | 'dev' | 'homebrew' | 'npm' | 'unknown';

export interface InstallInfo {
  method: InstallMethod;
  supportsAutoUpdate: boolean;
  updateCommand: string;
}

export function detectInstallMethod(): InstallInfo {
  const {execPath} = process;
  
  // Check managed install FIRST (curl installer puts binaries in ~/.ethos/)
  if (execPath.startsWith(ethosHome)) {
    return {
      method: 'curl',
      supportsAutoUpdate: true,
      updateCommand: 'Updates automatically',
    };
  }
  
  // Dev mode: running via system node/bun (not bundled)
  if (execPath.includes('bun') || execPath.includes('/node')) {
    return {
      method: 'dev',
      supportsAutoUpdate: false,
      updateCommand: 'git pull && bun install && bun run build',
    };
  }
  
  if (execPath.includes('/homebrew/') || execPath.includes('/Cellar/')) {
    return {
      method: 'homebrew',
      supportsAutoUpdate: false,
      updateCommand: 'brew upgrade ethos',
    };
  }
  
  if (execPath.includes('node_modules') || execPath.includes('npm') || execPath.includes('npx')) {
    return {
      method: 'npm',
      supportsAutoUpdate: false,
      updateCommand: 'npm update -g @trust-ethos/cli',
    };
  }
  
  return {
    method: 'unknown',
    supportsAutoUpdate: false,
    updateCommand: 'Visit https://github.com/trust-ethos/ethos-cli for update instructions',
  };
}

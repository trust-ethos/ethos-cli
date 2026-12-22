// Detached downloader started by downloadUpdateInBackground.
// Usage: node background.js <version> <downloadUrl> <digest>
import { installRelease, writePendingUpdate } from './index.js';

const [version, downloadUrl, digest] = process.argv.slice(2);

try {
  await installRelease({ digest, downloadUrl, version });
  writePendingUpdate(version);
} catch {
  process.exitCode = 1;
}

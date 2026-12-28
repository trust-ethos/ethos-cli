// Detached downloader started by downloadUpdateInBackground.
// Usage: node background.js <version> <downloadUrl> <digest>
import { installPendingUpdate } from './index.js';

const [version, downloadUrl, digest] = process.argv.slice(2);

try {
  await installPendingUpdate({ digest, downloadUrl, version });
} catch {
  process.exitCode = 1;
}

import { Hook } from '@oclif/core';
import pc from 'picocolors';

import {
  applyPendingUpdate,
  checkForUpdate,
  detectInstallMethod,
  downloadUpdateInBackground,
  getPendingUpdate,
  rerunWithNewVersion,
} from '../lib/update/index.js';

const hook: Hook<'init'> = async function () {
  const pending = getPendingUpdate();
  
  if (pending) {
    const applied = applyPendingUpdate();
    if (applied) {
      this.log(pc.green(`Updated to v${pending.version}`));
      // Hand the same arguments to the new version: its own node and run script,
      // no shell, and its exit status becomes ours.
      const status = rerunWithNewVersion(process.argv.slice(2));

      // eslint-disable-next-line n/no-process-exit, unicorn/no-process-exit -- Exit after re-executing updated CLI
      process.exit(status);
    }
  }
  
  if (process.env.ETHOS_SKIP_UPDATE_CHECK === '1') return;
  
  const installInfo = detectInstallMethod();
  
  checkForUpdate()
    .then((info) => {
      if (!info.updateAvailable) return;
      
      if (installInfo.supportsAutoUpdate && info.downloadUrl && info.digest) {
        downloadUpdateInBackground({ digest: info.digest, downloadUrl: info.downloadUrl, version: info.latestVersion });
      } else if (installInfo.method !== 'dev') {
        this.log('');
        this.log(pc.yellow(`Update available: v${info.currentVersion} → v${info.latestVersion}`));
        this.log(pc.dim(`Run: ${installInfo.updateCommand}`));
        this.log('');
      }
    })
    .catch(() => {});
};

export default hook;

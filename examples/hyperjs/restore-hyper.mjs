// Restore Hyper's generated project sources without vendoring the framework in the SDK.
import { applyComponents, createRegistryClient, readConfig, readLock } from '@usehyper/cli';
import { existsSync } from 'node:fs';

const lock = await readLock();
const { files, version } = lock.components.core;
if (!files.every(file => existsSync(file.path))) {
  const config = await readConfig();
  const registry = createRegistryClient({ url: lock.registryUrl, noFallback: true });
  const core = await registry.getComponent('core', version);
  const options = {
    cwd: process.cwd(), config, lock, force: false,
    client: { ...registry, getComponent: async () => core },
  };
  const preview = await applyComponents(['core'], { ...options, dryRun: true });
  if (preview.conflicts.length || JSON.stringify(preview.lock.components.core.files) !== JSON.stringify(files)) {
    throw new Error('Hyper sources differ from hyper.lock.json. Check local edits and the pinned version.');
  }
  await applyComponents(['core'], { ...options, dryRun: false });
}

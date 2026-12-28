// Restore Hyper's generated project sources without vendoring the framework in the SDK.
import { applyComponents, createRegistryClient, readConfig, readLock } from '@usehyper/cli';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const lock = await readLock();
const { files, version } = lock.components.core;
const matchesLock = () => files.every(({ path, sha256 }) =>
  existsSync(path) && createHash('sha256').update(readFileSync(path)).digest('hex') === sha256);
if (!matchesLock()) {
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
  if (!matchesLock()) throw new Error('Restored Hyper sources differ from hyper.lock.json.');
}

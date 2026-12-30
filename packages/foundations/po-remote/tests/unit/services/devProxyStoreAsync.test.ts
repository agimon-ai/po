import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;

const directories: string[] = [];
function directory(): string {
  const result = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-dev-proxy-async-')));
  directories.push(result);
  return result;
}
afterEach(() => {
  for (const target of directories.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

describe('createDevProxyStoreAsync', () => {
  it('writes private files with expected modes and reopens', async () => {
    const root = directory();
    const env = new NodeExecutionEnv({ cwd: root });
    const asyncDir = path.join(root, 'async');
    const store = await createDevProxyStoreAsync(env, { path: hostPath, stateDir: asyncDir }, context);
    for (const target of [
      { name: 'app', port: 5173, createdAt: 1 },
      { name: 'docs', port: 3000, createdAt: 2 },
    ]) {
      await store.save(target);
    }
    expect(await store.remove('missing')).toBe(false);
    expect(await store.remove('docs')).toBe(true);

    const file = path.join(asyncDir, 'dev-proxy.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([{ name: 'app', port: 5173, createdAt: 1 }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(asyncDir).mode & 0o777).toBe(0o700);
    const reopened = await createDevProxyStoreAsync(env, { path: hostPath, stateDir: asyncDir }, context);
    expect(reopened.find('app')).toEqual({ name: 'app', port: 5173, createdAt: 1 });
  });

  it('repairs a permissive file and keeps every target saved concurrently', async () => {
    const stateDir = directory();
    const env = new NodeExecutionEnv({ cwd: stateDir });
    const file = path.join(stateDir, 'dev-proxy.json');
    fs.writeFileSync(file, '[]\n');
    fs.chmodSync(file, 0o644);
    const onNotice = vi.fn();
    const store = await createDevProxyStoreAsync(
      env,
      { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess, onNotice },
      context,
    );
    expect(onNotice).toHaveBeenCalledWith(`tightened permissions on ${file}`);
    const names = Array.from({ length: 10 }, (_, index) => `t${String(index)}`);
    await Promise.all(names.map((name, port) => store.save({ name, port: 4000 + port, createdAt: 0 })));
    const reopened = await createDevProxyStoreAsync(env, { path: hostPath, stateDir }, context);
    expect(reopened.targets().map((target) => target.name)).toEqual(names);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

it('does not publish a target whose registration did not persist', async () => {
  const stateDir = directory();
  const env = new NodeExecutionEnv({ cwd: stateDir });
  const store = await createDevProxyStoreAsync(env, { path: hostPath, stateDir }, context);
  vi.spyOn(env, 'renameFile').mockRejectedValue(new Error('disk failure'));
  await store.save({ name: 'app', port: 5173, createdAt: 1 });
  expect(store.find('app')).toBeUndefined();
});

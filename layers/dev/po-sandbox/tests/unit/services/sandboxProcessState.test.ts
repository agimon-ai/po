import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { statePath } from '../../../src/services/sandboxProcessState';
import { SystemSandboxes } from '../../../src/services/systemSandbox';
import { workspaceKey } from '../../../src/services/workspacePlan';
import { path } from '../../hostPath';
import { CHILD, nativeFixture, PID } from './nativeSandboxFixture';

describe('sandboxProcessState through the system lifecycle', () => {
  it('adopts only the same process with an owned socket directory', async () => {
    const t = nativeFixture();
    const first = new SystemSandboxes(t.options);
    await first.start({ id: 'w1', root: t.root });
    first.dispose();

    const adopted = new SystemSandboxes(t.options);
    await adopted.start({ id: 'w1', root: t.root });
    expect(t.state.spawned).toHaveLength(1);
    adopted.dispose();

    // An unverified socket directory fails adoption: the old one is stopped and a fresh one starts.
    t.state.socketDirOwned = false;
    const refused = new SystemSandboxes(t.options);
    await refused.start({ id: 'w1', root: t.root });
    expect(t.state.spawned).toHaveLength(2);
    expect(t.state.signals).toContainEqual([-PID, 'SIGTERM']);
    refused.dispose();
  });

  it('never signals a reused pid', async () => {
    const t = nativeFixture();
    const first = new SystemSandboxes(t.options);
    await first.start({ id: 'w1', root: t.root });
    first.dispose();
    // Same pid, different process: another start time.
    t.state.startTime = 'Tue Dec 10 11:00:00 2026';
    const next = new SystemSandboxes(t.options);
    await next.start({ id: 'w1', root: t.root });
    expect(t.state.signals).toEqual([]);
    expect(t.state.spawned).toHaveLength(2);
    next.dispose();
  });

  it('deletes a corrupt state file without signalling anything', async () => {
    const t = nativeFixture();
    const file = statePath(path, t.poHome, 'system', await workspaceKey('w1'));
    fs.mkdirSync(`${t.poHome}/sandbox-state/system`, { recursive: true });
    fs.writeFileSync(file, `{"version":1,"pid":${String(PID)}`);
    const sandboxes = new SystemSandboxes(t.options);
    await sandboxes.start({ id: 'w1', root: t.root });
    expect(t.state.signals).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ pid: PID, provider: 'system' });
    sandboxes.dispose();
  });

  it('sweeps a detached child on macOS and verifies it dead before clearing state', async () => {
    const t = nativeFixture({ detachedChild: true });
    const sandboxes = new SystemSandboxes(t.options);
    await sandboxes.start({ id: 'w1', root: t.root });
    await sandboxes.stop('w1');
    expect(t.state.signals).toContainEqual([CHILD, 'SIGTERM']);
    expect(t.state.childAlive).toBe(false);
    expect(fs.existsSync(statePath(path, t.poHome, 'system', await workspaceKey('w1')))).toBe(false);
    sandboxes.dispose();
  });
});

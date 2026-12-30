import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import type { CloudAccount } from '@agimon-ai/po-identity/desktopAccount';
import { expect, it, vi } from 'vitest';

import { attachOrgPluginLibraryBridge } from '../../src/adapters/orgPluginLibraryBridge';

it.each(['upload', 'enable', 'disable', 'remove', 'restore', 'delete'])(
  'rejects direct Desktop library %s IPC without calling the Cloud account',
  async (action) => {
    const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() });
    const access = vi.fn();
    const account = new Proxy({} as CloudAccount, { get: access });
    attachOrgPluginLibraryBridge(child as unknown as ChildProcess, () => account);
    child.emit('message', {
      type: 'po:org-library:request',
      version: 1,
      requestId: action,
      action,
      role: 'owner',
      pin: {
        issuer: 'https://cloud.example',
        org: 'a',
        name: '@private/test',
        version: '1.0.0',
        sha256: 'a'.repeat(64),
        integrity: 'sha512-pin',
      },
    });
    await vi.waitFor(() =>
      expect(child.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'po:org-library:response',
          version: 1,
          requestId: action,
          ok: false,
          error: 'Invalid plugin library action.',
        }),
      ),
    );
    expect(access).not.toHaveBeenCalled();
  },
);

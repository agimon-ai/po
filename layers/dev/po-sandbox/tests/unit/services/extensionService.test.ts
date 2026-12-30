import { describe, expect, it } from 'vitest';

import { DefaultSandboxExtensionService } from '../../../src/services/extensionService';

const HOST_MESSAGE =
  'Host session: the agent, extensions, and tools run on the host. A session that was already running when its workspace switched to a sandbox stays on the host until it closes.';

describe('DefaultSandboxExtensionService', () => {
  it('renders the notice through the injected translator', async () => {
    const service = new DefaultSandboxExtensionService(undefined, (key) => `zh:${key}`);
    await expect(service.execute()).resolves.toEqual({ message: 'zh:sandbox.notice.host', level: 'info' });
  });

  it('reports a host session and why a running one stays there', async () => {
    const service = new DefaultSandboxExtensionService(undefined);

    await expect(service.execute()).resolves.toEqual({
      message: HOST_MESSAGE,
      level: 'info',
    });
  });

  it('reports a host session when the identity is not contained', async () => {
    const service = new DefaultSandboxExtensionService({ contained: false });

    await expect(service.execute()).resolves.toMatchObject({
      message: HOST_MESSAGE,
    });
  });

  it('reports a sandboxed session from a contained identity', async () => {
    const service = new DefaultSandboxExtensionService({ contained: true, workspaceId: 'w1' });

    await expect(service.execute()).resolves.toEqual({
      message: 'Sandboxed session: the agent, extensions, and tools run inside the workspace sandbox.',
      level: 'info',
    });
  });
});

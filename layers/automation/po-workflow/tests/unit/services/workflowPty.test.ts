import { expect, it, vi } from 'vitest';

import { createWorkflowHost } from '../../../src/services/workflowHost/index.edge';
import type { WorkflowPtyHost } from '../../../src/services/workflowHost/type';

const request = {
  command: 'host-action',
  args: ['inspect'],
  runKey: 'workflow-r-1',
  cwd: '/workspace',
  env: { SECRET: 'private' },
};
function fixture() {
  let completion!: (code: number) => void;
  const send = vi.fn(async () => {});
  const pane = {
    pid: 42,
    ended: new Promise<number>((resolve) => {
      completion = resolve;
    }),
    snapshot: async () => ['a', 'b'],
    resize: vi.fn(async () => {}),
    approveInput: (data: string) => (data === 'y' ? send : undefined),
    kill: vi.fn(async () => {}),
  };
  const grant = {
    trustClass: 'trusted-session' as const,
    authority: 'authority',
    actor: 'actor',
    orgId: 'org',
    incarnation: 1,
    workspaceRevision: 'rev',
    approvedOperation: 'inspect',
    open: vi.fn(async () => pane),
  };
  const verify = vi.fn<WorkflowPtyHost['verify']>(() => grant);
  const host = createWorkflowHost({ cwd: '/workspace', homeDirectory: '/', environment: {}, pty: { verify } });
  return { pane, send, completion, grant, verify, host, service: host.createTerminal() };
}

it('denies unverified, project and incomplete grants before opening or reading the environment', async () => {
  const { grant, verify, service } = fixture();
  verify
    .mockReturnValueOnce(undefined)
    .mockReturnValueOnce({ ...grant, trustClass: 'untrusted-project' })
    .mockReturnValueOnce({ ...grant, approvedOperation: '' });
  for (const command of ['unknown', 'project-hook', 'invalid']) {
    await expect(
      service.spawn({
        ...request,
        command,
        get env(): Record<string, string> {
          throw new Error('secret read');
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(verify).toHaveBeenLastCalledWith({ command, args: request.args, cwd: request.cwd, runKey: request.runKey });
  }
  expect(grant.open).not.toHaveBeenCalled();
});

it('binds approved handles and terminal references to one host and separately gates input', async () => {
  const { pane, completion, send, service, host } = fixture();
  const { runKey } = request;
  expect(await service.spawn(request)).toEqual({ pid: 42 });
  const socketPath = 'opaque';
  const server = await host.serveTerminal({ service, runKey, socketPath });
  const client = host.connectTerminal();
  await expect(fixture().host.connectTerminal().snapshot(socketPath, {})).rejects.toThrow('Unknown');
  expect(await client.snapshot(socketPath, { lines: 1 })).toEqual(['b']);
  await client.resize(socketPath, 90, 30);
  expect(pane.resize).toHaveBeenLastCalledWith(90, 30);
  await expect(client.write(socketPath, 'project script')).rejects.toMatchObject({ status: 403 });
  expect(send).not.toHaveBeenCalled();
  await client.write(socketPath, 'y');
  expect(send).toHaveBeenCalledOnce();
  completion(7);
  expect(await service.ended(runKey)).toBe(7);
  expect(service.exitOf(runKey)).toEqual({ exited: true, exitCode: 7 });
  await server.close();
  expect(service.viewerCount(runKey)).toBe(0);
  await expect(client.snapshot(socketPath, {})).rejects.toThrow('Unknown');
  await service.killRunPanes('r', []);
  expect(pane.kill).toHaveBeenCalledOnce();
  expect(service.isHosted(runKey)).toBe(false);
});

it('fences duplicate launches and reaps a pending open during disposal', async () => {
  const { service, pane, grant } = fixture();
  const opening = service.spawn(request);
  const duplicate = service.spawn(request);
  const cleanup = service.disposeAll();
  await expect(duplicate).rejects.toThrow('duplicate');
  await opening;
  await cleanup;
  expect(grant.open).toHaveBeenCalledOnce();
  expect(pane.kill).toHaveBeenCalledOnce();
  expect(service.isHosted(request.runKey)).toBe(false);
});

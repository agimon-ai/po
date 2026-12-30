import { expect, it, vi } from 'vitest';

import { connectRemoteWith } from '../src/services/remoteMcp';
import type { ApprovedStdioServer } from '../src/services/remoteMcp/type';

function fixture() {
  const close = vi.fn(async () => {});
  const methods: string[] = [];
  const verify = vi.fn(async () => true);
  const open = vi.fn(async (_signal: AbortSignal, stdout: (line: string) => void) => ({
    close,
    async write(frame: string) {
      expect(frame.endsWith('\n')).toBe(true);
      const { id, method, params } = JSON.parse(frame);
      methods.push(method);
      if (id === undefined) return;
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              serverInfo: { name: 'example', version: '1' },
              capabilities: { tools: {} },
            }
          : method === 'tools/list'
            ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
            : { content: [{ type: 'text', text: 'ok' }] };
      stdout(JSON.stringify({ jsonrpc: '2.0', id, result }));
    },
  }));
  const server: ApprovedStdioServer = {
    name: 'approved',
    sessionId: 'session',
    authority: 'host',
    actor: 'user',
    orgId: 'org',
    incarnation: 1,
    workspaceRevision: 'rev',
    approvedOperation: 'pinned',
    trustClass: 'trusted-session',
    verify,
    open,
  };
  const controller = new AbortController();
  const connect = () =>
    connectRemoteWith(
      undefined,
      { load: async () => [], blockedHosts: [], loadApprovedStdio: async () => [server] },
      controller.signal,
      undefined,
      undefined,
      undefined,
      undefined,
      'session',
    );
  return { connect, server, controller, close, open, verify, methods };
}
it.each([
  { trustClass: 'untrusted-project' },
  { approvedOperation: '' },
  { sessionId: 'other' },
  { incarnation: 0 },
  { verify: async () => false },
])('refuses invalid or unverified grants before opening: %o', async (patch) => {
  const { server, connect, open } = fixture();
  Object.assign(server, patch);
  const connection = await connect();
  expect(connection.failures).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
  await connection.close();
});
it('runs tools over approved stdio and closes before dispatch on revocation', async () => {
  const { connect, verify, methods, close } = fixture();
  const connection = await connect();
  expect(connection.failures).toEqual([]);
  expect((await connection.sessionTools.invoke('approved_echo', {})).content).toEqual([{ type: 'text', text: 'ok' }]);
  verify.mockResolvedValue(false);
  await expect(connection.sessionTools.invoke('approved_echo', {})).rejects.toThrow();
  expect(methods.filter((m) => m === 'tools/call')).toHaveLength(1);
  expect(connection.sessionTools.snapshot()).toEqual([]);
  await connection.close();
  expect(close).toHaveBeenCalledTimes(1);
});
it('closes on session abort', async () => {
  const { connect, controller, close } = fixture();
  const connection = await connect();
  controller.abort();
  await connection.close();
  expect(close).toHaveBeenCalledTimes(1);
});

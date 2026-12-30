import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serveSessionApis, type PackageApiServer } from '../../../../src/server/packageApiServer';
import { virtualFileSystem } from '../../../edge/fixtures/virtualFileSystem';

// The Worker build swaps `accessibleFile` for its `.edge` sibling. Doing the same here runs the real session files
// API over the real edge reader, with only the platform's file system replaced.
vi.mock(
  '../../../../src/services/fileAccess/accessibleFile',
  () => import('../../../../src/services/fileAccess/accessibleFile.edge'),
);

let servers: PackageApiServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const capabilities = {
  environment: {},
  directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
};

const cwd = '/po-virtual/session';
const route = (file: string) => `http://po.local/api/plugins/session-files/?path=${encodeURIComponent(file)}`;

/** The host's real platform, except that files under /po-virtual live only in the injected file system. */
function platformWith(virtual: ReturnType<typeof virtualFileSystem>) {
  const real = createNodePlatform();
  const answers = new Set(['canonicalPath', 'fileInfo', 'openBinaryReader']);
  return {
    ...real,
    env: (directory: string) =>
      new Proxy(real.env(directory), {
        get(target, property, receiver) {
          if (typeof property === 'string' && answers.has(property)) {
            const own = Reflect.get(virtual.fileSystem, property, virtual.fileSystem) as (
              ...input: unknown[]
            ) => unknown;
            const host = Reflect.get(target, property, target) as (...input: unknown[]) => unknown;
            return (...input: unknown[]) =>
              typeof input[0] === 'string' && input[0].startsWith('/po-virtual')
                ? own.apply(virtual.fileSystem, input)
                : host.apply(target, input);
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
  };
}

async function serve(virtual: ReturnType<typeof virtualFileSystem>): Promise<PackageApiServer> {
  const server = await serveSessionApis({
    platform: platformWith(virtual),
    ...capabilities,
    sessionId: 'edge-session-files',
    cwd,
    workspaceRoot: cwd,
    apis: [{ basePath: 'echo', start: () => ({ fetch: () => new Response('ok'), close: () => undefined }) }],
    onNotice: () => undefined,
  });
  servers.push(server);
  return server;
}

describe('the session files API over the edge reader', () => {
  it('serves bytes from the platform file system, inside open folders only', async () => {
    const virtual = virtualFileSystem({
      files: { [`${cwd}/README.md`]: '# Edge README', '/po-virtual/secret.md': 'outside' },
      links: { [`${cwd}/linked.md`]: '/po-virtual/secret.md' },
    });
    const server = await serve(virtual);
    const served = await server.request(new Request(route('README.md')));
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('# Edge README');
    const ranged = await server.request(new Request(route('README.md'), { headers: { range: 'bytes=2-5' } }));
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('Edge');
    expect((await server.request(new Request(route('/po-virtual/secret.md')))).status).toBe(403);
    expect((await server.request(new Request(route('linked.md')))).status).toBe(403);
    expect((await server.request(new Request(route('absent.md')))).status).toBe(404);
  });

  it('ends a read the client cancelled with 499, not an error', async () => {
    const controller = new AbortController();
    const virtual = virtualFileSystem({
      files: { [`${cwd}/README.md`]: '# Edge README' },
      onRead: () => controller.abort(new Error('client left')),
    });
    const server = await serve(virtual);
    const cancelled = await server.request(new Request(route('README.md'), { signal: controller.signal }));
    expect(cancelled.status).toBe(499);
  });
});

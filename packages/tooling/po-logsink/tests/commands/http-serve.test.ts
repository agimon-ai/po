/**
 * HttpServe Command Tests
 *
 * TESTING PATTERNS:
 * - Test command metadata (name, description)
 * - Test option parsing and defaults
 * - Test action handler execution
 * - Mock external dependencies
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test both success and error paths
 * - Verify exit codes for error cases
 * - Mock console output for verification
 *
 * AVOID:
 * - Testing implementation details
 * - Not mocking external dependencies
 * - Missing error case tests
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeLogSinkHost, createNodeLogSinkConfigHost } from '../../src/bin/nodeHost.js';
const { request, get } = vi.hoisted(() => ({ request: vi.fn(), get: vi.fn() }));
vi.mock('@agimon-ai/po-registry-client/node', () => ({ createNodeRegistryClient: () => ({ request }) }));
vi.mock('../../src/container/index.js', async (original) => ({
  ...(await original<typeof import('../../src/container/index.js')>()),
  createContainer: () => ({ get }),
}));
vi.mock('../../src/server/http.js', () => ({ createHttpServer: () => ({ fetch: vi.fn() }) }));
vi.mock('@hono/node-server', () => ({ serve: () => ({ close: (done: () => void) => done() }) }));
import { createHttpServeCommand, httpServeCommand } from '../../src/commands/http-serve';

describe('HttpServeCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should have correct metadata', () => {
    expect(httpServeCommand.name()).toBe('http-serve');
    expect(httpServeCommand.description()).toBe(
      'Start HTTP server for log ingestion with configurable port, database path, and in-memory mode',
    );
  });

  it('should have correct options', () => {
    const options = httpServeCommand.options;
    expect(options.length).toBeGreaterThan(0);
  });

  it.each(['port/confirm', 'process/register', 'lock/confirm', 'open', 'ready'])(
    'opens storage only with complete ownership: %s',
    async (stage) => {
      const base = createNodeLogSinkHost();
      const watchShutdown = vi.fn(async (_id: string, _shutdown: () => void) => vi.fn());
      const host = { ...base, httpServer: { ...base.httpServer!, watchShutdown } };
      const config = createNodeLogSinkConfigHost();
      const events: string[] = [];
      const env: Record<string, string | undefined> = {};
      const exit = vi.fn();
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const processHost = { ...host.process!, env, exit, onSignal: vi.fn() };
      request.mockImplementation(async (op: string) => {
        events.push(op);
        if (op === stage) throw new Error('refused');
        return { fencingToken: 3, leaseId: 'owner', generation: 1 };
      });
      get.mockReturnValue({
        initializeDatabase: async () => {
          events.push('open');
          if (stage === 'open') throw new Error('open failed');
        },
        start: vi.fn(),
        stop: vi.fn(),
        disconnect: async () => events.push('close'),
        startSizeRetentionMonitor: vi.fn(),
      });
      try {
        await createHttpServeCommand({ ...host, process: processHost }, config).parseAsync(
          ['--instance', 'local', '--port', '4318'],
          { from: 'user' },
        );
        if (stage === 'ready') {
          expect(events).toEqual([
            'lock/acquire',
            'port/claim',
            'port/confirm',
            'process/register',
            'lock/confirm',
            'open',
          ]);
          expect(exit).not.toHaveBeenCalled();
          const [id, shutdown] = watchShutdown.mock.calls[0];
          expect(id).toBe('owner');
          shutdown();
          shutdown();
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
          expect(events.slice(6)).toEqual(['close', 'port/release', 'lock/release', 'process/release']);
        } else {
          if (stage === 'open')
            expect(events.slice(-5)).toEqual(['open', 'close', 'port/release', 'lock/release', 'process/release']);
          else expect(events).not.toContain('open');
          expect(exit).toHaveBeenCalledWith(1);
          expect(events).toContain('lock/release');
        }
      } finally {
        log.mockRestore();
      }
    },
  );
});

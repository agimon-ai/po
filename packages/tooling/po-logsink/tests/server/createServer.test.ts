import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeLogSinkHost } from '../../src/bin/nodeHost.js';
import { createNodeTelemetryHost } from '../../src/bin/telemetryHost.js';
import { createContainer, LogSinkHostTag, LogStorageServiceTag } from '../../src/container/index.js';
import { closeOwnedServer, createServer } from '../../src/server/index.js';

async function callServerTool(server: ReturnType<typeof createServer>, name: string, args: Record<string, unknown>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'po-logsink-test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
  } finally {
    await Promise.all([client.close(), closeOwnedServer(server)]);
  }
}

describe('createServer storage host wiring', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'log-sink-server-'));
    dbPath = join(tempDir, 'session.db');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('starts and queries real SQLite storage when given a container with LogSinkHostTag', async () => {
    const host = createNodeLogSinkHost();
    const container = createContainer(Layer.succeed(LogSinkHostTag, host));
    const storage = container.get(LogStorageServiceTag);
    await storage.initializeDatabase(dbPath, false);
    storage.setEmbeddingWriter(async () => undefined);
    await storage.insertBatch([
      {
        timestamp: new Date(),
        level: 'error',
        message: 'real storage smoke check',
        service: 'po-logsink-test',
        traceId: 'a1b2c3d4e5f6789012345678901234ab',
        spanId: '1234567890abcdef',
      },
    ]);

    const server = createServer(container, { telemetryHost: createNodeTelemetryHost() });
    try {
      const response = await callServerTool(server, 'search_logs', { level: 'error' });

      expect(response.isError).toBeUndefined();
      expect(response.content[0]?.text).toContain('real storage smoke check');
      expect(response.content[0]?.text).toContain('"count": 1');
    } finally {
      await storage.disconnect();
    }
  });

  it('wires options.host through LogSinkHostTag when no container is supplied', async () => {
    const host = createNodeLogSinkHost();
    const server = createServer(undefined, { host, telemetryHost: createNodeTelemetryHost() });
    const response = await callServerTool(server, 'search_logs', { level: 'error' });

    // The database is uninitialized on a bare createServer call, so it fails
    // cleanly with a database-not-initialized error rather than a missing-host error.
    expect(response.isError).toBe(true);
    expect(response.content[0]?.text).not.toContain('LogStorageService requires a LogStorageHost');
  });
});

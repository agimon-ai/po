import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fileSystemSessionMcpFiles } from '../../../src/services/sessionMcpFiles/fileSystem';
import {
  createSessionMcpRegistrationStore as createRawRegistrationStore,
  type SessionMcpRegistrationStoreOptions,
} from '../../../src/services/sessionMcpRegistrationStore';

const testPath = createNodePlatform().path;
const rawFiles = fileSystemSessionMcpFiles(testPath, new NodeExecutionEnv({ cwd: os.tmpdir() }));
const createSessionMcpRegistrationStore = (options: SessionMcpRegistrationStoreOptions) =>
  createRawRegistrationStore({ files: rawFiles, ...options });

const directories: string[] = [];

function directory(): string {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-store-'));
  directories.push(result);
  return result;
}

afterEach(() => {
  for (const target of directories.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

const registration = {
  client: {
    clientId: 'client-1',
    name: 'ChatGPT',
    redirectUri: 'https://chatgpt.com/connector/oauth/callback',
    tokenEndpointAuthMethod: 'client_secret_post' as const,
    createdAt: 1,
  },
  secretHash: 'a'.repeat(64),
  workspaceId: 'workspace-1',
  binding: {
    clientId: 'client-1',
    sessionId: 'session-1',
    audience: 'https://po.example/api/workspaces/workspace-1/sessions/session-1/mcp',
    scope: 'session' as const,
    tools: [],
    skills: [],
  },
  verifiedAt: 2,
};

describe('session MCP registration store', () => {
  it('persists only verified registration metadata in a private file', async () => {
    const stateDir = directory();
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir });

    expect(await store.save(registration)).toBe(true);
    const file = path.join(stateDir, 'session-mcp-registrations.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('client-secret');
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([
      registration,
    ]);
  });

  it('round-trips a tool prefix, loads legacy records bare, and fails closed on a non-string prefix', async () => {
    const stateDir = directory();
    const prefixed = { ...registration, binding: { ...registration.binding, toolPrefix: 'my_repo' } };
    expect(await (await createSessionMcpRegistrationStore({ path: testPath, stateDir })).save(prefixed)).toBe(true);
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([prefixed]);
    const file = path.join(stateDir, 'session-mcp-registrations.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, registrations: [registration] }));
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([
      registration,
    ]);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        registrations: [{ ...registration, binding: { ...registration.binding, toolPrefix: 7 } }],
      }),
    );
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([]);
  });

  it('round-trips API key hashes without a callback and rejects malformed key metadata', async () => {
    const stateDir = directory();
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const key = {
      ...registration,
      client: { ...registration.client, redirectUri: '', tokenEndpointAuthMethod: 'api_key' as const },
    };
    expect(await store.save(key)).toBe(true);
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([key]);
    const file = path.join(stateDir, 'session-mcp-registrations.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, registrations: [{ ...key, client: registration.client }] }));
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([
      registration,
    ]);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        registrations: [{ ...key, client: { ...key.client, redirectUri: 'https://unexpected.example' } }],
      }),
    );
    expect((await createSessionMcpRegistrationStore({ path: testPath, stateDir })).registrations()).toEqual([]);
  });

  it('fails closed for malformed registration data and failed writes', async () => {
    const stateDir = directory();
    const file = path.join(stateDir, 'session-mcp-registrations.json');
    fs.writeFileSync(file, '{', { mode: 0o644 });
    const notice = vi.fn();
    expect(
      (await createSessionMcpRegistrationStore({ path: testPath, stateDir, onNotice: notice })).registrations(),
    ).toEqual([]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'));

    const parent = directory();
    const blocked = path.join(parent, 'blocked');
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir: blocked });
    fs.writeFileSync(blocked, 'not a directory');
    expect(await store.save(registration)).toBe(false);
  });

  it('refuses writes over corrupt JSON or unsupported store versions', async () => {
    const stateDir = directory();
    const file = path.join(stateDir, 'session-mcp-registrations.json');
    fs.writeFileSync(file, JSON.stringify({ version: 99, registrations: [] }));
    const unknown = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    expect(unknown.registrations()).toEqual([]);
    expect(await unknown.save(registration)).toBe(false);
    expect(await unknown.remove(registration.client.clientId)).toBe(false);
    expect(
      await unknown.saveServer({
        serverId: 'srv-1',
        workspaceId: 'workspace-1',
        targetSessionId: 'session-1',
        bindingRevision: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    ).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 99, registrations: [] });
  });

  it('persists durable servers, moves server and client bindings atomically, and tombstones deleted IDs', async () => {
    const stateDir = directory();
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const server = {
      serverId: 'srv-durable-1',
      workspaceId: 'workspace-1',
      targetSessionId: 'session-1',
      bindingRevision: 1,
      createdAt: 10,
      updatedAt: 10,
    };
    const serverClient = {
      ...registration,
      client: { ...registration.client, redirectUri: '', tokenEndpointAuthMethod: 'api_key' as const },
      binding: {
        ...registration.binding,
        audience: 'https://po.example/api/workspaces/workspace-1/mcp-servers/srv-durable-1/mcp',
        serverId: 'srv-durable-1',
        bindingRevision: 1,
      },
    };
    expect(await store.saveServer(server)).toBe(true);
    expect(await store.save(serverClient)).toBe(true);

    // Stale binding revision refuses move
    expect(
      await store.moveServer({
        serverId: 'srv-durable-1',
        expectedBindingRevision: 99,
        targetSessionId: 'session-2',
        updatedAt: 20,
      }),
    ).toBeUndefined();

    // Atomic move updates server and attached client registrations in one write
    const moved = await store.moveServer({
      serverId: 'srv-durable-1',
      expectedBindingRevision: 1,
      targetSessionId: 'session-2',
      updatedAt: 20,
    });
    expect(moved).toEqual({ ...server, targetSessionId: 'session-2', bindingRevision: 2, updatedAt: 20 });

    const reloaded = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    expect(reloaded.readServer('srv-durable-1')).toEqual(moved);
    expect(reloaded.registrations()[0]?.binding).toMatchObject({
      sessionId: 'session-2',
      serverId: 'srv-durable-1',
      bindingRevision: 2,
    });

    // Permanent deletion removes server + clients and tombstones the serverId
    expect(await reloaded.deleteServer('srv-durable-1')).toBe(true);
    expect(reloaded.readServer('srv-durable-1')).toBeUndefined();
    expect(reloaded.registrations()).toEqual([]);
    expect(reloaded.isDeletedServer('srv-durable-1')).toBe(true);
    expect(await reloaded.saveServer(server)).toBe(false);
    expect(await reloaded.save(serverClient)).toBe(false);

    const afterRestart = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    expect(afterRestart.isDeletedServer('srv-durable-1')).toBe(true);
    expect(await afterRestart.saveServer(server)).toBe(false);
  });
});

// The Node composition's hub against a recording stand-in for the Durable session adapter: the hub may only use
// Po domain operations, so any raw `session`, `harness` or `lane` handle access throws and fails the session start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHostOptions } from '@agimon-ai/po-core/headlessSessionHost';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function recordingRuntime(calls: string[]) {
  const record =
    <T>(name: string, value: T) =>
    async () => {
      calls.push(name);
      return value;
    };
  const runtime = {
    exited: new Promise<number>(() => {}),
    conversationId: 'fixture-conversation',
    readSessionMetadata: record('readSessionMetadata', {}),
    updateSessionMetadata: record('updateSessionMetadata', undefined),
    readSessionIdentity: record('readSessionIdentity', undefined),
    readAgentSelection: record('readAgentSelection', {}),
    hasHeadMarker: record('hasHeadMarker', false),
    setName: record('setName', undefined),
    setGroups: record('setGroups', undefined),
    setAssistant: record('setAssistant', undefined),
    abandonChildRun: record('abandonChildRun', undefined),
  };
  return new Proxy(runtime, {
    get(target, key, receiver) {
      if (key === 'session' || key === 'harness' || key === 'lane')
        throw new Error(`The hub reached through to the raw Durable ${key} handle.`);
      return Reflect.get(target, key, receiver);
    },
  });
}

it('starts and stops a session through substituted Durable operations on the Node platform', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-durable-adapter-'));
  roots.push(root);
  const calls: string[] = [];
  let builds = 0;
  const hub = createHeadlessHub({
    platform: createNodePlatform({
      homeDirectory: root,
      temporaryDirectory: root,
      sessionsRoot: path.join(root, 'sessions'),
    }),
    manager: {
      create: async (options: HeadlessSessionHostOptions) => {
        builds += 1;
        await options.admitStartup?.();
        return { runtime: recordingRuntime(calls), onPresentationFrame: () => () => {} };
      },
      closeSession: async () => {},
    } as never,
    readGitStatus: async () => undefined,
  });
  const attempt = hub.lifecycle.begin('main', 'wake');
  await hub.create({ sessionId: attempt.sessionId, sessionName: 'Fixture', cwd: root } as never, attempt);
  expect(hub.lifecycle.snapshot('main')?.state).toBe('ready');
  await hub.closeSession('main', { keepDormant: true });
  expect(hub.lifecycle.snapshot('main')?.state).toBe('dormant');
  expect(builds).toBe(1);
  expect(calls.length).toBeGreaterThan(0);
  expect(new Set(calls)).toEqual(new Set(['readSessionMetadata']));
});

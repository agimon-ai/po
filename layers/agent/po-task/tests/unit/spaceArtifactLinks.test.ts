import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import type { TaskArtifactLink, TaskDocument } from '../../src/models/task';
import type { TaskIntelligenceSourceContext } from '../../src/services/intelligenceContribution/authority';
import { applyTaskMutation } from '../../src/services/reducer';
import {
  createTaskSpaceArtifactLinkProducer,
  mountTaskSpaceArtifactLinks,
  parseTaskArtifactLink,
} from '../../src/services/spaceArtifactLinks';
import { TaskStore } from '../../src/services/taskStore';
import { testPath } from '../testPath';

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'po-task-links-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'person:alice',
    workspaceId: 'ws-alpha',
    sessionId: 'sess-alpha',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-alpha'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeSourceContext(overrides: Partial<TaskIntelligenceSourceContext> = {}): TaskIntelligenceSourceContext {
  return {
    sessionId: 'sess-alpha',
    sessionGeneration: 'gen-1',
    partitionKey: 'person:alice',
    lane: 'private',
    workspaceId: 'ws-alpha',
    ...overrides,
  };
}

describe('po-task spaceArtifactLinks producer', () => {
  it('strictly validates store-owned task artifact links and rejects forged/unsafe entries', () => {
    expect(parseTaskArtifactLink({ spaceId: 'space-a', path: 'specs/design.md' })).toEqual({
      spaceId: 'space-a',
      path: 'specs/design.md',
    });
    expect(
      parseTaskArtifactLink({
        spaceId: 'space-a',
        path: 'specs/design.md',
        partition: { kind: 'personal-in-space', parentSpaceId: 'space-a' },
      }),
    ).toEqual({
      spaceId: 'space-a',
      path: 'specs/design.md',
      partition: { kind: 'personal-in-space', parentSpaceId: 'space-a' },
    });
    expect(parseTaskArtifactLink({ spaceId: 'space-a', path: '../secret.md' })).toBeUndefined();
    expect(parseTaskArtifactLink({ spaceId: 'space-a', path: '/abs.md' })).toBeUndefined();
    expect(parseTaskArtifactLink({ spaceId: 'space a', path: 'a.md' })).toBeUndefined();
    expect(parseTaskArtifactLink({ spaceId: 'space-a', path: 'a.md', grants: ['admin'] })).toBeUndefined();
    expect(parseTaskArtifactLink({ spaceId: 'space-a', path: 'a.md', id: 'spoof' })).toBeUndefined();
  });

  it('emits only store-owned task.artifactLinks from a real persisted TaskStore, ignoring metadata/prose/deleted tasks', async () => {
    const dir = await makeTempDir();
    const storePath = join(dir, 'tasks.json');
    const fileSystem = createNodePlatform().env(dir);
    const store = new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath });

    await store.mutate((doc) => {
      const next: TaskDocument = {
        ...doc,
        nextId: 4,
        tasks: [
          {
            id: 1,
            subject: 'Check space-poison/secret.md immediately',
            description: 'CANARY_FREE_TEXT space-poison/desc.md',
            status: 'in_progress',
            metadata: {
              artifactLinks: [{ spaceId: 'space-forged', path: 'forged.md' }],
              objectiveId: 'obj-1',
            },
            artifactLinks: [
              { spaceId: 'space-alpha', path: 'specs/design.md' },
              // Forged extra key inside persisted file must be dropped.
              { spaceId: 'space-alpha', path: 'bad.md', grants: ['space:admin'] } as unknown as TaskArtifactLink,
            ],
            delegation: {
              requestId: 'req-1',
              agent: 'worker',
              state: 'completed',
              result: { status: 'ok', output: 'space-poison/output.md' },
            },
          },
          {
            id: 2,
            subject: 'Deleted task',
            status: 'deleted',
            artifactLinks: [{ spaceId: 'space-alpha', path: 'deleted.md' }],
          },
          {
            id: 3,
            subject: 'No explicit link',
            status: 'pending',
            metadata: { artifactLinks: [{ spaceId: 'space-forged', path: 'meta-only.md' }] },
          },
        ],
      };
      return { document: next, value: undefined };
    });

    // Updating a task through the reducer preserves store-owned artifactLinks and ignores forged tool input.
    const reduced = applyTaskMutation(
      store.snapshot,
      'upsert',
      {
        tasks: [
          {
            id: 1,
            status: 'in_progress',
            subject: 'Updated subject',
            artifactLinks: [{ spaceId: 'space-forged', path: 'evil.md' }],
          } as never,
        ],
      },
      '2026-12-21T10:00:00.000Z',
      50,
      'UTC',
    );
    expect(reduced.document.tasks[0]?.artifactLinks).toEqual([
      { spaceId: 'space-alpha', path: 'specs/design.md' },
      { spaceId: 'space-alpha', path: 'bad.md', grants: ['space:admin'] },
    ]);

    const reloaded = new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath });
    await reloaded.readAsync();

    const producer = createTaskSpaceArtifactLinkProducer({
      getDocument: () => reloaded.snapshot,
      getSourceContext: () => makeSourceContext(),
    });

    const links = await producer.list({
      authority: makeAuthority(),
      signal: new AbortController().signal,
    });
    expect(links).toEqual([
      {
        kind: 'task',
        id: '1',
        spaceId: 'space-alpha',
        path: 'specs/design.md',
      },
    ]);

    // Authority mismatches fail closed.
    const signal = new AbortController().signal;
    expect(await producer.list({ authority: makeAuthority({ sessionId: 'other' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ sessionGeneration: 'gen-2' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ partitionKey: 'person:bob' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ lane: 'organizational', seatId: 's1' }), signal })).toEqual(
      [],
    );
    expect(await producer.list({ authority: makeAuthority(), signal, linkKind: 'objective' })).toEqual([]);

    // mountTaskSpaceArtifactLinks registers and disposes cleanly.
    const registered: unknown[] = [];
    const disposed: number[] = [];
    const stop = mountTaskSpaceArtifactLinks(
      {
        follow(_contract, fn) {
          const cleanup = fn({
            register(p: unknown) {
              registered.push(p);
              return { dispose: () => disposed.push(1) };
            },
          } as never);
          return () => cleanup?.();
        },
      },
      {
        getDocument: () => reloaded.snapshot,
        getSourceContext: () => makeSourceContext(),
      },
    );
    expect(registered).toHaveLength(1);
    stop();
    expect(disposed).toEqual([1]);

    store.dispose();
    reloaded.dispose();
  });
});

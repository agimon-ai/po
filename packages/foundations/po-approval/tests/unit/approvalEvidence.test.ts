import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import type { PoCodemodeCall, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { BACKGROUND_CONTEXT, FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it, vi } from 'vitest';

import { createApprovalNamespace } from '../../src/services/approvalNamespace';
import { createApprovalSession } from '../../src/services/approvalSession';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

const request = (patch: Partial<PoApprovalRequest> = {}): PoApprovalRequest => ({
  sessionId: 's1',
  toolCallId: 'call-1',
  operation: { kind: 'tool', name: 'deploy' },
  requirement: 'human',
  description: {
    title: 'Deploy',
    summary: 'Ship to production',
    details: [{ label: 'Target', value: 'prod' }],
    content: 'exact text',
  },
  input: { target: 'prod' },
  ...patch,
});

async function setup(file = ':memory:', options: Partial<Parameters<typeof createApprovalRoot>[0]> = {}) {
  const store = await createApprovalStore({ database: await database(file) });
  const root = createApprovalRoot({
    ...options,
    store,
    onError: (error) => {
      throw error;
    },
  });
  return { store, root };
}

function run(patch: Partial<PoCodemodeRun> = {}) {
  const calls: PoCodemodeCall[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  const value: PoCodemodeRun = {
    sessionId: 's1',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: (cleanup) => void cleanups.push(cleanup),
    record: (call) => void calls.push(call),
    ...patch,
  };
  return { value, calls, end: () => Promise.all(cleanups.map(async (cleanup) => cleanup())) };
}

describe('approval evidence', () => {
  it('appends labelled evidence, keeps the request, and makes the older card stale', async () => {
    const { root, store } = await setup();
    const changed = vi.fn();
    root.onChanged(changed);
    const { id } = await root.submit(request());
    const before = (await store.get(id))!;
    const next = await root.attachEvidence('s1', {
      id,
      note: 'All 42 tests pass',
      details: [{ label: 'Diff', value: '+3 -1' }],
      artifacts: [{ path: 'reports/test.txt', label: 'Test log' }],
    });
    expect(next.revision).toBe(before.revision + 1);
    expect(next.description).toEqual({
      ...before.description,
      details: [
        { label: 'Target', value: 'prod' },
        { label: 'Agent evidence', value: 'All 42 tests pass' },
        { label: 'Agent evidence: Diff', value: '+3 -1' },
      ],
      artifacts: [{ path: 'reports/test.txt', label: 'Agent evidence: Test log' }],
    });
    expect(next.input).toEqual({ target: 'prod' });
    expect(changed).toHaveBeenCalledWith('s1');
    await expect(root.decide(id, before.revision, 'approve')).rejects.toThrow('already changed');
    expect((await root.decide(id, next.revision, 'approve')).state).toBe('approved');
  });

  it('refuses foreign, decided, empty, unsafe and over-limit evidence without writing', async () => {
    const { root, store } = await setup();
    const { id } = await root.submit(request());
    const revision = (await store.get(id))!.revision;
    await expect(root.attachEvidence('s2', { id, note: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(root.attachEvidence('s1', { id })).rejects.toMatchObject({ status: 400 });
    await expect(root.attachEvidence('s1', { id, note: 'x', extra: 1 })).rejects.toMatchObject({ status: 400 });
    for (const bad of ['/etc/passwd', '../other/a.txt', 'host/a.txt', 'https://x.test/a'])
      await expect(root.attachEvidence('s1', { id, artifacts: [{ path: bad, label: 'File' }] })).rejects.toMatchObject({
        status: 400,
      });
    const details = Array.from({ length: 12 }, (_, index) => ({ label: `D${index}`, value: 'v' }));
    await expect(root.attachEvidence('s1', { id, details })).rejects.toThrow('Nothing was added');
    expect((await store.get(id))!.revision).toBe(revision);
    await root.withdraw('s1', id);
    await expect(root.attachEvidence('s1', { id, note: 'late' })).rejects.toThrow('only be added while');
  });

  it('keeps evidence across a reopen', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'po-approval-evidence-')), 'approval.sqlite');
    const first = await setup(file);
    const { id } = await first.root.submit(request());
    await first.root.attachEvidence('s1', { id, note: 'checked' });
    first.root.dispose();
    await first.store.close();
    const second = await setup(file);
    expect((await second.store.get(id))!.description.details).toContainEqual({
      label: 'Agent evidence',
      value: 'checked',
    });
    await second.store.close();
  });
});

describe('approval namespace', () => {
  it('withdraws and attaches for the main agent, recording withdraw with its tool card', async () => {
    const { root } = await setup();
    const session = createApprovalSession({ root, sessionId: 's1' });
    const namespace = createApprovalNamespace({ sessionId: 's1', current: () => session });
    const first = await root.submit(request());
    const second = await root.submit(request({ toolCallId: 'call-2' }));
    const { value, calls } = run();
    const members = namespace.bind(value) as {
      withdraw(input: unknown): Promise<unknown>;
      attachEvidence(input: unknown): Promise<unknown>;
    };
    expect(await members.attachEvidence({ id: second.id, note: 'proof' })).toEqual({
      approvalId: second.id,
      revision: 2,
    });
    expect(await members.withdraw({ id: first.id })).toEqual({ approvalId: first.id, withdrawn: true });
    expect(calls).toEqual([
      expect.objectContaining({
        name: 'approval.withdraw',
        tool: 'approval_withdraw',
        args: { id: first.id },
        ok: true,
        result: {
          content: [{ type: 'text', text: `Withdrew approval ${first.id}. deploy will not run.` }],
          details: { approvalId: first.id, withdrawn: true },
        },
      }),
    ]);
    expect(await members.withdraw({ id: first.id })).toEqual({ approvalId: first.id, withdrawn: false });
  });

  it('refuses another session, subagents, unknown callers, ended runs and missing queues', async () => {
    const { root } = await setup();
    const session = createApprovalSession({ root, sessionId: 's1' });
    const namespace = createApprovalNamespace({ sessionId: 's1', current: () => session });
    const { id } = await root.submit(request());
    expect(() => namespace.bind(run({ sessionId: 's2' }).value)).toThrow('another session');
    for (const caller of ['child', undefined] as const) {
      const members = namespace.bind(run({ caller }).value) as { withdraw(input: unknown): Promise<unknown> };
      await expect(members.withdraw({ id })).rejects.toThrow('main agent');
    }
    const ended = run();
    const members = namespace.bind(ended.value) as { attachEvidence(input: unknown): Promise<unknown> };
    await ended.end();
    await expect(members.attachEvidence({ id, note: 'x' })).rejects.toThrow('ended');
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = namespace.bind(run({ signal: aborted.signal }).value) as {
      withdraw(input: unknown): Promise<unknown>;
    };
    await expect(cancelled.withdraw({ id })).rejects.toThrow();
    const unbound = createApprovalNamespace({ sessionId: 's1', current: () => undefined }).bind(run().value) as {
      attachEvidence(input: unknown): Promise<unknown>;
    };
    await expect(unbound.attachEvidence({ id, note: 'x' })).rejects.toThrow('not kept');
    expect((await root.open('s1'))[0]).toMatchObject({ state: 'pending', revision: 1 });
  });

  it('escalates a bounded request from the foreground and records it with its tool card', async () => {
    const escalate = vi
      .fn()
      .mockResolvedValueOnce({ id: 'e1' })
      .mockResolvedValueOnce({ id: 'e1', deduplicated: true });
    const namespace = createApprovalNamespace({ sessionId: 's1', current: () => ({ escalate }) as never });
    const input = {
      proposal: 'Rotate the key?',
      target: 'release',
      risk: 'Two minute pause',
      recommendation: 'Rotate',
    };
    const started = run({ toolCallId: 'call-1', background: false });
    const members = namespace.bind(started.value) as { escalate(input: unknown): Promise<unknown> };
    expect(await members.escalate(input)).toEqual({ approvalId: 'e1' });
    expect(escalate).toHaveBeenCalledWith({ ...input, caller: 'main', background: false, toolCallId: 'call-1' });
    expect(await members.escalate(input)).toEqual({ approvalId: 'e1', deduplicated: true });
    await expect(members.escalate({ ...input, command: 'rm' })).rejects.toThrow('no unknown or executable fields');
    expect(started.calls.map(({ tool, ok }) => [tool, ok])).toEqual([
      ['approval_escalate', true],
      ['approval_escalate', true],
      ['approval_escalate', false],
    ]);
    const background = namespace.bind(run({ background: true }).value) as {
      escalate(input: unknown): Promise<unknown>;
    };
    await expect(background.escalate(input)).rejects.toThrow('foreground main-agent run');
    const unbound = createApprovalNamespace({ sessionId: 's1', current: () => undefined }).bind(run().value) as {
      escalate(input: unknown): Promise<unknown>;
    };
    await expect(unbound.escalate(input)).rejects.toThrow('not kept');
    expect(escalate).toHaveBeenCalledTimes(2);
  });
});

const diskError = new FileError({ code: 'unknown', message: 'Snapshot storage unavailable' });
const unavailable = { ok: false as const, error: diskError };
const ok = <T>(value: T): { ok: true; value: T } | typeof unavailable => ({ ok: true, value });

function snapshotStorage() {
  const original = new TextEncoder().encode('verified');
  let bytes: Uint8Array | undefined;
  const reader = {
    info: vi.fn(async () => ok({ size: bytes!.length, mtimeMs: 1 })),
    read: vi.fn(async () => ok(bytes!)),
    close: vi.fn(async () => ok(undefined)),
  };
  const fs = {
    createDir: vi.fn(async () => ok(undefined)),
    joinPath: vi.fn(async (parts: readonly string[]) => ok(parts.join('/'))),
    exists: vi.fn(async () => ok(bytes !== undefined)),
    writeFile: vi.fn(async (_path: string, data: Uint8Array) => {
      bytes = data.slice();
      return ok(undefined);
    }),
    openBinaryReader: vi.fn(async () => ok(reader)),
  };
  return {
    fs,
    reader,
    replace: (data: Uint8Array) => {
      bytes = data;
    },
    options: {
      fs: fs as unknown as FileSystem,
      fsContext: BACKGROUND_CONTEXT,
      snapshotDirectory: '/snapshots',
      readSessionArtifact: async () => original,
    },
  };
}

const artifactRequest = request({
  description: { title: 'Deploy', summary: 'Ship to production', artifacts: [{ path: 'proof.txt', label: 'Proof' }] },
});

describe('approval root snapshot integrity', () => {
  it('only exposes detached decision metadata and pinned bytes in the submitting session', async () => {
    const { root, store } = await setup(':memory:', { readSessionArtifact: async () => new Uint8Array([1, 2, 3]) });
    try {
      const { id } = await root.submit({ ...artifactRequest, correlationId: 'review-revision' });
      const owner = createApprovalSession({ root, sessionId: 's1' }).service;
      const other = createApprovalSession({ root, sessionId: 's2' }).service;
      const decision = await owner.decisionStatus!(id);
      expect(decision).toMatchObject({ approvalId: id, correlationId: 'review-revision', state: 'pending' });
      expect(decision).not.toHaveProperty('input');
      expect(await owner.listDecisions!({ correlationId: 'review-revision' })).toEqual([decision]);
      const bytes = await owner.readPinnedArtifact!(id, 0);
      bytes!.fill(0);
      expect(await owner.readPinnedArtifact!(id, 0)).toEqual(new Uint8Array([1, 2, 3]));
      expect(await other.decisionStatus!(id)).toBeUndefined();
      expect(await other.readPinnedArtifact!(id, 0)).toBeUndefined();
    } finally {
      root.dispose();
      await store.close();
    }
  });
  it('matches the SHA-256 golden vector and Web Crypto content digest with the injected service', async () => {
    const digest = Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto));
    const sha256Hex = vi.fn((bytes: Uint8Array) => Effect.runPromise(digest.digestHex(Digest.sha256, bytes)));
    const readSessionArtifact = async () => new TextEncoder().encode('!abc!').subarray(1, 4);
    const submit = async (options: Partial<Parameters<typeof createApprovalRoot>[0]>) => {
      const { root, store } = await setup(':memory:', { readSessionArtifact, ...options });
      try {
        const { id } = await root.submit(artifactRequest);
        const record = (await store.get(id))!;
        expect(record.artifactPins?.[0]?.sha256).toBe(
          'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        );
        expect(record.contentDigest).toMatch(/^[0-9a-f]{64}$/u);
        return record.contentDigest;
      } finally {
        root.dispose();
        await store.close();
      }
    };
    expect(await submit({ sha256Hex })).toBe(await submit({}));
    expect(sha256Hex).toHaveBeenCalledTimes(2);
  });

  it.each(['createDir', 'joinPath', 'writeFile'] as const)('does not submit when snapshot %s fails', async (stage) => {
    const disk = snapshotStorage();
    disk.fs[stage].mockResolvedValueOnce(unavailable);
    const { root, store } = await setup(':memory:', disk.options);
    try {
      await expect(root.submit(artifactRequest)).rejects.toBe(diskError);
      expect(await root.open()).toEqual([]);
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('reuses content-addressed snapshots and refuses missing, unreadable, resized or tampered bytes', async () => {
    const disk = snapshotStorage();
    const { root, store } = await setup(':memory:', disk.options);
    try {
      const { id } = await root.submit(artifactRequest);
      await root.submit({ ...artifactRequest, toolCallId: 'call-2' });
      expect(disk.fs.writeFile).toHaveBeenCalledTimes(1);
      const read = () => root.readPinnedEvidence('s1', id, 1, 0);
      await expect(read()).resolves.toMatchObject({ content: 'verified', encoding: 'utf8', sizeBytes: 8 });
      await expect(root.readPinnedEvidence('s1', id, 1, 1)).rejects.toMatchObject({ status: 404 });

      disk.fs.openBinaryReader.mockResolvedValueOnce(unavailable);
      await expect(read()).rejects.toThrow('integrity verification');
      expect(disk.reader.close).toHaveBeenCalledTimes(1);
      disk.reader.info.mockResolvedValueOnce(unavailable);
      await expect(read()).rejects.toThrow('integrity verification');
      disk.reader.read.mockResolvedValueOnce(unavailable);
      await expect(read()).rejects.toThrow('integrity verification');
      disk.replace(new Uint8Array(7));
      await expect(read()).rejects.toThrow('integrity verification');
      disk.replace(new Uint8Array(8));
      await expect(read()).rejects.toThrow('integrity verification');
      expect(disk.reader.close).toHaveBeenCalledTimes(5);

      const run = vi.fn();
      const deliver = vi.fn();
      root.attach('s1', { signal: new AbortController().signal, ready: () => true, run, deliver });
      await root.decide(id, 1, 'approve');
      await root.drain('s1');
      expect(run).not.toHaveBeenCalled();
      expect(await store.get(id)).toMatchObject({ state: 'failed', reason: expect.stringContaining('Nothing ran') });
      expect(deliver).toHaveBeenCalledOnce();
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it.each([
    ['report.JSON', 'application/json'],
    ['report.yaml', 'text/yaml'],
    ['report.yml', 'text/yaml'],
    ['image.png', 'image/png'],
    ['image.jpg', 'image/jpeg'],
    ['image.jpeg', 'image/jpeg'],
    ['image.webp', 'image/webp'],
    ['image.svg', 'image/svg+xml'],
    ['report.pdf', 'application/pdf'],
    ['report.bin', 'application/octet-stream'],
  ])('returns a bounded binary preview of %s as %s', async (path, mimeType) => {
    const bytes = new Uint8Array(64 * 1024 + 1).fill(255);
    const { root, store } = await setup(':memory:', { readSessionArtifact: async () => bytes });
    try {
      const { id } = await root.submit(
        request({
          description: { title: 'Deploy', summary: 'Ship', artifacts: [{ path, label: 'Evidence' }] },
        }),
      );
      const preview = await root.readPinnedEvidence('s1', id, 1, 0);
      const isBinaryImage = mimeType.startsWith('image/') && mimeType !== 'image/svg+xml';
      expect(preview).toMatchObject({
        mimeType,
        encoding: 'base64',
        truncated: !isBinaryImage,
        sizeBytes: bytes.length,
      });
      expect(preview.content).toBe(
        Buffer.from(isBinaryImage ? bytes : bytes.subarray(0, 64 * 1024)).toString('base64'),
      );
    } finally {
      root.dispose();
      await store.close();
    }
  });
});

describe('approval namespace access', () => {
  it('declares member effects', () => {
    const access = createApprovalNamespace({ sessionId: 's1', current: () => undefined }).access;
    expect(access?.effect).toBe('session');
  });
});

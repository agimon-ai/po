import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  createApprovalGlobalDecideMethod,
  createApprovalGlobalEvidenceMethod,
  createApprovalSnapshotMethod,
} from '../../src/extensions/(backend)/_lib/approval-methods.server';
import { createApprovalActivityChannel } from '../../src/extensions/workspaces/sessions/(backend)/channel/_lib/approval-activity.server';
import { approvalSnapshotMethod } from '../../src/schemas/approvalMethods';
import {
  approvalFolderName,
  approvalSummaryMarkdown,
  createApprovalFolderService,
} from '../../src/services/approvalFolder';
import { createApprovalNamespace } from '../../src/services/approvalNamespace';
import { createApprovalSession } from '../../src/services/approvalSession';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

const ROOT = '/artifacts/s1';
const encode = (text: string) => new TextEncoder().encode(text);

/** Session artifacts the approval pins, by session-relative path. */
function artifacts(entries: Record<string, Uint8Array>) {
  return async (_sessionId: string, relativePath: string) => entries[relativePath];
}

/** In-memory filesystem holding only what the folder service writes. */
function memoryFs(options: { failWrites?: boolean } = {}) {
  const files = new Map<string, Uint8Array | string>();
  const dirs = new Set<string>();
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const fs = {
    joinPath: vi.fn(async (parts: readonly string[]) => ok(parts.join('/'))),
    createDir: vi.fn(async (dir: string) => {
      dirs.add(dir);
      return ok(undefined);
    }),
    exists: vi.fn(async (target: string) => ok(files.has(target))),
    writeFile: vi.fn(async (target: string, data: Uint8Array | string) => {
      if (options.failWrites) return { ok: false as const, error: new Error('disk full') };
      files.set(target, data);
      return ok(undefined);
    }),
  };
  const under = (prefix: string) => [...files.keys()].filter((key) => key.startsWith(`${ROOT}/${prefix}`));
  const text = (target: string) => {
    const value = files.get(target);
    return typeof value === 'string' ? value : new TextDecoder().decode(value);
  };
  return { fs: fs as unknown as FileSystem, files, dirs, under, text };
}

const request = (patch: Partial<PoApprovalRequest['description']> = {}, more: Partial<PoApprovalRequest> = {}) =>
  ({
    sessionId: 's1',
    toolCallId: 'call-1',
    operation: { kind: 'tool', name: 'deploy' },
    requirement: 'human',
    description: {
      source: 'Deploy',
      title: 'Ship Release 2.0!',
      summary: 'Ship to production',
      content: 'SECRET-RAW-CONTENT',
      ...patch,
    },
    input: {},
    ...more,
  }) as PoApprovalRequest;

async function setup(
  entries: Record<string, Uint8Array> = {},
  fsOptions: { failWrites?: boolean; unbound?: boolean } = {},
) {
  const store = await createApprovalStore({ database: await database(':memory:') });
  const root = createApprovalRoot({
    store,
    readSessionArtifact: artifacts(entries),
    onError: (error) => {
      throw error;
    },
  });
  const memory = memoryFs(fsOptions);
  const onError = vi.fn();
  const folders = createApprovalFolderService({
    fs: memory.fs,
    fsContext: {} as never,
    artifactRoot: async () => (fsOptions.unbound ? undefined : ROOT),
    onError,
  });
  const session = createApprovalSession({ root, sessionId: 's1', folders });
  return { store, root, session, memory, onError };
}

const html = (size: number) => encode(`<html><body>${'x'.repeat(size)}</body></html>`);

describe('approval report pins', () => {
  it('pins 1 report and 8 artifacts as 9 tagged pins that the snapshot reply validates', async () => {
    const entries: Record<string, Uint8Array> = { 'out/report.html': html(10) };
    const files = Array.from({ length: 8 }, (_, index) => ({ path: `out/f${index}.txt`, label: `File ${index}` }));
    for (const file of files) entries[file.path] = encode(file.label);
    const { root, store } = await setup(entries);
    const { id } = await root.submit(
      request({ artifacts: files, report: { path: 'out/report.html', label: 'Report' } }),
    );
    const record = (await store.get(id))!;
    expect(record.artifactPins).toHaveLength(9);
    expect(record.artifactPins![8]).toMatchObject({ role: 'report', origin: 'request', path: 'out/report.html' });
    expect(record.artifactPins![0]).toMatchObject({ origin: 'request' });
    expect(record.artifactPins![0]!.role).toBeUndefined();
    let run!: (input: never, caller: object) => Promise<unknown>;
    createApprovalSnapshotMethod(root).register({
      registerMethod: (_definition: unknown, fn: typeof run) => {
        run = fn;
      },
    } as never);
    const snapshot = await run({ offset: 0 } as never, { hostOwner: true });
    expect(Check(approvalSnapshotMethod.output, snapshot)).toBe(true);
    expect((snapshot as { cards: { report?: unknown; source?: string }[] }).cards[0]).toMatchObject({
      source: 'Deploy',
      report: { path: 'out/report.html', label: 'Report' },
    });
  });

  it('reads HTML reports whole past 64 KiB, honours full for other HTML, and refuses oversize as too_large', async () => {
    const big = html(100 * 1024);
    const { root, store } = await setup({ 'r.html': big, 'page.htm': big, 'huge.html': html(2 * 1024 * 1024) });
    const { id } = await root.submit(
      request({ artifacts: [{ path: 'page.htm', label: 'Page' }], report: { path: 'r.html', label: 'Report' } }),
    );
    const record = (await store.get(id))!;
    const report = await root.readPinnedEvidence('s1', id, record.revision, 1, { hostOwner: true });
    expect(report).toMatchObject({ mimeType: 'text/html', encoding: 'utf8', truncated: false });
    expect(report.content).toHaveLength(big.byteLength);
    const preview = await root.readPinnedEvidence('s1', id, record.revision, 0, { hostOwner: true });
    expect(preview.truncated).toBe(true);
    const full = await root.readPinnedEvidence('s1', id, record.revision, 0, { hostOwner: true }, true);
    expect(full.truncated).toBe(false);
    await expect(
      root.submit(request({ report: { path: 'huge.html', label: 'Report' } }, { toolCallId: 'call-2' })),
    ).rejects.toMatchObject({ code: 'too_large' });
    await expect(root.attachEvidence('s1', { id, report: { path: 'r.txt', label: 'No' } })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('keeps legacy content digests for requests without a report', async () => {
    const { root, store } = await setup({ 'a.txt': encode('a') });
    const { id } = await root.submit(request({ artifacts: [{ path: 'a.txt', label: 'A' }] }));
    const record = (await store.get(id))!;
    const pin = record.artifactPins![0]!;
    expect(pin.origin).toBe('request');
    const legacy = JSON.stringify({
      operation: record.operation,
      title: record.description.title,
      summary: record.description.summary,
      details: [],
      content: record.description.content,
      pins: [{ path: pin.path, label: pin.label, sha256: pin.sha256, sizeBytes: pin.sizeBytes }],
    });
    const digest = await crypto.subtle.digest('SHA-256', encode(legacy));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(record.contentDigest).toBe(hex);
  });

  it('lets attachEvidence replace the report without the evidence prefix and returns stale_revision on conflict', async () => {
    const { root, store } = await setup({ 'one.html': html(1), 'two.html': html(2) });
    const { id } = await root.submit(request({ report: { path: 'one.html', label: 'First' } }));
    const next = await root.attachEvidence('s1', { id, report: { path: 'two.html', label: 'Second' } });
    expect(next.description.report).toEqual({ path: 'two.html', label: 'Second' });
    expect(next.artifactPins).toEqual([
      expect.objectContaining({ path: 'two.html', role: 'report', origin: 'assistant' }),
    ]);
    await expect(root.decide(id, 1, 'approve')).rejects.toMatchObject({ code: 'stale_revision' });
    let run!: (input: never, caller: object) => Promise<unknown>;
    createApprovalGlobalDecideMethod(root).register({
      registerMethod: (_definition: unknown, fn: typeof run) => {
        run = fn;
      },
    } as never);
    expect(
      await run({ sessionId: 's1', id, revision: 1, decision: 'approve' } as never, { hostOwner: true }),
    ).toMatchObject({
      ok: false,
      code: 'stale_revision',
    });
    expect((await store.get(id))!.revision).toBe(2);
  });

  it('answers a stale evidence read with stale_revision', async () => {
    const { root } = await setup({ 'r.html': html(1) });
    const { id } = await root.submit(request({ report: { path: 'r.html', label: 'Report' } }));
    let run!: (input: never, caller: object) => Promise<unknown>;
    createApprovalGlobalEvidenceMethod(root).register({
      registerMethod: (_definition: unknown, fn: typeof run) => {
        run = fn;
      },
    } as never);
    const input = { sessionId: 's1', approvalId: id, revision: 9, pinIndex: 0, full: true };
    expect(await run(input as never, { hostOwner: true })).toMatchObject({ ok: false, code: 'stale_revision' });
  });
});

describe('approval folders', () => {
  it('writes the report folder on submit, then marks it without bumping the revision', async () => {
    const { session, store, memory } = await setup({ 'out/r.html': html(5), 'src/a.txt': encode('a') });
    const { id } = await session.service.submit(
      request({
        artifacts: [{ path: 'src/a.txt', label: 'Request file' }],
        report: { path: 'out/r.html', label: 'Report' },
      }),
    );
    const record = (await store.get(id))!;
    const folder = approvalFolderName(record);
    expect(folder).toMatch(/^approvals\/\d{4}-\d{2}-\d{2}-ship-release-2-0-[a-z0-9]{1,8}$/u);
    expect(record.description.artifactFolder).toBe(folder);
    expect(record.revision).toBe(1);
    expect(memory.under('approvals').sort()).toEqual([`${ROOT}/${folder}/report.html`, `${ROOT}/${folder}/summary.md`]);
    const summary = memory.text(`${ROOT}/${folder}/summary.md`);
    expect(summary).toContain('# Ship Release 2.0!');
    expect(summary).toContain('original file `src/a.txt`');
    expect(summary).toContain(record.artifactPins![1]!.sha256);
    expect(summary).not.toContain('SECRET-RAW-CONTENT');
  });

  it('approval.folder keeps the revision and returns the folder; a failed write leaves artifactFolder unset', async () => {
    const good = await setup({});
    const { id } = await good.root.submit(request());
    const namespace = createApprovalNamespace({ sessionId: 's1', current: () => good.session });
    const members = namespace.bind({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as never) as { folder(input: unknown): Promise<{ approvalId: string; folder: string }> };
    const result = await members.folder({ id });
    const record = (await good.store.get(id))!;
    expect(result).toEqual({ approvalId: id, folder: record.description.artifactFolder });
    expect(record.revision).toBe(1);

    const bad = await setup({}, { failWrites: true });
    const second = await bad.root.submit(request());
    await expect(bad.session.folder(second.id)).rejects.toMatchObject({ code: 'unavailable' });
    expect((await bad.store.get(second.id))!.description.artifactFolder).toBeUndefined();
    expect(bad.onError).toHaveBeenCalled();
  });

  it('writes nothing for artifact.move and po-review gates, and never copies the moved request file', async () => {
    const { session, store, memory } = await setup({ 'inbox/move-me.md': encode('move'), 'proof.txt': encode('p') });
    const move = await session.service.submit(
      request(
        { title: 'Move file', artifacts: [{ path: 'inbox/move-me.md', label: 'File to move' }] },
        { operation: { kind: 'codemode', name: 'artifact.move' } },
      ),
    );
    await session.service.submit(
      request({ title: 'Review' }, { toolCallId: 'call-2', operation: { kind: 'tool', name: 'po-review' } }),
    );
    expect(memory.under('approvals')).toEqual([]);
    await session.attachEvidence({ id: move.id, note: 'just a note' });
    expect(memory.under('approvals')).toEqual([]);
    const next = await session.attachEvidence({ id: move.id, artifacts: [{ path: 'proof.txt', label: 'Proof' }] });
    const folder = next.description.artifactFolder!;
    expect(folder).toBeDefined();
    const written = memory.under('approvals').sort();
    expect(written).toEqual([`${ROOT}/${folder}/proof.txt`, `${ROOT}/${folder}/summary.md`]);
    expect(written.some((file) => file.endsWith('move-me.md'))).toBe(false);
    expect((await store.get(move.id))!.revision).toBe(next.revision);
  });

  it('writes nothing for ownerOnly records and refuses approval.folder on them', async () => {
    const { session, memory } = await setup({ 'r.html': html(1) });
    const { id } = await session.service.submit(
      request({ ownerOnly: true, report: { path: 'r.html', label: 'Report' } }),
    );
    expect(memory.under('approvals')).toEqual([]);
    await expect(session.folder(id)).rejects.toMatchObject({ status: 403 });
    expect(memory.under('approvals')).toEqual([]);
  });

  it('fails open when artifact storage is not bound', async () => {
    const { session, store, memory } = await setup({ 'r.html': html(1) }, { unbound: true });
    const { id } = await session.service.submit(request({ report: { path: 'r.html', label: 'Report' } }));
    expect(memory.files.size).toBe(0);
    expect((await store.get(id))!.description.artifactFolder).toBeUndefined();
  });

  it("summary.md never carries content or the person's feedback", async () => {
    const { root, store } = await setup({});
    const { id } = await root.submit(request());
    const denied = await root.decide(id, 1, 'deny', 'PRIVATE-FEEDBACK');
    const summary = approvalSummaryMarkdown(denied, approvalFolderName(denied));
    expect(summary).toContain('Status: Rejected');
    expect(summary).not.toContain('PRIVATE-FEEDBACK');
    expect(summary).not.toContain('SECRET-RAW-CONTENT');
    expect((await store.get(id))!.feedback).toBe('PRIVATE-FEEDBACK');
  });
});

describe('approval activity channel', () => {
  it('projects mixed approvals per recipient before transport', async () => {
    const card = {
      id: 'a1',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'deploy' },
      requirement: 'human',
      title: 'T',
      summary: 'S',
      content: 'private-content',
      details: [{ label: 'To', value: 'private-person' }],
      pinnedEvidenceCount: 1,
      report: { path: 'r.html', label: 'Report' },
      artifactFolder: 'approvals/x',
      sessionId: 's1',
      revision: 1,
      state: 'pending',
    } as const;
    const restricted = { ...card, id: 'a2', ownerOnly: true, content: 'private-restricted' };
    const publish = vi.fn();
    const channel = createApprovalActivityChannel({
      current: () => ({ cards: async () => [card, restricted], onChanged: () => () => undefined }) as never,
    });
    const instance = channel.start({
      publish,
      directEvents: { publish: vi.fn() },
      onNotice: vi.fn(),
    } as never);
    instance.sessionAdded!({ sessionId: 's1' } as never);
    await vi.waitFor(() => expect(instance.payloadFor({ sessionId: 's1' } as never, undefined as never)).toBeDefined());
    expect(JSON.stringify(publish.mock.calls)).not.toMatch(/private-|pinnedEvidenceCount|r.html|approvals\/x/);
    const member = instance.payloadFor({ sessionId: 's1' } as never, { canInteract: () => true } as never);
    expect(member).toMatchObject({
      approvals: [
        { eligibleAuthority: 'interacting-member', canDecide: true, canInspectEvidence: true, content: card.content },
        { eligibleAuthority: 'owner', canDecide: false, canInspectEvidence: false },
      ],
    });
    expect(JSON.stringify(member)).not.toContain('private-restricted');
    const viewer = instance.payloadFor(
      { sessionId: 's1' } as never,
      {
        isHostOwner: false,
        canInteract: () => false,
      } as never,
    ) as { approvals: Record<string, unknown>[] };
    expect(viewer.approvals).toMatchObject([
      { canDecide: false, canInspectEvidence: false },
      { canDecide: false, canInspectEvidence: false },
    ]);
    expect(JSON.stringify(viewer)).not.toMatch(/private-|pinnedEvidenceCount/);
    expect(viewer.approvals[0]).not.toHaveProperty('report');
    expect(viewer.approvals[0]).not.toHaveProperty('artifactFolder');
    expect(viewer.approvals[0]).not.toHaveProperty('content');
    const owner = instance.payloadFor({ sessionId: 's1' } as never, { isHostOwner: true } as never) as {
      approvals: Record<string, unknown>[];
    };
    expect(owner.approvals[0]).toMatchObject({ report: card.report, artifactFolder: 'approvals/x' });
    expect(owner.approvals[1]).toMatchObject({
      eligibleAuthority: 'owner',
      canDecide: true,
      canInspectEvidence: true,
      content: restricted.content,
    });
    instance.close();
  });
});

it('never projects voiceCard for pending approvals while keeping them visible to the app', async () => {
  const card = {
    id: 'request',
    revision: 2,
    requirement: 'ask',
    state: 'pending',
    operation: { kind: 'tool', name: 'send' },
  };
  const directPublish = vi.fn();
  const channel = createApprovalActivityChannel({
    current: () => ({ cards: async () => [card], onChanged: () => () => undefined }) as never,
  });
  const instance = channel.start({
    publish: vi.fn(),
    directEvents: { publish: directPublish },
    onNotice: vi.fn(),
  } as never);
  const session = { sessionId: 's1' } as never;
  instance.sessionAdded!(session);
  const connection = { isHostOwner: true, client: { hostId: 'forged' } };
  await vi.waitFor(() => expect(instance.payloadFor(session, connection as never)).toBeDefined());
  expect(instance.payloadFor(session, connection as never)).not.toHaveProperty('voiceCard');
  const mediaRegistration = { originHostId: 'host' };
  expect(instance.payloadFor(session, { mediaRegistration } as never)).not.toHaveProperty('voiceCard');
  const ownerPayload = instance.payloadFor(session, { ...connection, mediaRegistration } as never);
  expect(ownerPayload).not.toHaveProperty('voiceCard');
  expect(ownerPayload).toMatchObject({ approvals: [{ id: 'request', state: 'pending', revision: 2 }] });
  expect(directPublish).toHaveBeenCalledWith(
    'po/approval-voice',
    's1',
    expect.objectContaining({ id: 'request', revision: 2 }),
  );
  instance.close();
});

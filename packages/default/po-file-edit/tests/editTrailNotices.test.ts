import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoEditPresence } from '@agimon-ai/po-core/packageApi';
import type { AuditEntry, AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRESENCE_NOTE_GUIDANCE } from '../src/constants/editPresence';
import { observePresence as observePresenceWithCrypto } from '../src/services/editPresence';
import type { PresenceContent, PresenceToolCall } from '../src/services/editPresence/type';
import { createFileSystemPresenceFiles } from '../src/services/fileSystemPresenceFiles';

const platform = createNodePlatform();
const nativePath = platform.path;
const hostCrypto = platform.hostCrypto;
const defaultPresenceFiles = createFileSystemPresenceFiles(new NodeExecutionEnv({ cwd: process.cwd() }));
const observePresence = <TContent extends PresenceContent>(
  filePath: Parameters<typeof observePresenceWithCrypto>[0],
  presence: Parameters<typeof observePresenceWithCrypto>[2],
  presenceAgent: Parameters<typeof observePresenceWithCrypto>[3],
  toolCall: PresenceToolCall<TContent>,
  now?: Parameters<typeof observePresenceWithCrypto>[5],
  files?: Parameters<typeof observePresenceWithCrypto>[6],
  audit?: Parameters<typeof observePresenceWithCrypto>[7],
  seenNotices?: Parameters<typeof observePresenceWithCrypto>[8],
  onError?: Parameters<typeof observePresenceWithCrypto>[9],
) =>
  observePresenceWithCrypto(
    filePath,
    hostCrypto,
    presence,
    presenceAgent,
    toolCall,
    now,
    files ?? defaultPresenceFiles,
    audit,
    seenNotices,
    onError,
  );

function makePresence(
  entriesByPath: Map<string, readonly { key: string; label: string; tag: string; at: number }[]> = new Map(),
): PoEditPresence {
  return {
    touch(filePath) {
      return (entriesByPath.get(filePath) ?? []).map((entry) => ({
        agent: {
          key: entry.key,
          label: () => entry.label,
          contact: entry.key,
          isLive: () => true,
        },
        tag: entry.tag,
        at: entry.at,
      }));
    },
    record() {},
    forget() {},
    clear() {},
    canCommunicate: () => true,
  };
}

function makeAgent() {
  return {
    key: 'session:self',
    label: () => 'session self',
    contact: 'self',
    isLive: () => true,
  };
}

function makeEntry(entryId: string, sessionId: string, occurredAt: number): AuditEntry {
  return {
    entryId,
    resource: { kind: 'workspace.file', scope: 'ws-1', id: 'notes.md' },
    actor: { kind: 'assistant', sessionId },
    action: 'update',
    producer: 'po-edit',
    occurredAt,
  };
}

describe('edit trail notices', () => {
  let root: string;
  let filePath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'po-edit-notice-'));
    filePath = join(root, 'notes.md');
    await writeFile(filePath, 'hello\n', 'utf8');
    filePath = await realpath(filePath);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('uses conditional auditTrail guidance instead of stale intercom guidance', () => {
    expect(PRESENCE_NOTE_GUIDANCE).toContain('auditTrail');
    expect(PRESENCE_NOTE_GUIDANCE.toLowerCase()).not.toContain('intercom');
  });

  it('groups up to three non-self editors with a remaining count for live presence', async () => {
    const now = 10_000;
    const presence = makePresence(
      new Map([
        [
          filePath,
          [
            { key: 's1', label: 'session s1', tag: 'aaa', at: now - 1000 },
            { key: 's2', label: 'session s2', tag: 'bbb', at: now - 2000 },
            { key: 's3', label: 'session s3', tag: 'ccc', at: now - 3000 },
            { key: 's4', label: 'session s4', tag: 'ddd', at: now - 4000 },
            { key: 's5', label: 'session s5', tag: 'eee', at: now - 5000 },
          ],
        ],
      ]),
    );

    const out = await observePresence(
      nativePath,
      presence,
      makeAgent(),
      { toolName: 'read', args: { path: 'notes.md' }, content: [], isError: false, cwd: root },
      now,
    );

    const text = out?.at(-1)?.type === 'text' ? (out.at(-1) as { text: string }).text : '';
    expect(text).toContain('session s1');
    expect(text).toContain('session s2');
    expect(text).toContain('session s3');
    expect(text).not.toContain('session s4');
    expect(text).toContain('and 2 more active editors');
    expect(text).toContain('auditTrail');
  });

  it('groups history editors to three, deduplicates within a turn, and skips broad grep/find/ls', async () => {
    const history = vi.fn<AuditTrailService['history']>();
    const recent = vi.fn<NonNullable<AuditTrailService['recent']>>(async () => ({
      entries: [
        makeEntry('e5', 's5', 500),
        makeEntry('e4', 's4', 400),
        makeEntry('e3', 's3', 300),
        makeEntry('e2', 's2', 200),
        makeEntry('e1', 's1', 100),
      ],
    }));
    const audit: AuditTrailService = { recordCommitted: vi.fn(), history, recent };
    const seen = new Set<string>();

    // Reads and broad searches must never query audit history.
    for (const toolName of ['read', 'grep', 'find', 'ls']) {
      await observePresence(
        nativePath,
        makePresence(),
        makeAgent(),
        {
          toolName,
          args: { pattern: 'hello', path: toolName === 'read' ? filePath : root },
          content: [{ type: 'text', text: 'notes.md:1: hello' }],
          isError: false,
          cwd: root,
        },
        1000,
        undefined,
        audit,
        seen,
      );
    }
    expect(history).not.toHaveBeenCalled();
    expect(recent).not.toHaveBeenCalled();

    // First successful edit shows up to three editors + remaining count.
    const first = await observePresence(
      nativePath,
      makePresence(),
      makeAgent(),
      { toolName: 'edit', args: { path: 'notes.md' }, content: [], isError: false, cwd: root },
      1000,
      undefined,
      audit,
      seen,
    );
    const firstText = first?.at(-1)?.type === 'text' ? (first.at(-1) as { text: string }).text : '';
    expect(firstText).toContain('session s5');
    expect(firstText).toContain('session s4');
    expect(firstText).toContain('session s3');
    expect(firstText).not.toContain('session s2');
    expect(firstText).toContain('and 2 more');

    // Repeating the same file with the same latest entryId deduplicates within the turn.
    const second = await observePresence(
      nativePath,
      makePresence(),
      makeAgent(),
      { toolName: 'edit', args: { path: 'notes.md' }, content: [], isError: false, cwd: root },
      1000,
      undefined,
      audit,
      seen,
    );
    expect(second).toBeUndefined();
    expect(recent).toHaveBeenCalledWith({ kind: 'file', path: filePath });
    expect(history).not.toHaveBeenCalled();
  });

  it('bounds stalled local hints without delaying live recording', async () => {
    const recent = vi.fn<NonNullable<AuditTrailService['recent']>>(() => new Promise(() => {}));
    const audit: AuditTrailService = { recordCommitted: vi.fn(), history: vi.fn(), recent };
    const presence = makePresence();
    const record = vi.spyOn(presence, 'record');
    const pendingNotices = new WeakSet<AuditTrailService>();
    const edit = () =>
      observePresenceWithCrypto(
        nativePath,
        hostCrypto,
        presence,
        makeAgent(),
        { toolName: 'write', args: { path: filePath }, content: [], isError: false, cwd: root },
        1000,
        defaultPresenceFiles,
        audit,
        undefined,
        undefined,
        undefined,
        pendingNotices,
      );
    expect(await edit()).toBeUndefined();
    expect(await edit()).toBeUndefined();
    expect(recent).toHaveBeenCalledTimes(1);
    expect(audit.history).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('keeps live presence functional when local hints throw', async () => {
    const audit: AuditTrailService = {
      recordCommitted: vi.fn(),
      history: vi.fn(),
      recent: vi.fn(async () => {
        throw new Error('history offline');
      }),
    };
    const onError = vi.fn();
    const out = await observePresence(
      nativePath,
      makePresence(),
      makeAgent(),
      { toolName: 'edit', args: { path: 'notes.md' }, content: [], isError: false, cwd: root },
      1000,
      undefined,
      audit,
      new Set(),
      onError,
    );
    expect(out).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Recent editor history is unavailable.',
        cause: new Error('history offline'),
      }),
    );
  });
});

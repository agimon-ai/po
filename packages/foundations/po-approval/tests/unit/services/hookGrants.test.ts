import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { approvalReview } from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import { createApprovalSession } from '../../../src/services/approvalSession';
import { createApprovalStore } from '../../../src/services/approvalStore';
import { createApprovalRoot } from '../../support/approvalRoot';
import { database } from '../../support/database';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function openStore(directory: string, now?: () => number) {
  return createApprovalStore({
    database: await database(path.join(directory, 'approval.sqlite')),
    ...(now ? { now } : {}),
  });
}

describe('Step 9a & 9b: live approval safety, complete previews, grant copy, and durable hook_grants', () => {
  it('deduplicates in-flight grants, wraps v2 envelope, checks complete >64KiB JPEG previews, and preserves append-only pins', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-approval-9a-'));
    tempDirs.push(dir);
    const store = await openStore(dir);
    const jpegBytes = new Uint8Array(90 * 1024);
    jpegBytes[0] = 0xff;
    jpegBytes[1] = 0xd8;
    jpegBytes[2] = 0xff;

    const root = createApprovalRoot({
      store,
      onError: vi.fn(),
      readSessionArtifact: async (_sessionId, relPath) => {
        if (relPath === 'shot.jpg') return jpegBytes;
        if (relPath === 'note.txt') return new TextEncoder().encode('extra note');
        return undefined;
      },
    });

    try {
      // 1. evidenceRequired fails closed when artifacts are missing
      await expect(
        root.submit({
          sessionId: 's1',
          toolCallId: 'tc-missing',
          operation: { kind: 'grant', name: 'browser.click' },
          requirement: 'human',
          description: { title: 'Submit', summary: 'Submit comment', evidenceRequired: true },
          input: { owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:p1' },
        }),
      ).rejects.toThrow('Required evidence artifacts are missing');

      // 2. Concurrent / repeated grant submits for same pin deduplicate to one approval row
      const req = {
        sessionId: 's1',
        toolCallId: 'tc-1',
        operation: { kind: 'grant' as const, name: 'browser.click' },
        requirement: 'human' as const,
        description: {
          title: 'Submit comment',
          summary: 'Approve posting this comment',
          artifacts: [{ path: 'shot.jpg', label: 'Screenshot' }],
          evidenceRequired: true,
        },
        input: { owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:p1' },
      };
      const [first, second] = await Promise.all([root.submit(req), root.submit(req)]);
      expect(second.id).toBe(first.id);

      const stored = await store.get(first.id);
      expect(stored?.input).toEqual({
        formatVersion: 2,
        grant: { sessionId: 's1', owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:p1' },
      });
      // Derived grantDecisionStatus while pending
      expect(await root.grantDecisionStatus?.('s1', first.id)).toBe('pending');

      // 3. Complete >64 KiB JPEG preview is NOT sliced mid-stream
      const preview = await root.readPinnedEvidence('s1', first.id, stored!.revision, 0, { hostOwner: true });
      expect(preview.mimeType).toBe('image/jpeg');
      expect(preview.encoding).toBe('base64');
      expect(preview.truncated).toBe(false);
      expect(Buffer.from(preview.content, 'base64').byteLength).toBe(90 * 1024);

      // 4. attachEvidence is append-only and preserves existing shot.jpg pin
      const updated = await root.attachEvidence('s1', {
        id: first.id,
        artifacts: [{ path: 'note.txt', label: 'Context' }],
      });
      expect(updated.artifactPins?.map((p) => p.path)).toEqual(['shot.jpg', 'note.txt']);

      // 5. Honest grant copy in approvalActivityModel
      const modelCopy = approvalReview({
        id: first.id,
        toolCallId: 'tc-1',
        operation: { kind: 'grant', name: 'browser.click' },
        requirement: 'human',
        title: 'Submit comment',
        summary: 'Approve posting this comment',
        revision: 1,
        state: 'approved',
      });
      expect(modelCopy.approvedNote).toContain('Nothing ran yet');
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('persists minted hook_grants across restarts, enforces 64-grant cap and atomic commit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-approval-9b-'));
    tempDirs.push(dir);
    let clock = 1_000_000;
    const store1 = await openStore(dir, () => clock);

    await store1.mintHookGrant!({
      approvalId: 'app-1',
      sessionId: 's1',
      owner: '@test/guard',
      operationKind: 'codemode',
      operationName: 'browser.click',
      pin: 'sha256:exact-pin',
      caller: 'main',
      expiresAt: clock + 15 * 60 * 1000,
    });
    expect(await store1.hookGrantStatus!('app-1')).toBe('minted');
    await store1.close();

    // Reopen database (simulating Po restart): grant survives and can be committed once!
    const store2 = await openStore(dir, () => clock + 5_000);
    const key = { sessionId: 's1', owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:exact-pin' };
    expect(await store2.checkHookGrants!([key])).toEqual([true]);
    expect(await store2.commitHookGrants!([key])).toBe(true);
    expect(await store2.hookGrantStatus!('app-1')).toBe('spent');
    // Second retry fails (at-most-once)
    expect(await store2.checkHookGrants!([key])).toEqual([false]);
    expect(await store2.commitHookGrants!([key])).toBe(false);
    // Re-minting the same spent approvalId never resurrects it
    await store2.mintHookGrant!({
      approvalId: 'app-1',
      sessionId: 's1',
      owner: '@test/guard',
      operationKind: 'codemode',
      operationName: 'browser.click',
      pin: 'sha256:exact-pin',
      expiresAt: clock + 30 * 60 * 1000,
    });
    expect(await store2.hookGrantStatus!('app-1')).toBe('spent');

    // Enforce 64-grant cap per session (oldest minted expires when 65th is minted)
    for (let i = 0; i < 65; i += 1) {
      await store2.mintHookGrant!({
        approvalId: `cap-${i}`,
        sessionId: 's-cap',
        owner: '@test/guard',
        operationKind: 'tool',
        operationName: 'send',
        pin: `sha256:pin-${i}`,
        expiresAt: clock + 15 * 60 * 1000,
      });
    }
    expect(await store2.hookGrantStatus!('cap-0')).toBe('expired');
    expect(await store2.hookGrantStatus!('cap-64')).toBe('minted');
    await store2.close();
  });

  it('wires durable hook_grants and grantDecisionStatus through ApprovalSession and enforces session isolation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-approval-9b-session-'));
    tempDirs.push(dir);
    const store = await openStore(dir);
    const root = createApprovalRoot({ store, onError: vi.fn() });
    const session = createApprovalSession({ root, sessionId: 's1', onError: vi.fn() });
    try {
      const { id } = await session.service.submit({
        sessionId: 's1',
        toolCallId: 'tc-9b',
        operation: { kind: 'grant', name: 'browser.click' },
        requirement: 'human',
        description: { title: 'Click submit', summary: 'Approve clicking submit' },
        input: { owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:pin-session' },
      });
      expect(await session.service.grantDecisionStatus!(id)).toBe('pending');
      await root.decide(id, 1, 'approve', undefined, { hostOwner: true });
      await store.update(id, ['approved'], { state: 'succeeded' });
      await session.service.mintHookGrant!({
        approvalId: id,
        sessionId: 's1',
        owner: '@test/guard',
        operationKind: 'grant',
        operationName: 'browser.click',
        pin: 'sha256:pin-session',
        expiresAt: Date.now() + 15 * 60 * 1000,
      });
      expect(await session.service.grantDecisionStatus!(id)).toBe('minted');
      const key = { sessionId: 's1', owner: '@test/guard', operationName: 'browser.click', pin: 'sha256:pin-session' };
      expect(await session.service.checkHookGrants!([key])).toEqual([true]);
      expect(await session.service.commitHookGrants!([key])).toBe(true);
      expect(await session.service.grantDecisionStatus!(id)).toBe('spent');
      expect(await session.service.commitHookGrants!([key])).toBe(false);
      await expect(
        session.service.mintHookGrant!({
          approvalId: 'foreign-app',
          sessionId: 's-other',
          owner: '@test/guard',
          operationKind: 'grant',
          operationName: 'browser.click',
          pin: 'sha256:other',
          expiresAt: Date.now() + 15 * 60 * 1000,
        }),
      ).rejects.toThrow('belong to their own session');
    } finally {
      session.dispose();
      root.dispose();
      await store.close();
    }
  });
});

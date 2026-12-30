import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

const tempFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'po-approval-store-')), 'approval.sqlite');

describe('approval store', () => {
  it('sets artifactFolder without bumping revision or changing the content digest', async () => {
    const store = await createApprovalStore({ database: await database(':memory:') });
    const record = await store.insert(
      {
        sessionId: 's',
        toolCallId: 'c',
        operation: { kind: 'tool', name: 'deploy' },
        requirement: 'human',
        description: { title: 'T', summary: 'S' },
        input: {},
      },
      { contentDigest: 'd'.repeat(64) },
    );
    const next = await store.setArtifactFolder!(record.id, 'approvals/2026-01-01-t-abc');
    expect(next).toMatchObject({ revision: record.revision, contentDigest: 'd'.repeat(64) });
    expect(next!.description).toEqual({ title: 'T', summary: 'S', artifactFolder: 'approvals/2026-01-01-t-abc' });
    expect(await store.setArtifactFolder!('missing', 'approvals/x')).toBeUndefined();
    await store.close();
  });

  it('keeps pending conflict keys across restart and releases them on withdrawal', async () => {
    const file = tempFile();
    const open = async () => {
      const store = await createApprovalStore({ database: await database(file) });
      const root = createApprovalRoot({
        store,
        onError: (error) => {
          throw error instanceof Error ? error : new Error(String(error));
        },
      });
      return Object.assign(root, {
        close: async () => {
          await root.quiesce();
          root.dispose();
          await store.close();
        },
      });
    };
    const request = {
      sessionId: 'session',
      toolCallId: 'call',
      operation: { kind: 'codemode', name: 'draft.save' },
      requirement: 'human',
      description: { title: 'Draft', summary: 'Save draft' },
      input: {},
      conflictKey: 'draft:project:source',
      correlationId: 'revision',
      conflictCode: 'draft_pending',
    } as const;
    const root = await open();
    let id: string;
    try {
      const results = await Promise.allSettled([root.submit(request), root.submit(request)]);
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ code: 'draft_pending' }) },
      ]);
      const winner = results.find((result) => result.status === 'fulfilled')!;
      id = winner.value.id;
      await expect(root.submit({ ...request, sessionId: 'other' })).resolves.toHaveProperty('id');
    } finally {
      await root.close();
    }
    const restarted = await open();
    try {
      expect(
        await restarted.listDecisions!('session', {
          correlationId: 'revision',
          operationKind: 'codemode',
          operationName: 'draft.save',
        }),
      ).toEqual([expect.objectContaining({ approvalId: id, state: 'pending', correlationId: 'revision' })]);
      expect(await restarted.listDecisions!('other', { approvalId: id })).toEqual([]);
      const { conflictCode: _customCode, ...defaultConflict } = request;
      await expect(restarted.submit(defaultConflict)).rejects.toMatchObject({ code: 'approval/conflict' });
      await expect(restarted.withdraw(request.sessionId, id)).resolves.toMatchObject({ state: 'withdrawn' });
      await expect(restarted.submit(request)).resolves.toHaveProperty('id');
    } finally {
      await restarted.close();
    }
  });
  it('round-trips a grant record through a reopen', async () => {
    const file = tempFile();
    const first = await createApprovalStore({ database: await database(file) });
    const { id } = await first.insert({
      sessionId: 's1',
      toolCallId: 'call-1',
      operation: { kind: 'grant', name: 'browser.fill' },
      requirement: 'human',
      description: { title: 'Type text', summary: 'Into the form' },
      input: { pin: 'abc' },
    });
    await first.update(id, ['pending'], { state: 'approved', decidedAt: 5 });
    await first.close();
    const second = await createApprovalStore({ database: await database(file) });
    try {
      expect(await second.get(id)).toMatchObject({
        operation: { kind: 'grant', name: 'browser.fill' },
        input: { pin: 'abc' },
        state: 'approved',
      });
    } finally {
      await second.close();
    }
  });

  it('keeps the wait-for-decision flag through a reopen without a migration', async () => {
    const file = tempFile();
    const first = await createApprovalStore({ database: await database(file) });
    const { id } = await first.insert({
      sessionId: 's1',
      toolCallId: 'call-1',
      operation: { kind: 'tool', name: 'complete_plan' },
      requirement: 'human',
      description: { title: 'Plan', summary: 'Review', waitForDecision: true },
      input: {},
    });
    await first.close();
    const second = await createApprovalStore({ database: await database(file) });
    try {
      expect((await second.get(id))?.description).toEqual({ title: 'Plan', summary: 'Review', waitForDecision: true });
    } finally {
      await second.close();
    }
  });
});

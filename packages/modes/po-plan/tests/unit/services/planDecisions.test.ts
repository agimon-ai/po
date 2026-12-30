import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPlanApi } from '../../../src/services/planApi';
import {
  formatPlanDecisions,
  planDecisionsDigest,
  planDecisionsPath,
  planDecisionsViewEffect,
  readPlanDecisionsEffect,
  recordPlanDecisionEffect,
} from '../../../src/services/planDecisions';
const testPath = createNodePlatform().path;

let base: string;
let plan: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-plan-decisions-')));
  plan = path.join(base, 'ship-it.md');
  await writeFile(plan, '# Ship it\n');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const record = (value: unknown, author: 'agent' | 'person' = 'agent') =>
  Effect.runPromise(recordPlanDecisionEffect(testPath, plan, value, author));

describe('plan decisions sidecar', () => {
  it('reads an absent sidecar as empty and appends records bound to the plan revision', async () => {
    expect(await Effect.runPromise(readPlanDecisionsEffect(plan))).toEqual([]);
    const first = await record({ topic: 'Storage', decision: 'Sidecar JSON', rationale: 'Beside the plan' });
    expect(first).toMatchObject({ id: 'd1', author: 'agent', revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(planDecisionsPath(plan)).toBe(path.join(base, 'ship-it.decisions.json'));
    const file = JSON.parse(await readFile(planDecisionsPath(plan), 'utf8'));
    expect(file).toEqual({ version: 1, decisions: [first] });
  });

  it('supersedes by id, keeps history, and refuses unknown or double supersession', async () => {
    await record({ topic: 'Storage', decision: 'Sidecar JSON', rationale: 'Beside the plan' });
    const fix = await record(
      { topic: 'Storage', decision: 'Session entries', rationale: 'Person prefers it', supersedesId: 'd1' },
      'person',
    );
    expect(fix).toMatchObject({ id: 'd2', author: 'person', supersedesId: 'd1' });
    const view = await Effect.runPromise(planDecisionsViewEffect(plan));
    expect(view.decisions.map((entry) => entry.id)).toEqual(['d1', 'd2']);
    expect(view.active.map((entry) => entry.id)).toEqual(['d2']);
    await expect(record({ topic: 't', decision: 'd', rationale: 'r', supersedesId: 'd9' })).rejects.toThrow(
      'No decision d9',
    );
    await expect(record({ topic: 't', decision: 'd', rationale: 'r', supersedesId: 'd1' })).rejects.toThrow(
      'already superseded',
    );
  });

  it('validates input and refuses unknown fields', async () => {
    await expect(record({ topic: '', decision: 'd', rationale: 'r' })).rejects.toThrow('topic');
    await expect(record({ topic: 't', decision: 'd', rationale: 'r', author: 'person' })).rejects.toThrow(
      'Unknown decision fields: author',
    );
  });

  it('marks decisions from an earlier revision and digests the full list', async () => {
    const first = await record({ topic: 'Scope', decision: 'Backend only', rationale: 'UI needs approval' });
    await writeFile(plan, '# Ship it\n\nRevised.\n');
    const view = await Effect.runPromise(planDecisionsViewEffect(plan));
    expect(view.revision).not.toBe(first.revision);
    expect(formatPlanDecisions(view.decisions, view.revision)).toContain('recorded on an earlier plan revision');
    expect(planDecisionsDigest([])).toBeUndefined();
    expect(planDecisionsDigest(view.decisions)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('serves decisions and person corrections over the plans API', async () => {
    const app = createPlanApi({
      path: testPath,
      sessionId: 's1',
      pointers: { read: () => ({ path: plan, title: 'Ship it', writtenAt: 'now' }) } as never,
    });
    await record({ topic: 'Storage', decision: 'Sidecar JSON', rationale: 'Beside the plan' });
    const posted = await app.request('/decisions', {
      method: 'POST',
      body: JSON.stringify({ topic: 'Storage', decision: 'Keep it', rationale: 'Agreed', supersedesId: 'd1' }),
    });
    expect(posted.status).toBe(200);
    expect(await posted.json()).toMatchObject({ id: 'd2', author: 'person' });
    const listed = await app.request('/decisions');
    const view = (await listed.json()) as { active: { id: string }[] };
    expect(view.active.map((entry) => entry.id)).toEqual(['d2']);
    const bad = await app.request('/decisions', { method: 'POST', body: JSON.stringify({ topic: 'x' }) });
    expect(bad.status).toBe(400);
  });
});

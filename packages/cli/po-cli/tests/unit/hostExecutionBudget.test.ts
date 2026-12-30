import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHostExecutionBudget } from '../../src/builders/server/hostExecutionBudget';

let root: string;
let environment: { PO_HOME: string; PO_RUNNER_BUDGET_DB: string };
const budgets: Awaited<ReturnType<typeof createHostExecutionBudget>>[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'po-host-budget-'));
  environment = { PO_HOME: path.join(root, 'po-home'), PO_RUNNER_BUDGET_DB: path.join(root, 'budget.db') };
  mkdirSync(environment.PO_HOME);
});
afterEach(() => {
  for (const budget of budgets.splice(0)) budget.close();
  rmSync(root, { recursive: true, force: true });
});

async function start(workspace: string, notice = vi.fn(), env: Record<string, string> = environment) {
  const directory = path.join(root, workspace);
  mkdirSync(path.join(directory, '.po'), { recursive: true });
  writeFileSync(path.join(directory, '.po', 'config.yaml'), 'runner: { maxHeavyJobs: 20 }');
  const budget = await createHostExecutionBudget(createNodePlatform().env(directory), root, env, notice);
  budgets.push(budget);
  return budget;
}

const rule = { id: 'build', limit: 1, commands: ['cargo'] };
const configFile = () => path.join(environment.PO_HOME, 'config.yaml');

describe('host startup Runner settings', () => {
  it('uses 2 by default, host YAML next, then env without dropping named caps', async () => {
    expect((await start('one')).getSnapshot().limit).toBe(2);
    writeFileSync(configFile(), JSON.stringify({ runner: { maxHeavyJobs: 3, commandCaps: [rule] } }));
    expect((await start('one')).getSnapshot().limit).toBe(3);
    const overridden = await start('one', vi.fn(), { ...environment, PO_RUNNER_MAX_HEAVY_JOBS: '4' });
    expect(overridden.getSnapshot().limit).toBe(4);
    expect(overridden.getCommandCaps()).toEqual([rule]);
    await expect(start('one', vi.fn(), { ...environment, PO_RUNNER_MAX_HEAVY_JOBS: '0' })).rejects.toThrow(
      'Heavy-job limit',
    );
  });

  it('reports invalid Runner settings and unknown fields instead of silently accepting them', async () => {
    const notice = vi.fn();
    writeFileSync(configFile(), 'runner: { maxHeavyJobs: 0 }');
    expect((await start('one', notice)).getSnapshot().limit).toBe(2);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('runner.maxHeavyJobs'));
    writeFileSync(configFile(), 'runner: { maxHeavyJobs: 4, extra: true }');
    expect((await start('one', notice)).getSnapshot().limit).toBe(4);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('runner.extra'));
  });

  it('reports malformed host YAML but leaves unrelated settings to their owner', async () => {
    const notice = vi.fn();
    writeFileSync(configFile(), 'unrelated: true');
    await start('one', notice);
    expect(notice).not.toHaveBeenCalled();
    writeFileSync(configFile(), 'runner: [');
    expect((await start('one', notice)).getSnapshot().limit).toBe(2);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Ignoring Runner settings'));
  });
  it('shares a named cap across workspace roots and keeps the startup value after edits', async () => {
    writeFileSync(configFile(), JSON.stringify({ runner: { maxHeavyJobs: 3, commandCaps: [rule] } }));
    const first = await start('one');
    const second = await start('two');
    writeFileSync(configFile(), 'runner: { maxHeavyJobs: 9 }');
    const held = await first.acquire(undefined, { buckets: ['build'] });
    try {
      let queued!: () => void;
      const inserted = new Promise<void>((resolve) => {
        queued = resolve;
      });
      const next = second.acquire(undefined, { buckets: ['build'], onQueued: () => queued() });
      await inserted;
      expect(second.getSnapshot()).toEqual({ running: 0, queued: 1, limit: 3 });
      held();
      (await next)();
    } finally {
      held();
    }
  });
});

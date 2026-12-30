import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { type AgentScript, workflowScenario } from './harness';

const SCENARIO_TIMEOUT_MS = 30_000;
const WORKFLOW = 'deploy.workflow.yml';

/** A shell job, then a job whose agent gate sits between two shell steps: crashes land on the gate. */
const DEPLOY = `name: Deploy
jobs:
  build:
    steps:
      - name: Build
        run: echo build >> "$SCENARIO_LOG"
  deploy:
    needs: [build]
    steps:
      - name: Prepare
        run: echo deploy-a >> "$SCENARIO_LOG"
      - name: Gate
        runConfig:
          preset: examples
        customRun:
          prompt: Approve the deploy.
        interactiveRun: po --preset \${{ runConfig.preset }}
      - name: Finish
        run: echo deploy-b >> "$SCENARIO_LOG"
`;

/** The gate hangs on its first turn, where the owner crashes, and completes after that. */
const hangFirstTurn = (): AgentScript => {
  let turns = 0;
  return () => (++turns === 1 ? 'hang' : undefined);
};

let scenario: Awaited<ReturnType<typeof workflowScenario>> | undefined;
const start = async (options: Omit<Parameters<typeof workflowScenario>[0], 'workflows'>) =>
  (scenario = await workflowScenario({ workflows: { [WORKFLOW]: DEPLOY }, ...options }));
afterEach(async () => {
  await scenario?.dispose();
  scenario = undefined;
});

describe('workflow restart scenarios', () => {
  it(
    'S1.1 replays a crashed run once, from its unfinished job, as a new generation',
    async () => {
      const s = await start({ agent: hangFirstTurn() });
      const launched = await s.launch(WORKFLOW);
      await s.untilAgent(1);

      s.crash();
      await s.restart();

      const run = await s.untilSettled(launched.runKey);
      expect(run).toMatchObject({ stage: 'completed', outcome: 'success' });
      expect(run.runId).not.toBe(launched.runId);
      expect(s.shellLog()).toEqual(['build', 'deploy-a', 'deploy-a', 'deploy-b']);
      expect(s.turns).toHaveLength(2);
      expect(await s.resumable()).toEqual([]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S1.2 finalizes the run when the restart scan cannot revive its owner',
    async () => {
      const s = await start({ agent: () => 'hang' });
      const launched = await s.launch(WORKFLOW);
      await s.untilAgent(1);

      s.crash();
      await s.sweep('not_found');

      const run = await s.latest(launched.runKey);
      expect(run).toMatchObject({
        runId: launched.runId,
        stage: 'error',
        outcome: 'interrupted',
        failedJob: 'deploy',
      });
      expect(run?.resume).toBeUndefined();
      expect(s.shellLog()).toEqual(['build', 'deploy-a']);
      expect(await s.resumable()).toEqual([]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S1.3 keeps a parked run waiting across a restart and resumes its session once the person answers',
    async () => {
      let codeMode = true;
      const s = await start({
        codeMode: () => codeMode,
        // The gate asks the person something and ends its turn, so the run parks on the answer.
        agent: (turn) => scenario!.requestApproval(turn.sessionId),
      });
      const launched = await s.launch(WORKFLOW);
      const gate = await s.untilAgent(1);
      await vi.waitFor(async () => expect((await s.latest(launched.runKey))?.wait).toBeDefined());

      expect(s.created[0]?.requireCodeMode).toBeUndefined();
      codeMode = false;
      // Restarted while the question is open: the run stays parked.
      s.crash();
      const checks = s.approvalChecks;
      await s.restart();
      await vi.waitFor(() => expect(s.approvalChecks).toBeGreaterThan(checks));
      expect(await s.latest(launched.runKey)).toMatchObject({ runId: launched.runId, stage: 'error' });

      // Answered while the owner is down: its next startup resumes the run in the same step session.
      s.crash();
      s.decide(gate.sessionId);
      await s.restart();

      const run = await s.untilSettled(launched.runKey);
      expect(run).toMatchObject({ stage: 'completed', outcome: 'success' });
      expect(run.runId).not.toBe(launched.runId);
      expect(s.turns).toHaveLength(1);
      expect(s.created.at(-1)).toMatchObject({ reopenSessionId: gate.sessionId });
      expect(s.created.at(-1)?.requireCodeMode).toBeUndefined();
      expect(s.shellLog()).toEqual(['build', 'deploy-a', 'deploy-b']);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S1.3b resumes a parked run on its saved definition after its workflow file is deleted',
    async () => {
      const s = await start({ agent: (turn) => scenario!.requestApproval(turn.sessionId) });
      const launched = await s.launch(WORKFLOW);
      const gate = await s.untilAgent(1);
      await vi.waitFor(async () => expect((await s.latest(launched.runKey))?.wait).toBeDefined());

      // The file goes away while the owner is down; the answered run still finishes as it was approved.
      s.crash();
      rmSync(join(s.cwd, WORKFLOW));
      s.decide(gate.sessionId);
      await s.restart();

      expect(await s.untilSettled(launched.runKey)).toMatchObject({ stage: 'completed', outcome: 'success' });
      expect(s.shellLog()).toEqual(['build', 'deploy-a', 'deploy-b']);
    },
    SCENARIO_TIMEOUT_MS,
  );
  it(
    'S1.4 keeps a stop the owner crashed while carrying out',
    async () => {
      let crashed = false;
      const s = await start({
        agent: () => 'hang',
        // The owner dies inside the stop, after the request is stored and before the run ends.
        onAbort: () => {
          scenario!.crash();
          crashed = true;
        },
      });
      const launched = await s.launch(WORKFLOW);
      await s.untilAgent(1);

      void s.tool('workflow_run', {
        action: 'stop',
        workspace: launched.workspace,
        runKey: launched.runKey,
        expectedRunId: launched.runId,
      });
      await vi.waitFor(() => expect(crashed).toBe(true));
      await s.restart();

      const run = await s.untilSettled(launched.runKey);
      expect(run).toMatchObject({ runId: launched.runId, stage: 'error', outcome: 'interrupted', failedJob: 'deploy' });
      expect(s.turns).toHaveLength(1);
      expect(s.shellLog()).toEqual(['build', 'deploy-a']);
      expect(await s.resumable()).toEqual([]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S1.5 replays once when two restart scans revive the owner at once',
    async () => {
      const s = await start({ agent: hangFirstTurn() });
      const launched = await s.launch(WORKFLOW);
      await s.untilAgent(1);

      s.crash();
      // Both scans find the run and revive its owner; the host mounts it once and its startup replays.
      await Promise.all([s.sweep('revived'), s.sweep('revived')]);

      const run = await s.untilSettled(launched.runKey);
      expect(run).toMatchObject({ stage: 'completed', outcome: 'success' });
      expect(run.runId).not.toBe(launched.runId);
      expect(s.shellLog()).toEqual(['build', 'deploy-a', 'deploy-a', 'deploy-b']);
      expect(s.turns).toHaveLength(2);
      expect(await s.resumable()).toEqual([]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S1.6 refuses the writes of an owner that comes back after it was replaced',
    async () => {
      const s = await start({ agent: hangFirstTurn() });
      const launched = await s.launch(WORKFLOW);
      await s.untilAgent(1);
      const zombie = s.crash();
      await s.restart();
      const replayed = await s.untilSettled(launched.runKey);
      const log = s.shellLog();

      // Its hung gate now completes, so it tries to finish the run it no longer owns.
      s.wake(zombie);
      await vi.waitFor(() => expect(JSON.stringify(s.ownerMessages)).toContain('no longer finalizable'));

      expect(await s.latest(launched.runKey)).toEqual(replayed);
      expect(s.shellLog()).toEqual(log);
      expect(s.notices).toEqual([{ event: 'po_workflow.engine_warning', level: 'warn' }]);
    },
    SCENARIO_TIMEOUT_MS,
  );
});

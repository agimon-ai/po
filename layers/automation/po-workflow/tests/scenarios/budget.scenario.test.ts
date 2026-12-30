import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { workflowScenario } from './harness';

const SCENARIO_TIMEOUT_MS = 30_000;
const WORKFLOW = 'budget.workflow.yml';
const BUDGET_APPROVAL = 'Request human approval to restore budget';
/** A spent fix-loop budget: the owner fixes and recovers, and only the person gives budget back. */
const FIX_LOOP_STEER = 'Giving budget back needs the person';
/** What one failed generation records: the engine's error line and the run's end. */
const FAILED = ['po_workflow.engine_error', 'workflow.run.finished'];

/** The check job asks for a repair of itself until the person fixes the cause (a `fixed` file beside the log). */
const BUDGET = `name: Budget
env:
  FIX_LOOP_MAX_CYCLES: 1
jobs:
  build:
    steps:
      - name: Build
        run: echo build >> "$SCENARIO_LOG"
  check:
    needs: [build]
    steps:
      - name: Check
        run: |
          echo check >> "$SCENARIO_LOG"
          if [ ! -f "$(dirname "$SCENARIO_LOG")/fixed" ]; then
            printf '%s\\n' '---' 'restart-from: check' '---' 'Still broken' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`;

/** A lead whose criterion only its review child can check, with one continuation to spend. */
const LEAD = `name: Lead
child-jobs:
  review:
    steps:
      - name: Review
        runConfig:
          preset: examples
        customRun:
          prompt: Review the draft.
        interactiveRun: po --preset \${{ runConfig.preset }}
jobs:
  draft:
    children: [review]
    acceptance-criteria:
      accuracy:
        description: Claims are supported.
        verified-by: review
    completion:
      max-continuations: 1
    steps:
      - name: Draft
        runConfig:
          preset: examples
        customRun:
          prompt: Write the draft.
        interactiveRun: po --preset \${{ runConfig.preset }}
`;

let scenario: Awaited<ReturnType<typeof workflowScenario>> | undefined;
afterEach(async () => {
  await scenario?.dispose();
  scenario = undefined;
});

/** Launches the budget workflow and waits until it spends its one repair cycle and fails. */
async function exhausted() {
  const s = (scenario = await workflowScenario({ workflows: { [WORKFLOW]: BUDGET } }));
  const launched = await s.launch(WORKFLOW);
  const run = await s.untilSettled(launched.runKey);
  return { s, launched, run };
}

const recover = (s: NonNullable<typeof scenario>, launched: { workspace: string; runKey: string }) =>
  s.tool('workflow_tools', { action: 'recover', workspace: launched.workspace, runKey: launched.runKey });

describe('workflow budget scenarios', () => {
  it(
    'S3.1 fails at the fix-loop limit with a pending repair and tells the owner how to give budget back',
    async () => {
      const { s, launched, run } = await exhausted();

      expect(run).toMatchObject({ stage: 'error', outcome: 'failed', failedJob: 'check', fixLoopCycle: 2 });
      expect(run.errorMessage).toMatch(/^Fix loop limit reached \(1 cycles\)\. /);
      expect(run.errorMessage).toContain(FIX_LOOP_STEER);
      expect(run.errorMessage).toContain('workflow.helpRepair');
      const repair = await s.registry.readRunRepair(launched.workspace, 'error', launched.runKey, run.activeRepairId!);
      expect(repair.status).toBe('pending');
      expect(s.shellLog()).toEqual(['build', 'check', 'check']);
      expect(JSON.stringify(s.ownerMessages)).toContain(FIX_LOOP_STEER);
      expect(s.notices.map((notice) => notice.event)).toEqual(FAILED);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S3.2 recovers an exhausted run for one more attempt only, without resetting its count',
    async () => {
      const { s, launched } = await exhausted();

      // The recover reply depends on whether the replay settles within the launch ack wait, so only the record
      // the replay settles on is asserted.
      await recover(s, launched);
      const run = await s.untilSettled(launched.runKey);

      expect(run.runId).not.toBe(launched.runId);
      expect(run).toMatchObject({ stage: 'error', outcome: 'failed', failedJob: 'check', fixLoopCycle: 3 });
      expect(run.errorMessage).toMatch(/^Fix loop limit reached \(1 cycles\)\. /);
      expect(run.errorMessage).toContain(FIX_LOOP_STEER);
      expect(s.shellLog()).toEqual(['build', 'check', 'check', 'check']);
      // Only the first generation records its failure: a recovery runs without the engine log and its telemetry
      // (the ponytail ceiling on recover in serverLaunch).
      expect(s.notices.map((notice) => notice.event)).toEqual(FAILED);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S3.3 applies a budget repair without Help mode, after which recovery completes',
    async () => {
      const { s, launched } = await exhausted();
      const inspect = async () => {
        const result = await s.tool('workflow_tools', {
          action: 'inspect-run',
          workspace: launched.workspace,
          runKey: launched.runKey,
        });
        expect(result.isError, result.text).toBe(false);
        const states = JSON.parse(result.text) as { stage: string; revision: string }[];
        return states.find((state) => state.stage === 'error')!.revision;
      };
      const helpRepair = async () =>
        s.tool('workflow_tools', {
          action: 'help-repair',
          workspace: launched.workspace,
          runKey: launched.runKey,
          stage: 'error',
          revision: await inspect(),
          reason: 'The person fixed the check.',
          fixLoopCycle: 0,
        });

      const repaired = await helpRepair();
      expect(repaired.isError, repaired.text).toBe(false);
      fs.writeFileSync(path.join(s.root, 'fixed'), '');
      const recovered = await recover(s, launched);
      expect(recovered.isError, recovered.text).toBe(false);

      const run = await s.untilSettled(launched.runKey);
      expect(run).toMatchObject({ stage: 'completed', outcome: 'success' });
      expect(s.shellLog()).toEqual(['build', 'check', 'check', 'check']);
      expect(s.notices.map((notice) => notice.event)).toEqual(FAILED);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S3.4 keeps a spent continuation across a crash and fails the recovered lead with the steer',
    async () => {
      let turns = 0;
      const s = (scenario = await workflowScenario({
        workflows: { 'lead.workflow.yml': LEAD },
        // The lead ends its first turn without the criterion, spends its one continuation, and the owner
        // crashes during that second turn.
        agent: () => (++turns === 2 ? 'hang' : undefined),
      }));
      const launched = await s.launch('lead.workflow.yml');
      await s.untilAgent(2);

      s.crash();
      await s.restart();

      const run = await s.untilSettled(launched.runKey);
      expect(run.runId).not.toBe(launched.runId);
      expect(run).toMatchObject({ stage: 'error', failedJob: 'draft' });
      // The recovered lead got its initial turn and no continuation: the spent one survived the crash.
      expect(s.turns).toHaveLength(3);
      const notice = JSON.stringify(s.ownerMessages);
      expect(notice).toContain('Continuation budget exhausted');
      expect(notice).toContain('\\"continuations\\":1,\\"maxContinuations\\":1');
      expect(notice).toContain(BUDGET_APPROVAL);
      // The startup resume reports the replay's failure as a lifecycle failure too.
      expect(s.notices.map((entry) => entry.event)).toEqual(['po_workflow.session_lifecycle_failed']);
    },
    SCENARIO_TIMEOUT_MS,
  );
});

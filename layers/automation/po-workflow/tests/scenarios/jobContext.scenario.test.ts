import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { workflowScenario } from './harness';

const SCENARIO_TIMEOUT_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A step that appends its whole environment to `env-<label>` beside the scenario log. */
const dump = (label: string, indent: number) =>
  [
    `${' '.repeat(indent)}run: |`,
    `${' '.repeat(indent + 2)}{ env -0; printf '\\036'; } >> "$(dirname "$SCENARIO_LOG")/env-${label}"`,
  ].join('\n');

const PHASES = `name: Context
env:
  RUN_LEVEL: from-workflow
on:
  workflow_dispatch:
    inputs:
      topic:
        required: true
pre:
  steps:
    - name: Pre
${dump('pre', 6)}
post:
  steps:
    - name: Post
${dump('post', 6)}
jobs:
  work:
    system-prompt: Work on \${{ inputs.topic }}.
    env:
      JOB_LEVEL: from-job
    preJob:
      steps:
        - name: Before
${dump('preJob', 10)}
    postJob:
      steps:
        - name: After
${dump('postJob', 10)}
    steps:
      - name: Main
        if: |
          { env -0; printf '\\036'; } >> "$(dirname "$SCENARIO_LOG")/env-if"
${dump('job', 8)}
`;

/** What the shell or terminal adds on its own, not the workflow. */
const TERMINAL = new Set(['COLORTERM', 'FORCE_COLOR', 'LOGNAME', 'OLDPWD', 'PWD', 'SHLVL', 'TERM', '_']);

/** The host-admitted environment every step inherits. */
const HOST = {
  HOME: '<root>/home',
  PATH: '/usr/bin:/bin',
  OTEL_SDK_DISABLED: 'true',
  SCENARIO_LOG: '<root>/shell.log',
};
/** Every phase: the run's identity. PO_SESSION_ID comes from the launcher, never from the launch input. */
const RUN = {
  ...HOST,
  PO_SESSION_ID: '<owner>',
  PO_WORKFLOW_LAUNCH_ID: '<uuid>',
  PROJECT_PATH: '<root>/repo',
  WORKFLOW_ID: 'context',
  RUN_LEVEL: 'from-workflow',
  WORKFLOW_NAME: 'Context',
  WORKFLOW_RUN_CONFIG: '{}',
  WORKFLOW_RUN_DIR: '<root>/home/.po/agent/po-artifacts/<owner>/workflows/default/<runKey>',
  WORKFLOW_RUN_ID: '<runId>',
  WORKFLOW_RUN_KEY: '<runKey>',
  WORKFLOW_WORKSPACE: 'default',
};
/** A job phase, for one of its steps. */
const JOB = (step: string) => ({
  ...RUN,
  JOB_LEVEL: 'from-job',
  JOB_SYSTEM_PROMPT: expect.stringMatching(/^You are currently running job "work"\.[\s\S]*Work on login\.$/u),
  PROCESS_REGISTRY_TAG: '<uuid>',
  WORKFLOW_JOB_ID: '<uuid>',
  WORKFLOW_JOB_NAME: 'work',
  WORKFLOW_PHASE: 'job',
  WORKFLOW_STEP_DISPLAY: `work > ${step}`,
  WORKFLOW_STEP_NAME: step,
});
/** Engine keys a job's shell step sees, and two that only its agent context carries. */
const SEEN = Object.keys(JOB('Main')).filter((key) => /^(WORKFLOW_|JOB_SYSTEM_PROMPT$)/u.test(key));
const UNSEEN = ['WORKFLOW_RESTART_TARGETS', 'WORKFLOW_DECISION_INSTRUCTIONS'];
const REFS = `name: Refs
jobs:
  work:
    steps:
      - name: Main
        run: echo "${[...SEEN, ...UNSEEN].map((key) => `$${key}`).join('')}" > /dev/null
`;

/** An in-process agent step's YAML at `indent`. */
const agent = (indent: number, prompt: string, extra: string[] = []) =>
  [
    'runConfig:',
    '  preset: examples',
    ...extra,
    'customRun:',
    `  prompt: ${prompt}`,
    '  systemPrompt: ${{ env.JOB_SYSTEM_PROMPT }}',
    'interactiveRun: po --preset ${{ runConfig.preset }}',
  ]
    .map((line) => `${' '.repeat(indent)}${line}`)
    .join('\n');

const ASK = `name: Context
env:
  RUN_LEVEL: from-workflow
on:
  workflow_dispatch:
    inputs:
      topic:
        required: true
jobs:
  work:
    system-prompt: Work on \${{ inputs.topic }}.
    env:
      JOB_LEVEL: from-job
    steps:
      - name: Ask
        env:
          STEP_LEVEL: from-step
${agent(8, 'Investigate ${{ inputs.topic }}.', ['  domains: engineering', '  modes: [plan]'])}
`;

/** A job whose environment is dumped before an agent gate, where the owner crashes. */
const RECOVERY = `name: Recovery
jobs:
  work:
    steps:
      - name: Dump
${dump('job', 8)}
      - name: Gate
${agent(8, 'Gate.')}
`;

/** The check asks once to rebuild; every job dumps its environment. */
const REPAIR = `name: Repair
env:
  FIX_LOOP_MAX_CYCLES: 2
jobs:
  build:
    steps:
      - name: Build
${dump('build', 8)}
  check:
    needs: [build]
    steps:
      - name: Check
${dump('check', 8)}
      - name: Ask once
        run: |
          if [ ! -f "$(dirname "$SCENARIO_LOG")/once" ]; then
            touch "$(dirname "$SCENARIO_LOG")/once"
            printf '%s\\n' '---' 'restart-from: build' '---' 'Rebuild' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
  report:
    needs: [check]
    steps:
      - name: Report
${dump('report', 8)}
`;

const MATRIX = `name: Matrix
jobs:
  work:
    strategy:
      matrix:
        flavor: [sweet, sour]
    steps:
      - name: Taste
${agent(8, 'Taste.')}
`;

let scenario: Awaited<ReturnType<typeof workflowScenario>> | undefined;
afterEach(async () => {
  await scenario?.dispose();
  scenario = undefined;
});

/** One dump with the scenario's paths and ids named, and the terminal's own keys left out. */
function normalize(
  env: Record<string, string>,
  s: { root: string; sessionId: string },
  run: { runId: string; runKey: string },
) {
  return Object.fromEntries(
    Object.entries(env)
      .filter(([key]) => !TERMINAL.has(key))
      .map(([key, value]) => [
        key,
        UUID.test(value)
          ? value === run.runId
            ? '<runId>'
            : '<uuid>'
          : value.replaceAll(s.root, '<root>').replaceAll(s.sessionId, '<owner>').replaceAll(run.runKey, '<runKey>'),
      ]),
  );
}

describe('job context scenarios', () => {
  it(
    'S4.1 gives each phase exactly its environment, and the doctor knows the job keys a shell step sees',
    async () => {
      const s = (scenario = await workflowScenario({ workflows: { 'context.yml': PHASES, 'refs.yml': REFS } }));
      const launched = await s.launch('context.yml', { inputs: { topic: 'login' } });
      expect(await s.untilSettled(launched.runKey)).toMatchObject({ stage: 'completed' });
      const phase = (label: string) => {
        const dumps = s.envDumps(label);
        expect(dumps, label).toHaveLength(1);
        return normalize(dumps[0]!, s, launched);
      };

      expect(phase('pre')).toEqual({
        ...RUN,
        WORKFLOW_PHASE: 'pre',
        WORKFLOW_STEP_DISPLAY: 'Pre',
        WORKFLOW_STEP_NAME: 'Pre',
      });
      expect(phase('preJob')).toEqual(JOB('Before'));
      expect(phase('job')).toEqual(JOB('Main'));
      // The step's condition runs in the step's own environment.
      expect(phase('if')).toEqual(JOB('Main'));
      expect(phase('postJob')).toEqual(JOB('After'));
      expect(phase('post')).toEqual({
        ...RUN,
        WORKFLOW_EXIT_CODE: '0',
        WORKFLOW_FAILED_JOB: '',
        WORKFLOW_OUTCOME: 'success',
        WORKFLOW_PHASE: 'post',
        WORKFLOW_STEP_DISPLAY: 'Post',
        WORKFLOW_STEP_NAME: 'Post',
      });
      // One job execution: its hooks share the job's identity.
      const [before, main, after] = ['preJob', 'job', 'postJob'].map((label) => s.envDumps(label)[0]!);
      expect(new Set([before, main, after].map((env) => env.WORKFLOW_JOB_ID)).size).toBe(1);
      expect(main.PROCESS_REGISTRY_TAG).toBe(main.WORKFLOW_JOB_ID);

      // The doctor accepts every engine key a job's shell step sees, and only those.
      const report = JSON.parse(
        (await s.tool('workflow_tools', { action: 'validate', workflowPath: 'refs.yml' })).text,
      ) as {
        diagnostics: { code: string; message: string }[];
      };
      const unknown = report.diagnostics
        .filter((diagnostic) => diagnostic.code === 'unknown-host-injection')
        .map((diagnostic) => /mentions (\w+)/u.exec(diagnostic.message)?.[1]);
      expect(unknown).toEqual(UNSEEN);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S4.2 opens an agent step with its context, selection, prompts and only the environment it adds',
    async () => {
      const s = (scenario = await workflowScenario({ workflows: { 'context.yml': ASK } }));
      const launched = await s.launch('context.yml', { inputs: { topic: 'login' } });
      await s.untilSettled(launched.runKey);
      const [request] = s.created;
      const context = request!.workflowContext as unknown as Record<string, unknown> & {
        jobEnvironment: Record<string, string>;
        stepEnvironment: Record<string, string>;
        config: { workflow: { name: string } };
      };
      const named = (env: Record<string, string>) => normalize(env, s, launched);

      expect(request).toMatchObject({
        cwd: s.cwd,
        name: 'Ask #m0 · work · Context',
        parentSessionId: s.sessionId,
        sessionProvenance: 'workflow',
        interaction: 'unattended',
        selection: { preset: 'examples', modes: ['plan'], domains: ['engineering'] },
        requiredPackages: ['@agimon-ai/po-workflow'],
        appendSystemPrompt: expect.stringMatching(/^You are currently running job "work"\.[\s\S]*Work on login\.$/u),
      });
      expect(s.turns[0]!.text).toBe('Investigate login.');
      const step = {
        ...JOB('Ask'),
        STEP_LEVEL: 'from-step',
        WORKFLOW_RUN_CONFIG: JSON.stringify({ preset: 'examples', domains: 'engineering', modes: ['plan'] }),
      };
      expect(named(context.stepEnvironment)).toEqual(step);
      // The session layers its own environment over the host's, so it is handed only what the step adds.
      expect(named(request!.environment!)).toEqual(
        Object.fromEntries(Object.entries(step).filter(([key]) => !(key in HOST))),
      );
      const {
        PROJECT_PATH: _project,
        STEP_LEVEL: _step,
        WORKFLOW_RUN_CONFIG: _config,
        WORKFLOW_STEP_DISPLAY: _display,
        WORKFLOW_STEP_NAME: _name,
        ...job
      } = step;
      expect(named(context.jobEnvironment)).toEqual({
        ...job,
        WORKFLOW_DECISION_INSTRUCTIONS: expect.any(String),
        WORKFLOW_RESTART_TARGETS: 'work',
      });
      expect(context).toMatchObject({
        run: {
          runId: launched.runId,
          runKey: launched.runKey,
          ownerSessionId: s.sessionId,
          registryWorkspace: 'default',
        },
        job: 'work',
        step: 'Ask',
        attempt: 1,
        config: { workflow: { name: 'Context' } },
        outcome: expect.any(Object),
        children: expect.any(Object),
      });
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S4.3 gives a replayed job the same environment, apart from its new job and generation ids',
    async () => {
      let turns = 0;
      const s = (scenario = await workflowScenario({
        workflows: { 'recovery.yml': RECOVERY },
        agent: () => (++turns === 1 ? 'hang' : undefined),
      }));
      const launched = await s.launch('recovery.yml');
      await s.untilAgent(1);
      s.crash();
      await s.restart();
      await s.untilSettled(launched.runKey);

      const [first, replayed] = s.envDumps('job');
      const changed = Object.keys({ ...first, ...replayed }).filter((key) => first![key] !== replayed![key]);
      // WORKFLOW_JOB_ID is fresh per attempt; a recovery is a new generation with its own run id.
      expect(changed.sort()).toEqual(['PROCESS_REGISTRY_TAG', 'WORKFLOW_JOB_ID', 'WORKFLOW_RUN_ID']);
      expect(replayed!.WORKFLOW_RUN_KEY).toBe(launched.runKey);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S4.4 hands the active repair to the jobs it replays, and drops it once the repair closes',
    async () => {
      const s = (scenario = await workflowScenario({ workflows: { 'repair.yml': REPAIR } }));
      const launched = await s.launch('repair.yml');
      expect(await s.untilSettled(launched.runKey)).toMatchObject({ stage: 'completed' });
      const repair = (env: Record<string, string>) =>
        normalize(
          Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('WORKFLOW_ACTIVE_'))),
          s,
          launched,
        );
      const active = {
        WORKFLOW_ACTIVE_REPAIR_ID: '001',
        WORKFLOW_ACTIVE_REPAIR_DIR: expect.stringMatching(/\/workflows\/default\/<runKey>\/issues\/001$/u),
        WORKFLOW_ACTIVE_REPAIR_FILE: expect.stringMatching(/\/issues\/001\/repair\.json$/u),
        WORKFLOW_ACTIVE_ISSUE_FILE: expect.stringMatching(/\/issues\/001\/issue\.md$/u),
      };

      expect(s.envDumps('build').map(repair)).toEqual([{}, active]);
      expect(s.envDumps('check').map(repair)).toEqual([{}, active]);
      expect(s.envDumps('report').map(repair)).toEqual([{}]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'S4.6 gives each matrix copy its own job id and step session',
    async () => {
      const s = (scenario = await workflowScenario({ workflows: { 'matrix.yml': MATRIX } }));
      const launched = await s.launch('matrix.yml');
      expect(await s.untilSettled(launched.runKey)).toMatchObject({ stage: 'completed' });

      const jobIds = s.created.map((request) => request.environment?.WORKFLOW_JOB_ID);
      expect(jobIds).toHaveLength(2);
      expect(new Set(jobIds).size).toBe(2);
      const sessions = new Set(s.turns.map((turn) => turn.sessionId));
      expect(sessions.size).toBe(2);
      const ledger = fs
        .readFileSync(path.join(s.created[0]!.environment!.WORKFLOW_RUN_DIR!, 'step-sessions.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { job: string; step: string; matrixIndex: number; sessionId: string });
      expect(ledger.map(({ job, step, matrixIndex, sessionId }) => ({ job, step, matrixIndex, sessionId }))).toEqual([
        { job: 'work', step: 'Taste', matrixIndex: 0, sessionId: s.turns[0]!.sessionId },
        { job: 'work', step: 'Taste', matrixIndex: 1, sessionId: s.turns[1]!.sessionId },
      ]);
      expect(s.notices).toEqual([]);
    },
    SCENARIO_TIMEOUT_MS,
  );
});

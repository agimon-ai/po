import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the slot contract breaks this
 * story at the type level instead of silently drifting.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { RunnerRunView } from '../../../../../../types/webRunners';
import { runners } from '../../_lib/runnersStore';
import { RunnersActivitySection } from './RunnersActivitySection';

/** Its own session id, so a story that seeds this store cannot disturb another's. */
const SESSION_ID = 'runners-activity';
const IDLE_SESSION_ID = 'runners-activity-idle';
const MINUTE_MS = 60_000;

const run = (overrides: Partial<RunnerRunView> & Pick<RunnerRunView, 'id' | 'name'>): RunnerRunView => ({
  pid: 4242,
  command: 'pnpm test',
  cwd: '/Users/po/workspace/po',
  interactive: false,
  backend: 'rmux',
  state: 'running',
  promoted: true,
  // Relative, so the uptime the row prints stays a plausible few minutes.
  startedAt: new Date(Date.now() - 3 * MINUTE_MS).toISOString(),
  logPath: `/tmp/po/runners/${overrides.id}.log`,
  ...overrides,
});

// The dock renders whatever the runners channel last reported, so the story
// seeds the same store that channel writes into.
runners.update(SESSION_ID, () => ({
  runs: [
    run({ id: 'r1', name: 'vitest watch', command: 'pnpm vitest --watch packages/core' }),
    run({
      id: 'r2',
      name: 'dev shell',
      interactive: true,
      command: 'zsh -l',
      startedAt: new Date(Date.now() - 47 * MINUTE_MS).toISOString(),
    }),
    run({ id: 'r3', name: 'docs build', command: 'pnpm nx build @agimon-ai/po-docs --verbose' }),
    // Failed two minutes ago: the card keeps it for ten, so the crash is seen.
    run({
      id: 'r4',
      name: 'api server',
      command: 'pnpm dev:api',
      state: 'completed',
      startedAt: new Date(Date.now() - 9 * MINUTE_MS).toISOString(),
      exit: { reason: 'failed', code: 1, signal: null, finishedAt: new Date(Date.now() - 2 * MINUTE_MS).toISOString() },
    }),
  ],
  stopRequested: ['r3'],
}));

const props = (sessionId: string) => slotPropsFixture({ sessionId }).props;

// Each preview runs in an isolated document without the cockpit's workspace registry.
bindSessionApiWorkspace(() => 'story-workspace');

// No preview request is forwarded to a live session.
globalThis.fetch = async () => Response.json({ error: 'No live session in this preview.' }, { status: 503 });

const meta = {
  title: 'Runner/RunnersActivitySection',
  component: RunnersActivitySection,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          three running, one stop asked for, one failed · at the dock&apos;s width
        </span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <RunnersActivitySection {...props(SESSION_ID)} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">idle</span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <RunnersActivitySection {...props(IDLE_SESSION_ID)} />
        </div>
      </div>
    </div>
  ),
};

const MIXED_ID = 'runner-queue-preview';
const QUEUE_ID = 'runner-queue-only';
const queuedSequences = ['Build documentation', 'Run integration tests'].map((name) => ({
  id: name,
  name,
  queuedAt: '2026-01-01T00:00:00.000Z',
  stageIndex: 0,
}));
runners.update(QUEUE_ID, () => ({ runs: [], queuedSequences, stopRequested: [] }));
runners.update(MIXED_ID, () => ({
  runs: [run({ id: 'dev', name: 'dev server', command: 'pnpm dev' })],
  queuedSequences,
  stopRequested: [],
}));

export const QueuedActivity = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {[false, true].map((mixed) => (
        <div
          key={String(mixed)}
          className="flex w-72 flex-col gap-0.5 rounded-md border border-po-border bg-po-panel p-2"
        >
          <h3 className="px-1 text-base font-semibold text-po-hi">Runners</h3>
          <RunnersActivitySection {...props(mixed ? MIXED_ID : QUEUE_ID)} />
        </div>
      ))}
    </div>
  ),
};

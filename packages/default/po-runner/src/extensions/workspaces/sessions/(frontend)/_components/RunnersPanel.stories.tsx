import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the slot contract breaks this
 * story at the type level instead of silently drifting.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect } from 'react';

import type { RunnerRunView } from '../../../../../types/webRunners';
import { runners } from '../_lib/runnersStore';
import { RunnersPanel } from './RunnersPanel';

/** Its own session id, so a story that seeds this store cannot disturb another's. */
const SESSION_ID = 'runners-panel';
const EMPTY_SESSION_ID = 'runners-panel-empty';
const BUSY_SESSION_ID = 'runners-panel-busy';
const MINUTE_MS = 60_000;

const run = (overrides: Partial<RunnerRunView> & Pick<RunnerRunView, 'id' | 'name'>): RunnerRunView => ({
  pid: 4242,
  command: 'pnpm test',
  cwd: '/Users/po/workspace/po',
  interactive: false,
  backend: 'rmux',
  state: 'running',
  promoted: true,
  // Relative, so the uptime the card prints stays a plausible few minutes.
  startedAt: new Date(Date.now() - 4 * MINUTE_MS).toISOString(),
  logPath: `/tmp/po/runners/${overrides.id}.log`,
  ...overrides,
});

// The panel renders whatever the runners channel last reported, so the story
// seeds the same store that channel writes into.
runners.update(SESSION_ID, () => ({
  runs: [
    run({
      id: 'r1',
      name: 'dev server',
      interactive: true,
      command: 'pnpm dev',
      startedAt: new Date(Date.now() - 12 * MINUTE_MS).toISOString(),
    }),
    run({ id: 'r2', name: 'vitest watch', command: 'pnpm vitest --watch packages/core' }),
    run({ id: 'r3', name: 'docs build', command: 'pnpm nx build @agimon-ai/po-docs --verbose' }),
    run({ id: 'r4', name: 'exited', state: 'completed' }),
  ],
  stopRequested: ['r3'],
}));

// A long agent turn leaves dozens of one-off commands behind; the picker keeps
// the live one first and folds all but the latest few finished.
runners.update(BUSY_SESSION_ID, () => ({
  runs: [
    run({ id: 'b1', name: 'dev server', command: 'pnpm dev' }),
    run({ id: 'b2', name: 'vitest watch', command: 'pnpm vitest --watch' }),
    ...Array.from({ length: 14 }, (_, index) =>
      run({
        id: `done-${index}`,
        name: `nx build ${index}`,
        command: `pnpm nx build @agimon-ai/po-runner --step ${index}`,
        state: 'completed',
        exit: {
          reason: index % 5 === 0 ? 'failed' : 'completed',
          code: index % 5 === 0 ? 1 : 0,
          signal: null,
          finishedAt: new Date(Date.now() - (index + 1) * MINUTE_MS).toISOString(),
        },
      }),
    ),
  ],
  stopRequested: [],
}));

// Never reported: what a panel shows before the first runners frame arrives.
const LOADING_SESSION_ID = 'runners-panel-loading';
const FAILED_SESSION_ID = 'runners-panel-failed';
runners.update(EMPTY_SESSION_ID, () => ({ runs: [], stopRequested: [], loaded: true }));
runners.update(FAILED_SESSION_ID, () => ({
  runs: [],
  stopRequested: [],
  loaded: true,
  startFailure: { id: 'f1', message: 'spawn pnpm ENOENT: pnpm is not on PATH for this session.', code: 'start_failed' },
}));
for (const id of [SESSION_ID, BUSY_SESSION_ID]) runners.update(id, (current) => ({ ...current, loaded: true }));

const props = (sessionId: string) => slotPropsFixture({ sessionId }).props;

// Each preview runs in an isolated document without the cockpit's workspace registry.
bindSessionApiWorkspace(() => 'story-workspace');

// No preview request is forwarded to a live session.
globalThis.fetch = async () => Response.json({ error: 'No live session in this preview.' }, { status: 503 });

const meta = {
  title: 'Runner/RunnersPanel',
  component: RunnersPanel,
  tags: ['style-system'],
};

export default meta;

const STATES = [
  ['Three running, the terminal one selected', SESSION_ID, true],
  ['Two running after a long turn, older finished runs folded', BUSY_SESSION_ID, false],
  ['Nothing running', EMPTY_SESSION_ID, false],
  ['Start failed', FAILED_SESSION_ID, false],
  ['Loading, before the first report', LOADING_SESSION_ID, false],
] as const;

/* Height and width are full literals per frame so Tailwind can see every class. */
function Frames({ narrow }: { narrow: boolean }) {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {STATES.map(([caption, sessionId, tall]) => (
        <div key={sessionId} className="flex flex-col gap-2">
          <span className="text-sm text-po-dim">{caption}</span>
          <div
            className={`flex ${tall ? 'h-[560px]' : 'h-[360px]'} ${narrow ? 'w-[390px]' : 'w-[1000px]'} flex-col rounded-md border border-po-border bg-po-bg`}
          >
            <RunnersPanel {...props(sessionId)} />
          </div>
        </div>
      ))}
    </div>
  );
}

export const Playground = { render: () => <Frames narrow={false} /> };
export const Narrow = { render: () => <Frames narrow /> };

/** Opens the Stop all confirmation through its real button, since a screenshot cannot click. */
function OpenStopAll() {
  useEffect(() => {
    document.querySelector<HTMLElement>('[data-testid="runners-panel-stop-all"]')?.click();
  }, []);
  return (
    <div className="flex h-[560px] w-[1000px] flex-col rounded-md border border-po-border bg-po-bg">
      <RunnersPanel {...props(SESSION_ID)} />
    </div>
  );
}

export const StopAllConfirm = { render: () => <OpenStopAll /> };

import { useState, type ReactNode } from 'react';

import type { WorktreeView } from '../../../../../types/webWorktrees';
import { DiffActivityView } from '../fill/_components/DiffActivitySection';
import { WorktreeCreateView } from '../fill/_components/WorktreeCreateDialog';
import { WorktreesActivityView } from '../fill/_components/WorktreesActivitySection';
import { RunWorktreeToolMessageView } from '../tool/_components/RunWorktreeToolMessage';
import { WorktreesPanelView } from './WorktreesPanel';

const worktrees: WorktreeView[] = [
  {
    id: 'a1b2c3d4',
    branch: 'wt/fix-auth',
    path: '~/.po/git/worktrees/fix-auth',
    sessionId: 's7',
    orphaned: false,
    unowned: false,
  },
  {
    id: 'b2c3d4e5',
    branch: 'wt/session-handoff',
    path: '~/.po/git/worktrees/session-handoff',
    sessionId: null,
    orphaned: false,
    unowned: false,
  },
  {
    id: 'e5f6a7b8',
    branch: 'wt/split-hub',
    path: '~/.po/git/worktrees/split-hub',
    sessionId: null,
    orphaned: true,
    unowned: false,
  },
  {
    id: 'c9d0e1f2',
    branch: 'wt/retry-queue',
    path: '~/.po/git/worktrees/retry-queue',
    sessionId: null,
    orphaned: false,
    unowned: true,
  },
];

function State({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-po-dim">{caption}</p>
      {children}
    </section>
  );
}

function PanelView({ empty = false }: { empty?: boolean }) {
  const [creating, setCreating] = useState(false);
  const [branch, setBranch] = useState('wt/fix-auth');
  const [baseRef, setBaseRef] = useState('main');
  return (
    <WorktreesPanelView
      worktrees={empty ? [] : worktrees}
      onNew={() => setCreating(true)}
      form={
        creating ? (
          <WorktreeCreateView
            branch={branch}
            baseRef={baseRef}
            onBranchChange={setBranch}
            onBaseChange={setBaseRef}
            onCancel={() => setCreating(false)}
          />
        ) : undefined
      }
      startingIds={['b2c3d4e5']}
      closeErrorId="a1b2c3d4"
      error={empty ? undefined : 'The worktree has uncommitted changes.'}
      onClose={() => {}}
    />
  );
}
function CreateView({ state = 'ready' }: { state?: 'ready' | 'busy' | 'error' }) {
  return (
    <WorktreeCreateView
      branch="wt/fix-auth"
      baseRef="main"
      busy={state === 'busy'}
      error={state === 'error' ? 'Branch wt/fix-auth already has a worktree (a1b2c3d4).' : undefined}
    />
  );
}

function ActivityView() {
  return (
    <div className="flex w-84 flex-col gap-6">
      <State caption="Changes: added and removed">
        <ActivityChanges />
      </State>
      <State caption="Changes: clean">
        <ActivityChanges state="clean" />
      </State>
      <State caption="Changes: sync running">
        <ActivityChanges state="running" />
      </State>
      <State caption="Changes: awaiting first report">
        <ActivityChanges state="unknown" />
      </State>
      <State caption="Worktrees: idle">
        <WorktreesActivityView worktrees={[]} onCreate={() => {}} />
      </State>
      <State caption="Worktrees: active and worth a look">
        <WorktreesActivityView
          worktrees={[
            ...worktrees,
            { ...worktrees[2], id: 'long', branch: 'wt/a-very-long-branch-name-that-should-truncate' },
          ]}
          startingIds={['b2c3d4e5']}
        />
      </State>
    </div>
  );
}

function ActivityChanges({ state = 'changed' }: { state?: 'changed' | 'clean' | 'running' | 'unknown' }) {
  return (
    <DiffActivityView
      branch="feat/git"
      changes={
        state === 'unknown'
          ? undefined
          : {
              branch: 'feat/git',
              added: state === 'clean' ? 0 : 120,
              removed: state === 'clean' ? 0 : 34,
              files: state === 'clean' ? 0 : 4,
            }
      }
      pending={state === 'running' ? 'Pushing...' : undefined}
    />
  );
}
function ToolView({
  state,
  listing = false,
}: {
  state: 'running' | 'created' | 'closed' | 'failed';
  listing?: boolean;
}) {
  return (
    <RunWorktreeToolMessageView
      action={listing ? 'list' : state === 'closed' || state === 'failed' ? 'close_worktree' : 'spawn_worktree'}
      subject={state === 'failed' ? 'a1b2c3d4' : 'wt/fix-auth'}
      running={state === 'running'}
      isError={state === 'failed'}
      defaultExpanded={listing}
      output={
        listing
          ? [
              '3 worktree(s):',
              ...[worktrees[0], ...worktrees.slice(2)].map(
                (w) => `${w.branch}  ${w.path}  ${w.orphaned ? 'orphaned' : w.unowned ? 'unowned' : 'Active'}`,
              ),
            ].join('\n')
          : state === 'failed'
            ? 'The worktree has uncommitted changes.'
            : state === 'running'
              ? 'Creating checkout and starting a session.'
              : state === 'closed'
                ? 'The checkout was removed.'
                : '~/.po/git/worktrees/fix-auth'
      }
    />
  );
}

function PanelBoard() {
  return (
    <div className="flex w-full max-w-lg flex-col gap-6">
      <State caption="Panel: working and needs a look">
        <PanelView />
      </State>
      <State caption="Panel: empty">
        <PanelView empty />
      </State>
    </div>
  );
}
function CreateBoard() {
  return (
    <div className="flex w-full max-w-md flex-col gap-6">
      <State caption="Create: ready">
        <CreateView />
      </State>
      <State caption="Create: in progress">
        <CreateView state="busy" />
      </State>
      <State caption="Create: branch validation">
        <CreateView state="error" />
      </State>
    </div>
  );
}
function ToolBoard() {
  return (
    <div className="flex w-full flex-col gap-6">
      <State caption="Tool: creating">
        <ToolView state="running" />
      </State>
      <State caption="Tool: created">
        <ToolView state="created" />
      </State>
      <State caption="Tool: closed">
        <ToolView state="closed" />
      </State>
      <State caption="Tool: close refused">
        <ToolView state="failed" />
      </State>
      <State caption="Tool: list details expanded">
        <ToolView state="created" listing />
      </State>
    </div>
  );
}
function Board() {
  return (
    <div className="min-h-screen bg-po-bg p-8 font-sans text-base text-po-text">
      <header className="mb-8">
        <h1 className="text-2xl font-semibold text-po-hi">Worktrees</h1>
        <p className="mt-2 text-sm text-po-dim">Separate checkouts, with a calm place for each state.</p>
      </header>
      <div className="flex items-start gap-8">
        <div className="w-112 shrink-0">
          <PanelBoard />
        </div>
        <div className="w-96 shrink-0">
          <CreateBoard />
        </div>
        <ActivityView />
        <div className="w-160 shrink-0">
          <ToolBoard />
        </div>
      </div>
    </div>
  );
}

const meta = { title: 'Git/Design/Worktrees', component: Board, tags: ['style-system'] };
export default meta;
export const Playground = { render: () => <Board /> };
export const Panel = {
  render: () => (
    <div className="bg-po-bg p-6 text-po-text">
      <PanelBoard />
    </div>
  ),
};
export const CreateDialog = {
  render: () => (
    <div className="bg-po-bg p-6 text-po-text">
      <CreateBoard />
    </div>
  ),
};
export const Activity = {
  render: () => (
    <div className="bg-po-bg p-6 text-po-text">
      <ActivityView />
    </div>
  ),
};
export const ToolMessage = {
  render: () => (
    <div className="max-w-3xl bg-po-bg p-6 text-po-text">
      <ToolBoard />
    </div>
  ),
};

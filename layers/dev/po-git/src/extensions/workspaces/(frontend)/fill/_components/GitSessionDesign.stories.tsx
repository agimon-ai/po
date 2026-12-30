import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { GitAuthView } from '../../../../../types/gitAuth';
import type { GitBranchesResponse } from '../../../../../types/gitSessions';
import { branchOptions, type NewSessionMode } from '../../_lib/newSessionForm';
import { GitAuthForm } from '../../repository-settings-panel/_components/GitAuthForm';
import { GitNewSessionDialogView } from './GitNewSessionDialog';

const BRANCHES: GitBranchesResponse = {
  repository: true,
  current: 'main',
  defaultBase: 'origin/main',
  local: [
    { name: 'main', checkedOutAt: '/Users/dev/workspace/po' },
    { name: 'feature/session-rail' },
    { name: 'fix/login-redirect' },
  ],
  remote: [{ remote: 'origin', name: 'release/0.2' }],
};

function Caption({ children }: { children: ReactNode }) {
  return <p className="mb-3 text-sm text-po-dim">{children}</p>;
}

function SessionDialog({
  initialMode = 'existing',
  busy = false,
  notRepository = false,
  error = false,
}: {
  initialMode?: NewSessionMode;
  busy?: boolean;
  notRepository?: boolean;
  error?: boolean;
}) {
  return (
    <GitNewSessionDialogView
      workspaceRoot="/Users/dev/workspace/po"
      branches={notRepository ? { repository: false, local: [], remote: [] } : BRANCHES}
      initialForm={{
        mode: initialMode,
        selected: branchOptions(BRANCHES, 'feature/session-rail')[0],
        // A failed create had a name typed in, so its Create button is live again.
        ...(error ? { newBranch: 'feature/my-change' } : {}),
      }}
      busy={busy}
      error={error ? 'The cockpit is unreachable. Your session has not been created.' : ''}
      onClose={() => undefined}
      onCreate={() => undefined}
    />
  );
}

const CONNECTIONS: { caption: string; saved: GitAuthView; refused?: boolean }[] = [
  { caption: "This machine's git", saved: { method: 'none' } },
  { caption: 'SSH key', saved: { method: 'ssh', ssh: { keyPath: '~/.ssh/id_ed25519' } } },
  {
    caption: 'HTTPS token saved',
    saved: { method: 'https', https: { host: 'github.com', username: 'vngo', hasToken: true } },
  },
  {
    caption: 'Token required',
    saved: { method: 'https', https: { host: 'github.com', username: 'vngo', hasToken: false } },
  },
  {
    caption: 'Save refused',
    saved: { method: 'https', https: { host: 'github.com', username: 'vngo', hasToken: true } },
    refused: true,
  },
];

function ConnectionPanel({ saved, refused = false }: { saved: GitAuthView; refused?: boolean }) {
  return (
    <SettingsPage className="rounded-lg border border-po-border bg-po-panel p-6">
      <SettingsHeader>
        <SettingsTitle>Git remote</SettingsTitle>
        <SettingsDescription>How this workspace's sessions reach the remote.</SettingsDescription>
      </SettingsHeader>
      <GitAuthForm
        saved={saved}
        saving={false}
        savedNotice={!refused && (saved.method !== 'https' || saved.https?.hasToken === true)}
        {...(refused ? { saveError: 'Confirm with your passkey to change credentials from this device.' } : {})}
        onSave={() => undefined}
      />
    </SettingsPage>
  );
}

function SessionBoard() {
  return (
    <div className="grid grid-cols-3 items-start gap-6">
      <div>
        <Caption>Existing branch</Caption>
        <SessionDialog />
      </div>
      <div>
        <Caption>New branch</Caption>
        <SessionDialog initialMode="new" />
      </div>
      <div>
        <Caption>No branch</Caption>
        <SessionDialog initialMode="plain" />
      </div>
      <div>
        <Caption>Creating a worktree</Caption>
        <SessionDialog initialMode="new" busy />
      </div>
      <div>
        <Caption>Not a repository</Caption>
        <SessionDialog notRepository />
      </div>
      <div>
        <Caption>Creation failed</Caption>
        <SessionDialog initialMode="new" error />
      </div>
    </div>
  );
}
function ConnectionBoard() {
  return (
    <div className="grid grid-cols-3 items-start gap-6">
      {CONNECTIONS.map((state) => (
        <div key={state.caption}>
          <Caption>{state.caption}</Caption>
          <ConnectionPanel saved={state.saved} refused={state.refused} />
        </div>
      ))}
    </div>
  );
}
function Board() {
  return (
    <main className="flex flex-col gap-10 bg-po-bg p-8 text-po-text">
      <section>
        <h2 className="mb-5 text-2xl font-semibold text-po-hi">New session</h2>
        <SessionBoard />
      </section>
      <section>
        <h2 className="mb-5 text-2xl font-semibold text-po-hi">Git connection</h2>
        <ConnectionBoard />
      </section>
    </main>
  );
}
const meta = {
  title: 'Git/Design/New session and connection',
  component: Board,
  tags: ['style-system'],
};
export default meta;
export const Playground = { render: () => <Board /> };
export const NewSession = {
  render: () => (
    <main className="bg-po-bg p-8 text-po-text">
      <SessionBoard />
    </main>
  ),
};
export const Connection = {
  render: () => (
    <main className="bg-po-bg p-8 text-po-text">
      <ConnectionBoard />
    </main>
  ),
};

import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { storyTheme } from '../../components/Story.fixture.tsx';
import { SessionSharingView, type SharingForm } from './SessionSharingView';

type State = 'ready' | 'empty' | 'loading' | 'saving' | 'failure' | 'viewer' | 'inherited';
const teammates = [
  { subject: 'ari', name: 'Ari Patel', email: 'ari@example.com' },
  { subject: 'jules', name: 'Jules Nguyen', email: 'jules@example.com' },
  { subject: 'mina', name: 'Mina Ali', email: 'mina@example.com' },
];

/** Deterministic approved fixture. The real View runs no account or sharing requests. */
function SharingTarget({
  state = 'ready',
  team = false,
  dark = false,
}: {
  state?: State;
  team?: boolean;
  dark?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState<SharingForm>({
    visibility: team ? 'team' : 'private',
    grants: { ari: 'view', jules: 'interact' },
  });
  const theme = storyTheme(dark ? 'dark' : 'light');
  const readOnly = state === 'viewer' || state === 'inherited';
  const owner = { subject: 'maya', name: 'Maya Chen', email: 'maya@example.com', you: !readOnly };
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 text-po-text" style={theme}>
      <Button onClick={() => setOpen(true)}>Share session…</Button>
      <SessionSharingView
        open={open}
        sessionName="Website refresh"
        hostName="Studio Mac"
        teamName="Studio Team"
        owner={owner}
        people={[owner, ...(state === 'empty' ? [] : teammates)]}
        draft={draft}
        loading={state === 'loading'}
        saving={state === 'saving'}
        readOnly={readOnly}
        inheritedFrom={state === 'inherited' ? 'Website refresh' : undefined}
        error={
          state === 'failure' ? 'Could not confirm these changes. Your edits are still here. Try again.' : undefined
        }
        style={theme}
        onDraft={setDraft}
        onClose={() => setOpen(false)}
        onSave={() => undefined}
      />
    </div>
  );
}

export const meta = {
  title: 'Web/Sessions/SessionSharing',
  component: SharingTarget,
  tags: ['style-system', 'mockup'],
};
export default meta;
export const Playground = { render: () => <SharingTarget /> };
export const TeamCanView = { render: () => <SharingTarget team /> };
export const Dark = { render: () => <SharingTarget dark /> };
export const Loading = { render: () => <SharingTarget state="loading" /> };
export const Saving = { render: () => <SharingTarget state="saving" /> };
export const Failure = { render: () => <SharingTarget state="failure" /> };
export const NoTeammates = { render: () => <SharingTarget state="empty" /> };
export const ViewOnly = { render: () => <SharingTarget state="viewer" /> };
export const Inherited = { render: () => <SharingTarget state="inherited" /> };

const resolutions = [
  ['Personal profile', 'Maya', 'Private to you · Creation-bound, live-resolved, non-switchable'],
  ['Organization profile', 'Reviewer · v3', 'Shared with Acme Cloud (12 members) · Version-pinned'],
  ['No profile (explicit)', 'No profile', 'Shared with Acme Cloud (12 members)'],
  ['Workspace default (inherited)', 'Reviewer · v3', 'Shared with Acme Cloud (12 members) · Version-pinned'],
] as const;
function AudienceTarget({ initial, scheme }: { initial: 'create' | 'shift' | 'node'; scheme: 'light' | 'dark' }) {
  const node = initial === 'node';
  const [shifted, setShifted] = useState(initial === 'shift');
  const [choice, choose] = useState(3);
  const [grant, setGrant] = useState('Can view');
  const [done, finish] = useState(false);
  const [, profile, audience] = resolutions[choice]!;
  return (
    <main style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-hi">
      <section className="mx-auto max-w-lg space-y-4 rounded-xl border border-po-border bg-po-panel p-5">
        <header>
          <p className="text-sm text-po-dim">{node ? 'Mini Studio · Launch checklist' : 'Acme Cloud · Launch'}</p>
          <h1 className="mt-1 text-xl font-semibold">{node ? 'Share session' : 'New session'}</h1>
        </header>
        {node ? (
          <label className="flex flex-wrap items-center justify-between gap-3 border-y border-po-border-soft py-4">
            Priya Shah
            <select
              className="rounded-md border border-po-border bg-po-bg p-2"
              value={grant}
              disabled={done}
              onChange={(event) => setGrant(event.target.value)}
            >
              <option>Can view</option>
              <option>Can interact</option>
            </select>
          </label>
        ) : (
          <>
            <fieldset disabled={done || shifted}>
              <legend className="mb-2 font-semibold">Assistant profile</legend>
              {resolutions.map(([label, name], i) => (
                <label
                  key={label}
                  className="flex cursor-pointer items-center gap-3 border-t border-po-border-soft py-3"
                >
                  <input type="radio" name="profile" checked={choice === i} onChange={() => choose(i)} />
                  <span className="flex-1">{label}</span>
                  <span className="text-sm text-po-dim">{name}</span>
                </label>
              ))}
            </fieldset>
            {shifted && (
              <p role="alert" className="text-po-red">
                Nothing created. The workspace default changed from Maya (private) to Reviewer v3 (shared). Review the
                new profile and audience.
              </p>
            )}
            <div aria-live="polite" className="space-y-1 rounded-lg bg-po-tint-green p-4">
              <p className="text-sm text-po-green">Resolved by Acme Cloud · {profile}</p>
              <p>{audience}</p>
            </div>
          </>
        )}
        {(node || choice !== 0) && (
          <p className="text-sm text-po-dim">
            Anyone who gains access can see earlier assistant messages, People-only notes and attachments.
          </p>
        )}
        <footer className="flex justify-end">
          {done ? (
            <p role="status">{node ? 'Shared with Priya Shah · ' + grant : 'Session created · ' + profile}</p>
          ) : shifted ? (
            <Button variant="primary" onClick={() => setShifted(false)}>
              Accept updated preview
            </Button>
          ) : (
            <Button variant="primary" onClick={() => finish(true)}>
              {node ? 'Share with Priya' : 'Create session'}
            </Button>
          )}
        </footer>
      </section>
    </main>
  );
}
export const CloudCreateAudiencePreview = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="create" scheme="light" />,
};
export const CloudCreateAudiencePreviewDark = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="create" scheme="dark" />,
};
export const CloudCreateAudienceShiftedError = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="shift" scheme="light" />,
};
export const CloudCreateAudienceShiftedErrorDark = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="shift" scheme="dark" />,
};
export const NodeShareWithHistoryDisclosure = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="node" scheme="light" />,
};
export const NodeShareWithHistoryDisclosureDark = {
  tags: ['mockup'],
  render: () => <AudienceTarget initial="node" scheme="dark" />,
};

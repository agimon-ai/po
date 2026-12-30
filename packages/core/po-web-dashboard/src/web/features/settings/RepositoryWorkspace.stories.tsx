import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
  Panel,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { settingsSection } from '../../lib/settingsSections.ts';
import { RepositoryWorkspace } from './RepositoryWorkspace.tsx';
import { seedPairedScopeStory, seedSettingsStory } from './settings.fixture.ts';

const meta = { title: 'Web/RepositoryWorkspace', component: RepositoryWorkspace, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <RepositoryWorkspace current={settingsSection('repositories')!} initialRepositoryId="story-workspace" />
      </StoryFrame>
    );
  },
};

export const NoRepositories = {
  render: () => {
    seedSettingsStory({ 'GET /api/settings/repositories': { repositories: [] } });
    return (
      <StoryFrame>
        <RepositoryWorkspace current={settingsSection('repositories')!} />
      </StoryFrame>
    );
  },
};

/** The workspace copy of a paired page: the scope switch above it returns to the host page. */
export const PairedScope = {
  tags: ['mockup'],
  render: () => {
    seedPairedScopeStory();
    return (
      <StoryFrame>
        <RepositoryWorkspace current={settingsSection('repository-voice')!} initialRepositoryId="story-workspace" />
      </StoryFrame>
    );
  },
};

function CoordinationSettings({ state }: { state: 'blocked' | 'sandboxed' | 'denied' }) {
  const [review, setReview] = useState(false);
  const [cleared, setCleared] = useState(false);
  return (
    <main className="mx-auto min-h-screen max-w-3xl bg-po-bg p-6">
      <Panel className="grid justify-items-start gap-3 p-4">
        <h2 className="font-semibold">{review ? 'Review on Studio Mac' : 'Coordination'}</h2>
        {state === 'denied' ? <p>Only the host owner can review or clear the repository approval.</p> : null}
        {state === 'sandboxed' ? (
          <p>Run in container excludes this workspace from repository reporting. The saved approval is kept.</p>
        ) : null}
        {state === 'blocked' && !review ? (
          <>
            <p>Clear Platform’s repository approval before removing this workspace.</p>
            <Button className="min-h-11" onClick={() => setReview(true)}>
              Review on Studio Mac
            </Button>
          </>
        ) : null}
        {review && !cleared ? (
          <Dialog>
            <DialogTrigger asChild>
              <Button className="min-h-11">Clear repository approval</Button>
            </DialogTrigger>
            <DialogContent>
              <DialogTitle>Clear repository approval?</DialogTitle>
              <DialogDescription>No workspace or session will be deleted.</DialogDescription>
              <ul>
                <li>
                  <code>ws_build_01</code> reports to Home.
                </li>
                <li>
                  <code>ws_legacy_03</code> reports to Home.
                </li>
              </ul>
              <DialogFooter>
                <DialogClose asChild>
                  <Button className="min-h-11">Cancel</Button>
                </DialogClose>
                <DialogClose asChild>
                  <Button className="min-h-11" variant="danger" onClick={() => setCleared(true)}>
                    Confirm clear approval
                  </Button>
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : null}
        {cleared ? <p role="status">Repository approval cleared. Platform is still here.</p> : null}
      </Panel>
    </main>
  );
}

export const CoordinationBlockedRemoval = { tags: ['mockup'], render: () => <CoordinationSettings state="blocked" /> };
export const CoordinationSandboxed = { tags: ['mockup'], render: () => <CoordinationSettings state="sandboxed" /> };
export const CoordinationOwnerDenied = { tags: ['mockup'], render: () => <CoordinationSettings state="denied" /> };

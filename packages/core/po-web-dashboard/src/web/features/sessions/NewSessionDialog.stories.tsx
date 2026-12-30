import { useState } from 'react';

import { StoryFrame, STORY_WORKSPACE_ID } from '../../components/Story.fixture.tsx';
import { NewSessionDialog, NewSessionDialogView } from './NewSessionDialog.tsx';

const meta = { title: 'Web/Sessions/NewSessionDialog', component: NewSessionDialog, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => (
    <StoryFrame>
      <NewSessionDialog
        workspaceId={STORY_WORKSPACE_ID}
        workspaceRoot="/workspace/po/a-long-repository-directory-for-component-review"
        onClose={() => undefined}
      />
    </StoryFrame>
  ),
};

/** The approved composition now exercises the same pure form production renders. */
function WorkspaceFreeTarget({ pending = false, error = '' }: { pending?: boolean; error?: string }) {
  const [name, setName] = useState('');
  return (
    <StoryFrame>
      <NewSessionDialogView
        name={name}
        error={error}
        busy={pending}
        onName={setName}
        onCreate={() => undefined}
        onClose={() => undefined}
      />
    </StoryFrame>
  );
}
export const WorkspaceFree = { render: () => <WorkspaceFreeTarget /> };
export const WorkspaceFreePending = { render: () => <WorkspaceFreeTarget pending /> };
export const WorkspaceFreeError = {
  render: () => <WorkspaceFreeTarget error="The session could not be created. Try again." />,
};

/** A workspace target with the launch profile picker, nothing chosen yet. */
function WorkspaceWithProfiles({
  status = 'ready',
  initial,
}: {
  status?: 'loading' | 'ready' | 'unavailable';
  initial?: string | null;
}) {
  const [name, setName] = useState('');
  const [profile, setProfile] = useState<string | null | undefined>(initial);
  return (
    <StoryFrame>
      <NewSessionDialogView
        workspaceRoot="/workspace/po"
        name={name}
        error=""
        busy={false}
        profilePicker={{
          status,
          value: profile,
          onChange: setProfile,
          profiles:
            status === 'loading'
              ? []
              : [
                  { name: 'work', sourceId: 'files' },
                  { name: 'alex', identity: { name: 'Alex at Acme' }, sourceId: 'directory' },
                ],
        }}
        onName={setName}
        onCreate={() => undefined}
        onClose={() => undefined}
      />
    </StoryFrame>
  );
}
export const WithProfilePicker = { render: () => <WorkspaceWithProfiles /> };
export const WithProfileLoading = { render: () => <WorkspaceWithProfiles status="loading" /> };
export const WithProfileUnavailable = { render: () => <WorkspaceWithProfiles status="unavailable" /> };
export const WithProfileChosen = { render: () => <WorkspaceWithProfiles initial="alex" /> };

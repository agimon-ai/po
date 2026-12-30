import { StoryFrame } from '../../components/Story.fixture.tsx';
import { sealedHttpSession } from '../../lib/sealedSession.ts';
import { settingsSection } from '../../lib/settingsSections.ts';
import { RepositorySettings } from './RepositorySettings.tsx';
import { RepositoryWorkspace } from './RepositoryWorkspace.tsx';
import { seedSettingsStory, repository } from './settings.fixture.ts';

const meta = { title: 'Web/RepositorySettings', component: RepositorySettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <RepositorySettings repository={repository} />
      </StoryFrame>
    );
  },
};

export const NoRepository = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <RepositorySettings repository={null} />
      </StoryFrame>
    );
  },
};

/** The computer cannot be reached: a neutral state, not an error and not an empty list. */
export const OfflineWorkspace = {
  render: () => {
    seedSettingsStory();
    const answer = sealedHttpSession.fetch.bind(sealedHttpSession);
    sealedHttpSession.fetch = (input, init) =>
      input.includes('/api/settings/repositories')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : answer(input, init);
    return (
      <StoryFrame>
        <RepositoryWorkspace current={settingsSection('repositories')!} />
      </StoryFrame>
    );
  },
};

/** The computer answered with an error: a retryable failure. */
export const LoadFailedWorkspace = {
  render: () => {
    seedSettingsStory({
      'GET /api/settings/repositories': Response.json(
        { error: 'The workspace list could not be read.' },
        { status: 500 },
      ),
    });
    return (
      <StoryFrame>
        <RepositoryWorkspace current={settingsSection('repositories')!} />
      </StoryFrame>
    );
  },
};

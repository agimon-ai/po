import { sessionStoreFor } from '@agimon-ai/po-web-dashboard';
import { STORY_SESSION_ID, StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

export function DeskStoryFrame({ children, dark }: { children: ReactNode; dark: boolean }) {
  return (
    <StoryFrame path={'/session/' + STORY_SESSION_ID} className="min-h-screen w-screen">
      <div
        data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
        style={storyTheme(dark ? 'dark' : 'light')}
        className="min-h-screen bg-po-rail text-po-text pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11"
      >
        {children}
      </div>
    </StoryFrame>
  );
}

export const transcripts = {
  Kira: [
    'How does the phone layout look?',
    'The title now wraps above the preview. I checked both themes at 390 pixels.',
  ],
  Tuck: ['Check the links in the field guide.', 'All twelve links work. The map still needs a caption.'],
  Moth: ['Compare the two cover sketches.', 'The second sketch leaves more room for the title.'],
};

// Story substitute for watchDashboardTranscriptReadOnly. Only populate the local
// transcript store, never bind delivery or connect a session to the host.
export function watchFixtureTranscript(id: string) {
  const page = Object.entries(transcripts).find(([name]) => name === id)?.[1];
  if (!page) throw new Error('No local transcript for ' + id);
  const store = sessionStoreFor(id);
  const { entries, profileIdentity } = store.state;
  store.setState((state) => ({
    ...state,
    profileIdentity: { profile: id.toLowerCase(), name: id },
    entries: [
      { kind: 'user', id: 'question', text: page[0] },
      { kind: 'assistant', id: 'answer', text: page[1], thinking: '', streaming: false },
    ],
  }));
  return () => store.setState((state) => ({ ...state, entries, profileIdentity }));
}

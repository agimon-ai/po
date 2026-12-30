import { Markdown } from '@agimon-ai/po-web-components';

import { sessionFileUrl } from '../../../types/media.ts';
import { mockStoryRequests, seedStorySession, STORY_SESSION_ID, StoryFrame } from '../../components/Story.fixture.tsx';
import { MessageMarkdown } from './MessageMarkdown.tsx';

const markdown = [
  '# Component review',
  'Readable **emphasis**, _secondary text_, and an inline `src/components/Button.tsx` path.',
  '> Keep the existing behavior while correcting the visual drift.',
  '- Normal and empty states\n- Long labels and narrow layouts',
  '| Component | Status |\n| --- | --- |\n| Button | Reviewed |\n| Dialog | Reviewed |',
  '```tsx\n<Button variant="primary">Continue</Button>\n```',
  '[Open the component](src/components/Button.tsx)',
].join('\n\n');
const meta = { title: 'Web/Session/MessageMarkdown', component: MessageMarkdown, tags: ['style-system'] };
export default meta;
export const Playground = {
  render: () => (
    <StoryFrame>
      <MessageMarkdown sessionId="story-session" text={markdown} onFileLink={() => () => undefined} />
    </StoryFrame>
  ),
};

/* mockup: resolved inline paths carry a 12px kind icon (file, folder, Space, artifact); plain identifiers stay code. */
export const InlineReferenceKinds = {
  tags: ['mockup'],
  render: () => (
    <StoryFrame>
      <MessageMarkdown
        sessionId="story-session"
        text="The bug is at `packages/cli/po-cli/src/builders/server/runtime.ts:130`. Notes are in `visual-review/` and `space:personal/notes.md`, the plan is `artifact:visual-review/index.md`, and `useState` stays plain."
        onFileLink={(path) => (path === 'useState' ? undefined : () => undefined)}
      />
    </StoryFrame>
  ),
};

export const ArtifactLink = {
  render: () => (
    <StoryFrame>
      <MessageMarkdown
        sessionId={STORY_SESSION_ID}
        text="[Acceptance evidence](@artifact:live-scripts-acceptance/README.md). Promotion and fresh-session import remain open."
        onFileLink={(path) => (path === 'artifact:live-scripts-acceptance/README.md' ? () => undefined : undefined)}
      />
    </StoryFrame>
  ),
};
const IMAGE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="green"/><path d="M20 70L60 25L100 60L140 20" fill="none" stroke="white" stroke-width="5"/></svg>';
const loadImage = async (path: string) => {
  if (path === 'missing.png') throw new Error('Image is outside the session.');
  const url = URL.createObjectURL(new Blob([IMAGE], { type: 'image/svg+xml' }));
  return { url, dispose: () => URL.revokeObjectURL(url) };
};
export const SessionImages = {
  render: () => (
    <StoryFrame>
      <Markdown
        text={'![Loaded session image](pic.png)\n\n![Unavailable session image](missing.png)'}
        loadImage={loadImage}
      />
    </StoryFrame>
  ),
};

export const ArtifactImages = {
  render: () => {
    seedStorySession();
    mockStoryRequests({
      [`GET ${sessionFileUrl(STORY_SESSION_ID, 'artifact:generated-images/concept one.svg')}`]: new Response(IMAGE, {
        headers: { 'Content-Type': 'image/svg+xml' },
      }),
      [`GET ${sessionFileUrl(STORY_SESSION_ID, 'artifact:missing.svg')}`]: new Response(null, { status: 404 }),
    });
    return (
      <StoryFrame>
        <MessageMarkdown
          sessionId={STORY_SESSION_ID}
          text={[
            '![Mention artifact image](@artifact:generated-images/concept%20one.svg)',
            '![Canonical artifact image](artifact:generated-images/concept%20one.svg)',
            '![Missing artifact image](@artifact:missing.svg)',
          ].join('\n\n')}
          onFileLink={() => undefined}
        />
      </StoryFrame>
    );
  },
};

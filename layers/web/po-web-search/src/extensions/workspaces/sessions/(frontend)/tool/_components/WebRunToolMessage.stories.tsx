import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { WebRunToolMessage } from './WebRunToolMessage';

// Deterministic fixtures, no subscription call or remote assets.
const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({
    toolName: 'web_run',
    args: { search_query: [{ q: 'Po design system jade tokens' }] },
    ...overrides,
  }).props;

const text = (value: string) => [{ type: 'text', text: value }];
const sources = [
  { url: 'https://example.com/docs/tokens', title: 'Design tokens reference' },
  { url: 'https://docs.example.org/guide/colour' },
];

const meta = {
  title: 'WebSearch/WebRunToolMessage',
  component: WebRunToolMessage,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <WebRunToolMessage {...props({ running: true })} defaultExpanded />
      <WebRunToolMessage
        {...props({
          args: { search_query: [{ q: 'Po design system jade tokens' }, { q: 'Po rose role' }] },
          result: {
            content: text('Jade marks Po’s own work. Rose marks the person’s preferences.'),
            details: { access: 'cached', sharedConversation: false, sources },
          },
        })}
        defaultExpanded
      />
      <WebRunToolMessage
        {...props({
          args: { open: [{ ref_id: 'https://example.com/docs/tokens' }] },
          result: {
            content: text('Design tokens reference: colour roles, type scale, radius scale.'),
            details: { access: 'live', sharedConversation: true, sources: sources.slice(0, 1) },
          },
        })}
      />
      <WebRunToolMessage
        {...props({
          args: { find: [{ ref_id: 'https://example.com/docs/tokens', pattern: 'rose' }] },
          result: {
            content: text('No matches.'),
            details: { access: 'indexed', sharedConversation: false, sources: [] },
          },
        })}
        defaultExpanded
      />
      <WebRunToolMessage
        {...props({
          isError: true,
          result: {
            content: text('Web search needs a ChatGPT sign-in. Sign in to OpenAI Codex under Settings > Providers.'),
            details: null,
          },
        })}
        defaultExpanded
      />
      <WebRunToolMessage
        {...props({
          isError: true,
          result: { content: text('Web search quota reached. Try again in 30 seconds.'), details: null },
        })}
        defaultExpanded
      />
    </div>
  ),
};

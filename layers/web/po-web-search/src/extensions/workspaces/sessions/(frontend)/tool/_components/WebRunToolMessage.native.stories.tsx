import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, WebRunToolMessage.stories.tsx.
 * Deterministic fixtures, no subscription call or remote assets.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { WebRunToolMessage } from './WebRunToolMessage.native';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({
    toolName: 'web_run',
    args: { search_query: [{ q: 'Po design system jade tokens' }] },
    ...overrides,
  }).props;

const text = (value: string) => [{ type: 'text', text: value }];
const sources = [
  { url: 'https://example.com/docs/tokens', title: 'Design tokens reference' },
  {
    url: 'https://www.designsystems.example.net/articles/colour',
    title: 'Naming colour roles by what they mean, not how they look',
  },
  { url: 'https://docs.example.org/guide/colour' },
];
const ANSWER = [
  'Jade marks Po’s own work. Rose marks the person’s preferences and gentle asks, never urgency.',
  'Red is kept for real failures only.',
].join('\n');

/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (node as { querySelector?: (selector: string) => { click(): void } | null } | null)
    ?.querySelector?.('[role="button"]')
    ?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <View style={styles.state} {...(open ? { ref: openCard } : {})}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="collapsed · the default">
            <WebRunToolMessage
              {...props({
                args: { open: [{ ref_id: 'https://example.com/docs/tokens' }] },
                result: {
                  content: text('Design tokens reference: colour roles, type scale, radius scale.'),
                  details: { access: 'live', sharedConversation: true, sources: sources.slice(0, 1) },
                },
              })}
            />
          </State>
          <State caption="running" open>
            <WebRunToolMessage {...props({ running: true })} />
          </State>
          <State caption="expanded · answer with cited sources" open>
            <WebRunToolMessage
              {...props({
                args: { search_query: [{ q: 'Po design system jade tokens' }, { q: 'Po rose role' }] },
                result: {
                  content: text(ANSWER),
                  details: { access: 'cached', sharedConversation: false, sources },
                },
              })}
            />
          </State>
          <State caption="expanded · find, no matches" open>
            <WebRunToolMessage
              {...props({
                args: { find: [{ ref_id: 'https://example.com/docs/tokens', pattern: 'rose' }] },
                result: {
                  content: text('No matches.'),
                  details: { access: 'indexed', sharedConversation: false, sources: [] },
                },
              })}
            />
          </State>
          <State caption="failed · needs a sign-in" open>
            <WebRunToolMessage
              {...props({
                isError: true,
                result: {
                  content: text(
                    'Web search needs a ChatGPT sign-in. Sign in to OpenAI Codex under Settings > Providers.',
                  ),
                  details: null,
                },
              })}
            />
          </State>
          <State caption="failed · quota reached" open>
            <WebRunToolMessage
              {...props({
                isError: true,
                result: { content: text('Web search quota reached. Try again in 30 seconds.'), details: null },
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/WebSearch/WebRunToolMessage',
  component: WebRunToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.bg },
  cards: { gap: theme.spacing(6), padding: theme.spacing(4) },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));

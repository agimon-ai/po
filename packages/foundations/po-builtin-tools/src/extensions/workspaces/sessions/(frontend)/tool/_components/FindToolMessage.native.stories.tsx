import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, FindToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { FindToolMessage } from './FindToolMessage.native';

const DIR = 'src/extensions/workspaces/sessions/(frontend)/tool';

/** What Pi's find returns: paths relative to the searched folder, one per line. */
const MATCHES = [
  '_components/FindToolMessage.tsx',
  '_components/FindToolMessage.native.tsx',
  '_components/ListingBody.tsx',
  '_components/LsToolMessage.tsx',
  '_components/WriteToolMessage.tsx',
  '_lib/builtinToolView.ts',
].join('\n');

const result = (details: unknown = null) => ({ content: [{ type: 'text', text: MATCHES }], details });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'find', ...overrides }).props;

const args = { pattern: '**/*.ts*', path: DIR };

/* Opens the card from a mount ref so the screenshot shows the body; see LsToolMessage.native.stories. */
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
            <FindToolMessage {...props({ args, result: result(), output: MATCHES })} />
          </State>
          <State caption="running" open>
            <FindToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="complete" open>
            <FindToolMessage {...props({ args, result: result(), output: MATCHES })} />
          </State>
          <State caption="complete · result limit reached" open>
            <FindToolMessage
              {...props({ args: { ...args, limit: 6 }, result: result({ resultLimitReached: 6 }), output: MATCHES })}
            />
          </State>
          <State caption="failed" open>
            <FindToolMessage
              {...props({
                args: { pattern: '[unclosed', path: DIR },
                result: { content: [{ type: 'text', text: 'invalid regex: missing ]' }], details: null },
                output: 'invalid regex: missing ]',
                isError: true,
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Ui/FindToolMessage',
  component: FindToolMessage,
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

import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, LsToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { LsToolMessage } from './LsToolMessage.native';

const ENTRIES = ['components/', 'lib/', 'stores/', 'index.ts', 'plugin.ts', 'toolRenderers.ts'].join('\n');

const result = (details: unknown = null) => ({ content: [{ type: 'text', text: ENTRIES }], details });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'ls', ...overrides }).props;

const args = { path: 'src/extensions/workspaces/sessions/(frontend)/tool' };

/*
 * The renderer only takes a screenshot, so a collapsed card would hide every
 * body. The story renders through react-native-web, where the header is a DOM
 * button; clicking it from a mount ref puts the body in the shot.
 */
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
            <LsToolMessage {...props({ args, result: result(), output: ENTRIES })} />
          </State>
          <State caption="running" open>
            <LsToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="complete" open>
            <LsToolMessage {...props({ args, result: result(), output: ENTRIES })} />
          </State>
          <State caption="complete · entry limit reached" open>
            <LsToolMessage
              {...props({ args: { ...args, limit: 6 }, result: result({ entryLimitReached: 6 }), output: ENTRIES })}
            />
          </State>
          <State caption="failed" open>
            <LsToolMessage
              {...props({
                args: { path: 'src/nowhere' },
                result: { content: [{ type: 'text', text: 'ENOENT: no such directory' }], details: null },
                output: 'ENOENT: no such directory',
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
  title: 'Native/Ui/LsToolMessage',
  component: LsToolMessage,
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

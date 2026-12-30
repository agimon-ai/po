import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, WriteToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { WriteToolMessage } from './WriteToolMessage.native';

/** Past the ten-line collapsed budget, so the preview reports what it hid. */
const CONTENT = [
  "import { clsx, type ClassValue } from 'clsx';",
  "import { twMerge } from 'tailwind-merge';",
  '',
  '/** The one class merger every component uses. */',
  'export function cn(...inputs: ClassValue[]) {',
  '  return twMerge(clsx(inputs));',
  '}',
  '',
  'export function cx(...inputs: ClassValue[]) {',
  '  return clsx(inputs);',
  '}',
  '',
  'export const noop = () => undefined;',
].join('\n');

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'write', ...overrides }).props;

const args = { path: 'src/lib/cn.ts', content: CONTENT };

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
            <WriteToolMessage {...props({ args, result: { content: [], details: null } })} />
          </State>
          <State caption="running · preview so far" open>
            <WriteToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="complete · ten of thirteen lines" open>
            <WriteToolMessage {...props({ args, result: { content: [], details: null } })} />
          </State>
          <State caption="failed" open>
            <WriteToolMessage
              {...props({
                args,
                result: { content: [{ type: 'text', text: 'EACCES: permission denied' }], details: null },
                output: 'EACCES: permission denied',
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
  title: 'Native/Ui/WriteToolMessage',
  component: WriteToolMessage,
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

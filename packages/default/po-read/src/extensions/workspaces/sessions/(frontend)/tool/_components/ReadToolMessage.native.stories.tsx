import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story. Dark only: the light scheme waits on approval of this one.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ReadToolMessage } from './ReadToolMessage.native';

const OUTPUT = [
  '@file src/lib/cn.ts#a1b2c3d4',
  "1#axh|import { clsx, type ClassValue } from 'clsx';",
  "2#zyb|import { twMerge } from 'tailwind-merge';",
  '3#rew|',
  '4#nsj|export function cn(...inputs: ClassValue[]) {',
  '5#usq|  return twMerge(clsx(inputs));',
  '6#eky|}',
].join('\n');

const result = { content: [{ type: 'text', text: OUTPUT }], details: null };

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'read', ...overrides }).props;

/*
 * The card is collapsed until someone taps it and the renderer only takes a
 * screenshot. The story renders through react-native-web, so the header is a
 * DOM button (role only: react-native-web drops accessibilityState) and clicking it from a mount ref puts the body in the shot.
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

function Cards() {
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="collapsed · the default">
            <ReadToolMessage {...props({ args: { path: 'src/lib/cn.ts' }, result, output: OUTPUT })} />
          </State>
          <State caption="running" open>
            <ReadToolMessage {...props({ args: { path: 'src/lib/cn.ts' }, running: true })} />
          </State>
          <State caption="complete" open>
            <ReadToolMessage {...props({ args: { path: 'src/lib/cn.ts' }, result, output: OUTPUT })} />
          </State>
          <State caption="complete · offset and limit in the heading" open>
            <ReadToolMessage
              {...props({ args: { path: 'src/lib/cn.ts', offset: 1, limit: 6 }, result, output: OUTPUT })}
            />
          </State>
          <State caption="failed" open>
            <ReadToolMessage
              {...props({
                args: { path: 'src/lib/missing.ts' },
                result: { content: [{ type: 'text', text: 'ENOENT: no such file or directory' }], details: null },
                output: 'ENOENT: no such file or directory',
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
  title: 'Native/Read/ReadToolMessage',
  component: ReadToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards /> };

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

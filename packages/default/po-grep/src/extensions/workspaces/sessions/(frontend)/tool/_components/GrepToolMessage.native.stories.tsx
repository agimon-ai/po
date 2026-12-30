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

import { GrepToolMessage } from './GrepToolMessage.native';

const MATCHES = [
  '@file src/lib/cn.ts#a1b2c3d4',
  '   3#rew|',
  '>> 4#nsj|export function cn(...inputs: ClassValue[]) {',
  '   5#usq|  return twMerge(clsx(inputs));',
  '@file src/lib/theme.ts#9f8e7d6c',
  '>> 12#pqr|export function cnTheme(name: string) {',
  '[2 matches in 2 files]',
].join('\n');

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'grep', ...overrides }).props;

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
            <GrepToolMessage
              {...props({ args: { pattern: 'export function cn', path: 'src/lib' }, result: text(MATCHES) })}
            />
          </State>
          <State caption="running" open>
            <GrepToolMessage {...props({ args: { pattern: 'export function cn' }, running: true })} />
          </State>
          <State caption="expanded · matches and context" open>
            <GrepToolMessage
              {...props({
                args: { pattern: 'export function cn', path: 'src/lib', glob: '*.ts', ignoreCase: true, limit: 20 },
                result: text(MATCHES),
              })}
            />
          </State>
          <State caption="expanded · nothing found" open>
            <GrepToolMessage {...props({ args: { pattern: 'zzzz', path: 'src' }, result: text('[no matches]') })} />
          </State>
          <State caption="failed" open>
            <GrepToolMessage
              {...props({
                args: { pattern: '(unclosed' },
                result: text('regex parse error: unclosed group'),
                output: 'regex parse error: unclosed group',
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
  title: 'Native/Grep/GrepToolMessage',
  component: GrepToolMessage,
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

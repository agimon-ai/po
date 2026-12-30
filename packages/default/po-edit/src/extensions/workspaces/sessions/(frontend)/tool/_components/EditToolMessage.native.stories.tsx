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

import { EditToolMessage } from './EditToolMessage.native';

// Pi's display diff: `+12 text`, `-12 text`, ` 12 text`, and an unnumbered
// elision between hunks.
const DIFF = [
  ' 1 import { clsx, type ClassValue } from "clsx";',
  ' 2 import { twMerge } from "tailwind-merge";',
  ' ... ',
  ' 5 export function cn(...inputs: ClassValue[]) {',
  '-6   return twMerge(clsx(inputs));',
  '+6   return twMerge(clsx(inputs), { cache: true });',
  ' 7 }',
].join('\n');

const LONG_DIFF = Array.from({ length: 30 }, (_, index) => `+${String(index + 1)} const row = ${String(index)};`).join(
  '\n',
);

const args = { path: 'src/lib/cn.ts', edits: [{ from: '5#usq', to: '6#eky' }] };

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'edit', ...overrides }).props;

function State({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <View style={styles.state}>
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
          <State caption="running">
            <EditToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="complete · banded diff rows">
            <EditToolMessage {...props({ args, result: { content: [], details: { diff: DIFF } } })} />
          </State>
          <State caption="complete · collapsed past 24 rows">
            <EditToolMessage
              {...props({
                args: { path: 'src/lib/rows.ts', edits: [{ from: '1#aaa', to: '30#zzz' }] },
                result: { content: [], details: { diff: LONG_DIFF } },
              })}
            />
          </State>
          <State caption="failed">
            <EditToolMessage
              {...props({
                args,
                result: { content: [{ type: 'text', text: 'anchor 5#usq no longer matches the file' }], details: null },
                output: 'anchor 5#usq no longer matches the file',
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
  title: 'Native/Edit/EditToolMessage',
  component: EditToolMessage,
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

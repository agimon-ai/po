/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The bar's states side by side, then the folder sheet in its own story,
 * because an open sheet covers the whole screen.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { RunnerCommandBarProps } from '../../../../../types/webRunners';
import { RunnerCommandBar } from './RunnerCommandBar.native';

const SESSION_DIRECTORY = '/Users/po/workspace/po';
const FOLDERS = [`${SESSION_DIRECTORY}/packages/web`, `${SESSION_DIRECTORY}/docs`];

type BarState = Pick<RunnerCommandBarProps, 'cwd' | 'problem' | 'defaultFolderOpen'> & { command?: string };

function Bar({ command: initialCommand = '', cwd: initialCwd, problem, defaultFolderOpen }: BarState) {
  const [command, setCommand] = useState(initialCommand);
  const [cwd, setCwd] = useState(initialCwd);
  return (
    <RunnerCommandBar
      command={command}
      onCommandChange={setCommand}
      cwd={cwd}
      onCwdChange={setCwd}
      sessionDirectory={SESSION_DIRECTORY}
      folders={FOLDERS}
      {...(problem === undefined ? {} : { problem })}
      {...(defaultFolderOpen === undefined ? {} : { defaultFolderOpen })}
      onLaunch={() => undefined}
    />
  );
}

function Phone({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <View style={styles.column}>
      <Text style={styles.caption}>{caption}</Text>
      <View style={styles.phone}>{children}</View>
    </View>
  );
}

const meta = {
  title: 'Native/Runner/RunnerCommandBar',
  component: RunnerCommandBar,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <Phone caption="1. Runs in the session directory">
          <Bar command="pnpm dev" cwd="" />
        </Phone>
        <Phone caption="2. Another folder picked">
          <Bar command="pnpm dev" cwd={`${SESSION_DIRECTORY}/packages/web`} />
        </Phone>
        <Phone caption="3. A folder that does not exist">
          <Bar command="pnpm dev" cwd="pkgs" problem="That folder does not exist: pkgs" />
        </Phone>
      </View>
    </PoNativeProvider>
  ),
};

export const FolderSheet = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Bar command="pnpm dev" cwd="" defaultFolderOpen />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sheet: { flexDirection: 'row', gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  column: { gap: theme.spacing(2) },
  caption: { color: theme.colors.dim, fontSize: theme.fontSize.sm },
  phone: {
    width: 390,
    padding: theme.spacing(4),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.bg,
  },
  screen: { width: 390, height: 720, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));

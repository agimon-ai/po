/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. The composition is the one the cockpit's Context panel shows in review, so the phone
 * and the desktop are compared against the same numbers.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ContextGroup } from '@agimon-ai/po-web-dashboard/core';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ContextFaceView } from './ContextFace';

const item = (owner: string, itemKind: 'tool' | 'skill', name: string, tokens: number, active = true) => ({
  owner,
  itemKind,
  name,
  tokens,
  active,
  source: 'extension' as const,
});

const ITEMS = [
  item('po-browse', 'skill', 'codemode-how-to-browse', 117),
  item('po-edit', 'tool', 'edit', 313, false),
  item('po-git', 'skill', 'codemode-how-to-git', 64),
  item('po-git', 'tool', 'run_worktree', 618),
  item('po-grep', 'tool', 'grep', 179),
  item('po-image-gen', 'tool', 'imagegen', 159),
  item('po-read', 'tool', 'read', 161),
  item('po-runner', 'tool', 'bash', 266),
  item('po-skill', 'tool', 'load_skill', 1143),
];
const GROUPS: ContextGroup[] = [
  {
    id: 'copilot',
    label: 'copilot',
    kind: 'preset',
    detail: '',
    items: ITEMS,
    tokens: ITEMS.reduce((sum, entry) => sum + (entry.active ? entry.tokens : 0), 0),
    inactiveTokens: 313,
  },
];

function Phone({ scheme, children }: { scheme: 'light' | 'dark'; children: ReactNode }) {
  // The native-app preset pins dark, so each review pins its theme here.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={frame.phone}>{children}</View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Components/Context face',
  component: ContextFaceView,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
const loaded = {
  groups: GROUPS,
  total: GROUPS[0]!.tokens,
  idle: 313,
  systemPrompt: { tokens: 2943, stage: 'base' as const },
};
export const Playground = {
  render: () => (
    <Phone scheme="light">
      <ContextFaceView {...loaded} />
    </Phone>
  ),
};
export const Dark = {
  render: () => (
    <Phone scheme="dark">
      <ContextFaceView {...loaded} />
    </Phone>
  ),
};
export const Empty = {
  render: () => (
    <Phone scheme="light">
      <ContextFaceView groups={[]} total={null} idle={0} />
    </Phone>
  ),
};

const frame = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, backgroundColor: theme.colors.rail },
}));

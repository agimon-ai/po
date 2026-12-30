import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { GitBranchesResponse } from '../../../../../types/gitSessions';
import type {} from '../../../../../types/unistyles.native';
import { branchOptions } from '../../_lib/newSessionForm';
import { GitNewSessionSheetView } from './GitNewSessionSheet.native';

const ROOT = '/Users/dev/workspace/po-studio';

// Presentation only: two checked-out branches, more free ones than the list shows at once, and a long name.
const BRANCHES: GitBranchesResponse = {
  repository: true,
  current: 'main',
  defaultBase: 'origin/main',
  local: [
    { name: 'main', checkedOutAt: ROOT },
    { name: 'wt/live-voice-bind', checkedOutAt: '/Users/dev/.po/git/worktrees/po-studio-live-voice-bind' },
    { name: 'feature/multi-hosts' },
    { name: 'fix/native-ui' },
    { name: 'worktree/test-wt-svc-1792907521174' },
    { name: 'worktree/test-wt-svc-orphan-and-retry-handling-1792907521174' },
  ],
  remote: [{ remote: 'origin', name: 'release/0.2' }],
};

function Phone({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.dim}>{caption}</Text>
      <View style={styles.phone}>{children}</View>
    </View>
  );
}

function Board({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme === 'light' ? 'light' : 'dark');
  const create = (): void => undefined;
  return (
    <PoNativeProvider>
      <View style={styles.board}>
        <Phone caption="Nothing picked yet">
          <GitNewSessionSheetView workspaceRoot={ROOT} branches={BRANCHES} onCreate={create} />
        </Phone>
        <Phone caption="Branch picked">
          <GitNewSessionSheetView
            workspaceRoot={ROOT}
            branches={BRANCHES}
            initialForm={{ selected: branchOptions(BRANCHES, 'fix/native-ui')[0] }}
            onCreate={create}
          />
        </Phone>
        <Phone caption="New branch, no name yet">
          <GitNewSessionSheetView
            workspaceRoot={ROOT}
            branches={BRANCHES}
            initialForm={{ mode: 'new' }}
            onCreate={create}
          />
        </Phone>
        <Phone caption="Reading branches">
          <GitNewSessionSheetView workspaceRoot={ROOT} branches={null} onCreate={create} />
        </Phone>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Git/GitNewSessionSheet (native)',
  component: Board,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Board /> };
// The native renderer pins Appearance to dark, so the light case sets Unistyles explicitly.
export const PlaygroundLight = { render: () => <Board scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  board: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  case: { width: 393, gap: theme.spacing(2) },
  phone: {
    width: 393,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
    overflow: 'hidden',
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));

function SparseTarget({
  scheme = 'dark',
  locked = false,
  plain = false,
  full = false,
}: {
  scheme?: 'light' | 'dark';
  locked?: boolean;
  plain?: boolean;
  full?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const branches: GitBranchesResponse = {
    ...BRANCHES,
    sparseProfiles: ['web', 'native'],
    ...(locked ? { defaultSparseProfile: 'web' } : {}),
  };
  return (
    <PoNativeProvider>
      <View style={styles.board}>
        <View style={styles.phone}>
          <GitNewSessionSheetView
            workspaceRoot={ROOT}
            branches={branches}
            sparseCheckout={branches}
            initialForm={{
              mode: plain ? 'plain' : 'new',
              newBranch: 'feature/sparse-picker',
              sparseProfile: full ? 'full' : 'native',
            }}
            onCreate={() => undefined}
          />
        </View>
      </View>
    </PoNativeProvider>
  );
}
export const SparseCheckout = { render: () => <SparseTarget /> };
export const SparseCheckoutLight = { render: () => <SparseTarget scheme="light" /> };
export const SparseCheckoutLocked = { render: () => <SparseTarget locked /> };
export const SparseCheckoutLockedLight = { render: () => <SparseTarget locked scheme="light" /> };
export const SparsePlainSession = { render: () => <SparseTarget plain /> };

export const SparseFullCheckout = { render: () => <SparseTarget full /> };

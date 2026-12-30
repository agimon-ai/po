import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useLayoutEffect } from 'react';

import type { GitBranchesResponse } from '../../../../../types/gitSessions';
import { branchOptions } from '../../_lib/newSessionForm';
import { GitNewSessionDialogView } from './GitNewSessionDialog';

const BRANCHES: GitBranchesResponse = {
  repository: true,
  current: 'main',
  defaultBase: 'origin/main',
  local: [
    { name: 'main', checkedOutAt: '/Users/dev/workspace/po' },
    { name: 'feature/session-rail' },
    { name: 'fix/login-redirect' },
  ],
  remote: [{ remote: 'origin', name: 'release/0.2' }],
};

const meta = {
  title: 'Git/GitNewSessionDialog',
  component: GitNewSessionDialogView,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="w-[480px] max-w-full p-4">
      <GitNewSessionDialogView
        workspaceRoot="/Users/dev/workspace/po"
        branches={BRANCHES}
        initialForm={{ selected: branchOptions(BRANCHES, 'feature/session-rail')[0] }}
        onClose={() => undefined}
        onCreate={() => undefined}
        onDeleteBranch={async () => true}
        onOpenBranchFolder={() => undefined}
      />
    </div>
  ),
};

/** A workspace that is not a git checkout offers only a plain session. */
export const NotARepository = {
  render: () => (
    <div className="w-[480px] max-w-full p-4">
      <GitNewSessionDialogView
        workspaceRoot="/Users/dev/workspace/po"
        branches={{ repository: false, local: [], remote: [] }}
        onClose={() => undefined}
        onCreate={() => undefined}
      />
    </div>
  ),
};

/** The same dialog with the launch profile picker, nothing chosen yet. */
export const WithProfilePicker = {
  render: () => (
    <div className="w-[480px] max-w-full p-4">
      <GitNewSessionDialogView
        workspaceRoot="/Users/dev/workspace/po"
        branches={BRANCHES}
        initialForm={{ selected: branchOptions(BRANCHES, 'feature/session-rail')[0] }}
        profileCatalog={{
          status: 'ready',
          profiles: [
            { name: 'work', sourceId: 'files' },
            { name: 'alex', identity: { name: 'Alex at Acme' }, sourceId: 'directory' },
          ],
        }}
        onClose={() => undefined}
        onCreate={() => undefined}
      />
    </div>
  ),
};

const SPARSE_BRANCHES: GitBranchesResponse = { ...BRANCHES, sparseProfiles: ['web', 'native'] };
function SparseTarget({
  locked = false,
  plain = false,
  full = false,
  dark = false,
}: {
  locked?: boolean;
  plain?: boolean;
  full?: boolean;
  dark?: boolean;
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const branches = { ...SPARSE_BRANCHES, ...(locked ? { defaultSparseProfile: 'web' } : {}) };
  return (
    <div className="w-[480px] max-w-full p-4">
      <GitNewSessionDialogView
        workspaceRoot="/Users/dev/workspace/po"
        branches={branches}
        sparseCheckout={branches}
        initialForm={{
          mode: plain ? 'plain' : 'new',
          newBranch: 'feature/sparse-picker',
          sparseProfile: full ? 'full' : 'native',
          profile: 'work',
        }}
        profileCatalog={{ status: 'ready', profiles: [{ name: 'work', sourceId: 'files' }] }}
        onClose={() => undefined}
        onCreate={() => undefined}
      />
    </div>
  );
}
export const SparseCheckout = { render: () => <SparseTarget /> };
export const SparseCheckoutLocked = { render: () => <SparseTarget locked /> };
export const SparsePlainSession = { render: () => <SparseTarget plain /> };

export const SparseFullCheckout = { render: () => <SparseTarget full /> };

export const SparseCheckoutDark = { render: () => <SparseTarget dark /> };
export const SparseCheckoutLockedDark = { render: () => <SparseTarget locked dark /> };

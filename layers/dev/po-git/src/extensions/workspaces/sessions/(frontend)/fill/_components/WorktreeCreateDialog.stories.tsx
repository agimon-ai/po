import { useT } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  PlusIcon,
} from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useLayoutEffect, useState } from 'react';

import { worktreeActivity, worktreeCreateDialog } from '../../_lib/worktreesActivityStore';
import { WorktreeCreateOverlay, WorktreeCreateView } from './WorktreeCreateDialog';

export const meta = {
  title: 'Git/WorktreeCreateDialog',
  component: WorktreeCreateOverlay,
  tags: ['style-system', 'mockup'],
};

export default meta;

function preview(error?: string, riftMissing = false) {
  const sessionId = 'story-worktree-dialog';
  worktreeActivity.update(sessionId, () => ({
    worktrees: [],
    pending: undefined,
    error,
    ...(error === undefined
      ? {}
      : {
          errorTarget: riftMissing
            ? { action: 'create' as const, riftMissing: true as const }
            : { action: 'create' as const },
        }),
  }));
  worktreeCreateDialog.update(() => ({ sessionId }));
  return (
    <div className="min-h-screen bg-po-bg">
      <WorktreeCreateOverlay {...slotPropsFixture({ sessionId }).props} />
    </div>
  );
}

export const Playground = { render: () => preview() };
export const CreateError = { render: () => preview('Branch wt/fix-auth already has a worktree (a1b2c3d4).') };
export const RiftMissing = {
  render: () => preview('This repository has .rift.toml, but the rift CLI is not installed.', true),
};

/** Pure target: the production entry will open the existing overlay/store after approval. */
function SessionMenuTarget({ create = false, dark = false }: { create?: boolean; dark?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const t = useT();
  const [creating, setCreating] = useState(create);
  const [branch, setBranch] = useState('wt/sparse-picker');
  const [baseRef, setBaseRef] = useState('origin/main');
  return (
    <div className="min-h-screen bg-po-bg p-6 text-po-text">
      {creating ? (
        <div className="w-96 max-w-full">
          <WorktreeCreateView
            branch={branch}
            baseRef={baseRef}
            onBranchChange={setBranch}
            onBaseChange={setBaseRef}
            onCancel={() => setCreating(false)}
          />
        </div>
      ) : (
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-md" aria-label={t('git.ui.sessionActions', 'Session actions')}>
              <KebabIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => setCreating(true)}>
              <PlusIcon className="size-4" />
              {t('git.ui.newWorktree', 'New worktree')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
export const SessionMenu = { render: () => <SessionMenuTarget /> };
export const SessionMenuCreate = { render: () => <SessionMenuTarget create /> };

export const SessionMenuDark = { render: () => <SessionMenuTarget dark /> };
export const SessionMenuCreateDark = { render: () => <SessionMenuTarget create dark /> };

import type { WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { defaultRailWorkspaces, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedWorkspaceGroup } from './AdvancedWorkspaceGroup';

const workspaces = defaultRailWorkspaces().map((workspace) => ({
  ...workspace,
  canAddCoordinator: true,
  sessions: workspace.sessions.map((session, index) => ({ ...session, coordinatorEligible: index === 0 })),
}));
const actions = templateRailStub().rail.actions;

function Group({
  workspace,
  scheme = 'light',
  readOnly = false,
}: {
  workspace: WebTemplateRailWorkspace;
  scheme?: 'light' | 'dark';
  readOnly?: boolean;
}) {
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="w-[320px] bg-po-rail p-2 font-sans text-po-text"
      >
        <AdvancedWorkspaceGroup
          workspace={workspace}
          actions={{ ...actions, addCoordinator: async () => undefined, setSessionRole: async () => undefined }}
          readOnly={readOnly}
        />
      </div>
    </TooltipProvider>
  );
}

const meta = {
  title: 'Templates/Advanced/Workspace group',
  component: AdvancedWorkspaceGroup,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** A workspace with a running session, a worktree child, and workflow sessions. */
export const Playground = { render: () => <Group workspace={workspaces[0]!} /> };

export const Dark = { render: () => <Group workspace={workspaces[0]!} scheme="dark" /> };

/** A workspace with no sessions yet. */
export const NoSessions = { render: () => <Group workspace={workspaces[1]!} /> };

/** On a self-hosted Worker: no create button and no workspace or session menus. */
export const ReadOnly = { render: () => <Group workspace={workspaces[0]!} readOnly /> };

/** The folder is missing on disk. */
export const Unavailable = {
  render: () => <Group workspace={{ ...workspaces[1]!, available: false, canAddCoordinator: false }} />,
};

export const Coordinator = {
  render: () => (
    <Group
      workspace={{
        ...workspaces[0]!,
        canAddCoordinator: false,
        sessions: workspaces[0]!.sessions.map((session, index) => ({ ...session, coordinator: index === 0 })),
      }}
    />
  ),
};

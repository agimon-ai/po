import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor } from '@agimon-ai/po-web-dashboard';
import {
  templateRailStub,
  WORKFLOW_STEPS_EXPANDED_KEY,
  workflowStepRailWorkspaces,
} from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { DesktopMenu } from './DesktopMenu';
import { GLASS } from './DesktopWindow';

const noop = (): void => undefined;

/** The Po menu as its popover shows it, over workflows whose steps run as sessions. */
function MenuStory({
  expanded = [],
  scheme = 'light',
  view = 'workspaces',
  pinned = false,
  homeAttentionCount,
}: {
  expanded?: readonly string[];
  scheme?: 'light' | 'dark';
  view?: 'workspaces' | 'sessions';
  pinned?: boolean;
  homeAttentionCount?: number;
}) {
  dashboardStateFor<readonly string[]>(WORKFLOW_STEPS_EXPANDED_KEY, []).setState(() => expanded);
  dashboardStateFor('rail/session-view', 'workspaces').setState(() => view);
  const { rail: baseRail } = templateRailStub({ workspaces: workflowStepRailWorkspaces() });
  const rail = !pinned
    ? baseRail
    : (() => {
        const seededWorkspaces = baseRail.workspaces.map((ws, index) => {
          if (index !== 0) return ws;
          const seed = ws.sessions[0]!;
          const coordinator = {
            ...seed,
            id: 'po-coordinator',
            name: 'Workspace coordinator',
            active: false,
            nested: false,
            provenance: undefined,
            coordinator: true,
            coordinatorEligible: true,
            clock: undefined,
            running: false,
            status: 'idle · done 2m ago',
            pendingSetups: [],
          };
          return { ...ws, sessions: [coordinator, ...ws.sessions] };
        });
        const pinnedIds = seededWorkspaces
          .flatMap((ws) => ws.sessions.filter((s) => !s.nested).map((s) => s.id))
          .slice(0, 2);
        const pinnedSet = new Set(pinnedIds);
        const workspaces = seededWorkspaces.map((ws) => ({
          ...ws,
          sessions: ws.sessions.map((session) => {
            const eligible = !session.nested;
            return { ...session, pinEligible: eligible, pinned: eligible && pinnedSet.has(session.id) };
          }),
        }));
        const pinnedSessions = pinnedIds
          .map((id) => {
            for (const ws of workspaces) {
              const session = ws.sessions.find((entry) => entry.id === id && entry.pinned);
              if (session) return { session, workspaceId: ws.id, workspaceName: ws.name };
            }
            return undefined;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
        return {
          ...baseRail,
          workspaces,
          pinnedSessions,
          actions: { ...baseRail.actions, setSessionPinned: async () => undefined },
        };
      })();
  const railWithHome = homeAttentionCount === undefined ? rail : { ...rail, homeAttentionCount };
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="bg-po-bg p-6 font-sans text-po-text"
      >
        <div className={`flex h-[40rem] w-[28rem] flex-col rounded-3xl shadow-2xl ${GLASS}`}>
          <DesktopMenu rail={railWithHome} onHome={noop} onClose={noop} />
        </div>
      </div>
    </TooltipProvider>
  );
}

const meta = { title: 'Templates/Desktop/Menu', component: DesktopMenu, tags: ['style-system', 'mockup'] };
export default meta;

/** Folded: each workflow shows only its selected step; the other running step waits behind the chevron. */
export const WorkflowStepsFolded = { render: () => <MenuStory /> };
export const WorkflowStepsFoldedDark = { render: () => <MenuStory scheme="dark" /> };
/** Unfolded: every running step, one level under its workflow. */
export const WorkflowStepsExpanded = { render: () => <MenuStory expanded={['flow', 'nightly']} /> };
/** The Sessions view keeps each workflow's steps with it; nightly's waiting step moves its group to Needs you. */
export const WorkflowStepsSessionsView = { render: () => <MenuStory view="sessions" /> };
/** Pinned coordinator and regular sessions at the top of the Desktop menu popover. */
export const Pinned = { render: () => <MenuStory pinned /> };
export const PinnedDark = { render: () => <MenuStory scheme="dark" pinned /> };

function HomeBadgeTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  const { rail } = templateRailStub({ workspaces: workflowStepRailWorkspaces() });
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="flex flex-wrap gap-6 bg-po-bg p-6 font-sans text-po-text"
      >
        {[3, 0].map((homeAttentionCount) => (
          <div key={homeAttentionCount} className={`flex h-[28rem] w-[26rem] flex-col rounded-3xl shadow-2xl ${GLASS}`}>
            <DesktopMenu rail={{ ...rail, homeAttentionCount }} onHome={noop} onClose={noop} />
          </div>
        ))}
      </div>
    </TooltipProvider>
  );
}

/** Deterministic Home attention row states in DesktopMenu: nonzero rose pill beside zero hidden. */
export const HomeBadgeLight = { render: () => <HomeBadgeTarget /> };
export const HomeBadgeDark = { render: () => <HomeBadgeTarget scheme="dark" /> };

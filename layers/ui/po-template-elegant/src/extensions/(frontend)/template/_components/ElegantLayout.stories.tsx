import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { sessionsStore } from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { ElegantLayout } from './ElegantLayout';
import { ElegantSessionList } from './ElegantRail';

const slots = {
  header: () => (
    <div className="flex h-12 items-center justify-between border-b border-po-border px-5">
      <span className="text-base font-bold text-po-hi">Template architecture</span>
      <span className="text-xs text-po-faint">activity</span>
    </div>
  ),
  notices: null,
  content: (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-8 text-sm leading-relaxed text-po-text">
      <div>Elegant keeps the conversation calm and centered while secondary UI stays available on demand.</div>
      <div className="self-end rounded-lg bg-po-panel px-5 py-4 text-po-hi">
        The session, tools, plugins, and theme remain the same.
      </div>
    </div>
  ),
  composer: (
    <div className="px-4 py-3">
      <div className="min-h-16 rounded-lg px-2 py-2 text-sm text-po-dim">Ask Po anything…</div>
      <div className="pt-2 text-xs text-po-faint">attach · model · send</div>
    </div>
  ),
  controls: <div className="px-3 py-2 text-xs text-po-faint">mode · model · context</div>,
  activity: <div className="p-4 text-sm text-po-text">Activity content</div>,
};

const meta = { title: 'Templates/ElegantLayout', component: ElegantLayout, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => (
    <div className="h-[720px] w-full max-w-[1180px] bg-po-bg">
      <ElegantLayout
        view="conversation"
        rail={templateRailStub().rail}
        slots={slots}
        navigationOpen={false}
        desktopActivityOpen={false}
        mobileActivityOpen={false}
        onNavigationOpenChange={() => undefined}
        onDesktopActivityOpenChange={() => undefined}
        onMobileActivityOpenChange={() => undefined}
      />
    </div>
  ),
};

/** The session drawer open, showing the template's own rail. */
export const SessionsOpen = {
  render: () => (
    <div className="h-[720px] w-full max-w-[1180px] bg-po-bg">
      <ElegantLayout
        view="conversation"
        rail={templateRailStub().rail}
        slots={slots}
        navigationOpen
        desktopActivityOpen={false}
        mobileActivityOpen={false}
        onNavigationOpenChange={() => undefined}
        onDesktopActivityOpenChange={() => undefined}
        onMobileActivityOpenChange={() => undefined}
      />
    </div>
  ),
};

/** Changed Sessions section only; surrounding drawer chrome remains unchanged. */
function WorkspaceFreeTarget({ scheme = 'light', empty = false }: { scheme?: 'light' | 'dark'; empty?: boolean }) {
  // The hub has answered, so an empty rail reads as no sessions rather than loading.
  sessionsStore.setState((state) => ({ ...state, hydrated: true }));
  const { rail } = templateRailStub();
  const source = rail.workspaces[0]!;
  const sessions = source.sessions.slice(0, 2).map((session, index) => ({
    ...session,
    id: `general-${index}`,
    name: index === 0 ? 'Plan a quiet weekend' : 'Compare travel options',
    active: false,
    nested: false,
    git: undefined,
    groups: [],
    clock: undefined,
    pendingSetups: [],
    status: index === 0 ? 'done' : 'ready when you are',
  }));
  return (
    <TooltipProvider>
      <section
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="min-h-96 w-80 bg-po-rail font-sans text-po-text"
      >
        <ElegantSessionList
          rail={{
            ...rail,
            workspaces: empty
              ? []
              : [
                  { ...source, id: 'internal', kind: 'session', root: '/server/session-workspace', sessions },
                  {
                    ...source,
                    sessions: source.sessions
                      .slice(0, 1)
                      .map((session) => ({ ...session, clock: undefined, status: 'done' })),
                  },
                ],
          }}
        />
      </section>
    </TooltipProvider>
  );
}
export const WorkspaceFreeLight = { render: () => <WorkspaceFreeTarget /> };
export const WorkspaceFreeDark = { render: () => <WorkspaceFreeTarget scheme="dark" /> };
export const WorkspaceFreeEmpty = { render: () => <WorkspaceFreeTarget empty /> };

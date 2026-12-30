import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { ActivityIcon, Button, FileIcon, ShieldIcon } from '@agimon-ai/po-web-components';
import { installWebPlugins, sessionsStore, workspacesStore } from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import {
  StagedUpdateReady,
  StoryFrame,
  resetDashboardState,
  seedConversationStory,
  seedSettingsStory,
  storyTheme,
} from '@agimon-ai/po-web-dashboard/testing';

import { EMPTY_LAYOUT } from '../_lib/windowLayout';
import { DesktopBar } from './DesktopBar';
import { DesktopDashboard } from './DesktopDashboard';
import { DesktopSessionDialogs, openSessionRenameDialog } from './DesktopMenu';
import { DesktopWidgets } from './DesktopWidgets';
import { DesktopWindow } from './DesktopWindow';

const meta = { title: 'Templates/Desktop/Dashboard', component: DesktopDashboard, tags: ['style-system'] };
export default meta;

const FRAME = 'h-screen w-screen min-w-0 bg-po-bg';

function seed(): void {
  resetDashboardState();
  seedSettingsStory();
  seedConversationStory();
}

/** A session route: its window fills the free space beside the widgets. */
export const Playground = {
  render: () => {
    seed();
    return (
      <StoryFrame path="/session/story-session" className={FRAME}>
        <DesktopDashboard />
      </StoryFrame>
    );
  },
};

/** Settings floats over the desktop while its route is open. */
export const Settings = {
  render: () => {
    seed();
    return (
      <StoryFrame path="/settings/appearance" className={FRAME}>
        <DesktopDashboard />
      </StoryFrame>
    );
  },
};

const noop = (): void => undefined;

/** The bar's stacks: one running, one with three things waiting, one idle and minimized, and Settings. */
export const Bar = {
  render: () => {
    seed();
    return (
      <StoryFrame path="/" className="flex h-screen w-screen min-w-0 flex-col justify-end bg-po-bg">
        <DesktopBar
          menuOpen={false}
          menuTrigger={(button) => button}
          stacks={[
            {
              root: 'session:network',
              label: 'network',
              kind: 'session',
              size: 1,
              focused: true,
              minimized: false,
              running: true,
              profile: { label: 'Ponytail', initials: 'PT' },
              details: [],
            },
            {
              root: 'session:release',
              label: 'release notes for the November build',
              kind: 'session',
              size: 2,
              focused: false,
              minimized: false,
              waiting: 3,
              profile: { label: 'Alex', initials: 'AL' },
              details: [],
            },
            {
              root: 'session:docs',
              label: 'docs',
              kind: 'session',
              size: 1,
              focused: false,
              minimized: true,
              running: true,
              waiting: 1,
              details: [],
            },
            {
              root: 'settings',
              label: 'Settings',
              kind: 'settings',
              size: 1,
              focused: false,
              minimized: false,
              details: [],
            },
          ]}
          waiting={4}
          faces={[
            { id: 'activity', label: 'Activity', icon: ActivityIcon, badge: 0 },
            { id: 'artifacts', label: 'Artifacts', icon: FileIcon, badge: 2 },
          ]}
          face="activity"
          railShown
          homeShown={false}
          onHome={noop}
          onStack={noop}
          onFace={noop}
        />
      </StoryFrame>
    );
  },
};

/** A staged update waits beside the clock. */
export const UpdateReady = {
  tags: ['mockup'],
  render: () => <StagedUpdateReady>{Bar.render()}</StagedUpdateReady>,
};

/** Decision controls remain visible even with no saved expanded widgets. */
export const ApprovalExpanded = {
  tags: ['mockup'],
  render: () => {
    seed();
    installWebPlugins([
      defineWebPlugin({
        id: 'approval-fixture',
        activityGroups: [
          {
            name: 'approval',
            keys: '',
            icon: ShieldIcon,
            collapsible: false,
            marksBackgroundWork: false,
            activeSource: { subscribe: () => noop, isActive: () => true },
          },
        ],
        fills: [
          {
            slot: 'activity.approval',
            id: 'approval',
            component: () => (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-po-dim">One thing would like your eye, whenever you are ready.</p>
                <section className="flex flex-col gap-2 rounded-md border border-po-border bg-po-panel p-3">
                  <span className="text-sm font-medium text-po-magenta">Your approval</span>
                  <h3 className="text-base font-semibold text-po-hi">Schedule or change Calendar work</h3>
                  <p className="text-sm text-po-dim">Only you can approve this in the app.</p>
                  <div className="flex gap-2">
                    <Button size="sm">Approve</Button>
                    <Button size="sm" variant="ghost">
                      Deny
                    </Button>
                  </div>
                </section>
              </div>
            ),
          },
        ],
      }),
    ]);
    return (
      <StoryFrame path="/session/story-session" className="flex h-screen w-screen bg-po-bg">
        <DesktopWidgets
          layout={EMPTY_LAYOUT}
          activeId="story-session"
          editing={false}
          overlay={false}
          onEditingChange={noop}
          onRemove={noop}
          onAdd={noop}
          onToggleExpanded={noop}
        />
      </StoryFrame>
    );
  },
};

/** The real title menu opens the existing session rename dialog. */
export const WindowRenameMenu = {
  tags: ['mockup'],
  render: () => {
    seed();
    return (
      <StoryFrame path="/session/story-session" className={`relative ${FRAME}`}>
        <DesktopWindow
          title="Seo"
          subtitle="Acme · main"
          rect={[0, 0, 100, 100]}
          layer={0}
          focused
          minimized={false}
          maximized
          stacked="alone"
          narrow={false}
          desktop={{ width: 900, height: 800 }}
          onFocus={noop}
          onClose={noop}
          onRename={() => openSessionRenameDialog('story-session', 'Seo')}
          onMinimize={noop}
          onToggleMaximize={noop}
          onPlace={noop}
          onResetPlace={noop}
          onSnapPreview={noop}
        >
          <div className="flex-1" />
        </DesktopWindow>
        <DesktopSessionDialogs actions={templateRailStub().rail.actions} />
      </StoryFrame>
    );
  },
};

/** The existing rename dialog, prefilled with the selected window's session name. */
export const WindowRenameDialog = {
  tags: ['mockup'],
  render: () => {
    seed();
    openSessionRenameDialog('story-session', 'Seo');
    return (
      <StoryFrame path="/session/story-session" className={FRAME}>
        <DesktopSessionDialogs actions={templateRailStub().rail.actions} />
      </StoryFrame>
    );
  },
};

/** First run: no workspace and no window, so the desktop shows its empty card. */
function EmptyDesktop({ scheme }: { scheme: 'light' | 'dark' }) {
  resetDashboardState();
  seedSettingsStory();
  // Stores outlive a story, so clear what an earlier story seeded.
  sessionsStore.setState((state) => ({ ...state, order: [], byId: {}, activeId: null, hydrated: true }));
  workspacesStore.setState(() => ({ order: [], byId: {}, selectedId: null, hydrated: true }));
  return (
    <StoryFrame path="/" className="h-screen w-screen min-w-0">
      <div style={storyTheme(scheme)} className="h-full w-full bg-po-bg">
        <DesktopDashboard />
      </div>
    </StoryFrame>
  );
}
export const Empty = { render: () => <EmptyDesktop scheme="light" /> };
export const EmptyDark = { render: () => <EmptyDesktop scheme="dark" /> };

function HomeBadgeBarTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  seed();
  const cases = [
    { key: 'zero', homeShown: false, homeAttentionCount: 0 },
    { key: 'waiting', homeShown: false, homeAttentionCount: 3 },
    { key: 'active-waiting', homeShown: true, homeAttentionCount: 3 },
    { key: 'capped', homeShown: false, homeAttentionCount: 120 },
  ] as const;
  return (
    <StoryFrame path="/" className="min-h-screen w-screen min-w-0">
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="flex min-h-screen flex-col justify-end gap-4 bg-po-bg p-4 font-sans text-po-text"
      >
        {cases.map(({ key, homeShown, homeAttentionCount }) => (
          <DesktopBar
            key={key}
            menuOpen={false}
            menuTrigger={(button) => button}
            stacks={[
              {
                root: 'session:network',
                label: 'network',
                kind: 'session',
                size: 1,
                focused: !homeShown,
                minimized: homeShown,
                running: true,
                profile: { label: 'Ponytail', initials: 'PT' },
                details: [],
              },
            ]}
            waiting={0}
            faces={[{ id: 'activity', label: 'Activity', icon: ActivityIcon, badge: 0 }]}
            face="activity"
            railShown={false}
            homeShown={homeShown}
            homeAttentionCount={homeAttentionCount}
            onHome={noop}
            onStack={noop}
            onFace={noop}
          />
        ))}
      </div>
    </StoryFrame>
  );
}

/** Deterministic DesktopBar Home attention states: 0 hidden, 3 inactive, 3 while Home is shown, and 120 capped at 99+. */
export const HomeBadgeLight = { render: () => <HomeBadgeBarTarget /> };
export const HomeBadgeDark = { render: () => <HomeBadgeBarTarget scheme="dark" /> };

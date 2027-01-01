import type { ProfileOrganizationView } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  AgentAvatar,
  Badge,
  Button,
  ChevronRightIcon,
  Dialog,
  DialogContent,
  EmptyState,
  FlowGraph,
  Label,
  Panel,
  PanelHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, type ReactNode, useState } from 'react';

import type { ManagementScriptList } from '../../../types/profileManagement';
import { ProfileOrganization } from './ProfileOrganization';
import { ProfileScripts } from './ProfileScripts';
import {
  AboutPanel,
  AvatarStrip,
  CheckInsPanel,
  DeleteProfileDialog,
  EditProfileCard,
  MemoryPanel,
  NewProfileCard,
  ProfileHero,
  SocialProfileLayout,
} from './ProfileSocial';
import {
  socialCheckInsLocked,
  routineProfile,
  socialHandle,
  socialLongAbout,
  socialManyProfiles,
  type SocialMemoryItem,
  socialPartialPermissions,
  type SocialProfileItem,
  socialProfiles,
  socialRhea,
  socialTruncatedPersona,
  socialWriter,
} from './profileSocial.fixtures';
import type { SocialTab } from './profileSocialTypes';

const meta = { title: 'Web/Profile/SocialProfile', tags: ['style-system', 'mockup'] };
export default meta;

const storyScripts: ManagementScriptList = {
  permanent: [{ name: 'release-notes', revision: 'rev-1' }],
  pending: [{ name: 'triage-inbox', session: 'sess-rhea-01', revision: 'rev-2' }],
};

const storyOrganization: ProfileOrganizationView = {
  revision: 3,
  profile: { name: socialRhea.name, origin: 'personal', sourceId: 'personal:rhea' },
  scope: 'host',
  coverage: 'complete',
  unattributedBots: 0,
  workspaces: [
    {
      workspaceId: 'ws-platform',
      workspaceName: 'Platform',
      available: true,
      bots: [
        {
          sessionId: 'assistant-release-01',
          name: 'Release Ops',
          state: 'live',
          coordinator: true,
          reporting: {
            status: 'approved',
            workspaceId: 'ws-home',
            workspaceName: 'Home',
            sessionId: 'assistant-home-01',
            sessionName: 'Home Assistant',
            bot: true,
          },
          coordinates: [
            {
              workspaceId: 'ws-docs',
              workspaceName: 'Docs',
              sessionId: 'assistant-docs-01',
              sessionName: 'Docs Assistant',
              bot: true,
            },
          ],
        },
        {
          sessionId: 'assistant-triage-02',
          name: 'PR Triage',
          state: 'dormant',
          coordinator: false,
          reporting: {
            status: 'workspace-coordinator',
            workspaceId: 'ws-platform',
            workspaceName: 'Platform',
            sessionId: 'assistant-release-01',
            sessionName: 'Release Ops',
            bot: true,
          },
          coordinates: [],
        },
      ],
    },
  ],
};

const storyOrganizationPartial: ProfileOrganizationView = {
  ...storyOrganization,
  coverage: 'partial',
  unattributedBots: 2,
};

const storyOrganizationEmpty: ProfileOrganizationView = {
  revision: 3,
  profile: { name: socialRhea.name, origin: 'personal', sourceId: 'personal:rhea' },
  scope: 'host',
  coverage: 'complete',
  unattributedBots: 0,
  workspaces: [],
};

function Frame({
  children,
  dark = false,
  wide = false,
  raw = false,
}: {
  children: ReactNode;
  dark?: boolean;
  wide?: boolean;
  raw?: boolean;
}) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className={
        raw ? 'min-h-screen w-screen bg-po-bg text-po-text' : 'min-h-screen w-screen bg-po-bg px-5 py-6 text-po-text'
      }
    >
      {raw ? (
        children
      ) : (
        <div className={wide ? 'mx-auto flex max-w-5xl flex-col gap-5' : 'mx-auto flex max-w-2xl flex-col gap-5'}>
          {children}
        </div>
      )}
    </div>
  );
}

function StoryNotice({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <Panel className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-po-dim">
      <p role="status">{children}</p>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </Panel>
  );
}

/** Memory kept in story state, so the tab behaves as it does against the host. */
function StoryMemory({
  profile,
  initialEditingId,
  initialConfirmId,
  initialForgettingId,
}: {
  profile: SocialProfileItem;
  initialEditingId?: string;
  initialConfirmId?: string;
  initialForgettingId?: string;
}) {
  const [items, setItems] = useState<readonly SocialMemoryItem[]>(profile.memories);
  return (
    <MemoryPanel
      profile={profile}
      items={items}
      initialEditingId={initialEditingId}
      initialConfirmId={initialConfirmId}
      initialForgettingId={initialForgettingId}
      onRemember={async (text, editingId) => {
        setItems((current) =>
          editingId
            ? current.map((item) => (item.id === editingId ? { ...item, text } : item))
            : [{ id: `mem-${Date.now()}`, text, origin: 'user', age: 'Just now' }, ...current],
        );
        return undefined;
      }}
      onForget={async (id) => {
        setItems((current) => current.filter((item) => item.id !== id));
        return undefined;
      }}
    />
  );
}

function SocialProfileWorkspace({
  profiles = socialProfiles,
  initialProfile = socialRhea.name,
  initialTab = 'about',
  dark = false,
  checkInDirty = false,
  readOnlyWorkspace = false,
  notices,
  pendingName,
  actionsDefaultOpen = false,
  memoryEditingId,
  memoryConfirmId,
  memoryForgettingId,
  organization = storyOrganization,
  organizationUnsupported = false,
}: {
  profiles?: readonly SocialProfileItem[];
  initialProfile?: string;
  initialTab?: SocialTab;
  dark?: boolean;
  checkInDirty?: boolean;
  readOnlyWorkspace?: boolean;
  notices?: ReactNode;
  pendingName?: string;
  actionsDefaultOpen?: boolean;
  memoryEditingId?: string;
  memoryConfirmId?: string;
  memoryForgettingId?: string;
  organization?: ProfileOrganizationView;
  organizationUnsupported?: boolean;
}) {
  const [selectedName, setSelectedName] = useState(initialProfile);
  const [defaultName, setDefaultName] = useState(socialRhea.name);
  const [tab, setTab] = useState<SocialTab>(initialTab);
  const [modal, setModal] = useState<'edit' | 'new' | 'delete' | null>(null);

  const profile = profiles.find((entry) => entry.name === selectedName) ?? profiles[0] ?? socialRhea;
  const isDefault = profile.name === defaultName;
  const isReadOnly = readOnlyWorkspace || Boolean(profile.readOnlyReason);
  const workspaceNotice = readOnlyWorkspace ? (
    <StoryNotice>
      Profile settings are read-only in a workspace. Change them from Profiles on this host. Memory still works here.
    </StoryNotice>
  ) : null;

  return (
    <Frame dark={dark} raw>
      <SocialProfileLayout
        notices={
          <>
            {workspaceNotice}
            {notices}
          </>
        }
        switcher={
          <AvatarStrip
            workspaces={['Agiflow', 'Executive', 'Marketing'].map((name, i) => ({
              id: name,
              name,
              profiles: profiles.filter((_, index) => index % 3 === i).map((p) => p.name),
            }))}
            profiles={profiles}
            selectedName={pendingName ? undefined : profile.name}
            defaultName={defaultName}
            onSelect={(name) => setSelectedName(name)}
            onNew={readOnlyWorkspace ? undefined : () => setModal('new')}
          />
        }
      >
        {pendingName ? (
          <StoryNotice onRetry={() => undefined}>{pendingName} is not available right now.</StoryNotice>
        ) : (
          <ProfileHero
            profile={profile}
            isDefault={isDefault}
            tab={tab}
            onTabChange={setTab}
            showScripts
            showOrganization
            actionsDefaultOpen={actionsDefaultOpen}
            onMessage={() => undefined}
            onEdit={isReadOnly ? undefined : () => setModal('edit')}
            onToggleDefault={readOnlyWorkspace ? undefined : () => setDefaultName(isDefault ? '' : profile.name)}
            onDelete={isReadOnly ? undefined : () => setModal('delete')}
          >
            <TabsContent value="about">
              <AboutPanel profile={profile} onEdit={isReadOnly ? undefined : () => setModal('edit')} />
            </TabsContent>
            <TabsContent value="checkins">
              <CheckInsPanel
                key={profile.name}
                profile={
                  readOnlyWorkspace
                    ? {
                        ...profile,
                        readOnlyReason:
                          'Profile settings are read-only in a workspace. Change them from Profiles on this host. Memory still works here.',
                      }
                    : profile
                }
                initialDirty={checkInDirty}
                onOpenChat={() => undefined}
              />
            </TabsContent>
            <TabsContent value="memory">
              <StoryMemory
                key={profile.name}
                profile={profile}
                initialEditingId={memoryEditingId}
                initialConfirmId={memoryConfirmId}
                initialForgettingId={memoryForgettingId}
              />
            </TabsContent>
            <TabsContent value="scripts">
              <ProfileScripts scripts={storyScripts} onRefresh={() => undefined} />
            </TabsContent>
            <TabsContent value="organization">
              {organization === homeOrganization ? <HomeCanvas /> : null}
              <ProfileOrganization
                avatarUrl={profile.icon}
                displayName={profile.displayName}
                workspaceScoped={readOnlyWorkspace}
                state={organizationUnsupported ? 'unsupported' : 'ready'}
                data={organizationUnsupported ? undefined : organization}
                onRetry={() => undefined}
                onOpenSession={organization === homeOrganization ? undefined : () => undefined}
                onCreateAssistant={readOnlyWorkspace ? undefined : () => undefined}
              />
            </TabsContent>
          </ProfileHero>
        )}

        <Dialog open={modal === 'edit'} onOpenChange={(open) => setModal(open ? 'edit' : null)}>
          <DialogContent width="lg" className="p-0">
            <EditProfileCard
              profile={profile}
              onChangePhoto={() => undefined}
              onCancel={() => setModal(null)}
              onSave={async () => {
                setModal(null);
                return undefined;
              }}
            />
          </DialogContent>
        </Dialog>

        <Dialog open={modal === 'new'} onOpenChange={(open) => setModal(open ? 'new' : null)}>
          <DialogContent width="md" className="p-0">
            <NewProfileCard
              initialName="Nova"
              onCancel={() => setModal(null)}
              onCreate={async () => {
                setModal(null);
                setTab('about');
                return undefined;
              }}
            />
          </DialogContent>
        </Dialog>

        <DeleteProfileDialog
          profile={profile}
          open={modal === 'delete'}
          onOpenChange={(open) => setModal(open ? 'delete' : null)}
        />
      </SocialProfileLayout>
    </Frame>
  );
}

export const Playground = { render: () => <SocialProfileWorkspace /> };

export const ProfileAbout = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="about" />,
};

export const ProfileAboutDark = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="about" dark />,
};

export const CheckInsTab = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="checkins" />,
};

export const MemoryTab = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="memory" />,
};

export const ReadOnlyProfile = {
  render: () => <SocialProfileWorkspace initialProfile={socialWriter.name} initialTab="about" />,
};

export const EditAndNewSheets = {
  render: () => (
    <Frame wide>
      <div className="grid grid-cols-1 items-start gap-5 md:grid-cols-2">
        <EditProfileCard profile={socialRhea} onChangePhoto={() => undefined} />
        <NewProfileCard initialName="Nova" />
      </div>
    </Frame>
  ),
};

function DashboardAndSettingsBoard() {
  const [defaultId, setDefaultId] = useState(socialRhea.name);
  return (
    <Frame wide>
      <div className="grid grid-cols-1 items-start gap-5 md:grid-cols-2">
        <Panel className="overflow-hidden">
          <PanelHeader className="border-b border-po-border-soft px-4 py-3 text-base font-semibold text-po-hi">
            Your agents
          </PanelHeader>
          <div className="flex flex-col gap-3 p-4">
            <ul className="divide-y divide-po-border-soft">
              {[socialRhea, socialWriter].map((profile) => {
                const isDefault = profile.name === defaultId;
                return (
                  <li key={profile.name}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 py-3 text-left transition-colors hover:bg-po-deep/40 first:pt-1 last:pb-1"
                    >
                      <AgentAvatar name={profile.displayName} seed={profile.name} state={profile.activeState} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-base font-medium text-po-hi">{profile.displayName}</span>
                        <span className="block truncate text-sm text-po-dim">
                          {profile.activeState === 'running'
                            ? `Active now · Next ${profile.nextCheckIn}`
                            : profile.source}
                        </span>
                      </span>
                      {isDefault ? <Badge tone="green">Default</Badge> : null}
                      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-faint" />
                    </button>
                  </li>
                );
              })}
            </ul>
            <Button variant="outline" size="sm" className="w-full">
              All profiles
            </Button>
          </div>
        </Panel>

        <Panel className="overflow-hidden">
          <PanelHeader className="border-b border-po-border-soft px-4 py-3 text-base font-semibold text-po-hi">
            Settings: Profiles
          </PanelHeader>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="settings-default-profile">Default profile for new chats</Label>
              <Select value={defaultId} onValueChange={setDefaultId}>
                <SelectTrigger id="settings-default-profile" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {socialProfiles.map((profile) => (
                    <SelectItem key={profile.name} value={profile.name}>
                      {profile.displayName} ({socialHandle(profile.name)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-sm text-po-dim">Applies to new chats started on this computer.</p>
            </div>
            <div className="flex items-center justify-between border-t border-po-border-soft pt-3">
              <span className="text-sm text-po-dim">Manage personalities, check-ins, and memory.</span>
              <Button variant="outline" size="sm">
                Open Profiles
              </Button>
            </div>
          </div>
        </Panel>
      </div>
    </Frame>
  );
}

export const DashboardAndSettings = {
  render: () => <DashboardAndSettingsBoard />,
};

export const StatesAndEdgeCases = {
  render: () => (
    <Frame wide>
      <div className="grid grid-cols-1 items-start gap-5 md:grid-cols-2">
        <EditProfileCard profile={socialRhea} showConflict onChangePhoto={() => undefined} />
        <div className="flex flex-col gap-4">
          <Panel className="flex flex-col gap-3 p-5">
            <h2 className="text-base font-semibold text-po-hi">Delete Rhea?</h2>
            <p className="text-sm leading-relaxed text-po-dim">
              This removes @rhea and its local files from this computer. Past chat transcripts stay untouched.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" size="sm">
                Cancel
              </Button>
              <Button variant="danger" size="sm">
                Delete profile
              </Button>
            </div>
          </Panel>
          <EmptyState
            size="page"
            title="No profiles yet"
            description="Create your first agent profile to give Po a consistent style, routine, and memory."
            action={{ label: 'New profile', onAction: () => undefined }}
          />
        </div>
      </div>
    </Frame>
  ),
};

export const ScriptsTab = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="scripts" />,
};

export const ProfileActionsOpen = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="about" actionsDefaultOpen />,
};

export const MemoryEditing = {
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="memory"
      memoryEditingId={socialRhea.memories[0]?.id}
    />
  ),
};

export const ForgetMemoryConfirmation = {
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="memory"
      memoryConfirmId={socialRhea.memories[1]?.id}
    />
  ),
};

export const ForgetMemoryPending = {
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="memory"
      memoryForgettingId={socialRhea.memories[1]?.id}
    />
  ),
};

export const ManyProfiles = {
  render: () => (
    <SocialProfileWorkspace
      profiles={socialManyProfiles}
      initialProfile={socialManyProfiles[0]!.name}
      initialTab="about"
    />
  ),
};

export const WorkspaceReadOnly = {
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="checkins" readOnlyWorkspace />,
};

export const MissingProfile = {
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="about"
      notices={<StoryNotice>That profile is no longer available. Showing Rhea.</StoryNotice>}
    />
  ),
};

export const PartialCatalog = {
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      pendingName="archived-agent"
      notices={<StoryNotice onRetry={() => undefined}>Some profiles aren’t available right now.</StoryNotice>}
    />
  ),
};

export const TruncatedPersona = {
  render: () => (
    <Frame wide>
      <div className="mx-auto max-w-2xl">
        <EditProfileCard profile={socialTruncatedPersona} />
      </div>
    </Frame>
  ),
};

export const PartialPermissions = {
  render: () => (
    <Frame wide>
      <div className="mx-auto max-w-2xl">
        <EditProfileCard profile={socialPartialPermissions} />
      </div>
    </Frame>
  ),
};

export const CheckInsLocked = {
  render: () => (
    <SocialProfileWorkspace
      profiles={[socialCheckInsLocked, socialWriter]}
      initialProfile={socialCheckInsLocked.name}
      initialTab="checkins"
    />
  ),
};

export const LongAboutEmptyRoutine = {
  render: () => (
    <SocialProfileWorkspace
      profiles={[socialLongAbout, socialRhea]}
      initialProfile={socialLongAbout.name}
      initialTab="about"
    />
  ),
};

export const OrganizationTab = {
  tags: ['mockup'],
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" />,
};

export const OrganizationTabDark = {
  tags: ['mockup'],
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" dark />,
};

export const OrganizationTwoBotsSameWorkspacePhone = {
  tags: ['mockup'],
  parameters: { viewport: { width: 375, height: 812 } },
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" />,
};

export const OrganizationPartialCoverage = {
  tags: ['mockup'],
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="organization"
      organization={storyOrganizationPartial}
    />
  ),
};

export const OrganizationEmpty = {
  tags: ['mockup'],
  render: () => (
    <SocialProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="organization"
      organization={storyOrganizationEmpty}
    />
  ),
};

export const OrganizationWorkspaceReadOnly = {
  tags: ['mockup'],
  render: () => <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" readOnlyWorkspace />,
};

export const OrganizationUnsupportedHost = {
  tags: ['mockup'],
  render: () => (
    <SocialProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" organizationUnsupported />
  ),
};
function RoutineAbout({ profile }: { profile: SocialProfileItem }) {
  return (
    <Frame>
      <AboutPanel profile={profile} />
    </Frame>
  );
}
export const RoutineTargets = { render: () => <RoutineAbout profile={routineProfile} /> };
export const EmptyRoutines = { render: () => <RoutineAbout profile={socialRhea} /> };

const portrait = new URL(
  '../../../../../../core/po-web-dashboard/src/web/features/onboarding/avatars/po.png',
  import.meta.url,
).href;
const poProfile: SocialProfileItem = {
  ...socialRhea,
  name: 'po',
  displayName: 'Po',
  icon: portrait,
  role: 'Personal assistant',
  bio: 'Personal assistant',
  activeSessionId: 'po',
};
const homeOrganization: ProfileOrganizationView = {
  ...storyOrganization,
  profile: { name: 'po', origin: 'personal', sourceId: 'personal:po' },
  coverage: 'complete',
  unattributedBots: 0,
  workspaces: [
    {
      workspaceId: 'home',
      workspaceName: 'Home',
      available: true,
      bots: [
        {
          sessionId: 'po',
          name: 'Po',
          state: 'live',
          coordinator: true,
          reporting: { status: 'none' },
          coordinates: [],
        },
        {
          sessionId: 'po-notes',
          name: 'Po Notes',
          state: 'dormant',
          coordinator: false,
          reporting: {
            status: 'workspace-coordinator',
            workspaceId: 'home',
            sessionId: 'po',
            sessionName: 'Po',
            bot: true,
          },
          coordinates: [],
        },
      ],
    },
  ],
};

function HomeCanvas() {
  const [selected, setSelected] = useState<string | null>('po');
  const nodes = homeOrganization.workspaces[0]!.bots.map((data, index) => ({
    id: data.sessionId,
    position: { x: 0, y: index * 120 },
    width: 272,
    height: 72,
    data,
  }));
  return (
    <Panel className="mb-3 overflow-hidden">
      <FlowGraph
        nodes={nodes}
        edges={[{ id: 'home-report', source: 'po', target: 'po-notes' }]}
        height={336}
        selectedId={selected ?? undefined}
        onSelectNode={setSelected}
        renderNode={({ id, data }) => (
          <button
            type="button"
            aria-pressed={selected === id}
            onClick={() => setSelected(id)}
            className="flex h-full w-full items-center gap-3 rounded-lg border border-po-border bg-po-panel p-3 text-left focus-visible:ring-2 focus-visible:ring-po-green aria-pressed:border-po-selected aria-pressed:bg-po-tint-green"
          >
            <AgentAvatar
              name={data.name}
              image={portrait}
              assistant
              coordinator={data.coordinator}
              dormant={data.state === 'dormant'}
              size="lg"
            />
            <span className="flex flex-col">
              <span className="text-sm font-semibold text-po-hi">{data.name}</span>
              <span className="text-xs text-po-dim">
                {data.coordinator ? 'Home coordinator' : 'Assistant · Dormant'}
              </span>
            </span>
          </button>
        )}
      />
    </Panel>
  );
}
export const HomeOrganization = {
  render: () => (
    <SocialProfileWorkspace
      profiles={[poProfile]}
      initialProfile="po"
      initialTab="organization"
      organization={homeOrganization}
    />
  ),
};

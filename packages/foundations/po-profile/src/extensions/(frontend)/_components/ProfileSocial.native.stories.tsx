import type { ProfileOrganizationView } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  agentInitials,
  Badge,
  Button,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  Input,
  KebabIcon,
  Label,
  LightbulbIcon,
  LockIcon,
  MessageIcon,
  Panel,
  PanelHeader,
  PlusIcon,
  PoNativeProvider,
  SearchIcon,
  Select,
  SendIcon,
  SparklesIcon,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  UserIcon,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { PERSONA_PRESETS } from '../../../constants/personaPresets';
import type { ManagementScriptList } from '../../../types/profileManagement';
import type {} from '../../../types/unistyles.native';
import { ProfileOrganization } from './ProfileOrganization.native';
import { ProfileScripts } from './ProfileScripts.native';
import {
  CHECK_IN_OPTIONS,
  type CheckInIntervalId,
  deriveProfileHandle,
  routineProfile,
  socialHandle,
  type SocialMemoryItem,
  type SocialProfileItem,
  socialProfiles,
  socialRhea,
  socialWriter,
} from './profileSocial.fixtures';
import { AboutPanel } from './ProfileSocial.native';
import { DEFAULT_CHECK_IN_INTERVAL, type SocialTab } from './profileSocialTypes';

const meta = { title: 'Native/Profile/SocialProfile', tags: ['style-system', 'mockup', 'native'] };
export default meta;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={{ height, width }} contentContainerStyle={styles.screen}>
        {children}
      </ScrollView>
    </PoNativeProvider>
  );
}

function ProfileFace({
  profile,
  size = 'hero',
  selected = false,
}: {
  profile: Pick<SocialProfileItem, 'displayName' | 'avatarTint' | 'activeState' | 'readOnlyReason'>;
  size?: 'strip' | 'hero';
  selected?: boolean;
}) {
  const side = size === 'hero' ? 60 : 46;
  return (
    <View style={styles.faceWrap}>
      <View
        style={[
          styles.faceCircle(profile.avatarTint, side),
          size === 'hero' ? styles.faceHeroRing : selected ? styles.faceSelectedRing : styles.faceIdleRing,
        ]}
      >
        <Text style={size === 'hero' ? styles.faceInitialsHero : styles.faceInitialsStrip}>
          {agentInitials(profile.displayName)}
        </Text>
      </View>
      {profile.activeState === 'running' ? <Dot tone="green" size="md" pulse style={styles.liveDot} /> : null}
      {profile.readOnlyReason ? (
        <View style={styles.lockBadge}>
          <LockIcon size={10} color="dim" />
        </View>
      ) : null}
    </View>
  );
}

function AvatarStrip({
  profiles,
  selectedName,
  onSelect,
  onNew,
}: {
  profiles: readonly SocialProfileItem[];
  selectedName: string;
  onSelect: (name: string) => void;
  onNew: () => void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip}>
      {profiles.map((profile) => {
        const isSelected = profile.name === selectedName;
        return (
          <Pressable
            key={profile.name}
            accessibilityRole="button"
            accessibilityState={{ selected: isSelected }}
            onPress={() => onSelect(profile.name)}
            style={styles.stripItem}
          >
            <ProfileFace profile={profile} size="strip" selected={isSelected} />
            <Text numberOfLines={1} style={isSelected ? styles.stripLabelActive : styles.stripLabel}>
              {profile.displayName}
            </Text>
          </Pressable>
        );
      })}
      <Pressable accessibilityRole="button" onPress={onNew} style={styles.stripItem}>
        <View style={styles.newCircle}>
          <PlusIcon size={20} color="dim" />
        </View>
        <Text style={styles.stripLabel}>New</Text>
      </Pressable>
    </ScrollView>
  );
}

function CheckInsTabContent({ profile }: { profile: SocialProfileItem }) {
  const readOnly = Boolean(profile.readOnlyReason);
  const [enabled, setEnabled] = useState(profile.checkInEnabled);
  const [interval, setInterval] = useState<CheckInIntervalId>(profile.checkInInterval ?? DEFAULT_CHECK_IN_INTERVAL);
  const [prompt, setPrompt] = useState(profile.checkInPrompt ?? 'Check in on open work');
  const [dirty, setDirty] = useState(false);

  return (
    <View style={styles.stack}>
      {profile.activeSummary ? (
        <Panel style={styles.activeBanner}>
          <View style={styles.inlineRow}>
            <Dot
              tone={profile.activeState === 'running' ? 'green' : 'neutral'}
              size="md"
              pulse={profile.activeState === 'running'}
            />
            <Text style={styles.strongText}>{profile.activeSummary}</Text>
          </View>
          <Button variant="outline" size="sm">
            Open chat
          </Button>
        </Panel>
      ) : null}

      <Panel style={styles.cardBody}>
        <View style={styles.switchRow}>
          <View style={styles.switchText}>
            <Text style={styles.cardTitle}>Automatic check-ins</Text>
            <Text style={styles.dimText}>
              {enabled ? 'Wakes up on schedule to review open work.' : 'Only responds when you message first.'}
            </Text>
          </View>
          <Switch
            accessibilityLabel="Automatic check-ins"
            value={enabled}
            disabled={readOnly}
            onValueChange={(next) => {
              setEnabled(next);
              setDirty(true);
            }}
          />
        </View>

        {enabled ? (
          <>
            <View style={styles.fieldGroup}>
              <Label>How often</Label>
              <View style={styles.chipRow}>
                {CHECK_IN_OPTIONS.map((option) => {
                  const active = interval === option.id;
                  return (
                    <Pressable
                      key={option.id}
                      disabled={readOnly}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active, disabled: readOnly }}
                      onPress={() => {
                        setInterval(option.id);
                        setDirty(true);
                      }}
                      style={[styles.chip, active ? styles.chipActive : styles.chipIdle]}
                    >
                      <Text style={active ? styles.chipTextActive : styles.chipTextIdle}>{option.label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Label>What to check</Label>
              <Input
                value={prompt}
                disabled={readOnly}
                placeholder="Check in on open work"
                onChangeText={(text) => {
                  setPrompt(text);
                  setDirty(true);
                }}
              />
            </View>

            <View style={[styles.checkInFooter, styles.dividerTop]}>
              <View style={styles.nextPill}>
                <CalendarIcon size={14} color="magenta" />
                <Text style={styles.nextPillText}>Next: {profile.nextCheckIn ?? 'Today 5:00 PM'}</Text>
              </View>
              {!readOnly ? (
                <Button
                  variant={dirty ? 'primary' : 'outline'}
                  size="sm"
                  disabled={!dirty}
                  onPress={() => setDirty(false)}
                >
                  Save
                </Button>
              ) : null}
            </View>
          </>
        ) : null}
      </Panel>
    </View>
  );
}

function MemoryTabContent({ profile }: { profile: SocialProfileItem }) {
  const [items, setItems] = useState<readonly SocialMemoryItem[]>(profile.memories);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const filtered = items.filter((item) => item.text.toLowerCase().includes(query.trim().toLowerCase()));

  const addMemory = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setItems([{ id: `mem-${Date.now()}`, text: trimmed, origin: 'user', age: 'Just now' }, ...items]);
    setDraft('');
  };

  return (
    <View style={styles.stack}>
      <Panel style={styles.composerRow}>
        <View style={styles.flexOne}>
          <Input
            value={draft}
            onChangeText={setDraft}
            placeholder={`Tell ${profile.displayName} something to remember...`}
          />
        </View>
        <Button variant="primary" size="sm" disabled={!draft.trim()} onPress={addMemory}>
          Remember
        </Button>
      </Panel>

      <View style={styles.searchWrap}>
        <Input
          value={query}
          onChangeText={setQuery}
          placeholder={`Search ${items.length} ${items.length === 1 ? 'memory' : 'memories'}...`}
          style={styles.searchInput}
        />
        <View pointerEvents="none" style={styles.searchIcon}>
          <SearchIcon size={15} color="dim" />
        </View>
      </View>

      {filtered.length ? (
        filtered.map((item) => (
          <Panel key={item.id} style={styles.memoryCard}>
            <View style={styles.flexOne}>
              <Text style={styles.bodyText}>{item.text}</Text>
              <Text style={styles.dimText}>
                {item.origin === 'user' ? 'Added by you' : 'Learned'} · {item.age}
              </Text>
            </View>
            <DropdownMenu>
              <DropdownMenuTrigger variant="ghost" size="icon" accessibilityLabel="Memory actions">
                <KebabIcon size={16} color="dim" />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => setDraft(item.text)}>Edit</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => setItems(items.filter((entry) => entry.id !== item.id))}
                >
                  Forget
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Panel>
        ))
      ) : (
        <Panel style={styles.emptyPanel}>
          <EmptyState
            title={query ? 'No matching memories' : 'Nothing saved yet'}
            description={
              query
                ? 'Try a shorter search term.'
                : `Notes you add here help ${profile.displayName} keep track of how you like to work.`
            }
          />
        </Panel>
      )}
    </View>
  );
}

const storyNativeScripts: ManagementScriptList = {
  permanent: [{ name: 'release-notes', revision: 'rev-1' }],
  pending: [{ name: 'triage-inbox', session: 'sess-rhea-01', revision: 'rev-2' }],
};

const storyNativeOrganization: ProfileOrganizationView = {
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

function MobileProfileWorkspace({
  initialProfile = socialRhea.name,
  initialTab = 'about',
  dark = false,
  organization = storyNativeOrganization,
}: {
  initialProfile?: string;
  initialTab?: SocialTab;
  dark?: boolean;
  organization?: ProfileOrganizationView;
}) {
  const [selectedName, setSelectedName] = useState(initialProfile);
  const [defaultName, setDefaultName] = useState(socialRhea.name);
  const [tab, setTab] = useState<SocialTab>(initialTab);
  const profile = socialProfiles.find((entry) => entry.name === selectedName) ?? socialRhea;
  const isDefault = profile.name === defaultName;
  const isReadOnly = Boolean(profile.readOnlyReason);

  return (
    <Frame scheme={dark ? 'dark' : 'light'}>
      <View style={styles.stack}>
        <View style={styles.topBar}>
          <Text style={styles.topBarTitle}>Profiles</Text>
          <DropdownMenu>
            <DropdownMenuTrigger variant="ghost" size="icon-md" accessibilityLabel="More profile actions">
              <KebabIcon size={18} color="hi" />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setDefaultName(isDefault ? '' : profile.name)}>
                {isDefault ? 'Clear default' : 'Set as default'}
              </DropdownMenuItem>
              {!isReadOnly ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => undefined}>
                    Delete profile
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </View>

        <AvatarStrip
          profiles={socialProfiles}
          selectedName={profile.name}
          onSelect={(name) => {
            setSelectedName(name);
          }}
          onNew={() => undefined}
        />

        <Panel style={styles.heroPanel}>
          <View style={styles.heroHeader}>
            <ProfileFace profile={profile} size="hero" />
            <View style={styles.heroIdentity}>
              <Text style={styles.heroName}>{profile.displayName}</Text>
              <View style={styles.handleRow}>
                <Text style={styles.handleText}>{socialHandle(profile.name)}</Text>
                {isDefault ? (
                  <Badge tone="green" size="xs">
                    Default
                  </Badge>
                ) : null}
                {isReadOnly ? <Badge size="xs">{profile.source}</Badge> : null}
              </View>
            </View>
          </View>

          <Text style={styles.bioText}>{profile.bio}</Text>

          <View style={styles.metaRow}>
            {profile.activeState === 'running' ? (
              <View style={styles.inlineRow}>
                <Dot tone="green" size="sm" pulse />
                <Text style={styles.metaStrong}>Active now</Text>
              </View>
            ) : isReadOnly ? null : (
              <Text style={styles.dimText}>{profile.source}</Text>
            )}
            {profile.nextCheckIn ? <Text style={styles.dimText}>· Next {profile.nextCheckIn}</Text> : null}
          </View>

          {profile.readOnlyReason ? (
            <View style={styles.readOnlyBanner}>
              <LockIcon size={14} color="dim" />
              <Text style={styles.readOnlyText}>{profile.readOnlyReason}</Text>
            </View>
          ) : null}

          <View style={styles.actionRow}>
            <View style={styles.flexOne}>
              <Button variant="primary" size="lg">
                <MessageIcon size={16} />
                Start chat
              </Button>
            </View>
            {!isReadOnly ? (
              <View style={styles.flexOne}>
                <Button variant="outline" size="lg">
                  Edit profile
                </Button>
              </View>
            ) : null}
          </View>
        </Panel>

        <Tabs value={tab} onValueChange={(value) => setTab(value as SocialTab)}>
          <TabsList style={styles.tabsList}>
            <TabsTrigger value="about">About</TabsTrigger>
            <TabsTrigger value="checkins">Check-ins</TabsTrigger>
            <TabsTrigger value="memory">Memory</TabsTrigger>
            <TabsTrigger value="scripts">Scripts</TabsTrigger>
            <TabsTrigger value="organization">Organization</TabsTrigger>
          </TabsList>
          <TabsContent value="about">
            <AboutPanel profile={profile} onEdit={isReadOnly ? undefined : () => undefined} />
          </TabsContent>
          <TabsContent value="checkins">
            <CheckInsTabContent key={profile.name} profile={profile} />
          </TabsContent>
          <TabsContent value="memory">
            <MemoryTabContent key={profile.name} profile={profile} />
          </TabsContent>
          <TabsContent value="scripts">
            <ProfileScripts scripts={storyNativeScripts} onRefresh={() => undefined} />
          </TabsContent>
          <TabsContent value="organization">
            <ProfileOrganization
              displayName={profile.displayName}
              workspaceScoped={false}
              state="ready"
              data={organization}
              onRetry={() => undefined}
              onOpenSession={() => undefined}
              onCreateAssistant={isReadOnly ? undefined : () => undefined}
            />
          </TabsContent>
        </Tabs>
      </View>
    </Frame>
  );
}

function MobileNewProfileSheet() {
  const [name, setName] = useState('Nova');
  const [preset, setPreset] = useState<string>('focused');
  const [setupOpen, setSetupOpen] = useState(false);

  const vibeIcon = (id: string) => {
    if (id === 'focused') return <CheckIcon size={15} color="green" />;
    if (id === 'friendly') return <UserIcon size={15} color="green" />;
    if (id === 'creative') return <SparklesIcon size={15} color="green" />;
    if (id === 'persuasive') return <SendIcon size={15} color="green" />;
    return <LightbulbIcon size={15} color="green" />;
  };

  return (
    <Frame>
      <Panel style={styles.sheetCard}>
        <PanelHeader style={styles.cardHeader}>
          <Text style={styles.sheetTitle}>New profile</Text>
          <Text style={styles.dimText}>On this device</Text>
        </PanelHeader>
        <View style={styles.cardBody}>
          <View style={styles.heroHeader}>
            <ProfileFace profile={{ displayName: name || 'New', avatarTint: 'teal' }} size="strip" />
            <View style={styles.flexOne}>
              <Label>Name</Label>
              <Input value={name} onChangeText={setName} placeholder="Nova" />
              <Text style={styles.handleText}>@{deriveProfileHandle(name)}</Text>
            </View>
          </View>

          <View style={styles.fieldGroup}>
            <Label>Vibe</Label>
            <View style={styles.vibeGrid}>
              {PERSONA_PRESETS.map((item) => {
                const active = preset === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setPreset(item.id)}
                    style={[styles.vibeCard, active ? styles.vibeCardActive : styles.vibeCardIdle]}
                  >
                    <View style={styles.inlineRow}>
                      {vibeIcon(item.id)}
                      <Text style={styles.strongText}>{item.label}</Text>
                    </View>
                    <Text style={styles.vibeDesc}>{item.description}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            onPress={() => setSetupOpen((open) => !open)}
            style={styles.disclosureBox}
          >
            <Text style={styles.strongText}>Set up routine & check-ins</Text>
            {setupOpen ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
          </Pressable>

          {setupOpen ? (
            <View style={styles.fieldGroup}>
              <Label>First routine (optional)</Label>
              <Textarea placeholder="Review open work each morning..." />
            </View>
          ) : null}

          <View style={[styles.actionRow, styles.dividerTop]}>
            <View style={styles.flexOne}>
              <Button variant="outline" size="lg">
                Cancel
              </Button>
            </View>
            <View style={styles.flexOne}>
              <Button variant="primary" size="lg" disabled={!name.trim()}>
                Create
              </Button>
            </View>
          </View>
        </View>
      </Panel>
    </Frame>
  );
}

function MobileDashboardAndSettings() {
  const [defaultId, setDefaultId] = useState(socialRhea.name);
  return (
    <Frame>
      <View style={styles.stack}>
        <Panel>
          <PanelHeader style={styles.cardHeader}>
            <Text style={styles.cardTitle}>Your agents</Text>
          </PanelHeader>
          <View style={styles.cardBody}>
            {[socialRhea, socialWriter].map((profile, index) => (
              <Pressable
                key={profile.name}
                accessibilityRole="button"
                style={[styles.tileRow, index > 0 && styles.dividerTop]}
              >
                <AgentAvatar name={profile.displayName} seed={profile.name} state={profile.activeState} />
                <View style={styles.flexOne}>
                  <Text style={styles.strongText}>{profile.displayName}</Text>
                  <Text style={styles.dimText}>
                    {profile.activeState === 'running' ? `Active now · Next ${profile.nextCheckIn}` : profile.source}
                  </Text>
                </View>
                {profile.name === defaultId ? (
                  <Badge tone="green" size="xs">
                    Default
                  </Badge>
                ) : null}
                <ChevronRightIcon size={16} color="faint" />
              </Pressable>
            ))}
            <Button variant="outline" size="md">
              All profiles
            </Button>
          </View>
        </Panel>

        <Panel>
          <PanelHeader style={styles.cardHeader}>
            <Text style={styles.cardTitle}>Settings: Profiles</Text>
          </PanelHeader>
          <View style={styles.cardBody}>
            <View style={styles.fieldGroup}>
              <Label>Default profile for new chats</Label>
              <Select
                title="Default profile for new chats"
                avatars
                value={defaultId}
                onValueChange={setDefaultId}
                options={socialProfiles.map((profile) => ({
                  value: profile.name,
                  label: profile.displayName,
                  detail: socialHandle(profile.name),
                }))}
              />
              <Text style={styles.dimText}>Applies to new chats started on this device.</Text>
            </View>
            <Button variant="outline" size="md">
              Open Profiles
            </Button>
          </View>
        </Panel>
      </View>
    </Frame>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flexGrow: 1,
    padding: theme.spacing(4),
    backgroundColor: theme.colors.bg,
  },
  stack: {
    gap: theme.spacing(3.5),
  },
  flexOne: {
    flex: 1,
    minWidth: 0,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  topBarTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  strip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(4),
    paddingVertical: theme.spacing(1),
  },
  stripItem: {
    alignItems: 'center',
    gap: theme.spacing(1.5),
    width: 60,
  },
  stripLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  stripLabelActive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  newCircle: {
    width: 46,
    height: 46,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    alignItems: 'center',
    justifyContent: 'center',
  },
  faceWrap: {
    position: 'relative',
    flexShrink: 0,
  },
  faceCircle: (tint: SocialProfileItem['avatarTint'], side: number) => ({
    width: side,
    height: side,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors[`tint-${tint}`],
  }),
  faceHeroRing: {
    borderWidth: 3,
    borderColor: theme.colors.panel,
  },
  faceSelectedRing: {
    borderWidth: 2,
    borderColor: theme.colors.green,
  },
  faceIdleRing: {
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  faceInitialsHero: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  faceInitialsStrip: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  liveDot: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    borderWidth: 2,
    borderColor: theme.colors.panel,
  },
  lockBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.panel,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroPanel: {
    padding: theme.spacing(4),
    gap: theme.spacing(3),
  },
  heroHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3.5),
  },
  heroIdentity: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing(1),
  },
  heroName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  handleRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  handleText: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  bioText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  metaStrong: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
  },
  readOnlyBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2.5),
    borderRadius: theme.borderRadius.DEFAULT,
    backgroundColor: theme.colors.deep,
  },
  readOnlyText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  actionRow: {
    flexDirection: 'row',
    gap: theme.spacing(2.5),
  },
  tabsList: {
    paddingVertical: theme.spacing(0.5),
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  cardTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  sheetCard: {
    overflow: 'hidden',
  },
  sheetTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  cardBody: {
    padding: theme.spacing(4),
    gap: theme.spacing(3.5),
  },
  workRow: {
    gap: theme.spacing(1),
  },
  workLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.dim,
  },
  bodyText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  strongText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  dimText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  dividerTop: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
    paddingTop: theme.spacing(3),
  },
  disclosureRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  disclosureText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing(0.5),
  },
  disclosureTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  disclosureBox: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3.5),
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  factRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  factValue: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  activeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
  },
  switchText: {
    flex: 1,
    gap: theme.spacing(0.5),
  },
  fieldGroup: {
    gap: theme.spacing(1.5),
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(2),
  },
  chip: {
    flexGrow: 1,
    minWidth: 44,
    minHeight: 44,
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(2),
  },
  chipActive: {
    backgroundColor: theme.colors['tint-magenta'],
    borderColor: theme.colors['edge-magenta'],
  },
  chipIdle: {
    backgroundColor: theme.colors.panel,
    borderColor: theme.colors['border-soft'],
  },
  chipTextActive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.magenta,
  },
  chipTextIdle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.dim,
  },
  checkInFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2.5),
  },
  nextPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(2.5),
    paddingVertical: theme.spacing(1.5),
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  nextPillText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.magenta,
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2.5),
  },
  searchWrap: {
    justifyContent: 'center',
  },
  searchInput: {
    paddingLeft: theme.spacing(8),
  },
  searchIcon: {
    position: 'absolute',
    left: theme.spacing(3),
  },
  memoryCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    padding: theme.spacing(3.5),
  },
  emptyPanel: {
    padding: theme.spacing(5),
  },
  vibeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(2.5),
  },
  vibeCard: {
    flexGrow: 1,
    flexBasis: '45%',
    minHeight: 76,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    padding: theme.spacing(3),
    gap: theme.spacing(1.5),
  },
  vibeCardActive: {
    borderColor: theme.colors.green,
    backgroundColor: theme.colors['tint-green'],
  },
  vibeCardIdle: {
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  vibeDesc: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
  tileRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
}));

export const Playground = { render: () => <MobileProfileWorkspace /> };

export const ProfileAbout = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="about" />,
};

export const ProfileAboutDark = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="about" dark />,
};

export const CheckInsTab = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="checkins" />,
};

export const MemoryTab = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="memory" />,
};

export const ScriptsTab = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="scripts" />,
};

export const OrganizationTab = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" />,
};

export const OrganizationTabDark = {
  render: () => <MobileProfileWorkspace initialProfile={socialRhea.name} initialTab="organization" dark />,
};

export const OrganizationPartialCoverage = {
  render: () => (
    <MobileProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="organization"
      organization={{ ...storyNativeOrganization, coverage: 'partial', unattributedBots: 2 }}
    />
  ),
};

export const OrganizationEmpty = {
  render: () => (
    <MobileProfileWorkspace
      initialProfile={socialRhea.name}
      initialTab="organization"
      organization={{ ...storyNativeOrganization, workspaces: [] }}
    />
  ),
};

export const ReadOnlyProfile = {
  render: () => <MobileProfileWorkspace initialProfile={socialWriter.name} initialTab="about" />,
};

export const NewProfileSheet = {
  render: () => <MobileNewProfileSheet />,
};

export const DashboardTile = {
  render: () => <MobileDashboardAndSettings />,
};
export const RoutineTargets = {
  render: () => (
    <Frame>
      <AboutPanel profile={routineProfile} />
    </Frame>
  ),
};
export const EmptyRoutines = {
  render: () => (
    <Frame>
      <AboutPanel profile={socialRhea} />
    </Frame>
  ),
};

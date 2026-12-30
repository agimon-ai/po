import { t, useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  ActivityIcon,
  Button,
  ChevronRightIcon,
  DownloadIcon,
  Dot,
  FolderIcon,
  GearIcon,
  fontOf,
  type IconProps,
  InfoStrip,
  Input,
  LanguagesIcon,
  LockIcon,
  MessageIcon,
  MonitorIcon,
  PaletteIcon,
  Panel,
  SectionLabel,
  Select,
  SparklesIcon,
  TaskIcon,
  Textarea,
  UserIcon,
  UsersIcon,
  WrenchIcon,
} from '@agimon-ai/po-native-components';
import type { RemoteAccessStateView } from '@agimon-ai/po-remote/remoteContract';
import { deviceCategories, remoteSessionLabel } from '@agimon-ai/po-web-components/text';
import { type ComponentType, Fragment, type ReactNode, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  globalModesEditable,
  readGlobalSettingsForm,
  setGlobalSettingsField,
  setGlobalSettingsModes,
} from '../services/globalSettingsYaml';

/*
 * The Settings tab: a grouped list of the web's settings sections, each opening as a pushed screen.
 * Group, Row, NavRow and OnComputer are shared with those section screens.
 */

export function Group({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <View style={styles.group}>
      <View style={styles.groupHead}>
        <SectionLabel>{label}</SectionLabel>
        {hint ? <Text style={styles.groupHint}>{hint}</Text> : null}
      </View>
      <Panel style={styles.card}>{children}</Panel>
    </View>
  );
}

export function SessionRow({
  label,
  trustKind,
  last,
  children,
}: {
  label: string;
  trustKind?: string;
  last: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <Row title={label} description={<Badge tone="neutral">{remoteSessionLabel(trustKind, t)}</Badge>} last={last}>
      {children}
    </Row>
  );
}

/** A row on a section screen: title and hint on the left, the control on the right. */
export function Row({
  title,
  description,
  leading,
  children,
  last = false,
}: {
  title: string;
  description?: ReactNode;
  leading?: ReactNode;
  children?: ReactNode;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      {leading}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {typeof description === 'string' ? <Text style={styles.rowValue}>{description}</Text> : description}
      </View>
      {children}
    </View>
  );
}

/** A row that opens a section: icon, title, the current value in one quiet line, chevron. */
export function NavRow({
  Icon,
  title,
  value,
  onPress,
  last = false,
}: {
  Icon?: ComponentType<IconProps>;
  title: string;
  value?: ReactNode;
  onPress: () => void;
  last?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, !last && styles.divider, pressed && styles.pressed]}
    >
      {Icon ? <Icon size={18} color="dim" /> : null}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {typeof value === 'string' ? <Text style={styles.rowValue}>{value}</Text> : value}
      </View>
      <ChevronRightIcon size={16} color="faint" />
    </Pressable>
  );
}

/** Something only the computer may change: said once, quietly, with a lock rather than a disabled control. */
export function OnComputer({ children }: { children: string }) {
  return (
    <View style={styles.onComputer}>
      <LockIcon size={14} color="dim" />
      <Text style={styles.onComputerText}>{children}</Text>
    </View>
  );
}

/** A card's own controls, such as a field and its button, at the inset of the card's rows. */
export function CardBody({ children }: { children: ReactNode }) {
  return <View style={styles.cardBody}>{children}</View>;
}
export function ErrorLine({ children }: { children?: string }) {
  return children ? (
    <Text style={styles.error} accessibilityRole="alert">
      {children}
    </Text>
  ) : null;
}

/** The remote-access line both the root row and the Remote control screen show. */
export function remoteSummary(remote: RemoteAccessStateView): {
  tone: 'green' | 'yellow' | 'red' | 'muted';
  text: string;
} {
  const where = remote.publicUrl ? ` · ${remote.publicUrl.replace(/^https?:\/\//u, '')}` : '';
  if (remote.status === 'on') return { tone: 'green', text: `${t('native.remote.status.on', 'On')}${where}` };
  if (remote.status === 'starting') return { tone: 'yellow', text: t('native.remote.status.starting', 'Starting') };
  if (remote.status === 'failed') {
    return {
      tone: 'red',
      text: remote.error
        ? t('native.remote.status.failedWith', 'Failed · {error}', { error: remote.error })
        : t('native.remote.status.failed', 'Failed'),
    };
  }
  return { tone: 'muted', text: t('native.remote.status.off', 'Off') };
}

export type SettingsSection =
  | 'SettingsProviders'
  | 'SettingsDevices'
  | 'SettingsMcp'
  | 'SettingsRemote'
  | 'SettingsWorkspaces'
  | 'SettingsImages'
  | 'SettingsPlugins'
  | 'SettingsMetrics'
  | 'SettingsNotifications'
  | 'SettingsUpdates'
  | 'SettingsAppearance'
  | 'SettingsLanguage'
  | 'SettingsAccount'
  | 'SettingsTeam'
  | 'Hosts';

interface SettingsPanelEntry {
  id: string;
  pluginId?: string;
  label: string;
  detail: string;
}

export interface SettingsScreenProps {
  /** The computer's name, which heads its section when only one is paired. */
  hostAddress: string;
  hostSearch?: string;
  onHostSearch?: (query: string) => void;
  /** "3 connected"; absent until the list loads. */
  providers?: string;
  /** "2 servers"; absent until the list loads. */
  mcpServers?: string;
  movedBuiltIns?: readonly ('SettingsMcp' | 'SettingsMetrics')[];
  remote?: RemoteAccessStateView;
  /** How the app looks on this phone, as the Appearance screen names it. */
  appearance?: string;
  /** "Automatic" or "Manual", as the App updates screen names it. */
  updates?: string;
  /** The language this phone uses, as the Language screen names it. */
  language?: string;
  /** "Resize to 2000 px"; absent until read. */
  images?: string;
  /** "14 installed". */
  plugins?: string;
  /** The global settings sections plugins contribute, each with its one-line value once read. */
  sections?: readonly { id: string; label: string; summary?: string }[];
  onOpenSection?: (id: string) => void;
  /** Pages packages draw themselves, in menu order; their group is left out when there are none. */
  panels?: readonly SettingsPanelEntry[];
  onOpen: (section: SettingsSection) => void;
  onOpenPanel?: (id: string) => void;
  onOpenComputer?: () => void;
  error?: string;
  notices?: readonly { id: string; message: string }[];
  /**
   * Paired computers, when there are two or more. Providers, MCP servers, remote control and
   * defaults then belong to the computer chosen in the host drawer; Account and this phone stay phone-wide.
   */
  computers?: readonly { id: string; label: string; online: boolean; status?: string }[];
  computer?: string;
  /** All hosts is chosen: no host is selected, so only this phone and the account show. */
  phoneOnly?: boolean;
  /** All hosts is chosen: picks a computer inline, so its host and workspace groups show. */
  onChooseComputer?: (id: string) => void;
  /**
   * The Global group. Given as a function it receives the Account entry, which then sits inside Global;
   * given as a node the Account entry stays under This phone.
   */
  onMetrics?: (hostId: string) => void;
  globalSection?: ReactNode | ((account: ReactNode) => ReactNode);
  /** The host's `account-region`: a person's package may decorate or replace the Account entry. */
  accountRegion?: (entry: ReactNode) => ReactNode;
  /** The phone's hosted Po Cloud team, when it is in one; its row opens the Team screen. */
  team?: string;
  /** Live notification status summary (e.g. "Allowed · Active", "Not enabled", "Blocked", "Not enrolled"). */
  notifications?: string;
}

/** The frame around a settings page a package draws: the menu's detail as the lede, as this screen leads with its own. */
export function SettingsPanelPage({ detail, children }: { detail?: string; children: ReactNode }) {
  return <SectionPage {...(detail ? { lede: detail } : {})}>{children}</SectionPage>;
}

/**
 * Contributed labels are lowercase; a heading or row title reads in sentence case. Only a Latin first letter is
 * capitalised: other scripts have no case, or a case rule this cannot know.
 */
export function sentenceCase(text: string): string {
  return /^\p{Script=Latin}/u.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** A pushed settings page: its lede, its groups, and a footer such as the save bar pinned over them. */
export function SectionPage({ lede, footer, children }: { lede?: string; footer?: ReactNode; children: ReactNode }) {
  // The save bar rides above the keyboard, so a field being edited never hides it.
  return (
    <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        contentContainerStyle={[styles.content, footer ? styles.underFooter : undefined]}
        keyboardShouldPersistTaps="handled"
      >
        {lede ? <Text style={styles.lede}>{lede}</Text> : null}
        {children}
      </ScrollView>
      {footer}
    </KeyboardAvoidingView>
  );
}
export function SettingsScreen({
  hostAddress,
  providers,
  mcpServers,
  movedBuiltIns = [],
  remote,
  appearance,
  updates,
  language,
  images,
  plugins,
  sections = [],
  onOpenSection,
  panels = [],
  hostSearch = '',
  onHostSearch,
  onOpen,
  onOpenPanel,
  onOpenComputer,
  error,
  notices = [],
  computers = [],
  computer,
  phoneOnly = false,
  onChooseComputer,
  onMetrics,
  globalSection,
  accountRegion = (entry) => entry,
  team,
  notifications,
}: SettingsScreenProps) {
  const t = useT();
  const summary = remote ? remoteSummary(remote) : undefined;
  const several = computers.length > 1;
  const chosen = computers.find(({ id }) => id === computer);
  const name = chosen?.label ?? (hostAddress || t('native.settings.yourComputer', 'Your computer'));
  const accountEntry = accountRegion(
    <NavRow
      Icon={UserIcon}
      title={t('native.settings.account', 'Account')}
      value={t('native.settings.account.value', 'Sign in with Po, devices and recovery')}
      onPress={() => onOpen('SettingsAccount')}
    />,
  );
  const accountInGlobal = typeof globalSection === 'function';
  const vault = panels.find((panel) => panel.id === 'vault');
  const hostRows: { key: string; node: (last: boolean) => React.ReactElement<{ title: string }> }[] = [
    {
      key: 'providers',
      node: (last) => (
        <NavRow
          Icon={SparklesIcon}
          title={t('native.settings.providers', 'Providers')}
          value={providers}
          onPress={() => onOpen('SettingsProviders')}
          last={last}
        />
      ),
    },
    {
      key: 'devices',
      node: (last) => (
        <NavRow
          Icon={MonitorIcon}
          title={deviceCategories(undefined, t).names.title}
          value={t('native.settings.devices.value', 'Names and where voice is active')}
          onPress={() => onOpen('SettingsDevices')}
          last={last}
        />
      ),
    },
    ...(movedBuiltIns.includes('SettingsMcp')
      ? []
      : [
          {
            key: 'mcp',
            node: (last: boolean) => (
              <NavRow
                Icon={WrenchIcon}
                title={t('native.settings.mcpServers', 'MCP servers')}
                value={mcpServers}
                onPress={() => onOpen('SettingsMcp')}
                last={last}
              />
            ),
          },
        ]),
    {
      key: 'remote',
      node: (last) => (
        <NavRow
          Icon={LockIcon}
          title={t('native.settings.remoteControl', 'Remote control')}
          value={
            summary ? (
              <View style={styles.inline}>
                <Dot tone={summary.tone} />
                <Text style={styles.rowValue} numberOfLines={1}>
                  {summary.text}
                </Text>
              </View>
            ) : undefined
          }
          onPress={() => onOpen('SettingsRemote')}
          last={last}
        />
      ),
    },
    {
      key: 'images',
      node: (last) => (
        <NavRow
          Icon={ActivityIcon}
          title={t('native.settings.images', 'Images')}
          value={images}
          onPress={() => onOpen('SettingsImages')}
          last={last}
        />
      ),
    },
    {
      key: 'plugins',
      node: (last) => (
        <NavRow
          Icon={WrenchIcon}
          title={t('native.settings.plugins', 'Plugins')}
          value={plugins}
          onPress={() => onOpen('SettingsPlugins')}
          last={last}
        />
      ),
    },
    ...(movedBuiltIns.includes('SettingsMetrics') || panels.some((panel) => panel.id === 'metrics')
      ? []
      : [
          {
            key: 'metrics',
            node: (last: boolean) => (
              <NavRow
                Icon={TaskIcon}
                title={t('native.settings.metrics', 'Metrics')}
                value={t('native.settings.metrics.value', 'Tokens and recurring failures')}
                onPress={() => onOpen('SettingsMetrics')}
                last={last}
              />
            ),
          },
        ]),
    ...sections.map((section) => ({
      key: `section:${section.id}`,
      node: (last: boolean) => (
        <NavRow
          Icon={GearIcon}
          title={sentenceCase(section.label)}
          value={section.summary}
          onPress={() => onOpenSection?.(section.id)}
          last={last}
        />
      ),
    })),
    ...panels
      .filter((panel) => panel !== vault)
      .map((panel) => ({
        key: `panel:${panel.id}`,
        node: (last: boolean) => (
          <NavRow
            title={panel.label}
            value={sentenceCase(panel.detail)}
            onPress={() => onOpenPanel?.(panel.id)}
            last={last}
          />
        ),
      })),
  ];
  const query = hostSearch.trim().toLocaleLowerCase();
  const showVault = vault && vault.label.toLocaleLowerCase().includes(query);
  const matches = query
    ? hostRows.filter((row) => row.node(false).props.title.toLocaleLowerCase().includes(query))
    : hostRows;
  const searchLabel = t('native.settings.search', 'Search settings');
  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.lede}>
        {phoneOnly
          ? t('native.settings.lede.phone', 'How Po works on this phone.')
          : t('native.settings.lede.computer', 'How Po works on {name}, and on this phone.', { name })}
      </Text>
      <ErrorLine>{error}</ErrorLine>
      {notices.map(({ id, message }) => (
        <InfoStrip key={id} message={message} />
      ))}
      {chosen && !chosen.online ? (
        <InfoStrip
          message={t('native.settings.offline', '{name} is offline. Its settings come back when it reconnects.', {
            name: chosen.label,
          })}
        />
      ) : null}
      {phoneOnly && several && onChooseComputer ? (
        <Group label={t('native.settings.chooseComputer', 'Choose a computer')}>
          {computers.map((item, index) => (
            <NavRow
              key={item.id}
              title={item.label}
              value={
                item.status ??
                (item.online
                  ? t('native.settings.computer.online', 'Online')
                  : t('native.settings.computer.offline', 'Offline'))
              }
              onPress={() => onChooseComputer(item.id)}
              last={index === computers.length - 1}
            />
          ))}
        </Group>
      ) : null}
      {typeof globalSection === 'function' ? globalSection(accountEntry) : globalSection}
      {phoneOnly ? null : (
        <>
          <Group label={t('native.settings.hostGroup', 'Host · {name}', { name })}>
            {onHostSearch ? (
              <View style={styles.cardBody}>
                <Text style={styles.rowTitle}>{searchLabel}</Text>
                <Input accessibilityLabel={searchLabel} value={hostSearch} onChangeText={onHostSearch} />
                {!matches.length && !showVault ? (
                  <Text style={styles.rowValue}>
                    {t('native.settings.noMatches', 'No matches. Try a different search.')}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {showVault ? (
              <View style={[styles.cardBody, matches.length > 0 && styles.divider]}>
                <Text style={styles.rowTitle}>{vault.label}</Text>
                <Text style={styles.rowValue}>
                  {t('native.settings.vault.detail', 'Sign-ins, secrets and settings on {name}', { name })}
                </Text>
                <Button
                  size="card"
                  variant="outline"
                  accessibilityLabel={t('native.settings.vault.open', 'Open {label}', { label: vault.label })}
                  onPress={() => onOpenPanel?.(vault.id)}
                >
                  {t('native.settings.open', 'Open')}
                </Button>
              </View>
            ) : null}
            {matches.map((row, index) => (
              <Fragment key={row.key}>{row.node(index === matches.length - 1)}</Fragment>
            ))}
          </Group>
          <Group label={t('native.settings.workspaceGroup', 'Workspace')}>
            <NavRow
              Icon={FolderIcon}
              title={t('native.settings.workspaces', 'Workspaces')}
              value={t('native.settings.workspaces.value', 'Defaults and repository settings')}
              onPress={() => onOpen('SettingsWorkspaces')}
              last
            />
          </Group>
        </>
      )}
      <Group
        label={t('native.settings.thisPhone', 'This phone')}
        hint={t(
          'native.settings.appearance.caption',
          'Theme stays on this phone. Background and layout follow the scope shown beside each.',
        )}
      >
        {accountInGlobal ? null : accountEntry}
        {several ? (
          <NavRow
            Icon={MonitorIcon}
            title={t('native.settings.computers', 'Computers')}
            value={t('native.settings.computers.value', '{count} paired', { count: String(computers.length) })}
            onPress={() => onOpen('Hosts')}
          />
        ) : phoneOnly ? null : (
          <NavRow
            Icon={MonitorIcon}
            title={name}
            value={t('native.settings.computers.paired', 'Paired with this phone')}
            onPress={() => onOpenComputer?.()}
          />
        )}
        {team === undefined ? null : (
          <NavRow
            Icon={UsersIcon}
            title={t('native.settings.team', 'Team')}
            value={team}
            onPress={() => onOpen('SettingsTeam')}
          />
        )}
        <NavRow
          Icon={MessageIcon}
          title={t('native.settings.notifications', 'Notifications')}
          value={notifications ?? t('native.settings.notifications.inAppDefault', 'In-app')}
          onPress={() => onOpen('SettingsNotifications')}
        />
        <NavRow
          Icon={DownloadIcon}
          title={t('native.settings.updates', 'App updates')}
          value={updates}
          onPress={() => onOpen('SettingsUpdates')}
        />
        <NavRow
          Icon={PaletteIcon}
          title={t('native.settings.appearance', 'Appearance')}
          value={appearance}
          onPress={() => onOpen('SettingsAppearance')}
        />
        <NavRow
          Icon={LanguagesIcon}
          title={t('native.settings.language', 'Language')}
          value={language}
          onPress={() => onOpen('SettingsLanguage')}
          last
        />
      </Group>
      {phoneOnly && onMetrics && computers.length > 0 ? (
        <Group label={t('native.settings.metrics', 'Metrics')}>
          {computers.map((item, index) => (
            <NavRow
              key={item.id}
              Icon={ActivityIcon}
              title={item.label}
              value={item.status ?? t('native.settings.metrics.value', 'Tokens and recurring failures')}
              onPress={() => onMetrics(item.id)}
              last={index === computers.length - 1}
            />
          ))}
        </Group>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    page: { flex: 1 },
    content: { gap: theme.spacing(7), paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(10) },
    // Room for the pinned save bar, so the last field is never under it.
    underFooter: { paddingBottom: theme.spacing(28) },
    lede: {
      ...text('base', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.base,
      paddingHorizontal: theme.spacing(1),
    },
    group: { gap: theme.spacing(2) },
    groupHead: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    groupHint: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    card: { padding: 0, overflow: 'hidden' },
    cardBody: { paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3), gap: theme.spacing(3) },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      minHeight: 44,
    },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    rowValue: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm, flexShrink: 1 },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    onComputer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      marginTop: -theme.spacing(2),
    },
    onComputerText: { ...text('sm', theme.colors.dim), flex: 1 },
    noticeSaved: {
      padding: theme.spacing(3),
      backgroundColor: theme.colors['tint-green'],
      borderColor: theme.colors['edge-green'],
    },
    noticeDeferred: {
      padding: theme.spacing(3),
      backgroundColor: theme.colors['tint-yellow'],
      borderColor: theme.colors['edge-yellow'],
    },
    formField: { width: 140 },
    chips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    chip: { minHeight: 44 },
    noticeText: { ...text('sm', theme.colors.text) },
    error: { ...text('base', theme.colors.red), paddingHorizontal: theme.spacing(1) },
  };
});

const VOICE_LANGUAGES: readonly { value: string; label: string }[] = [
  { value: 'en', label: 'English (en)' },
  { value: 'vi', label: 'Tiếng Việt (vi)' },
  { value: 'zh-CN', label: '中文 (zh-CN)' },
];
const MODE_CHOICES = ['plan', 'code', 'help'] as const;

/**
 * The Global form: Name, Voice language and Default modes edit the YAML document in place, so every other
 * portable key is kept; the whole document stays reachable behind Advanced.
 */
export function GlobalSettingsView({
  yaml,
  onChange,
  onSave,
  busy = false,
  error,
  notice,
  noticeTone = 'saved',
  conflict = false,
  onReload,
  account,
  onOpenAccount,
}: {
  yaml: string;
  onChange: (yaml: string) => void;
  onSave: () => void;
  busy?: boolean;
  error?: string;
  notice?: string;
  /** Saved everywhere reads jade; saved but still waiting on a computer reads yellow. */
  noticeTone?: 'saved' | 'deferred';
  /** Another device saved first: the draft stays and Reload fetches theirs. */
  conflict?: boolean;
  onReload?: () => void;
  /** The signed-in account, as the Account sign-in row names it. */
  account?: string;
  onOpenAccount?: () => void;
}) {
  const t = useT();
  const [advanced, setAdvanced] = useState(false);
  let form = { name: '', language: '', modes: [] as string[] };
  try {
    form = readGlobalSettingsForm(yaml);
  } catch {
    // A document the form cannot read is still editable as YAML.
  }
  const modesEditable = globalModesEditable(yaml);
  const languages =
    form.language && !VOICE_LANGUAGES.some(({ value }) => value === form.language)
      ? [...VOICE_LANGUAGES, { value: form.language, label: form.language }]
      : VOICE_LANGUAGES;
  const modeLabel = (mode: string) =>
    mode === 'plan'
      ? t('native.settings.global.mode.plan', 'Plan')
      : mode === 'code'
        ? t('native.settings.global.mode.code', 'Code')
        : mode === 'help'
          ? t('native.settings.global.mode.help', 'Help')
          : mode;
  const modeChoices = [...new Set([...MODE_CHOICES, ...form.modes])];
  return (
    <>
      <Row
        title={t('native.settings.global.name', 'Name')}
        description={t('native.settings.global.nameHelp', 'How Po refers to you in new conversations.')}
      >
        <View style={styles.formField}>
          <Input
            value={form.name}
            accessibilityLabel={t('native.settings.global.name', 'Name')}
            onChangeText={(value) => onChange(setGlobalSettingsField(yaml, 'person', 'name', value))}
            disabled={busy}
          />
        </View>
      </Row>
      <Row title={t('native.settings.global.voice', 'Voice language')}>
        <Select
          title={t('native.settings.global.voice', 'Voice language')}
          options={languages.map((option) => ({ ...option }))}
          {...(form.language ? { value: form.language } : {})}
          placeholder={t('native.settings.global.notSet', 'Not set')}
          onValueChange={(value) => onChange(setGlobalSettingsField(yaml, 'voice', 'language', value))}
          clearLabel={t('native.settings.global.notSet', 'Not set')}
          onClear={() => onChange(setGlobalSettingsField(yaml, 'voice', 'language', ''))}
          disabled={busy}
        />
      </Row>
      <Row
        title={t('native.settings.global.modes', 'Default modes')}
        description={
          modesEditable
            ? form.modes.map(modeLabel).join(', ') || t('native.settings.global.notSet', 'Not set')
            : t('native.settings.global.modesInYaml', 'Set per mode. Edit them as YAML below.')
        }
        last={modesEditable}
      />
      {modesEditable ? (
        <View style={styles.chips}>
          {modeChoices.map((mode) => {
            const on = form.modes.includes(mode);
            return (
              <Button
                key={mode}
                variant={on ? 'secondary' : 'outline'}
                size="sm"
                style={styles.chip}
                disabled={busy}
                accessibilityState={{ selected: on }}
                onPress={() =>
                  onChange(
                    setGlobalSettingsModes(
                      yaml,
                      on ? form.modes.filter((item) => item !== mode) : [...form.modes, mode],
                    ),
                  )
                }
              >
                {modeLabel(mode)}
              </Button>
            );
          })}
        </View>
      ) : null}
      {/* Where Settings already lists Account, this row is left to it. */}
      {onOpenAccount ? (
        <NavRow
          title={t('native.settings.global.account', 'Account sign-in')}
          {...(account ? { value: account } : {})}
          onPress={onOpenAccount}
        />
      ) : account ? (
        <Row title={t('native.settings.global.account', 'Account sign-in')} description={account} />
      ) : null}
      <CardBody>
        <ErrorLine>{error}</ErrorLine>
        {notice ? (
          <Panel style={noticeTone === 'deferred' ? styles.noticeDeferred : styles.noticeSaved}>
            <Text accessibilityLiveRegion="polite" style={styles.noticeText}>
              {notice}
            </Text>
          </Panel>
        ) : null}
        {conflict ? (
          <InfoStrip
            message={t('native.settings.global.conflict', 'Another device saved first. Your changes are kept here.')}
            {...(onReload ? { actionLabel: t('native.settings.global.reload', 'Reload'), onAction: onReload } : {})}
          />
        ) : null}
        <Button size="lg" onPress={onSave} disabled={busy}>
          {t('native.settings.global.save', 'Save preferences')}
        </Button>
      </CardBody>
      <NavRow
        title={t('native.settings.global.advanced', 'Advanced: edit as YAML')}
        onPress={() => setAdvanced((open) => !open)}
        last={!advanced}
      />
      {advanced ? (
        <CardBody>
          <Text style={styles.rowValue}>
            {t(
              'native.settings.global.description',
              'Modes, subagents, web, native, and voice language only. Host settings override Global.',
            )}
          </Text>
          <Textarea
            accessibilityLabel={t('native.settings.global.yaml', 'Global settings YAML')}
            value={yaml}
            onChangeText={onChange}
            rows={8}
            disabled={busy}
          />
        </CardBody>
      ) : null}
    </>
  );
}

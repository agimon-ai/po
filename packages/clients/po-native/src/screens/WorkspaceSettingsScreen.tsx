import { t, useT } from '@agimon-ai/po-core/native';
import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';
import {
  Button,
  CheckIcon,
  Dot,
  EmptyState,
  fontOf,
  BranchIcon,
  FolderIcon,
  GearIcon,
  InfoStrip,
  ListRow,
  WrenchIcon,
} from '@agimon-ai/po-native-components';
import { settingsKeyOf } from '@agimon-ai/po-web-dashboard/core';
import type {
  RepositoryCatalogOption,
  RepositorySelectionChanges,
  RepositorySettingsView,
  SettingsRepository,
  SettingsValueView,
} from '@agimon-ai/po-web-dashboard/types';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { HostRuntimeState } from '../app/hostRuntimes';
import { reviewForWorkspace, useCoordination } from '../app/orgChart';
import { hostDisplayName } from '../services/deviceTrust';
import {
  discoverMcpCatalog,
  type GitAuthView,
  listRepositories,
  type McpCatalog,
  type McpCatalogServer,
  NOT_INSTALLED,
  readGitAuth,
  readMcpCatalog,
  readRepositorySettings,
  readSettingsConfig,
  writeRepositorySelection,
} from '../services/settingsApi';
import { useSettingsSections } from './ContributedSettingsScreen';
import { CardOption, Note, SaveBar, SelectRow, StateRow } from './SettingsFields';
import { ErrorLine, Group, NavRow, Row, SectionPage, sentenceCase } from './SettingsScreen';

/*
 * The Workspaces area: pick a repository, then its defaults, the plugin settings it may override,
 * how git reaches its remote, and its MCP servers. Each opens as its own page, as on the web.
 */

// Read at render, so it follows the current language.
const inherit = () => t('native.workspaceSettings.inherit', 'Inherit');

/** "3 servers · Up to date", and whether the catalog is fresh, for the hub row. */
export function mcpSummary(catalog: McpCatalog): { text: string; fresh: boolean } {
  const count = catalog.servers.length;
  return {
    text: `${count === 1 ? t('native.mcp.summary.one', '1 server') : t('native.mcp.summary.many', '{count} servers', { count: String(count) })} · ${catalog.sync.fresh ? t('native.workspaceSettings.upToDate', 'Up to date') : t('native.workspaceSettings.needsSync', 'Needs a sync')}`,
    fresh: catalog.sync.fresh,
  };
}

/** "build · design, source-control · default", what a new session here starts with. */
export function defaultsSummary(view: RepositorySettingsView): string {
  const { preset, domains, profile } = view.selection;
  return [
    preset.effective ?? t('native.workspaceSettings.noPreset', 'No preset'),
    domains.effective?.join(', ') || t('native.workspaceSettings.noDomains', 'No domains'),
    profile.effective ?? t('native.workspaceSettings.noProfile', 'No profile'),
  ].join(' · ');
}

/** How many of a section's values this workspace sets itself. */
export function overridesSummary(
  section: SettingsSectionContribution,
  values: Readonly<Record<string, SettingsValueView>>,
): string {
  const set = section.fields.filter((field) => values[settingsKeyOf(field)]?.origin === 'repository').length;
  if (set > 0) return t('native.workspaceSettings.setHere', '{count} set here', { count: String(set) });
  // A Global value arrives as the default origin marked fromGlobal; it is named before the computer is.
  return section.fields.some((field) => values[settingsKeyOf(field)]?.fromGlobal === true)
    ? t('native.workspaceSettings.usesGlobalLayer', 'From Global')
    : t('native.workspaceSettings.usesHost', 'Uses the computer values');
}

const GIT_METHODS: Record<GitAuthView['method'], () => string> = {
  none: () => t('native.workspaceSettings.git.none', "This machine's git"),
  https: () => t('native.workspaceSettings.git.https', 'HTTPS token'),
  ssh: () => t('native.workspaceSettings.git.ssh', 'SSH key'),
};

function optionDetail(options: readonly RepositoryCatalogOption[], name: string): string | undefined {
  const option = options.find((candidate) => candidate.name === name);
  return (
    option?.description ??
    (option?.layers
      ? t('native.workspaceSettings.layers', 'Layers: {layers}', {
          layers: option.layers.join(', ') || t('native.workspaceSettings.none', 'none'),
        })
      : undefined)
  );
}

export interface WorkspaceDefaultsScreenProps {
  settings?: RepositorySettingsView;
  /** Pending changes; null on a key means inherit. */
  changes: RepositorySelectionChanges;
  busy: boolean;
  error?: string;
  note?: string;
  onChange: (patch: RepositorySelectionChanges) => void;
  onSave: () => void;
  onDiscard: () => void;
  onRetry: () => void;
}

/** What the next session in one repository starts with: preset and domains as cards, profile from a sheet. */
export function WorkspaceDefaultsScreen({
  settings,
  changes,
  busy,
  error,
  note,
  onChange,
  onSave,
  onDiscard,
  onRetry,
}: WorkspaceDefaultsScreenProps) {
  const dirty = Object.keys(changes).length;
  const lede = t(
    'native.workspaceSettings.defaults.lede',
    'What the next session in this repository starts with. Leave one on inherit to follow the computer.',
  );
  if (settings === undefined) {
    return (
      <SectionPage lede={lede}>
        <Group label={t('native.workspaceSettings.defaults', 'Defaults')}>
          {error ? (
            <StateRow
              title={t('native.workspaceSettings.defaults.readFailed', "Po couldn't read this workspace's defaults")}
              description={error}
              onRetry={onRetry}
            />
          ) : (
            <StateRow
              title={t('native.workspaceSettings.defaults.reading', 'Reading the defaults')}
              description={t('native.common.takesAMoment', 'This takes a moment.')}
            />
          )}
        </Group>
      </SectionPage>
    );
  }
  const { selection, catalogs } = settings;
  // A pending change wins, null included; otherwise what the repository itself sets.
  const preset = Object.hasOwn(changes, 'preset') ? changes.preset : selection.preset.repository;
  const domains = Object.hasOwn(changes, 'domains') ? changes.domains : selection.domains.repository;
  const profile = Object.hasOwn(changes, 'profile') ? changes.profile : selection.profile.repository;
  const chosenDomains = new Set(domains ?? []);
  return (
    <SectionPage lede={lede} footer={<SaveBar count={dirty} busy={busy} onSave={onSave} onDiscard={onDiscard} />}>
      <ErrorLine>{error}</ErrorLine>
      <Group label={t('native.workspaceSettings.preset', 'Preset')}>
        <CardOption
          title={inherit()}
          detail={t('native.workspaceSettings.fromHost', 'From the computer: {value}', {
            value:
              selection.preset.origin === 'repository'
                ? t('native.workspaceSettings.hostChoice', "the computer's choice")
                : (selection.preset.effective ?? t('native.workspaceSettings.none', 'none')),
          })}
          selected={preset == null}
          disabled={busy}
          onPress={() => onChange({ preset: null })}
          last={catalogs.presets.length === 0}
        />
        {catalogs.presets.map((option, index) => (
          <CardOption
            key={option.name}
            title={option.name}
            {...(optionDetail(catalogs.presets, option.name)
              ? { detail: optionDetail(catalogs.presets, option.name) }
              : {})}
            selected={preset === option.name}
            disabled={busy}
            onPress={() => onChange({ preset: option.name })}
            last={index === catalogs.presets.length - 1}
          />
        ))}
      </Group>

      <Group
        label={t('native.workspaceSettings.domains', 'Domains')}
        hint={t(
          'native.workspaceSettings.domains.hint',
          'Pick any. Inherit follows the computer; No domains loads none.',
        )}
      >
        <CardOption
          title={inherit()}
          detail={t('native.workspaceSettings.fromHost', 'From the computer: {value}', {
            value:
              selection.domains.origin === 'repository'
                ? t('native.workspaceSettings.hostSet', "the computer's set")
                : selection.domains.effective?.join(', ') || t('native.workspaceSettings.none', 'none'),
          })}
          selected={domains == null}
          disabled={busy}
          onPress={() => onChange({ domains: null })}
        />
        <CardOption
          title={t('native.workspaceSettings.noDomains', 'No domains')}
          selected={domains != null && domains.length === 0}
          disabled={busy}
          onPress={() => onChange({ domains: [] })}
          last={catalogs.domains.length === 0}
        />
        {catalogs.domains.length > 0 ? (
          <View
            style={styles.chips}
            accessibilityRole="list"
            accessibilityLabel={t('native.workspaceSettings.domains', 'Domains')}
          >
            {catalogs.domains.map((domain) => {
              const active = chosenDomains.has(domain.name);
              return (
                <Pressable
                  key={domain.name}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: active, disabled: busy }}
                  {...(domain.description ? { accessibilityHint: domain.description } : {})}
                  disabled={busy}
                  hitSlop={4}
                  onPress={() =>
                    onChange({
                      domains: active
                        ? [...chosenDomains].filter((name) => name !== domain.name)
                        : [...chosenDomains, domain.name],
                    })
                  }
                  style={({ pressed }) => [styles.chip(active), pressed && styles.pressed]}
                >
                  {active ? <CheckIcon size={14} color="green" /> : null}
                  <Text style={styles.chipText(active)}>{domain.name}</Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </Group>

      <Group label={t('native.workspaceSettings.profile', 'Profile')}>
        <SelectRow
          title={t('native.workspaceSettings.profile', 'Profile')}
          {...(profile == null ? {} : { value: profile })}
          placeholder={t('native.workspaceSettings.inheritValue', 'Inherit ({value})', {
            value: selection.profile.effective ?? t('native.workspaceSettings.none', 'none'),
          })}
          options={catalogs.profiles.map((option) => ({
            value: option.name,
            label: option.name,
            ...(option.description ? { detail: option.description } : {}),
          }))}
          onValueChange={(value) => onChange({ profile: value })}
          {...(profile == null ? {} : { clearLabel: inherit(), onClear: () => onChange({ profile: null }) })}
          disabled={busy}
          last
        />
      </Group>
      <Note>
        {note ??
          t(
            'native.workspaceSettings.defaults.afterSave',
            'After saving, the next session in this workspace starts with these.',
          )}
      </Note>
    </SectionPage>
  );
}

/** Reads one repository's defaults and writes the pending changes with the hash it read. */
export function useWorkspaceDefaults(repositoryId: string, hostId?: string): WorkspaceDefaultsScreenProps {
  const [settings, setSettings] = useState<RepositorySettingsView>();
  const [changes, setChanges] = useState<RepositorySelectionChanges>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(undefined);
    void readRepositorySettings(repositoryId, hostId).then((read) => {
      if (!live) return;
      if ('settings' in read) setSettings(read.settings);
      else setError(read.error);
    });
    return () => {
      live = false;
    };
  }, [repositoryId, hostId, attempt]);
  return {
    ...(settings ? { settings } : {}),
    changes,
    busy,
    ...(error ? { error } : {}),
    ...(note ? { note } : {}),
    onChange: (patch) => {
      setNote(undefined);
      setChanges((current) => ({ ...current, ...patch }));
    },
    onSave: () => {
      if (busy || settings === undefined || Object.keys(changes).length === 0) return;
      setBusy(true);
      setError(undefined);
      void writeRepositorySelection({ repositoryId, expectedHash: settings.hash, changes }, hostId).then((written) => {
        setBusy(false);
        if ('error' in written) {
          setError(written.error);
          // A stale hash means the file changed elsewhere; show what it holds now.
          setAttempt((value) => value + 1);
          return;
        }
        setSettings(written.settings);
        setChanges({});
        setNote(
          t('native.workspaceSettings.defaults.saved', 'Saved. The next session in this workspace starts with these.'),
        );
      });
    },
    onDiscard: () => setChanges({}),
    onRetry: () => setAttempt((value) => value + 1),
  };
}

function serverLine(server: McpCatalogServer): {
  tone: 'green' | 'yellow' | 'magenta' | 'red' | 'muted';
  text: string;
} {
  const count = String(server.tools.length);
  const tools =
    server.tools.length === 1
      ? t('native.workspaceSettings.tools.one', '{count} tool', { count })
      : t('native.workspaceSettings.tools.many', '{count} tools', { count });
  if (server.state === 'connected')
    return { tone: 'green', text: t('native.workspaceSettings.server.connected', 'Connected · {tools}', { tools }) };
  if (server.state === 'degraded')
    return {
      tone: 'yellow',
      text: server.error ?? t('native.workspaceSettings.server.degraded', 'Degraded · {tools}', { tools }),
    };
  if (server.state === 'needs-auth')
    return {
      tone: 'magenta',
      text: t('native.workspaceSettings.server.needsAuth', 'Needs sign-in. Sign in from Po on your computer.'),
    };
  if (server.state === 'failed')
    return { tone: 'red', text: server.error ?? t('native.workspaceSettings.server.failed', 'Failed to connect') };
  if (server.state === 'connecting')
    return { tone: 'yellow', text: t('native.workspaceSettings.server.connecting', 'Connecting') };
  return {
    tone: 'muted',
    text: t('native.workspaceSettings.server.idle', 'Not connected. Run discovery to see what this server offers.'),
  };
}

export interface McpCatalogScreenProps {
  catalog?: McpCatalog;
  busy: boolean;
  error?: string;
  onDiscover: () => void;
  onRetry: () => void;
}

/** One workspace's MCP servers, from the catalog synced on the computer. */
export function McpCatalogScreen({ catalog, busy, error, onDiscover, onRetry }: McpCatalogScreenProps) {
  const t = useT();
  if (catalog === undefined) {
    return (
      <SectionPage>
        <Group label={t('native.workspaceSettings.catalog', 'Catalog')}>
          {error === NOT_INSTALLED ? (
            <StateRow
              title={t('native.workspaceSettings.catalog.notInstalled', 'MCP servers are not part of this copy of Po')}
            />
          ) : error ? (
            <StateRow
              title={t('native.workspaceSettings.catalog.readFailed', "Po couldn't read the MCP catalog just now")}
              description={error}
              onRetry={onRetry}
            />
          ) : (
            <StateRow
              title={t('native.workspaceSettings.catalog.reading', 'Reading the catalog')}
              description={t('native.common.takesAMoment', 'This takes a moment.')}
            />
          )}
        </Group>
      </SectionPage>
    );
  }
  return (
    <SectionPage>
      <Group
        label={t('native.workspaceSettings.catalog', 'Catalog')}
        hint={t(
          'native.workspaceSettings.catalog.hint',
          'Po reads the cached catalog on this machine. Discovery contacts each configured server.',
        )}
      >
        <Row
          title={
            catalog.sync.fresh
              ? t('native.workspaceSettings.upToDate', 'Up to date')
              : t('native.workspaceSettings.needsSync', 'Needs a sync')
          }
          {...(catalog.sync.reasons.length > 0 ? { description: catalog.sync.reasons.join(' ') } : {})}
          leading={<Dot tone={catalog.sync.fresh ? 'green' : 'yellow'} />}
          last
        >
          <Button
            variant="outline"
            size="sm"
            loading={busy}
            loadingLabel={t('native.workspaceSettings.discovering', 'Discovering')}
            onPress={onDiscover}
          >
            {t('native.workspaceSettings.discover', 'Discover')}
          </Button>
        </Row>
      </Group>
      <ErrorLine>{error}</ErrorLine>
      <Group label={t('native.mcp.servers', 'Servers')}>
        {catalog.servers.length === 0 ? (
          <EmptyState
            size="compact"
            surface="plain"
            title={t('native.mcp.empty.title', 'No servers yet')}
            description={t(
              'native.workspaceSettings.catalog.emptyDescription',
              'Add one in Po on your computer, then discover it here.',
            )}
          />
        ) : (
          catalog.servers.map((server, index) => {
            const line = serverLine(server);
            return (
              <Row
                key={server.name}
                title={server.name}
                description={line.text}
                leading={<Dot tone={line.tone} />}
                last={index === catalog.servers.length - 1}
              />
            );
          })
        )}
      </Group>
      {catalog.droppedServers.length > 0 ? (
        <Note>
          {t('native.workspaceSettings.catalog.dropped', 'Left out by policy: {servers}', {
            servers: catalog.droppedServers.join(', '),
          })}
        </Note>
      ) : null}
      {catalog.diagnostics.map((diagnostic) => (
        <Note key={diagnostic}>{diagnostic}</Note>
      ))}
    </SectionPage>
  );
}

export function useMcpCatalog(workspaceId: string, hostId?: string): McpCatalogScreenProps {
  const [catalog, setCatalog] = useState<McpCatalog>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const load = useCallback(() => {
    setError(undefined);
    void readMcpCatalog(workspaceId, hostId).then((read) =>
      'catalog' in read ? setCatalog(read.catalog) : setError(read.error),
    );
  }, [workspaceId, hostId]);
  useEffect(load, [load]);
  return {
    ...(catalog ? { catalog } : {}),
    busy,
    ...(error ? { error } : {}),
    onDiscover: () => {
      setBusy(true);
      setError(undefined);
      void discoverMcpCatalog(workspaceId, hostId).then((found) => {
        setBusy(false);
        if ('catalog' in found) setCatalog(found.catalog);
        else setError(found.error);
      });
    },
    onRetry: load,
  };
}

export type WorkspacePage =
  | { page: 'defaults' }
  | { page: 'section'; section: SettingsSectionContribution }
  | { page: 'git' }
  | { page: 'mcp' }
  | { page: 'plugins' };

export interface WorkspaceHubViewProps {
  repositories: readonly SettingsRepository[];
  repositoryId?: string;
  defaults?: string;
  sections: readonly { section: SettingsSectionContribution; summary?: string }[];
  git?: string;
  moveMcp?: boolean;
  hasMovedPlugins?: boolean;
  mcp?: { text: string; fresh: boolean };
  error?: string;
  /** Workspace-only pieces the app adds, such as its providers. */
  extra?: ReactNode;
  onSelectRepository: (repositoryId: string) => void;
  onOpen: (page: WorkspacePage) => void;
}

export function WorkspaceHubView({
  repositories,
  repositoryId,
  defaults,
  sections,
  git,
  moveMcp,
  hasMovedPlugins,
  mcp,
  error,
  extra,
  onSelectRepository,
  onOpen,
}: WorkspaceHubViewProps) {
  const t = useT();
  if (repositories.length === 0) {
    return (
      <SectionPage>
        <ErrorLine>{error}</ErrorLine>
        <Group label={t('native.workspaceSettings.repository', 'Repository')}>
          <Row
            title={t('native.workspaceSettings.noRepository', 'No repository yet')}
            description={t(
              'native.workspaceSettings.noRepository.description',
              'Open a session inside a Git or .po repository to set its defaults here.',
            )}
            last
          />
        </Group>
      </SectionPage>
    );
  }
  return (
    <SectionPage>
      <ErrorLine>{error}</ErrorLine>
      <Group label={t('native.workspaceSettings.repository', 'Repository')}>
        <SelectRow
          title={t('native.workspaceSettings.appliesTo', 'Settings apply to')}
          {...(repositoryId === undefined ? {} : { value: repositoryId })}
          placeholder={t('native.workspaceSettings.chooseWorkspace', 'Choose a workspace')}
          options={repositories.map((repository) => ({
            value: repository.id,
            label: repository.name,
            detail: repository.path,
          }))}
          onValueChange={onSelectRepository}
          last
        />
      </Group>
      {repositoryId === undefined ? null : (
        <>
          <Group
            label={t('native.workspaceSettings.defaults', 'Defaults')}
            hint={t('native.workspaceSettings.defaults.hint', 'What the next session in this repository starts with.')}
          >
            <NavRow
              Icon={BranchIcon}
              title={t('native.workspaceSettings.defaults.row', 'Preset, domains and profile')}
              value={defaults}
              onPress={() => onOpen({ page: 'defaults' })}
              last
            />
          </Group>
          {sections.length > 0 ? (
            <Group
              label={t('native.workspaceSettings.pluginSettings', 'Plugin settings')}
              hint={t('native.workspaceSettings.pluginSettings.hintHost', "Leave a value alone to use the computer's.")}
            >
              {sections.map(({ section, summary }, index) => (
                <NavRow
                  key={section.id}
                  Icon={GearIcon}
                  title={sentenceCase(section.label)}
                  value={summary}
                  onPress={() => onOpen({ page: 'section', section })}
                  last={index === sections.length - 1}
                />
              ))}
            </Group>
          ) : null}
          {extra}
          {hasMovedPlugins ? (
            <Group label={t('native.settings.plugins', 'Plugins')}>
              <NavRow
                title={t('native.workspaceSettings.pluginSettings', 'Plugin settings')}
                onPress={() => onOpen({ page: 'plugins' })}
                last
              />
            </Group>
          ) : null}
          <Group label={t('native.workspaceSettings.connections', 'Connections')}>
            <NavRow
              Icon={FolderIcon}
              title={t('native.workspaceSettings.gitRemote', 'Git remote')}
              value={git}
              onPress={() => onOpen({ page: 'git' })}
              last={moveMcp}
            />
            {moveMcp ? null : (
              <NavRow
                Icon={WrenchIcon}
                title={t('native.workspaceSettings.mcpServers', 'MCP servers')}
                value={
                  mcp ? (
                    <View style={styles.inline}>
                      <Dot tone={mcp.fresh ? 'green' : 'yellow'} />
                      <Text style={styles.dim}>{mcp.text}</Text>
                    </View>
                  ) : undefined
                }
                onPress={() => onOpen({ page: 'mcp' })}
                last
              />
            )}
          </Group>
        </>
      )}
    </SectionPage>
  );
}

/** Reads the workspaces and the chosen one's summaries; each row opens that workspace's page. */
export function WorkspaceSettingsScreen({
  hostId,
  extra,
  moved,
  moveMcp,
  onOpen,
}: {
  hostId?: string;
  extra?: (repositoryId: string) => ReactNode;
  moved?: (section: { pluginId: string; pluginPage?: string }, workspaceId: string) => boolean;
  moveMcp?: boolean;
  onOpen: (repository: SettingsRepository, page: WorkspacePage) => void;
}) {
  const [repositories, setRepositories] = useState<readonly SettingsRepository[]>([]);
  const [repositoryId, setRepositoryId] = useState<string>();
  const [defaults, setDefaults] = useState<string>();
  const [values, setValues] = useState<Readonly<Record<string, SettingsValueView>>>();
  const [git, setGit] = useState<string>();
  const [mcp, setMcp] = useState<{ text: string; fresh: boolean }>();
  const [error, setError] = useState<string>();
  const allSections = useSettingsSections('workspace', hostId, repositoryId);
  const sections = allSections.filter((section) => repositoryId === undefined || !moved?.(section, repositoryId));
  const repository = repositories.find((entry) => entry.id === repositoryId);

  useEffect(() => {
    let live = true;
    void listRepositories(hostId).then((listed) => {
      if (!live) return;
      if ('error' in listed) return setError(listed.error);
      setRepositories(listed.repositories);
      // An open workspace first, as the one a person most likely means.
      const first = listed.repositories.find((entry) => entry.active) ?? listed.repositories[0];
      setRepositoryId((current) => current ?? first?.id);
    });
    return () => {
      live = false;
    };
  }, [hostId]);

  const keys = sections.flatMap((section) => section.fields.map(settingsKeyOf)).join('\n');
  useEffect(() => {
    if (repository === undefined) return;
    let live = true;
    setDefaults(undefined);
    setValues(undefined);
    setGit(undefined);
    setMcp(undefined);
    const workspace = { workspaceId: repository.id, repoRoot: repository.path };
    void readRepositorySettings(repository.id, hostId).then((read) => {
      if (live && 'settings' in read) setDefaults(defaultsSummary(read.settings));
    });
    if (keys !== '')
      void readSettingsConfig(keys.split('\n'), workspace, hostId).then((read) => {
        if (live && 'config' in read) setValues(read.config.values);
      });
    // A package this computer does not run leaves its row without a summary.
    void readGitAuth(repository.id, hostId).then((read) => {
      if (live && 'auth' in read) setGit(GIT_METHODS[read.auth.method]());
    });
    if (!moveMcp)
      void readMcpCatalog(repository.id, hostId).then((read) => {
        if (live && 'catalog' in read) setMcp(mcpSummary(read.catalog));
      });
    return () => {
      live = false;
    };
  }, [repository, hostId, keys, moveMcp]);

  return (
    <WorkspaceHubView
      repositories={repositories}
      moveMcp={moveMcp}
      hasMovedPlugins={moveMcp || sections.length < allSections.length}
      {...(repositoryId === undefined ? {} : { repositoryId })}
      {...(defaults === undefined ? {} : { defaults })}
      sections={sections.map((section) => ({
        section,
        ...(values === undefined ? {} : { summary: overridesSummary(section, values) }),
      }))}
      {...(git === undefined ? {} : { git })}
      {...(mcp === undefined ? {} : { mcp })}
      {...(error === undefined ? {} : { error })}
      {...(repositoryId === undefined || extra === undefined ? {} : { extra: extra(repositoryId) })}
      onSelectRepository={setRepositoryId}
      onOpen={(page) => {
        if (repository) onOpen(repository, page);
      }}
    />
  );
}

const styles = StyleSheet.create((theme) => {
  const sm = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  };
  return {
    dim: { ...sm, color: theme.colors.dim },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2), padding: theme.spacing(4) },
    chip: (active: boolean) => ({
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(3),
      borderRadius: 999,
      borderWidth: 1,
      borderColor: active ? theme.colors.green : theme.colors['border-soft'],
      backgroundColor: active ? theme.colors['tint-green'] : 'transparent',
    }),
    chipText: (active: boolean) => ({
      ...sm,
      fontWeight: active ? theme.fontWeight.medium : theme.fontWeight.regular,
      color: active ? theme.colors.green : theme.colors.dim,
    }),
    pressed: { opacity: 0.7 },
  };
});

export function WorkspaceCoordinationSettings({
  host,
  workspaceId,
  onReview,
}: {
  host: HostRuntimeState;
  workspaceId: string;
  onReview: (workspace: string, review: string) => void;
}) {
  const t = useT();
  const { coordination, coverage, writable } = useCoordination(host);
  const row = coordination?.workspaces.find(({ id }) => id === workspaceId);
  const review = reviewForWorkspace(coordination, workspaceId);
  const pinned = review?.pinnedMemberIds.includes(workspaceId) === true;
  const removalBlocked = review?.coordinatorWorkspaceId === workspaceId && review.permittedActions.clear;
  const hostName = hostDisplayName(host.host);
  return (
    <Group label={t('native.orgChart.settings', 'Coordination')}>
      {coverage === 'stale' && (
        <InfoStrip
          message={t(
            'native.orgChart.offlineSnapshot',
            'Showing last confirmed reporting. Review and role changes are unavailable while this host is offline.',
          )}
        />
      )}
      {row && (
        <ListRow
          title={t('native.orgChart.approval', 'Repository approval')}
          description={
            pinned
              ? t('native.orgChart.savedOnHost', 'This workspace is in the saved approval on {hostName}.', { hostName })
              : row.reporting.status === 'approved'
                ? t('native.orgChart.active', 'Repository reporting is active.')
                : row.reporting.status === 'suspended'
                  ? t('native.orgChart.paused', 'Reporting is paused. Home has not taken over.')
                  : t('native.orgChart.inactive', 'No active repository reporting for this workspace.')
          }
        />
      )}
      {row && (
        <ListRow
          title={t('native.orgChart.eligibility', 'Eligibility')}
          description={
            row.reporting.status === 'sandboxed'
              ? t(
                  'native.orgChart.sandboxed',
                  'Excluded while running in a container. The saved approval is not deleted.',
                )
              : !row.available
                ? t('native.orgChart.workspaceUnavailable', 'This workspace is unavailable.')
                : t('native.orgChart.workspaceAvailable', 'Available on this computer.')
          }
        />
      )}
      {review ? (
        <>
          {removalBlocked && (
            <InfoStrip
              message={t(
                'native.orgChart.removalBlocked',
                'This workspace cannot be removed while it has a saved repository approval. Clearing approval does not remove the workspace.',
              )}
            />
          )}
          <ListRow
            title={t('native.orgChart.reviewOnHost', 'Review on {hostName}', { hostName })}
            disclosure
            onPress={() => onReview(workspaceId, review.coordinatorWorkspaceId)}
          />
          {!writable && (
            <InfoStrip message={t('native.orgChart.readOnlyConnection', 'Read only on this connection.')} />
          )}
        </>
      ) : coverage === 'stale' ? null : (
        <InfoStrip
          message={
            coverage === 'live' || coverage === 'denied'
              ? t('native.orgChart.readOnlyWorkspace', 'Read only. No owner review is available for this workspace.')
              : t('native.orgChart.settingsUnavailable', 'Coordination information is unavailable.')
          }
        />
      )}
    </Group>
  );
}

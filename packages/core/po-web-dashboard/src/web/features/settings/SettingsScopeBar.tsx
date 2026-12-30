import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from '@agimon-ai/po-web-components';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import type { SettingsRepository } from '../../../types/settings';
import { splitHostId } from '../../lib/hostIdentity';
import { registeredWebPluginHostIds } from '../../lib/pluginRegistry';
import { listSettingsRepositories } from '../../lib/settingsApi';
import {
  HOSTS_SECTION_ID,
  REPOSITORY_SECTION_PREFIX,
  settingsScopeOf,
  settingsScopeTwin,
  settingsSection,
  settingsSectionGroups,
  type SettingsScope,
} from '../../lib/settingsSections';
import { accountStore } from '../../stores/accountStore';
import { setSettingsSearch, settingsSearchStore } from '../../stores/settingsSearchStore';
import { workspaceHostLabelsStore, workspacesStore } from '../../stores/workspacesStore';
import { rememberedRepository, rememberRepository } from './rememberedRepository';

const WORKSPACE_VALUE_PREFIX = 'workspace:';
const HOST_VALUE_PREFIX = 'host:';
const GLOBAL_VALUE = 'global';

export interface SettingsScopeProps {
  /** The current Settings page id. */
  active: string | undefined;
  hosts?: readonly { id: string; name: string }[];
  isSignedInWorkerOrigin?: boolean;
  canManageHosts?: boolean;
  /** The workspace the page was opened from, carried on every Settings link. */
  repositoryId?: string;
}

/** Every host this shell can name: the template's list, or each registered host with its remembered label. */
export function useSettingsHosts(supplied?: readonly { id: string; name: string }[]) {
  const t = useT();
  const labels = useStore(workspaceHostLabelsStore, (state) => state);
  return (
    supplied ??
    registeredWebPluginHostIds().map((id) => ({
      id,
      name: labels[id] ?? t('webDashboard.settings.menu.computer', 'Computer {id}', { id: id.slice(0, 8) }),
    }))
  );
}

/** The hub's workspaces, read again whenever the workspace list changes. */
function useSettingsRepositories(): readonly SettingsRepository[] {
  const fingerprint = useStore(workspacesStore, (state) => state.order.join('\n'));
  const [repositories, setRepositories] = useState<readonly SettingsRepository[]>([]);
  useEffect(() => {
    let current = true;
    void listSettingsRepositories().then((result) => {
      if (current && result.ok) setRepositories(result.repositories);
    });
    return () => {
      current = false;
    };
  }, [fingerprint]);
  return repositories;
}

/** Signed in to Po, or on a signed-in Po Cloud page: only then is Global (cloud) its own side. */
export function useSettingsSignedIn(isSignedInWorkerOrigin = false): boolean {
  const signedIn = useStore(accountStore, (state) => state.status.signedIn);
  return isSignedInWorkerOrigin || signedIn;
}

/** Which side the open page is on, and which host it reads. */
export function useSettingsScope({
  active,
  isSignedInWorkerOrigin = false,
  canManageHosts = false,
}: Pick<SettingsScopeProps, 'active' | 'isSignedInWorkerOrigin' | 'canManageHosts'>): {
  scope: SettingsScope;
  hostId: string | undefined;
  signedIn: boolean;
} {
  const signedIn = useSettingsSignedIn(isSignedInWorkerOrigin);
  const current = settingsSection(active, isSignedInWorkerOrigin, { canManageHosts });
  const hostId = active === undefined ? undefined : splitHostId(active)?.hostId;
  // An id Settings cannot resolve yet (a workspace still loading) still names its side.
  const scope =
    !current && active?.startsWith(REPOSITORY_SECTION_PREFIX)
      ? 'workspace'
      : !current && hostId !== undefined
        ? 'host'
        : settingsScopeOf(current, signedIn, isSignedInWorkerOrigin);
  return { scope, hostId, signedIn };
}

/**
 * The Settings top bar controls: which side to list (one workspace by name, a host, or Global once
 * signed in) and the search. Sides never share the menu, so a reader always knows where a page is kept.
 */
export function SettingsScopeBar({
  active,
  hosts: supplied,
  isSignedInWorkerOrigin = false,
  canManageHosts = false,
  repositoryId,
}: SettingsScopeProps) {
  const t = useT();
  const navigate = useNavigate();
  const hosts = useSettingsHosts(supplied);
  const search = useStore(settingsSearchStore, (state) => state.search);
  const { scope, hostId, signedIn } = useSettingsScope({ active, isSignedInWorkerOrigin, canManageHosts });
  const accountLabel = useStore(accountStore, (state) => state.account?.org ?? state.status.email);
  const cloudLabel = accountLabel ?? t('webDashboard.settings.scope.cloudItem', 'Cloud settings');
  const groupsFor = (options: { hostId?: string; scope: SettingsScope }) =>
    settingsSectionGroups(hosts, isSignedInWorkerOrigin, 'general', { canManageHosts, signedIn, ...options });
  const hostGroup = groupsFor({ hostId, scope: 'host' }).find((group) => group.id === 'host');
  const hostOptions = hostGroup?.hosts ?? [];
  const selectedHost = hostOptions.find((host) => host.id === hostGroup?.hostId) ?? hostOptions[0];
  const workspaceFirst = groupsFor({ scope: 'workspace' })[0]?.sections[0];
  const globalFirst = signedIn ? groupsFor({ scope: 'global' })[0]?.sections[0] : undefined;
  const repositories = useSettingsRepositories();
  const remembered = rememberedRepository();
  // The workspace the Workspace pages show: the link's, else the one Settings showed last, else the open one.
  const selectedRepository =
    repositories.find((repository) => repository.id === repositoryId) ??
    (repositoryId === undefined ? repositories.find((repository) => repository.id === remembered) : undefined) ??
    repositories.find((repository) => repository.active) ??
    repositories[0];
  const value =
    scope === 'global'
      ? GLOBAL_VALUE
      : scope === 'workspace'
        ? `${WORKSPACE_VALUE_PREFIX}${selectedRepository?.id ?? ''}`
        : `${HOST_VALUE_PREFIX}${selectedHost?.id ?? ''}`;

  const open = (section: string | undefined, workspace = repositoryId) => {
    if (section === undefined || (section === active && workspace === repositoryId)) return;
    setSettingsSearch('');
    void navigate({ to: '/settings/$section', params: { section }, search: { workspace } });
  };
  const select = (next: string) => {
    if (next === value) return;
    if (next === GLOBAL_VALUE)
      return open(
        (isSignedInWorkerOrigin && scope === 'workspace' ? settingsScopeTwin(active, true)?.id : undefined) ??
          globalFirst?.id,
      );
    // The same page on the other side when it has one, so switching keeps the reader's place.
    const twin = settingsScopeTwin(active, isSignedInWorkerOrigin)?.id;
    if (next.startsWith(WORKSPACE_VALUE_PREFIX)) {
      const workspace = next.slice(WORKSPACE_VALUE_PREFIX.length) || undefined;
      if (workspace !== undefined) rememberRepository(workspace);
      // Already on a Workspace page: show the same page for the other workspace.
      return open(scope === 'workspace' ? active : (twin ?? workspaceFirst?.id), workspace ?? repositoryId);
    }
    const host = next.slice(HOST_VALUE_PREFIX.length);
    const sameHost = !isSignedInWorkerOrigin && scope === 'workspace' && host === selectedHost?.id;
    open(
      sameHost && twin !== undefined
        ? twin
        : groupsFor({ hostId: host, scope: 'host' }).find((group) => group.id === 'host')?.sections[0]?.id,
    );
  };
  const scopeLabel =
    scope === 'global'
      ? t('webDashboard.settings.section.global.label', 'Global')
      : scope === 'workspace'
        ? t('webDashboard.settings.menu.workspace', 'Workspace')
        : t('webDashboard.settings.menu.host', 'Host');
  const selectedLabel =
    scope === 'global' ? cloudLabel : scope === 'workspace' ? selectedRepository?.name : selectedHost?.label;

  return (
    <div data-testid="settings-scope-bar" className="flex min-w-0 items-center gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            data-testid="settings-scope"
            data-scope={scope}
            aria-label={t('webDashboard.settings.scope.label', 'Show settings for {scope}', {
              scope: selectedLabel ? `${scopeLabel}, ${selectedLabel}` : scopeLabel,
            })}
            className="max-w-56 shrink-0 gap-1.5"
          >
            <span className="font-medium text-po-hi">{scopeLabel}</span>
            {selectedLabel ? <span className="min-w-0 truncate text-po-dim">{selectedLabel}</span> : null}
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuRadioGroup value={value} onValueChange={select}>
            {workspaceFirst === undefined ? null : (
              <>
                <DropdownMenuLabel>{t('webDashboard.settings.menu.workspace', 'Workspace')}</DropdownMenuLabel>
                {repositories.length === 0 ? (
                  // Until the list answers (or when it cannot), the Workspace pages stay one pick away.
                  <DropdownMenuRadioItem value={WORKSPACE_VALUE_PREFIX} data-testid="settings-scope-workspace">
                    {t('webDashboard.settings.scope.workspaceItem', 'Workspace settings')}
                  </DropdownMenuRadioItem>
                ) : (
                  repositories.map((repository) => (
                    <DropdownMenuRadioItem
                      key={repository.id}
                      value={`${WORKSPACE_VALUE_PREFIX}${repository.id}`}
                      data-testid={`settings-scope-workspace-${repository.id}`}
                      title={repository.path}
                    >
                      <span className="min-w-0 truncate">{repository.name}</span>
                    </DropdownMenuRadioItem>
                  ))
                )}
                {hostOptions.length > 0 || canManageHosts ? <DropdownMenuSeparator /> : null}
              </>
            )}
            {hostOptions.length > 0 || canManageHosts ? (
              <DropdownMenuLabel>{t('webDashboard.settings.menu.host', 'Host')}</DropdownMenuLabel>
            ) : null}
            {hostOptions.map((host) => (
              <DropdownMenuRadioItem
                key={host.id}
                value={`${HOST_VALUE_PREFIX}${host.id}`}
                data-testid={`settings-scope-host-${host.id}`}
              >
                {host.label}
              </DropdownMenuRadioItem>
            ))}
            {canManageHosts ? (
              // Adding and forgetting hosts lives here, beside the host list, rather than as a menu page.
              <DropdownMenuItem onSelect={() => open(HOSTS_SECTION_ID)} data-testid="settings-scope-manage-hosts">
                {t('webDashboard.settings.scope.manageHosts', 'Manage hosts…')}
              </DropdownMenuItem>
            ) : null}
            {globalFirst === undefined ? null : (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('webDashboard.settings.section.global.label', 'Global')}</DropdownMenuLabel>
                <DropdownMenuRadioItem value={GLOBAL_VALUE} data-testid="settings-scope-global">
                  <span className="min-w-0 truncate">{cloudLabel}</span>
                </DropdownMenuRadioItem>
              </>
            )}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Input
        type="search"
        data-testid="settings-search"
        value={search}
        onChange={(event) => setSettingsSearch(event.target.value)}
        placeholder={t('webDashboard.settings.menu.search', 'Search settings')}
        aria-label={t('webDashboard.settings.menu.search', 'Search settings')}
        className="h-8 w-full min-w-0 sm:w-64"
      />
    </div>
  );
}

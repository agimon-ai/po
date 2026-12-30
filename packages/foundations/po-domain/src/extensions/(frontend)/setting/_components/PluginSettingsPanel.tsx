import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ChevronRightIcon,
  KebabIcon,
  PlusIcon,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { Fragment, type ReactNode, useState } from 'react';

import type { DomainPluginSummary, DomainSummary } from '../../../../types/webDomainSettings';

export type PluginSettingsStatus = { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; error: string };

/** The Standalone tab's value. It holds a space, which `SAFE_DOMAIN_NAME` refuses, so no domain can share it. */
export const STANDALONE_TAB = 'standalone plugins';

export interface PluginSettingsViewProps {
  status: PluginSettingsStatus;
  domains: readonly DomainSummary[];
  plugins: readonly DomainPluginSummary[];
  /** A domain name, or `STANDALONE_TAB`. */
  selected: string;
  onSelect: (tab: string) => void;
  /** Absent on a workspace's page: uploads belong to the computer. */
  onUpload?: () => void;
  onRetry: () => void;
  onNewDomain: () => void;
  onToggle: (plugin: string, enabled: boolean) => void;
  onAddPlugins: (domain: string) => void;
  onRemoveFromDomain: (plugin: string, domain: string) => void;
  onDeletePlugin: (plugin: string) => void;
  onDeleteDomain: (domain: string) => void;
  /** Why the last change did not happen, shown above the groups until the next one. */
  notice?: string;
}

function plural(count: number, word: 'plugin' | 'hook', t: ReturnType<typeof useT>): string {
  if (word === 'plugin')
    return count === 1
      ? t('domain.ui.plugin', '{count} plugin', { count })
      : t('domain.ui.plugins', '{count} plugins', { count });
  return count === 1
    ? t('domain.ui.hook', '{count} hook', { count })
    : t('domain.ui.hooks', '{count} hooks', { count });
}

function origin(plugin: DomainPluginSummary, t: ReturnType<typeof useT>): string {
  switch (plugin.origin.kind) {
    case 'uploaded':
      return t('domain.ui.uploaded', 'Uploaded');
    case 'marketplace':
      return t('domain.ui.from', 'From {source}', { source: plugin.origin.marketplace });
    case 'folder':
      return plugin.origin.path;
    case 'remote':
      return t('domain.ui.from', 'From {source}', { source: plugin.origin.source });
  }
}

function Menu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label}>
          <KebabIcon aria-hidden className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

const NAMES_PER_PAGE = 5;

/**
 * Comma-separated names, five to a page, wrapping between names and never inside a hyphenated one.
 * Pages keep a plugin with many skills as short as one with few.
 */
function PagedNames({ label, names }: { label: string; names: readonly string[] }) {
  const t = useT();
  const [page, setPage] = useState(0);
  const pages = Math.ceil(names.length / NAMES_PER_PAGE);
  const start = page * NAMES_PER_PAGE;
  const shown = names.slice(start, start + NAMES_PER_PAGE);
  return (
    <>
      {shown.map((name, index) => (
        <Fragment key={name}>
          {index > 0 ? ', ' : ''}
          <span className="font-mono whitespace-nowrap">{name}</span>
        </Fragment>
      ))}
      {pages > 1 ? (
        <span className="ml-2 inline-flex items-center gap-1 align-middle whitespace-nowrap">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('domain.ui.previous', 'Previous {value1}', { value1: label })}
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            <ChevronRightIcon aria-hidden className="size-3.5 rotate-180" />
          </Button>
          <span className="tabular-nums">
            {t('domain.ui.of', '{value1}-{value2} of {value3}', {
              value1: String(start + 1),
              value2: String(start + shown.length),
              value3: String(names.length),
            })}
          </span>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('domain.ui.next', 'Next {value1}', { value1: label })}
            disabled={page === pages - 1}
            onClick={() => setPage(page + 1)}
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Button>
        </span>
      ) : null}
    </>
  );
}

/** Names what a plugin brings, so a row says what it is rather than how much of it there is. */
export function PluginContents({ plugin }: { plugin: DomainPluginSummary }) {
  const t = useT();
  return (
    <>
      <SettingsRowDescription>
        {plugin.skills.length > 0 ? (
          <>
            {t('domain.ui.skills', 'Skills:')}{' '}
            <PagedNames
              label={t('domain.ui.skillsOf', 'skills of {value1}', { value1: plugin.name })}
              names={plugin.skills}
            />
          </>
        ) : (
          t('domain.ui.noSkills', 'No skills')
        )}
      </SettingsRowDescription>
      <SettingsRowDescription>
        {plugin.mcpServers.length > 0 ? (
          <>
            {t('domain.ui.mcpServers', 'MCP servers:')}{' '}
            <PagedNames
              label={t('domain.ui.mcpServersOf', 'MCP servers of {value1}', { value1: plugin.name })}
              names={plugin.mcpServers}
            />
          </>
        ) : (
          t('domain.ui.noMCPServers', 'No MCP servers')
        )}
        {plugin.hooks > 0
          ? t('domain.ui.whichPoDoesNotRun', '. {value1}, which Po does not run', {
              value1: plural(plugin.hooks, 'hook', t),
            })
          : ''}
      </SettingsRowDescription>
    </>
  );
}

/**
 * One plugin inside the selected tab. Under a domain it carries a visible "Remove from <domain>";
 * deleting the plugin itself sits apart in the menu, so the two can't be mistaken for each other.
 */
function PluginRow({
  plugin,
  domain,
  onToggle,
  onRemoveFromDomain,
  onDeletePlugin,
}: Pick<PluginSettingsViewProps, 'onToggle' | 'onRemoveFromDomain' | 'onDeletePlugin'> & {
  plugin: DomainPluginSummary;
  /** The domain tab this row is shown under; absent on the Standalone tab. */
  domain?: string;
}) {
  const t = useT();
  const switchId = `plugin-switch-${plugin.name}`;
  const syncCommand = 'po sync';
  const alsoIn = plugin.domains.filter((name) => name !== domain);
  return (
    <SettingsRow asChild className="items-start">
      <li>
        <SettingsRowText>
          <SettingsRowTitle className="flex items-baseline gap-2 first-letter:normal-case">
            <label htmlFor={switchId} className="font-mono">
              {plugin.name}
            </label>
            {plugin.version ? (
              <span className="font-mono text-sm font-normal text-po-dim">{plugin.version}</span>
            ) : null}
          </SettingsRowTitle>
          {plugin.description ? <SettingsRowDescription>{plugin.description}</SettingsRowDescription> : null}
          {plugin.missing ? (
            <SettingsRowDescription>
              {t(
                'domain.ui.notDownloadedYetSoItsSkillsAndServers',
                'Not downloaded yet, so its skills and servers are unknown. Run',
              )}{' '}
              <span className="font-mono">{syncCommand}</span> {t('domain.ui.toFetchIt', 'to fetch it.')}
            </SettingsRowDescription>
          ) : (
            <PluginContents plugin={plugin} />
          )}
          <SettingsRowDescription>
            {origin(plugin, t)}.
            {alsoIn.length > 0 ? (
              <>
                {' '}
                {t('domain.ui.alsoIn', 'Also in')} <span className="font-mono">{alsoIn.join(', ')}</span>.
              </>
            ) : null}
            {plugin.enabled
              ? plugin.domains.length === 0
                ? t('domain.ui.onSoItLoadsInEverySession', ' On, so it loads in every session.')
                : null
              : t('domain.ui.offSoNothingFromItLoads', ' Off, so nothing from it loads.')}
          </SettingsRowDescription>
        </SettingsRowText>
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            id={switchId}
            checked={plugin.enabled}
            onCheckedChange={(checked) => onToggle(plugin.name, checked)}
          />
          {domain ? (
            <Button variant="outline" size="sm" onClick={() => onRemoveFromDomain(plugin.name, domain)}>
              {t('domain.ui.removeFrom', 'Remove from {value1}', { value1: domain })}
            </Button>
          ) : null}
          {plugin.deletable ? (
            <Menu label={t('domain.ui.moreFor', 'More for {value1}', { value1: plugin.name })}>
              <DropdownMenuItem variant="destructive" onSelect={() => onDeletePlugin(plugin.name)}>
                {t('domain.ui.deletePlugin', 'Delete plugin')}
              </DropdownMenuItem>
            </Menu>
          ) : null}
        </div>
      </li>
    </SettingsRow>
  );
}

function NoteCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <SettingsCard asChild>
      <ul>
        <SettingsRow asChild>
          <li>
            <SettingsRowText>
              <SettingsRowTitle>{title}</SettingsRowTitle>
              <SettingsRowDescription>{children}</SettingsRowDescription>
            </SettingsRowText>
          </li>
        </SettingsRow>
      </ul>
    </SettingsCard>
  );
}

function StatusCard({ status, onRetry }: { status: PluginSettingsStatus; onRetry: () => void }) {
  const t = useT();
  if (status.kind !== 'error') {
    return (
      <NoteCard title={t('domain.ui.readingYourPlugins', 'Reading your plugins')}>
        {t('domain.ui.thisTakesAMoment', 'This takes a moment.')}
      </NoteCard>
    );
  }
  return (
    <SettingsCard asChild>
      <ul>
        <SettingsRow asChild role="alert">
          <li>
            <SettingsRowText>
              <SettingsRowTitle>
                {t('domain.ui.poCouldnTReadYourPluginsJustNow', "Po couldn't read your plugins just now")}
              </SettingsRowTitle>
              <SettingsRowDescription>{status.error}</SettingsRowDescription>
            </SettingsRowText>
            <Button variant="outline" size="sm" onClick={onRetry}>
              {t('domain.ui.tryAgain', 'Try again')}
            </Button>
          </li>
        </SettingsRow>
      </ul>
    </SettingsCard>
  );
}

/** The top of the right pane: what the tab is, what loading it means, and how to add to it. */
function PaneHeader({ title, detail, actions }: { title: ReactNode; detail: string; actions?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-lg font-semibold text-po-hi">{title}</h3>
        <p className="text-sm text-po-dim">{detail}</p>
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}

/**
 * Settings > Plugins: Codex and Claude Code plugins. Domains are listed on the left, with
 * Standalone (plugins in no domain, loaded in every session) last; the right pane shows the
 * selected group's plugins and the actions that change it. The host draws the page heading.
 */
export function PluginSettingsView({
  status,
  domains,
  plugins,
  selected,
  onSelect,
  onUpload,
  onRetry,
  onNewDomain,
  onAddPlugins,
  onDeleteDomain,
  notice,
  ...rowActions
}: PluginSettingsViewProps) {
  const t = useT();
  const ready = status.kind === 'ready';
  const standalone = plugins.filter((plugin) => plugin.domains.length === 0);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-po-dim tabular-nums">
          {ready && plugins.length > 0 ? plural(plugins.length, 'plugin', t) : ''}
        </span>
        {onUpload ? (
          <Button variant="outline" size="sm" onClick={onUpload} disabled={!ready}>
            <PlusIcon aria-hidden className="size-3.5" />
            {t('domain.ui.uploadPlugin', 'Upload plugin')}
          </Button>
        ) : null}
      </div>
      {notice ? (
        <p role="alert" className="text-sm text-po-red">
          {notice}
        </p>
      ) : null}

      {!ready ? (
        <StatusCard status={status} onRetry={onRetry} />
      ) : (
        <Tabs orientation="vertical" value={selected} onValueChange={onSelect} className="flex items-start gap-6">
          <div className="flex w-44 shrink-0 flex-col gap-2">
            <span className="px-2 text-sm font-semibold text-po-dim">{t('domain.ui.domains', 'Domains')}</span>
            <TabsList aria-label={t('domain.ui.pluginGroups', 'Plugin groups')} className="flex-col items-stretch">
              {domains.map((domain) => (
                <TabsTrigger key={domain.name} value={domain.name} className="justify-between font-mono">
                  {domain.name}
                  <span className="font-sans text-sm tabular-nums">
                    {plugins.filter((plugin) => plugin.domains.includes(domain.name)).length}
                  </span>
                </TabsTrigger>
              ))}
              <TabsTrigger value={STANDALONE_TAB} className="mt-3 justify-between">
                {t('domain.ui.standalone', 'Standalone')}{' '}
                <span className="text-sm tabular-nums">{standalone.length}</span>
              </TabsTrigger>
            </TabsList>
            <Button variant="ghost" size="sm" className="justify-start" onClick={onNewDomain}>
              <PlusIcon aria-hidden className="size-3.5" />
              {t('domain.ui.newDomain', 'New domain')}
            </Button>
          </div>

          {domains.map((domain) => {
            const members = plugins.filter((plugin) => plugin.domains.includes(domain.name));
            return (
              <TabsContent key={domain.name} value={domain.name} className="flex min-w-0 flex-col gap-4">
                <PaneHeader
                  title={
                    <>
                      <span className="font-mono">{domain.name}</span>
                      {domain.inherited ? (
                        <span data-testid="domain-inherited" className="ml-2 text-sm font-normal text-po-dim">
                          {t('domain.ui.fromComputer', 'From this computer')}
                        </span>
                      ) : null}
                    </>
                  }
                  detail={`${domain.description ? `${domain.description.replace(/[.!?]\s*$/u, '')}. ` : ''}${t('domain.ui.thesePluginsLoadOnlyInSessionsThatPick', 'These plugins load only in sessions that pick {domain}.', { domain: domain.name })}`}
                  actions={
                    <>
                      <Button variant="primary" size="sm" onClick={() => onAddPlugins(domain.name)}>
                        <PlusIcon aria-hidden className="size-3.5" />
                        {t('domain.ui.addPlugins_eec81', 'Add plugins')}
                      </Button>
                      <Menu label={t('domain.ui.moreForDomain', 'More for domain {value1}', { value1: domain.name })}>
                        <DropdownMenuItem variant="destructive" onSelect={() => onDeleteDomain(domain.name)}>
                          {t('domain.ui.deleteDomain', 'Delete domain')}
                        </DropdownMenuItem>
                      </Menu>
                    </>
                  }
                />
                {members.length > 0 ? (
                  <SettingsCard asChild>
                    <ul aria-label={t('domain.ui.pluginsIn', 'Plugins in {value1}', { value1: domain.name })}>
                      {members.map((plugin) => (
                        <PluginRow key={plugin.name} plugin={plugin} domain={domain.name} {...rowActions} />
                      ))}
                    </ul>
                  </SettingsCard>
                ) : (
                  <NoteCard
                    title={t('domain.ui.noPluginsInYet', 'No plugins in {value1} yet', { value1: domain.name })}
                  >
                    {t(
                      'domain.ui.addPluginsYouAlreadyHaveOrUploadA',
                      'Add plugins you already have, or upload a new one.',
                    )}
                  </NoteCard>
                )}
              </TabsContent>
            );
          })}

          <TabsContent value={STANDALONE_TAB} className="flex min-w-0 flex-col gap-4">
            <PaneHeader
              title={t('domain.ui.standalone', 'Standalone')}
              detail={t(
                'domain.ui.pluginsInNoDomainSwitchOneOnTo',
                'Plugins in no domain. Switch one on to load it in every session, or add it to a domain to load it only there.',
              )}
            />
            {standalone.length > 0 ? (
              <SettingsCard asChild>
                <ul aria-label={t('domain.ui.standalonePlugins', 'Standalone plugins')}>
                  {standalone.map((plugin) => (
                    <PluginRow key={plugin.name} plugin={plugin} {...rowActions} />
                  ))}
                </ul>
              </SettingsCard>
            ) : (
              <NoteCard
                title={
                  plugins.length === 0
                    ? t('domain.ui.noPluginsYet', 'No plugins yet')
                    : t('domain.ui.everyPluginIsInADomain', 'Every plugin is in a domain')
                }
              >
                {plugins.length === 0
                  ? t(
                      'domain.ui.uploadAZippedCodexOrClaudeCodePlugin',
                      'Upload a zipped Codex or Claude Code plugin folder to start.',
                    )
                  : t(
                      'domain.ui.aPluginYouTakeOutOfItsLast',
                      'A plugin you take out of its last domain shows here, switched off.',
                    )}
              </NoteCard>
            )}
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

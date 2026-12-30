import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Badge,
  Button,
  ChevronDownIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  LoadingState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SearchIcon,
  Textarea,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { useRef, useState } from 'react';

import type { SubagentCatalogAgent } from '../../../../../types/webSubagents';
import { filterCatalog, modelChoices, type LaunchRequest } from '../_lib/launchCommand';

const SOURCE_LABEL = (t: (key: string, fallback: string) => string) => ({
  project: t('team.ui.project', 'Project'),
  user: t('team.ui.user', 'User'),
  plugin: t('team.ui.package', 'Package'),
});

function Choice({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  disabled?: boolean;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <Select disabled={disabled} value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="h-9 w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([key, text]) => (
          <SelectItem key={key} value={key}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Shared production presentation. The caller owns transport and session state. */
export function AgentLauncherView({
  agents,
  models,
  initialSearch = '',
  initialSelected,
  initialTask = '',
  initialFork,
  loading = false,
  warning,
  cwd = '',
  catalogNote,
  runNote,
  onClose,
  onLaunch,
  onRetry,
  onSource,
}: {
  agents: readonly SubagentCatalogAgent[];
  models: readonly string[];
  initialSearch?: string;
  initialSelected?: string;
  initialTask?: string;
  initialFork?: boolean;
  loading?: boolean;
  warning?: string;
  cwd?: string;
  catalogNote?: string;
  runNote?: string;
  onClose: () => void;
  onLaunch: (request: LaunchRequest) => Promise<void>;
  onRetry?: () => void;
  onSource?: (agent: SubagentCatalogAgent) => (() => void) | undefined;
}) {
  const t = useT();
  const [search, setSearch] = useState(initialSearch);
  const [source, setSource] = useState('all');
  const [selected, setSelected] = useState(initialSelected);
  const [task, setTask] = useState(initialTask);
  const [context, setContext] = useState<string | undefined>(
    initialFork === undefined ? undefined : initialFork ? 'fork' : 'fresh',
  );
  const [model, setModel] = useState('default');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string>();
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const shown = filterCatalog(agents, search).filter((agent) => source === 'all' || agent.source === source);
  const agent = selected === undefined ? shown[0] : shown.find((item) => item.name === selected);
  const runContext = context ?? agent?.defaultContext ?? 'fresh';
  const taskBlank = task.trim() === '';
  const hasFilters = search.trim() !== '' || source !== 'all';
  const choose = (item: SubagentCatalogAgent): void => {
    setSelected(item.name);
    setContext(item.defaultContext);
    setModel('default');
    setError(undefined);
  };
  const launch = async (): Promise<void> => {
    if (!agent || loading || pending.current || task.trim() === '') return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onLaunch({
        agent: agent.name,
        task: task.trim(),
        fork: runContext === 'fork',
        ...(model === 'default' ? {} : { model }),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const modelLabel = model === 'default' ? (agent?.model ?? t('team.ui.runtimeDefault', 'Runtime default')) : model;
  const contextLabel =
    runContext === 'fresh'
      ? t('team.ui.freshContext', 'Fresh context')
      : t('team.ui.thisConversation', 'This conversation');

  return (
    <DialogContent data-testid="launch-dialog" className="w-6xl" aria-describedby="launcher-description">
      <DialogHeader
        dismissible
        closeLabel={t('team.ui.closeNewAgentRun', 'Close new agent run')}
        className="p-6 sm:px-6"
      >
        <div className="space-y-1">
          <DialogTitle>{t('team.ui.newAgentRun', 'New agent run')}</DialogTitle>
          <DialogDescription id="launcher-description">
            {t(
              'team.ui.chooseAnAgentReviewItsSetupThenGiveItATask',
              'Choose an agent, review its setup, then give it a task.',
            )}
          </DialogDescription>
        </div>
      </DialogHeader>
      <div className="grid min-h-0 overflow-y-auto md:grid-cols-3">
        <aside
          aria-label={t('team.ui.agentCatalog', 'Agent catalog')}
          onKeyDown={(event) => {
            if (busy || shown.length === 0 || (event.target as HTMLElement).getAttribute('role') === 'combobox') return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const index = shown.findIndex((item) => item.name === agent?.name);
              const next = shown[(index + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length];
              if (next) choose(next);
            }
          }}
          className="flex flex-col gap-3 border-b border-po-border p-5 md:border-r md:border-b-0"
        >
          <Input
            autoFocus
            data-testid="catalog-filter"
            disabled={busy}
            aria-label={t('team.ui.findAnAgent', 'Find an agent')}
            placeholder={t('team.ui.findAnAgentAlt', 'Find an agent…')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Choice
            disabled={busy}
            label={t('team.ui.sourceFilter', 'Source filter')}
            value={source}
            onChange={setSource}
            options={[
              ['all', t('team.ui.allSources', 'All sources')],
              ['project', t('team.ui.project', 'Project')],
              ['user', t('team.ui.user', 'User')],
              ['plugin', t('team.ui.package', 'Package')],
            ]}
          />
          <div className="flex flex-col gap-1 py-2">
            {loading ? <LoadingState size="compact" label={t('team.ui.loadingAgents', 'Loading agents…')} /> : null}
            {!loading && warning && shown.length > 0 ? (
              <p role="alert" className="text-sm text-po-red">
                {warning}
              </p>
            ) : null}
            {shown.map((item) => (
              <Button
                key={item.name}
                variant="ghost"
                size="card"
                aria-pressed={agent?.name === item.name}
                className={
                  agent?.name === item.name
                    ? 'border-l-4 border-po-green bg-po-selected/15'
                    : 'border-l-4 border-transparent'
                }
                disabled={busy}
                onClick={() => {
                  choose(item);
                }}
              >
                <span className="font-semibold text-po-hi">{item.name}</span>
                <span className="text-sm text-po-dim">{item.description.split('.')[0]}</span>
                <span className="text-sm text-po-dim">
                  {SOURCE_LABEL(t)[item.source]} · {item.model ?? t('team.ui.defaultModel', 'Default model')}
                </span>
              </Button>
            ))}
            {shown.length === 0 && !loading ? (
              warning ? (
                <EmptyState
                  size="compact"
                  surface="plain"
                  icon={<AlertIcon />}
                  title={t('team.ui.couldNotLoadAgents', 'Could not load agents')}
                  description={warning}
                  {...(onRetry
                    ? {
                        action: {
                          label: t('team.ui.retry', 'Retry'),
                          onAction: onRetry,
                          testId: 'catalog-retry',
                        },
                      }
                    : {})}
                />
              ) : agents.length === 0 ? (
                <EmptyState
                  size="compact"
                  surface="plain"
                  icon={<UsersIcon />}
                  title={t('team.ui.noAgentsAvailable', 'No agents available')}
                  description={t(
                    'team.ui.addAnAgentInHelpModeOrEnableAPluginToLaunchOneHere',
                    'Add an agent in Help mode or enable a plugin to launch one here.',
                  )}
                />
              ) : (
                <EmptyState
                  size="compact"
                  surface="plain"
                  icon={<SearchIcon />}
                  title={t('team.ui.noMatchingAgents', 'No matching agents')}
                  description={t('team.ui.tryAnotherNameOrSource', 'Try another name or source.')}
                  secondaryAction={{
                    label: t('team.ui.clearFilters', 'Clear filters'),
                    onAction: () => {
                      setSearch('');
                      setSource('all');
                    },
                  }}
                />
              )
            ) : null}
          </div>
          <p className="mt-auto text-sm text-po-dim">
            {t('team.ui.agentCount', '{count} agents', { count: shown.length })}
            {catalogNote ? ` · ${catalogNote}` : ''}
          </p>
        </aside>
        <section
          className="space-y-5 p-6 pb-8 md:col-span-2"
          aria-label={t('team.ui.agentDefinitionAndRun', 'Agent definition and run')}
        >
          {agent ? (
            <>
              <div className="space-y-2">
                <p className="text-sm text-po-dim">{t('team.ui.agentDefinition', 'Agent definition')}</p>
                <div className="flex items-center gap-3">
                  <h2 className="text-2xl font-semibold text-po-hi">{agent.name}</h2>
                  <Badge>{SOURCE_LABEL(t)[agent.source]}</Badge>
                </div>
                <p className="text-base text-po-text">{agent.description}</p>
                <p className="break-all font-mono text-sm text-po-dim">
                  {onSource?.(agent) ? (
                    <button type="button" className="text-left text-po-green underline" onClick={onSource(agent)}>
                      {agent.filePath}
                    </button>
                  ) : (
                    agent.filePath
                  )}
                </p>
                {agent.packageName ? <p className="text-sm text-po-dim">{agent.packageName}</p> : null}
                <Collapsible
                  open={instructionsOpen}
                  onOpenChange={setInstructionsOpen}
                  className="text-base text-po-text"
                >
                  <CollapsibleTrigger asChild>
                    <Button variant="link" size="sm" className="h-auto gap-1 px-0 text-po-green">
                      <ChevronDownIcon
                        aria-hidden
                        className={`size-3.5 transition-transform ${instructionsOpen ? '' : '-rotate-90'}`}
                      />
                      {t('team.ui.viewInstructions', 'View instructions')}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-2 whitespace-pre-wrap rounded-md bg-po-deep p-3 text-sm">
                    {onSource?.(agent) ? (
                      <Button variant="link" onClick={onSource(agent)}>
                        {t('team.ui.openSourceInstructions', 'Open source instructions')}
                      </Button>
                    ) : (
                      t(
                        'team.ui.instructionsStayInTheSourceDefinitionFileViewingIsNotAvailableInThisHost',
                        'Instructions stay in the source definition. File viewing is not available in this host.',
                      )
                    )}
                  </CollapsibleContent>
                </Collapsible>
              </div>
              <dl className="grid gap-x-6 gap-y-3 text-base sm:grid-cols-2">
                {[
                  [t('team.ui.model', 'Model'), agent.model ?? t('team.ui.runtimeDefault', 'Runtime default')],
                  [
                    t('team.ui.tools', 'Tools'),
                    agent.tools.length
                      ? agent.tools.join(' · ')
                      : t('team.ui.allSessionToolsNotNarrowed', 'All session tools (not narrowed)'),
                  ],
                  [
                    t('team.ui.fallbackModels', 'Fallback models'),
                    agent.fallbackModels.join(' · ') || t('team.ui.noneSpecified', 'None specified'),
                  ],
                  [
                    t('team.ui.skills', 'Skills'),
                    agent.skills.join(' · ') || t('team.ui.noneSpecified', 'None specified'),
                  ],
                  [
                    t('team.ui.defaultContext', 'Default context'),
                    agent.defaultContext === 'fresh'
                      ? t('team.ui.fresh', 'Fresh')
                      : t('team.ui.thisConversation', 'This conversation'),
                  ],
                  [
                    t('team.ui.extensions', 'Extensions'),
                    agent.extensions.join(' · ') || t('team.ui.noneSpecified', 'None specified'),
                  ],
                ].map(([label, value]) => (
                  <div key={label} className="space-y-1">
                    <dt className="text-sm text-po-dim">{label}</dt>
                    <dd className="break-words text-po-text">{value}</dd>
                  </div>
                ))}
              </dl>
              <div className="space-y-3 border-t border-po-border pt-4">
                <h3 className="text-lg font-semibold text-po-hi">{t('team.ui.thisRun', 'This run')}</h3>
                <label className="flex flex-col gap-1 text-base text-po-text">
                  {t('team.ui.task', 'Task')}
                  <Textarea
                    data-testid="launch-task"
                    disabled={busy}
                    placeholder={t('team.ui.whatShouldTheAgentDo', 'What should the agent do?')}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void launch();
                      }
                    }}
                    rows={3}
                    value={task}
                    onChange={(event) => {
                      setTask(event.target.value);
                      setError(undefined);
                    }}
                  />
                </label>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1">
                    <p className="text-base text-po-text">{t('team.ui.context', 'Context')}</p>
                    <Choice
                      disabled={busy}
                      label={t('team.ui.context', 'Context')}
                      value={runContext}
                      onChange={setContext}
                      options={[
                        ['fresh', t('team.ui.freshContext', 'Fresh context')],
                        ['fork', t('team.ui.thisConversation', 'This conversation')],
                      ]}
                    />
                    <p className="text-sm text-po-dim">
                      {t('team.ui.startCleanOrIncludeThisConversation', 'Start clean, or include this conversation.')}
                    </p>
                  </div>
                  <div className="space-y-1">
                    <p className="text-base text-po-text">{t('team.ui.modelOverride', 'Model override')}</p>
                    <Choice
                      disabled={busy}
                      label={t('team.ui.modelOverride', 'Model override')}
                      value={model}
                      onChange={setModel}
                      options={[
                        ['default', t('team.ui.useAgentDefault', 'Use agent default')],
                        ...modelChoices(agent, models).map((choice): [string, string] => [choice, choice]),
                      ]}
                    />
                    <p className="text-sm text-po-dim">
                      {t('team.ui.changesApplyOnlyToThisRun', 'Changes apply only to this run.')}
                    </p>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <p className="py-12 text-base text-po-dim">
              {warning
                ? t('team.ui.retryLoadingTheCatalogToChooseAnAgent', 'Retry loading the catalog to choose an agent.')
                : hasFilters
                  ? t(
                      'team.ui.chooseAnAgentToReviewItsDefinitionClearTheFiltersIfNoAgentsMatch',
                      'Choose an agent to review its definition. Clear the filters if no agents match.',
                    )
                  : t('team.ui.chooseAnAgentToReviewItsDefinition', 'Choose an agent to review its definition.')}
            </p>
          )}
        </section>
      </div>
      <DialogFooter variant="bar" className="gap-3 p-4 sm:px-6 sm:py-4">
        <div className="min-w-0 flex-1 space-y-1 text-sm text-po-dim">
          <p className="break-words">
            {agent
              ? `${agent.name} · ${contextLabel} · ${modelLabel}`
              : t('team.ui.noAgentSelected', 'No agent selected')}
          </p>
          <p role="status">
            {runNote ??
              t('team.ui.runShortcut', 'Enter starts the run · Shift+Enter for a new line{cwd}', {
                cwd: cwd ? ` · ${cwd}` : '',
              })}
          </p>
          {error ? (
            <p role="alert" className="text-po-red">
              {error}
            </p>
          ) : null}
        </div>
        <Button data-testid="launch-cancel" onClick={onClose}>
          {t('team.ui.cancel', 'Cancel')}
        </Button>
        <Button
          data-testid="launch-submit"
          variant="primary"
          loading={busy}
          disabled={!agent || busy || loading || taskBlank}
          onClick={() => void launch()}
        >
          {busy ? t('team.ui.starting', 'Starting…') : t('team.ui.startRun', 'Start run')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

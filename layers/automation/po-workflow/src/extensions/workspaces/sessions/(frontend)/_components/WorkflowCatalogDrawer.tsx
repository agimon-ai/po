import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CloseIcon,
  EmptyState,
  Input,
  Kbd,
  LoadingState,
  SearchIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef } from 'react';

import type { WorkflowCatalogEntryView } from '../../../../../types/webWorkflows';
import {
  catalog,
  filterCatalog,
  openCatalog,
  selectWorkflow,
  setCatalogFilter,
  toggleInspect,
} from '../_lib/catalogStore';

const INPUT_TAG = 'INPUT';

/** The unfolded row: what the file declares, read-only, as the TUI catalog's tabs show it. */
function Detail({ workflow }: { workflow: WorkflowCatalogEntryView }) {
  const t = useT();
  const rows: Array<[string, string]> = [
    [
      t('workflow.ui.triggersLower', 'triggers'),
      workflow.triggers.length > 0 ? workflow.triggers.join(', ') : t('workflow.ui.noneDeclared', 'none declared'),
    ],
    [
      t('workflow.ui.inputsLower', 'inputs'),
      workflow.inputs.length > 0
        ? workflow.inputs
            .map((input) => `${input.name}${input.required ? '*' : ''}${input.default ? ` = ${input.default}` : ''}`)
            .join(', ')
        : t('workflow.ui.noneDeclared', 'none declared'),
    ],
    [
      t('workflow.ui.jobs.lowercase', 'jobs'),
      workflow.jobs.length > 0
        ? workflow.jobs.map((job) => job.name).join(' → ')
        : t('workflow.ui.noneDeclared', 'none declared'),
    ],
    [
      t('workflow.ui.artifacts.lowercase', 'artifacts'),
      workflow.artifacts.length > 0
        ? workflow.artifacts.map((entry) => entry.path).join(', ')
        : t('workflow.ui.noneDeclared', 'none declared'),
    ],
    [
      t('workflow.ui.runnersLower', 'runners'),
      workflow.runners === undefined
        ? t('workflow.extra.lower.anyRunner', 'any runner')
        : workflow.runners.join(', ') || t('workflow.ui.noneInCommon', 'none in common'),
    ],
    [t('workflow.ui.fileLower', 'file'), workflow.relativePath],
  ];
  return (
    <dl data-testid={`catalog-detail-${workflow.name}`} className="flex flex-col gap-1 pt-1 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex gap-2">
          <dt className="w-16 shrink-0 text-po-dim">{label}</dt>
          <dd className="min-w-0 break-words text-po-dim">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function WorkflowRow({
  workflow,
  selected,
  inspected,
  onSelect,
  onLaunch,
  onInspect,
}: {
  workflow: WorkflowCatalogEntryView;
  selected: boolean;
  inspected: boolean;
  onSelect: () => void;
  onLaunch: () => void;
  onInspect: () => void;
}) {
  const t = useT();
  const jobs = workflow.jobs.length;
  // Literal keyboard binding, not translated prose.
  const inspectShortcut = 'i';
  // A div rather than a button: the selected row carries buttons of its own.
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      data-testid={`catalog-workflow-${workflow.name}`}
      data-selected={selected}
      onClick={onSelect}
      onDoubleClick={onLaunch}
      className={`flex cursor-pointer flex-col gap-1 border-l-2 px-4 py-2 ${
        selected ? 'border-po-blue bg-po-panel' : 'border-transparent hover:bg-po-panel/60'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-base font-semibold text-po-hi">{workflow.name}</span>
        {workflow.tags.map((tag) => (
          <Badge key={tag} size="xs" className="shrink-0">
            {tag}
          </Badge>
        ))}
        <span className="min-w-0 flex-1" />
        <span className={`shrink-0 text-sm ${workflow.error === undefined ? 'text-po-cyan' : 'text-po-red'}`}>
          {workflow.error === undefined
            ? jobs === 1
              ? t('workflow.ui.jobCountOne', '{count} job', { count: jobs })
              : t('workflow.ui.jobCountMany', '{count} jobs', { count: jobs })
            : t('workflow.extra.lower.needsFixing', 'needs fixing')}
        </span>
      </div>
      <span className="truncate text-sm text-po-dim">{workflow.description || workflow.relativePath}</span>
      {workflow.error === undefined ? (
        <span className="truncate text-sm text-po-dim">
          {workflow.inputs.length === 1
            ? t('workflow.ui.inputCountOne', '{count} input', { count: workflow.inputs.length })
            : t('workflow.ui.inputCountMany', '{count} inputs', { count: workflow.inputs.length })}{' '}
          ·{' '}
          {workflow.runners === undefined
            ? t('workflow.extra.lower.anyRunner', 'any runner')
            : workflow.runners.join(', ') || t('workflow.ui.noRunnerInCommon', 'no runner in common')}
          {workflow.artifacts.length > 0
            ? t('workflow.ui.artifactsCountCaption', ' · {count} artifacts', { count: workflow.artifacts.length })
            : ''}
        </span>
      ) : (
        <span className="truncate text-base text-po-red">{workflow.error}</span>
      )}
      {selected ? (
        <div className="flex items-center gap-3 pt-0.5">
          <Button
            variant="link"
            size="xs"
            data-testid={`catalog-launch-${workflow.name}`}
            className="px-0"
            disabled={workflow.error !== undefined}
            onClick={(event) => {
              event.stopPropagation();
              onLaunch();
            }}
          >
            {' '}
            {t('workflow.ui.launch.lowercase', 'launch')} <Kbd>↵</Kbd>
          </Button>
          <Button
            variant="link"
            size="xs"
            data-testid={`catalog-inspect-${workflow.name}`}
            className="px-0 text-po-dim"
            onClick={(event) => {
              event.stopPropagation();
              onInspect();
            }}
          >
            {' '}
            {t('workflow.ui.inspect.lowercase', 'inspect')} <Kbd>{inspectShortcut}</Kbd>
          </Button>
        </div>
      ) : null}
      {selected && inspected ? <Detail workflow={workflow} /> : null}
    </div>
  );
}

/**
 * The workflow catalog, in the workflows tab's drawer: every workflow the
 * session's directory declares, with a filter and the keys the TUI catalog
 * also answers to. Launching hands the chosen workflow to the dialog.
 */
export function WorkflowCatalogDrawer({
  sessionId,
  onClose,
  onLaunch,
}: {
  sessionId: string;
  onClose: () => void;
  onLaunch: (workflow: WorkflowCatalogEntryView) => void;
}) {
  const t = useT();
  // Literal keyboard binding, not translated prose.
  const launcherShortcut = 'SPC w l';
  const state = useStore(catalog.store, (current) => catalog.select(current, sessionId));
  const shown = filterCatalog(state.workflows, state.filter);
  const selected = shown.find((workflow) => workflow.path === state.selected) ?? shown[0];
  const filterRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    filterRef.current?.focus();
  }, []);

  const move = (delta: number): void => {
    if (shown.length === 0) return;
    const index = selected === undefined ? -1 : shown.findIndex((workflow) => workflow.path === selected.path);
    const next = shown[(index + delta + shown.length) % shown.length];
    if (next) selectWorkflow(sessionId, next.path);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    const typing = (event.target as HTMLElement).tagName === INPUT_TAG;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      move(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (selected === undefined) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (selected.error === undefined) onLaunch(selected);
      return;
    }
    if (typing) return;
    if (event.key === 'i') toggleInspect(sessionId, selected.path);
  };

  return (
    <aside
      data-testid="workflow-catalog-drawer"
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex w-[min(440px,calc(100vw-24px))] max-w-full shrink-0 flex-col overflow-hidden border-l border-po-border bg-po-rail outline-none"
    >
      <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-po-border px-4">
        <span className="text-lg font-semibold text-po-hi">
          {t('workflow.ui.workflowCatalog.lowercase', 'workflow catalog')}
        </span>
        <Badge size="xs" data-testid="catalog-count">
          {state.workflows.length === 1
            ? t('workflow.ui.workflowCountOne', '{count} workflow', { count: state.workflows.length })
            : t('workflow.ui.workflowCountMany', '{count} workflows', { count: state.workflows.length })}
        </Badge>
        <span className="min-w-0 flex-1" />
        <Kbd>{launcherShortcut}</Kbd>
        <Button
          variant="ghost"
          size="icon"
          data-testid="catalog-close"
          title={t('workflow.ui.closeTheCatalog.lowercase', 'close the catalog')}
          onClick={onClose}
        >
          <CloseIcon className="h-3 w-3" />
        </Button>
      </div>
      <div className="px-4 pt-2.5 pb-1.5">
        <Input
          ref={filterRef}
          data-testid="catalog-filter"
          value={state.filter}
          placeholder={t('workflow.ui.filterByNameTagOrJob.lowercase', 'filter by name, tag, or job…')}
          onChange={(event) => setCatalogFilter(sessionId, event.target.value)}
        />
      </div>
      <div role="listbox" className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
        {shown.length === 0 && state.workflows.length > 0 ? (
          <EmptyState
            data-testid="catalog-empty"
            size="compact"
            surface="plain"
            icon={<SearchIcon />}
            title={t('workflow.ui.noMatchingWorkflows', 'No matching workflows')}
            description={state.warning ?? t('workflow.ui.tryAnotherNameTagOrJob', 'Try another name, tag, or job.')}
            secondaryAction={{
              label: t('workflow.extra.clearFilter', 'Clear filter'),
              onAction: () => setCatalogFilter(sessionId, ''),
            }}
          />
        ) : null}
        {state.workflows.length === 0 && state.warning !== undefined ? (
          <EmptyState
            data-testid="catalog-empty"
            size="compact"
            surface="plain"
            tone="error"
            title={t('workflow.ui.workflowsCouldNotLoad', 'Workflows could not load')}
            description={state.warning}
            action={{ label: t('workflow.extra.retry', 'Retry'), onAction: () => openCatalog(sessionId, state.prompt) }}
          />
        ) : null}
        {state.workflows.length === 0 && state.warning === undefined && !state.loaded ? (
          <LoadingState size="compact" label={t('workflow.ui.loadingWorkflows', 'Loading workflows')} />
        ) : null}
        {state.workflows.length === 0 && state.warning === undefined && state.loaded ? (
          <EmptyState
            data-testid="catalog-empty"
            size="compact"
            surface="plain"
            icon={<WorkflowIcon />}
            title={t('workflow.ui.noWorkflowsFound', 'No workflows found')}
            description={t(
              'workflow.ui.addAWorkflowFileUnderAutomationsWorkflowsToLaunchItFromHere',
              'Add a workflow file under automations/workflows to launch it from here.',
            )}
          />
        ) : null}
        {shown.map((workflow) => (
          <WorkflowRow
            key={workflow.path}
            workflow={workflow}
            selected={selected?.path === workflow.path}
            inspected={state.inspected === workflow.path}
            onSelect={() => selectWorkflow(sessionId, workflow.path)}
            onLaunch={() => onLaunch(workflow)}
            onInspect={() => toggleInspect(sessionId, workflow.path)}
          />
        ))}
      </div>
      <div className="flex h-8 shrink-0 items-center justify-between border-t border-po-border-soft bg-po-deep px-4">
        <span className="shrink-0 text-sm text-po-dim">
          {t('workflow.ui.chooseEnterLaunchIInspectEscClose', '↑↓ choose · enter launch · i inspect · esc close')}
        </span>
        <span className="min-w-0 truncate font-mono text-sm text-po-dim">{state.cwd}</span>
      </div>
    </aside>
  );
}

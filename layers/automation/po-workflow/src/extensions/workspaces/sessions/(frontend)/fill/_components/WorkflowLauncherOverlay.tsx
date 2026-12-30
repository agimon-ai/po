import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Input,
  Kbd,
  Label,
  LoadingState,
  SearchIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  Textarea,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useId, useState } from 'react';

import type { WorkflowCatalogEntryView, WorkflowCatalogInputView } from '../../../../../../types/webWorkflows';
import { useRestoreFocus } from '../../_components/WorkflowRunParts';
import { catalog, closeCatalog, closeLaunch, filterCatalog } from '../../_lib/catalogStore';
import {
  initialChoice,
  initialCommand,
  initialInputs,
  initialRunner,
  launchValidation,
  launchWarningText,
  workflowLaunchLine,
  type WorkflowLaunchRequest,
} from '../../_lib/launchLine';
import { requestLaunch } from '../../_lib/workflowsStore';

const UNSET_OPTION = '__po_workflow_unset__';

function inputLabel(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, (_match: string, lower: string, upper: string) => `${lower} ${upper.toLowerCase()}`)
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (letter) => letter.toUpperCase());
}

function Disclosure({
  title,
  children,
  defaultOpen = false,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-t border-po-border-soft">
      <CollapsibleTrigger className="flex min-h-11 w-full cursor-pointer items-center gap-2 py-3 text-left text-base font-medium text-po-text outline-none focus-visible:ring-2 focus-visible:ring-po-green">
        {open ? (
          <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-po-dim" />
        ) : (
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-po-dim" />
        )}
        <span>{title}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-4 pb-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function WorkflowInformation({ workflow, cwd }: { workflow: WorkflowCatalogEntryView; cwd: string }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-6">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-2xl font-semibold text-po-hi">{workflow.name || workflow.relativePath}</h2>
          {workflow.tags.map((tag) => (
            <StatusBadge key={tag} size="xs" tone="neutral">
              {tag}
            </StatusBadge>
          ))}
        </div>
        <p className="mt-2 text-base leading-relaxed text-po-dim">
          {workflow.description || t('workflow.ui.noDescriptionYet', 'This workflow has no description yet.')}
        </p>
      </div>
      {workflow.error ? (
        <p role="alert" className="text-base text-po-red">
          {workflow.error}
        </p>
      ) : null}
      <div className="grid gap-6 sm:grid-cols-2">
        <section aria-label={t('workflow.ui.jobsAndSteps', 'Jobs and steps')}>
          <h3 className="mb-3 text-lg font-semibold text-po-hi">{t('workflow.ui.jobsAndSteps', 'Jobs and steps')}</h3>
          {workflow.jobs.length === 0 ? (
            <p className="text-sm text-po-dim">{t('workflow.ui.noJobsDeclared', 'No jobs declared.')}</p>
          ) : (
            <ol className="flex flex-col gap-4">
              {workflow.jobs.map((job, index) => (
                <li key={job.name} className="flex gap-3">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-po-deep text-sm text-po-dim">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="break-words text-base font-semibold text-po-hi">{job.name}</p>
                    <ul className="mt-1 space-y-1 text-sm leading-relaxed text-po-dim">
                      {job.steps.map((step, stepIndex) => (
                        <li key={`${stepIndex}:${step}`} className="break-words">
                          {step}
                        </li>
                      ))}
                    </ul>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
        <div className="flex flex-col gap-6">
          <section aria-label={t('workflow.ui.whatYouProvide', 'What you provide')}>
            <h3 className="mb-3 text-lg font-semibold text-po-hi">
              {t('workflow.ui.whatYouProvide', 'What you provide')}
            </h3>
            {workflow.inputs.length === 0 && !workflow.triggers.includes('user_prompt') ? (
              <p className="text-sm text-po-dim">{t('workflow.ui.noInputsRequired', 'No inputs required.')}</p>
            ) : (
              <ul className="space-y-2 text-base text-po-text">
                {workflow.triggers.includes('user_prompt') ? (
                  <li>
                    {t('workflow.ui.instructions', 'Instructions')}{' '}
                    <span className="text-sm text-po-dim">({t('workflow.ui.required', 'required')})</span>
                  </li>
                ) : null}
                {workflow.inputs.map((input) => (
                  <li key={input.name}>
                    <span className="font-medium">{inputLabel(input.name)}</span>{' '}
                    <span className="text-sm text-po-dim">
                      ({input.required ? t('workflow.ui.required', 'required') : t('workflow.ui.optional', 'optional')})
                    </span>
                    {input.description ? (
                      <p className="mt-1 text-sm leading-relaxed text-po-dim">{input.description}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label={t('workflow.ui.expectedOutputs', 'Expected outputs')}>
            <h3 className="mb-3 text-lg font-semibold text-po-hi">
              {t('workflow.ui.expectedOutputs', 'Expected outputs')}
            </h3>
            {workflow.artifacts.length === 0 ? (
              <p className="text-sm text-po-dim">{t('workflow.ui.noOutputsDeclared', 'No outputs declared.')}</p>
            ) : (
              <ul className="space-y-3">
                {workflow.artifacts.map((artifact) => (
                  <li key={artifact.path}>
                    {artifact.description ? <p className="text-base text-po-text">{artifact.description}</p> : null}
                    <p className="break-all font-mono text-sm text-po-dim">{artifact.path}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
      <Disclosure title={t('workflow.ui.executionDetails', 'Execution details')}>
        <dl className="grid gap-3 text-sm text-po-dim">
          <div>
            <dt className="font-medium text-po-text">{t('workflow.ui.runner', 'Runner')}</dt>
            <dd>{workflow.runners?.join(', ') ?? t('workflow.ui.resolvedByWorkflow', 'Resolved by the workflow')}</dd>
          </div>
          <div>
            <dt className="font-medium text-po-text">{t('workflow.ui.source', 'Source')}</dt>
            <dd className="break-all font-mono">{workflow.relativePath}</dd>
          </div>
          {cwd ? (
            <div>
              <dt className="font-medium text-po-text">{t('workflow.ui.workingDirectory', 'Working directory')}</dt>
              <dd className="break-all font-mono">{cwd}</dd>
            </div>
          ) : null}
        </dl>
      </Disclosure>
    </div>
  );
}

function InputField({
  input,
  value,
  onChange,
}: {
  input: WorkflowCatalogInputView;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const id = useId();
  const options = input.options ?? (input.type === 'boolean' ? ['true', 'false'] : undefined);
  // An absent boolean is not false. Keep an explicit unset option when no default was declared.
  const checkbox = input.type === 'boolean' && input.options === undefined && input.default !== undefined;
  const missing = input.default === undefined && input.required && value.trim() === '';
  return (
    <div className="flex flex-col gap-2">
      {checkbox ? (
        <Label htmlFor={id} className="min-h-11 cursor-pointer gap-3">
          <Checkbox
            id={id}
            data-testid={`launch-input-${input.name}`}
            className="size-5"
            checked={value === 'true'}
            onCheckedChange={(checked) => onChange(String(checked === true))}
            aria-describedby={input.description || missing ? `${id}-hint` : undefined}
          />
          {inputLabel(input.name)}
        </Label>
      ) : (
        <>
          <Label htmlFor={id}>
            {inputLabel(input.name)}
            {input.required ? (
              <span className="ml-1 text-sm font-normal text-po-dim">{t('workflow.ui.requiredCap', 'Required')}</span>
            ) : null}
          </Label>
          {options ? (
            <Select
              value={value === '' ? UNSET_OPTION : value}
              onValueChange={(next) => onChange(next === UNSET_OPTION ? '' : next)}
            >
              <SelectTrigger
                id={id}
                data-testid={`launch-input-${input.name}`}
                aria-invalid={missing || undefined}
                aria-describedby={input.description || missing ? `${id}-hint` : undefined}
                className="h-11 w-full"
              >
                <SelectValue
                  placeholder={
                    input.required
                      ? t('workflow.ui.chooseOption', 'Choose an option')
                      : t('workflow.ui.notSet', 'Not set')
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNSET_OPTION}>
                  {input.required
                    ? t('workflow.ui.chooseOption', 'Choose an option')
                    : t('workflow.ui.notSet', 'Not set')}
                </SelectItem>
                {options.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              id={id}
              data-testid={`launch-input-${input.name}`}
              value={value}
              required={input.required && input.default === undefined}
              type={input.type === 'number' ? 'number' : 'text'}
              step={input.type === 'number' ? 'any' : undefined}
              aria-invalid={missing || undefined}
              aria-describedby={input.description || missing ? `${id}-hint` : undefined}
              onChange={(event) => onChange(event.target.value)}
              className="h-11 w-full"
            />
          )}
        </>
      )}
      {missing || input.description ? (
        <p id={`${id}-hint`} className={missing ? 'text-sm text-po-red' : 'text-sm leading-relaxed text-po-dim'}>
          {missing
            ? t('workflow.ui.enterFieldToContinue', 'Enter {name} to continue.', { name: input.name })
            : input.description}
        </p>
      ) : null}
    </div>
  );
}

function ChoiceField({
  label,
  testId,
  value,
  options,
  onChange,
}: {
  label: string;
  testId: string;
  value: string | undefined;
  options: readonly string[];
  onChange: (value: string) => void;
}) {
  const t = useT();
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value ?? ''} onValueChange={onChange}>
        <SelectTrigger id={id} data-testid={testId} className="h-11 w-full">
          <SelectValue placeholder={t('workflow.ui.workflowDefault', 'Workflow default')} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export interface WorkflowLauncherDialogProps {
  open: boolean;
  entries: readonly WorkflowCatalogEntryView[];
  loaded: boolean;
  warning?: string;
  cwd: string;
  initialPrompt?: string;
  initialLaunchPath?: string;
  initialStage?: 'browse' | 'configure';
  onClose: () => void;
  onLaunch: (line: string, workflowPath: string) => void;
}

/** Two-pane workflow browser and typed launch configurator built on shared web components. */
export function WorkflowLauncherDialog({
  open,
  entries,
  loaded,
  warning,
  cwd,
  initialPrompt = '',
  initialLaunchPath,
  initialStage,
  onClose,
  onLaunch,
}: WorkflowLauncherDialogProps) {
  useRestoreFocus();
  const t = useT();
  const [stage, setStage] = useState<'browse' | 'configure'>(
    initialStage ?? (initialLaunchPath !== undefined ? 'configure' : 'browse'),
  );
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | undefined>(initialLaunchPath ?? entries[0]?.path);
  const [drafts, setDrafts] = useState<Record<string, WorkflowLaunchRequest>>({});
  const promptId = useId();

  const shown = filterCatalog(entries, filter);
  const workflow = entries.find((entry) => entry.path === selected) ?? shown[0] ?? entries[0];
  const visible = shown.find((entry) => entry.path === selected) ?? shown[0];
  const current = stage === 'browse' ? visible : workflow;
  const draft: WorkflowLaunchRequest =
    current === undefined
      ? { workflow: '', inputs: {} }
      : (drafts[current.path] ?? {
          workflow: current.relativePath || current.name,
          inputs: initialInputs(current),
          runner: initialRunner(current),
          command: initialCommand(current),
          choice: initialChoice(current),
          prompt: initialPrompt,
        });
  const update = (next: WorkflowLaunchRequest) => {
    if (current) setDrafts((previous) => ({ ...previous, [current.path]: next }));
  };
  const blocked = current?.error;
  const needsPrompt = current?.triggers.includes('user_prompt') ?? false;
  const { problems, warnings } = current ? launchValidation(current, draft) : { problems: [], warnings: [] };

  const promptField = (
    <div className="flex flex-col gap-2">
      <Label htmlFor={promptId}>
        {t('workflow.ui.instructions', 'Instructions')}
        {needsPrompt ? (
          <span className="ml-1 text-sm font-normal text-po-dim">{t('workflow.ui.requiredCap', 'Required')}</span>
        ) : null}
      </Label>
      <Textarea
        id={promptId}
        data-testid="launch-prompt"
        rows={3}
        required={needsPrompt}
        value={draft.prompt ?? ''}
        onChange={(event) => update({ ...draft, prompt: event.target.value })}
        aria-describedby={`${promptId}-hint`}
        placeholder={t('workflow.ui.whatShouldRunFocusOn', 'What should this run focus on?')}
        className="w-full"
      />
      <p id={`${promptId}-hint`} className="text-sm text-po-dim">
        {needsPrompt
          ? t('workflow.ui.needsInstructionsToStart', 'This workflow needs your instructions to start.')
          : t('workflow.ui.additionalContextHint', 'Additional context for this run. Enter adds a new line.')}
      </p>
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        width="lg"
        data-testid="workflow-launcher-dialog"
        className="w-full max-w-5xl"
        aria-describedby={undefined}
      >
        <header className="flex items-center justify-between gap-4 border-b border-po-border-soft px-6 py-4">
          <div className="min-w-0">
            <DialogTitle>
              {stage === 'browse'
                ? t('workflow.ui.browseWorkflows', 'Browse workflows')
                : t('workflow.ui.configureWorkflow', 'Configure workflow')}
            </DialogTitle>
            <DialogDescription className="mt-1">
              {stage === 'browse'
                ? t('workflow.ui.browseDescription', 'Understand what each workflow does before you run it.')
                : t('workflow.ui.configureDescription', 'Only the inputs declared by this workflow.')}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* no-untranslated-jsx: ignore - keyboard shortcut chord */}
            <Kbd aria-hidden="true">SPC w l</Kbd>
            <Button
              variant="ghost"
              size="icon-md"
              className="size-11"
              aria-label={t('workflow.ui.closeWorkflowLauncher', 'Close workflow launcher')}
              onClick={onClose}
            >
              <CloseIcon className="size-4" />
            </Button>
          </div>
        </header>

        {stage === 'browse' ? (
          <>
            <div className="grid min-h-0 overflow-y-auto md:grid-cols-3">
              <section
                aria-label={t('workflow.ui.workflowChoices', 'Workflow choices')}
                className="flex flex-col gap-3 border-b border-po-border-soft bg-po-rail p-4 md:border-r md:border-b-0"
              >
                <Input
                  aria-label={t('workflow.ui.searchWorkflows', 'Search workflows')}
                  data-testid="workflow-launcher-search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={t('workflow.ui.searchPlaceholder', 'Search name, purpose or job')}
                  className="h-11 w-full"
                />
                {warning ? (
                  <p role="alert" className="text-sm text-po-red">
                    {warning}
                  </p>
                ) : null}
                <div className="flex flex-col gap-2">
                  {entries.length === 0 && !loaded && !warning ? (
                    <LoadingState
                      data-testid="catalog-loading"
                      size="compact"
                      label={t('workflow.ui.loadingWorkflows', 'Loading workflows')}
                    />
                  ) : entries.length === 0 ? (
                    <EmptyState
                      data-testid="catalog-empty"
                      size="compact"
                      surface="plain"
                      icon={<WorkflowIcon className="h-4 w-4" />}
                      title={t('workflow.ui.noWorkflowsFound', 'No workflows found')}
                      description={t(
                        'workflow.ui.addAWorkflowFileUnderAutomationsWorkflowsToLaunchItFromHere',
                        'Add a workflow file under automations/workflows to launch it from here.',
                      )}
                    />
                  ) : shown.length === 0 ? (
                    <EmptyState
                      data-testid="catalog-no-match"
                      size="compact"
                      surface="plain"
                      icon={<SearchIcon className="h-4 w-4" />}
                      title={t('workflow.ui.noMatchingWorkflows', 'No matching workflows')}
                      description={t('workflow.ui.tryAnotherNameTagOrJob', 'Try another name, tag, or job.')}
                      secondaryAction={{
                        label: t('workflow.extra.clearFilter', 'Clear filter'),
                        onAction: () => setFilter(''),
                      }}
                    />
                  ) : (
                    shown.map((entry) => (
                      <Button
                        key={entry.path}
                        size="card"
                        variant="ghost"
                        aria-pressed={current?.path === entry.path}
                        data-testid={`workflow-choice-${entry.name || entry.relativePath}`}
                        onClick={() => setSelected(entry.path)}
                        className={
                          current?.path === entry.path
                            ? 'gap-2 border border-po-green bg-po-tint-green p-4 text-po-text'
                            : 'gap-2 border border-transparent p-4 text-po-text'
                        }
                      >
                        <span className="text-base font-semibold text-po-hi">{entry.name || entry.relativePath}</span>
                        <span className="text-sm leading-relaxed text-po-dim">
                          {entry.description || t('workflow.ui.noDescriptionProvided', 'No description provided.')}
                        </span>
                        <span className="text-sm text-po-dim">
                          {entry.artifacts.length
                            ? t('workflow.ui.outputsSummary', 'Outputs: {list}', {
                                list: entry.artifacts
                                  .map((artifact) => artifact.description || artifact.path)
                                  .join(', '),
                              })
                            : t('workflow.ui.noOutputsDeclared', 'No outputs declared.')}
                        </span>
                        {entry.error ? (
                          <StatusBadge size="xs" tone="error">
                            {t('workflow.ui.needsFixing', 'Needs fixing')}
                          </StatusBadge>
                        ) : null}
                      </Button>
                    ))
                  )}
                </div>
              </section>
              <section
                aria-label={t('workflow.ui.workflowInformation', 'Workflow information')}
                className="p-6 md:col-span-2"
              >
                {current ? (
                  <WorkflowInformation workflow={current} cwd={cwd} />
                ) : (
                  <p className="text-base text-po-dim">
                    {entries.length
                      ? t('workflow.ui.tryAnotherSearchToPreview', 'Try another search to preview a workflow.')
                      : t(
                          'workflow.ui.workflowInfoPlaceholder',
                          'Workflow information will appear here when a workflow is available.',
                        )}
                  </p>
                )}
              </section>
            </div>
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-po-border-soft px-6 py-4">
              <p className="text-sm text-po-dim">
                {t('workflow.ui.previewDoesNotStart', 'Previewing a workflow does not start it.')}
              </p>
              <div className="flex gap-3">
                <Button className="h-11 px-5" data-testid="launch-cancel" onClick={onClose}>
                  {t('workflow.ui.cancel', 'Cancel')}
                </Button>
                <Button
                  variant="primary"
                  className="h-11 px-6"
                  data-testid="launch-configure"
                  disabled={!current || !!blocked}
                  onClick={() => {
                    if (current) {
                      setSelected(current.path);
                      setStage('configure');
                    }
                  }}
                >
                  {t('workflow.ui.configureRun', 'Configure run')}
                </Button>
              </div>
              {blocked ? (
                <p role="alert" className="w-full text-sm text-po-red">
                  {blocked}
                </p>
              ) : null}
            </footer>
          </>
        ) : current ? (
          <form
            noValidate
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              if (blocked || problems.length > 0) return;
              onLaunch(
                workflowLaunchLine({
                  ...draft,
                  ...(draft.prompt?.trim() ? { prompt: draft.prompt.trim() } : { prompt: undefined }),
                }),
                current.path,
              );
            }}
          >
            <div className="min-h-0 overflow-y-auto px-6 py-4">
              <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
                <Button
                  type="button"
                  variant="link"
                  className="h-11 self-start px-0"
                  data-testid="launch-back"
                  onClick={() => setStage('browse')}
                >
                  {t('workflow.ui.backToWorkflowDetails', '← Back to workflow details')}
                </Button>
                <div>
                  <h2 className="text-2xl font-semibold text-po-hi">{current.name || current.relativePath}</h2>
                  {current.description ? (
                    <p className="mt-2 text-base leading-relaxed text-po-dim">{current.description}</p>
                  ) : null}
                </div>
                {current.inputs.length === 0 ? (
                  <p className="text-base text-po-dim">
                    {t('workflow.ui.noWorkflowInputsToFill', 'No workflow inputs to fill in.')}
                  </p>
                ) : (
                  current.inputs.map((input) => (
                    <InputField
                      key={`${current.path}:${input.name}`}
                      input={input}
                      value={draft.inputs[input.name] ?? ''}
                      onChange={(value) => update({ ...draft, inputs: { ...draft.inputs, [input.name]: value } })}
                    />
                  ))
                )}
                {needsPrompt ? (
                  promptField
                ) : (
                  <Disclosure
                    title={t('workflow.ui.addInstructionsOptional', 'Add instructions (optional)')}
                    defaultOpen={Boolean(draft.prompt?.trim())}
                  >
                    {promptField}
                  </Disclosure>
                )}
                {(current.runners?.length ?? 0) > 1 ||
                (current.commands?.length ?? 0) > 1 ||
                (current.choices?.length ?? 0) > 0 ? (
                  <Disclosure title={t('workflow.ui.advancedOptions', 'Advanced options')}>
                    {(current.runners?.length ?? 0) > 1 ? (
                      <ChoiceField
                        label={t('workflow.ui.runner', 'Runner')}
                        testId="launch-runner"
                        value={draft.runner}
                        options={current.runners!}
                        onChange={(runner) => update({ ...draft, runner })}
                      />
                    ) : null}
                    {(current.commands?.length ?? 0) > 1 ? (
                      <ChoiceField
                        label={t('workflow.ui.command', 'Command')}
                        testId="launch-command"
                        value={draft.command}
                        options={current.commands!}
                        onChange={(command) => update({ ...draft, command })}
                      />
                    ) : null}
                    {(current.choices?.length ?? 0) > 0 ? (
                      <ChoiceField
                        label={t('workflow.ui.modelChoice', 'Model choice')}
                        testId="launch-choice"
                        value={draft.choice}
                        options={current.choices!}
                        onChange={(choice) => update({ ...draft, choice })}
                      />
                    ) : null}
                  </Disclosure>
                ) : null}
                <Disclosure title={t('workflow.ui.launchDetails', 'Launch details')}>
                  {cwd ? (
                    <p className="text-sm text-po-dim">
                      {t('workflow.ui.workingDirectory', 'Working directory')}:{' '}
                      <span className="break-all font-mono">{cwd}</span>
                    </p>
                  ) : null}
                  <pre
                    data-testid="launch-command-preview"
                    className="whitespace-pre-wrap break-all rounded-md bg-po-deep p-3 font-mono text-sm text-po-text"
                  >
                    {workflowLaunchLine(draft)}
                  </pre>
                </Disclosure>
                {warnings.map(({ code, resolution }) => (
                  <output key={code} className="text-base text-po-dim">
                    {launchWarningText(t, resolution)}
                  </output>
                ))}
                {problems.length > 0 ? (
                  <p role="alert" data-testid="launch-problems" className="text-sm text-po-red">
                    {problems.join(' ')}
                  </p>
                ) : null}
              </div>
            </div>
            <footer className="flex shrink-0 justify-end gap-3 border-t border-po-border-soft px-6 py-4">
              <Button type="button" className="h-11 px-5" data-testid="launch-cancel" onClick={onClose}>
                {t('workflow.ui.cancel', 'Cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                className="h-11 px-6"
                data-testid="launch-submit"
                disabled={problems.length > 0}
              >
                {t('workflow.extra.launchWorkflow', 'Launch workflow')}
              </Button>
            </footer>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The workflow catalog and its launch dialog, over whatever the session shows.
 *
 * Every way in (SPC w l, the Activity launcher, a work item's context action)
 * only flips the catalog store, so the surface lives in the host's overlay
 * slot rather than in a tab the reader would have to open first.
 */
export function WorkflowLauncherOverlay({ sessionId, sendSessionFrame }: WebPluginSlotProps) {
  const state = useStore(catalog.store, (current) => catalog.select(current, sessionId));
  if (sessionId === null) return null;
  const open = state.open || state.launch !== undefined;
  if (!open) return null;

  const dismiss = (): void => {
    closeLaunch(sessionId);
    closeCatalog(sessionId);
  };

  return (
    <WorkflowLauncherDialog
      key={`${sessionId}:${state.launch ?? 'browse'}:${state.prompt}`}
      open={open}
      entries={state.workflows}
      loaded={state.loaded}
      warning={state.warning}
      cwd={state.cwd}
      initialPrompt={state.prompt}
      initialLaunchPath={state.launch}
      onClose={dismiss}
      onLaunch={(line, workflowPath) => {
        requestLaunch(sendSessionFrame, sessionId, line, workflowPath);
        dismiss();
      }}
    />
  );
}

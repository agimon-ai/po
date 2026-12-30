import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import {
  Button,
  Checkbox,
  CloseIcon,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Textarea,
  fieldVariants,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import type { WorkflowCatalogEntryView, WorkflowCatalogInputView } from '../../../../../../types/webWorkflows';
import { filterCatalog } from '../../_lib/catalogStore';
import {
  initialChoice,
  initialCommand,
  initialInputs,
  initialRunner,
  launchProblems,
  workflowLaunchLine,
  type WorkflowLaunchRequest,
} from '../../_lib/launchLine';

// Story-only target. No session store, API, timer, or simulated runtime drives this flow.
const CWD = '/workspace/po';
const RELEASE: WorkflowCatalogEntryView = {
  path: `${CWD}/automations/workflows/release.workflow.yaml`,
  relativePath: 'automations/workflows/release.workflow.yaml',
  name: 'Release',
  description: 'Build, verify and publish a package. A dry run validates the release without publishing.',
  tags: ['release'],
  triggers: ['workflow_dispatch'],
  inputs: [
    { name: 'version', required: true, type: 'string', description: 'Version to publish, for example 0.4.0.' },
    { name: 'channel', default: 'stable', options: ['stable', 'next'], description: 'Release channel.' },
    { name: 'dryRun', type: 'boolean', default: 'false', description: 'Validate without publishing.' },
  ],
  jobs: [
    { name: 'Build', steps: ['Compile the package'] },
    { name: 'Verify', steps: ['Run tests'] },
    { name: 'Publish', steps: ['Publish the selected version'] },
  ],
  artifacts: [
    { path: 'release-notes.md', kind: 'file', description: 'Release notes', producedBy: ['Publish'] },
    { path: 'dist/', kind: 'directory', description: 'Built package', producedBy: ['Build'] },
  ],
  runners: ['rmux', 'tmux'],
};
const NIGHTLY: WorkflowCatalogEntryView = {
  ...RELEASE,
  path: `${CWD}/automations/workflows/nightly.workflow.yaml`,
  relativePath: 'automations/workflows/nightly.workflow.yaml',
  name: 'Nightly checks',
  description: 'Check the repository for regressions without publishing a release.',
  tags: ['ci'],
  inputs: [],
  jobs: [{ name: 'Check', steps: ['Run the repository checks'] }],
  artifacts: [{ path: 'test-results/', kind: 'directory', description: 'Test results', producedBy: ['Check'] }],
  runners: undefined,
};
const DOCS: WorkflowCatalogEntryView = {
  ...NIGHTLY,
  path: `${CWD}/automations/workflows/docs.workflow.yaml`,
  relativePath: 'automations/workflows/docs.workflow.yaml',
  name: 'Refresh docs',
  description: 'Update project documentation for the change you describe.',
  tags: ['docs'],
  triggers: ['user_prompt'],
  jobs: [{ name: 'Document', steps: ['Read the change', 'Update the documentation'] }],
  artifacts: [{ path: 'docs/', kind: 'directory', description: 'Updated documentation', producedBy: ['Document'] }],
  commands: ['po', 'claude'],
  choices: ['default', 'review'],
};
const WORKFLOWS = [RELEASE, NIGHTLY, DOCS];

function inputLabel(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, (_match: string, lower: string, upper: string) => `${lower} ${upper.toLowerCase()}`)
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (letter) => letter.toUpperCase());
}

function Disclosure({ title, children, open }: { title: string; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="border-t border-po-border-soft">
      <summary className="min-h-11 cursor-pointer py-3 text-base font-medium text-po-text outline-none focus-visible:ring-2 focus-visible:ring-po-green">
        {title}
      </summary>
      <div className="flex flex-col gap-4 pb-4">{children}</div>
    </details>
  );
}

function WorkflowInformation({ workflow }: { workflow: WorkflowCatalogEntryView }) {
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h2 className="text-2xl font-semibold text-po-hi">{workflow.name}</h2>
        <p className="mt-2 text-base leading-relaxed text-po-dim">
          {workflow.description || 'This workflow has no description yet.'}
        </p>
      </div>
      {workflow.error ? (
        <p role="alert" className="text-base text-po-red">
          {workflow.error}
        </p>
      ) : null}
      <div className="grid gap-6 sm:grid-cols-2">
        <section aria-label="Jobs and steps">
          <h3 className="mb-3 text-lg font-semibold text-po-hi">Jobs and steps</h3>
          {workflow.jobs.length === 0 ? (
            <p className="text-sm text-po-dim">No jobs declared.</p>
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
          <section aria-label="What you provide">
            <h3 className="mb-3 text-lg font-semibold text-po-hi">What you provide</h3>
            {workflow.inputs.length === 0 && !workflow.triggers.includes('user_prompt') ? (
              <p className="text-sm text-po-dim">No inputs required.</p>
            ) : (
              <ul className="space-y-2 text-base text-po-text">
                {workflow.triggers.includes('user_prompt') ? (
                  <li>
                    Instructions <span className="text-sm text-po-dim">(required)</span>
                  </li>
                ) : null}
                {workflow.inputs.map((input) => (
                  <li key={input.name}>
                    <span className="font-medium">{inputLabel(input.name)}</span>{' '}
                    <span className="text-sm text-po-dim">({input.required ? 'required' : 'optional'})</span>
                    {input.description ? (
                      <p className="mt-1 text-sm leading-relaxed text-po-dim">{input.description}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="Expected outputs">
            <h3 className="mb-3 text-lg font-semibold text-po-hi">Expected outputs</h3>
            {workflow.artifacts.length === 0 ? (
              <p className="text-sm text-po-dim">No outputs declared.</p>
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
      <Disclosure title="Execution details">
        <dl className="grid gap-3 text-sm text-po-dim">
          <div>
            <dt className="font-medium text-po-text">Runner</dt>
            <dd>{workflow.runners?.join(', ') ?? 'Resolved by the workflow'}</dd>
          </div>
          <div>
            <dt className="font-medium text-po-text">Source</dt>
            <dd className="break-all font-mono">{workflow.relativePath}</dd>
          </div>
          <div>
            <dt className="font-medium text-po-text">Working directory</dt>
            <dd className="break-all font-mono">{CWD}</dd>
          </div>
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
  const id = useId();
  const [invalid, setInvalid] = useState(false);
  const options = input.options ?? (input.type === 'boolean' ? ['true', 'false'] : undefined);
  // An absent boolean is not false. Keep an explicit unset option when no default was declared.
  const checkbox = input.type === 'boolean' && input.options === undefined && input.default !== undefined;
  const missing = invalid && input.required && value.trim() === '';
  return (
    <div className="flex flex-col gap-2">
      {checkbox ? (
        <label
          htmlFor={id}
          className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-medium text-po-text"
        >
          <Checkbox
            id={id}
            className="size-5"
            checked={value === 'true'}
            onCheckedChange={(checked) => onChange(String(checked === true))}
            aria-describedby={`${id}-hint`}
          />
          {inputLabel(input.name)}
        </label>
      ) : (
        <>
          <label htmlFor={id} className="text-base font-medium text-po-text">
            {inputLabel(input.name)}{' '}
            {input.required ? <span className="ml-2 text-sm font-normal text-po-dim">Required</span> : null}
          </label>
          {options ? (
            <select
              id={id}
              value={value}
              required={input.required}
              aria-invalid={missing || undefined}
              aria-describedby={`${id}-hint`}
              onInvalid={() => setInvalid(true)}
              onChange={(event) => onChange(event.target.value)}
              className={`${fieldVariants({ size: 'lg' })} h-11 w-full`}
            >
              <option value="">{input.required ? 'Choose an option' : 'Not set'}</option>
              {options.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          ) : (
            <Input
              id={id}
              value={value}
              required={input.required}
              type={input.type === 'number' ? 'number' : 'text'}
              step={input.type === 'number' ? 'any' : undefined}
              aria-invalid={missing || undefined}
              aria-describedby={`${id}-hint`}
              onInvalid={() => setInvalid(true)}
              onChange={(event) => onChange(event.target.value)}
              className="h-11 w-full"
            />
          )}
        </>
      )}
      <p id={`${id}-hint`} className={missing ? 'text-sm text-po-red' : 'text-sm leading-relaxed text-po-dim'}>
        {missing ? `Enter ${input.name} to continue.` : input.description}
      </p>
    </div>
  );
}

function ChoiceField({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string | undefined;
  options: string[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-base font-medium text-po-text">
        {label}
      </label>
      <select
        id={id}
        value={value}
        className={`${fieldVariants({ size: 'lg' })} h-11 w-full`}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </div>
  );
}

function Target({
  initialWorkflow = RELEASE,
  initialStage = 'browse',
  entries = WORKFLOWS,
  scheme = 'light',
}: {
  initialWorkflow?: WorkflowCatalogEntryView;
  initialStage?: 'browse' | 'configure' | 'requested';
  entries?: WorkflowCatalogEntryView[];
  scheme?: 'light' | 'dark';
}) {
  const [open, setOpen] = useState(true);
  const [stage, setStage] = useState(initialStage);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState(initialWorkflow.path);
  const [drafts, setDrafts] = useState<Record<string, WorkflowLaunchRequest>>({});
  const [attempted, setAttempted] = useState(false);
  const promptId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open && stage === 'browse') searchRef.current?.focus();
  }, [open, stage]);
  const shown = filterCatalog(entries, filter);
  const workflow = entries.find((entry) => entry.path === selected) ?? shown[0];
  const visible = shown.find((entry) => entry.path === selected) ?? shown[0];
  const current = stage === 'browse' ? visible : workflow;
  const draft: WorkflowLaunchRequest =
    current === undefined
      ? { workflow: '', inputs: {} }
      : (drafts[current.path] ?? {
          workflow: current.name,
          inputs: initialInputs(current),
          runner: initialRunner(current),
          command: initialCommand(current),
          choice: initialChoice(current),
          prompt: '',
        });
  const update = (next: WorkflowLaunchRequest) => {
    if (current) setDrafts((previous) => ({ ...previous, [current.path]: next }));
  };
  const blocked =
    current?.error ??
    (current?.runners?.length === 0
      ? 'No runner is compatible with every step.'
      : current?.commands?.length === 0
        ? 'No command is compatible with every agent step.'
        : undefined);
  const needsPrompt = current?.triggers.includes('user_prompt') ?? false;
  const problems = current ? launchProblems(current, draft) : [];
  const promptField = (
    <div className="flex flex-col gap-2">
      <label htmlFor={promptId} className="text-base font-medium text-po-text">
        Instructions {needsPrompt ? <span className="text-sm font-normal text-po-dim">Required</span> : null}
      </label>
      <Textarea
        id={promptId}
        rows={3}
        required={needsPrompt}
        value={draft.prompt ?? ''}
        onInvalid={() => setAttempted(true)}
        onChange={(event) => update({ ...draft, prompt: event.target.value })}
        aria-describedby={`${promptId}-hint`}
        placeholder="What should this run focus on?"
        className="w-full"
      />
      <p id={`${promptId}-hint`} className="text-sm text-po-dim">
        {needsPrompt
          ? 'This workflow needs your instructions to start.'
          : 'Additional context for this run. Enter adds a new line.'}
      </p>
    </div>
  );
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <p className="text-sm text-po-dim">Interactive design preview. No workflows are started.</p>
      {!open && stage !== 'requested' ? (
        <Button
          onClick={() => {
            setStage('browse');
            setOpen(true);
          }}
          className="mt-4 h-11"
        >
          Open workflow launcher
        </Button>
      ) : null}
      {stage === 'requested' ? (
        <section
          aria-label="Workflow activity preview"
          className="mt-6 flex max-w-sm flex-col gap-4 rounded-lg border border-po-border-soft bg-po-panel p-5"
        >
          <h2 className="text-lg font-semibold text-po-hi">Workflows</h2>
          <output className="block border-t border-po-border-soft pt-4">
            <p className="text-base font-semibold text-po-hi">{current?.name ?? 'Workflow'}</p>
            <p className="mt-2 text-sm text-po-text">Launch requested</p>
            <p className="mt-1 text-sm leading-relaxed text-po-dim">
              Waiting for the workflow run to appear. Requested does not mean running.
            </p>
          </output>
          <p className="text-sm leading-relaxed text-po-dim">
            Preview only. The live row opens its workflow session once the run is available.
          </p>
          <Button
            className="h-11"
            onClick={() => {
              setStage('browse');
              setOpen(true);
            }}
          >
            Reset preview
          </Button>
        </section>
      ) : null}
      <Dialog open={open && stage !== 'requested'} onOpenChange={setOpen}>
        <DialogContent width="lg" className="w-full max-w-5xl" aria-describedby={undefined}>
          <header className="flex items-center justify-between gap-4 border-b border-po-border-soft px-6 py-4">
            <div className="min-w-0">
              <DialogTitle>
                {stage === 'browse'
                  ? 'Browse workflows'
                  : stage === 'configure'
                    ? 'Configure workflow'
                    : 'Launch requested'}
              </DialogTitle>
              <DialogDescription className="mt-1">
                {stage === 'browse'
                  ? 'Understand what each workflow does before you run it.'
                  : stage === 'configure'
                    ? 'Only the inputs declared by this workflow.'
                    : 'Preview only. This request has not been sent.'}
              </DialogDescription>
            </div>
            <Button
              variant="ghost"
              size="icon-md"
              className="size-11"
              aria-label="Close workflow launcher"
              onClick={() => setOpen(false)}
            >
              <CloseIcon className="size-4" />
            </Button>
          </header>
          {stage === 'browse' ? (
            <>
              <div className="grid min-h-0 overflow-y-auto md:grid-cols-3">
                <section
                  aria-label="Workflow choices"
                  className="flex flex-col gap-3 border-b border-po-border-soft bg-po-rail p-4 md:border-r md:border-b-0"
                >
                  <Input
                    ref={searchRef}
                    aria-label="Search workflows"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Search name, purpose or job"
                    className="h-11 w-full"
                  />
                  <div className="flex flex-col gap-2">
                    {shown.map((entry) => (
                      <Button
                        key={entry.path}
                        size="card"
                        variant="ghost"
                        aria-pressed={current?.path === entry.path}
                        onClick={() => setSelected(entry.path)}
                        className={
                          current?.path === entry.path
                            ? 'gap-2 border border-po-green bg-po-tint-green p-4 text-po-text'
                            : 'gap-2 border border-transparent p-4 text-po-text'
                        }
                      >
                        <span className="text-base font-semibold text-po-hi">{entry.name}</span>
                        <span className="text-sm leading-relaxed text-po-dim">
                          {entry.description || 'No description provided.'}
                        </span>
                        <span className="text-sm text-po-dim">
                          {entry.artifacts.length
                            ? `Outputs: ${entry.artifacts.map((artifact) => artifact.description || artifact.path).join(', ')}`
                            : 'No outputs declared.'}
                        </span>
                        {entry.error ? <span className="text-sm text-po-red">Needs fixing</span> : null}
                      </Button>
                    ))}
                    {shown.length === 0 ? (
                      <output className="block p-3 text-base text-po-dim">
                        {entries.length === 0
                          ? 'No workflows available in this session.'
                          : 'No workflows match your search.'}
                      </output>
                    ) : null}
                  </div>
                </section>
                <section aria-label="Workflow information" className="p-6 md:col-span-2">
                  {current ? (
                    <WorkflowInformation workflow={current} />
                  ) : (
                    <p className="text-base text-po-dim">
                      {entries.length
                        ? 'Try another search to preview a workflow.'
                        : 'Workflow information will appear here when a workflow is available.'}
                    </p>
                  )}
                </section>
              </div>
              <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-po-border-soft px-6 py-4">
                <p className="text-sm text-po-dim">Previewing a workflow does not start it.</p>
                <div className="flex gap-3">
                  <Button className="h-11 px-5" onClick={() => setOpen(false)}>
                    Cancel
                  </Button>
                  <Button
                    variant="primary"
                    className="h-11 px-6"
                    disabled={!current || !!blocked}
                    onClick={() => {
                      if (current) {
                        setSelected(current.path);
                        setAttempted(false);
                        setStage('configure');
                      }
                    }}
                  >
                    Configure run
                  </Button>
                </div>
                {blocked ? (
                  <p role="alert" className="w-full text-sm text-po-red">
                    {blocked}
                  </p>
                ) : null}
              </footer>
            </>
          ) : stage === 'configure' && current ? (
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                setAttempted(true);
                if (!blocked && problems.length === 0) setStage('requested');
              }}
            >
              <div className="min-h-0 overflow-y-auto px-6 py-4">
                <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
                  <Button variant="link" className="h-11 self-start px-0" onClick={() => setStage('browse')}>
                    ← Back to workflow details
                  </Button>
                  <div>
                    <h2 className="text-2xl font-semibold text-po-hi">{current.name}</h2>
                    <p className="mt-2 text-base leading-relaxed text-po-dim">{current.description}</p>
                  </div>
                  {current.inputs.length === 0 ? (
                    <p className="text-base text-po-dim">No workflow inputs to fill in.</p>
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
                    <Disclosure title="Add instructions (optional)">{promptField}</Disclosure>
                  )}
                  {(current.runners?.length ?? 0) > 1 ||
                  (current.commands?.length ?? 0) > 1 ||
                  (current.choices?.length ?? 0) > 1 ? (
                    <Disclosure title="Advanced options">
                      {(current.runners?.length ?? 0) > 1 ? (
                        <ChoiceField
                          label="Runner"
                          value={draft.runner}
                          options={current.runners!}
                          onChange={(runner) => update({ ...draft, runner })}
                        />
                      ) : null}
                      {(current.commands?.length ?? 0) > 1 ? (
                        <ChoiceField
                          label="Command"
                          value={draft.command}
                          options={current.commands!}
                          onChange={(command) => update({ ...draft, command })}
                        />
                      ) : null}
                      {(current.choices?.length ?? 0) > 1 ? (
                        <ChoiceField
                          label="Model choice"
                          value={draft.choice}
                          options={current.choices!}
                          onChange={(choice) => update({ ...draft, choice })}
                        />
                      ) : null}
                    </Disclosure>
                  ) : null}
                  <Disclosure title="Launch details">
                    <p className="text-sm text-po-dim">
                      Working directory: <span className="break-all font-mono">{CWD}</span>
                    </p>
                    <pre className="whitespace-pre-wrap break-all rounded-md bg-po-deep p-3 font-mono text-sm text-po-text">
                      {workflowLaunchLine(draft)}
                    </pre>
                  </Disclosure>
                  {attempted && problems.length ? (
                    <p role="alert" className="text-sm text-po-red">
                      {problems.join(' ')}
                    </p>
                  ) : null}
                  {blocked ? (
                    <p role="alert" className="text-sm text-po-red">
                      {blocked}
                    </p>
                  ) : null}
                </div>
              </div>
              <footer className="flex shrink-0 justify-end gap-3 border-t border-po-border-soft px-6 py-4">
                <Button className="h-11 px-5" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" className="h-11 px-6" disabled={!!blocked}>
                  Launch workflow
                </Button>
              </footer>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

const meta = {
  title: 'Workflow/WorkflowLauncherOverlay',
  component: Target,
  tags: ['style-system', 'web'],
};

export default meta;

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const ConfigureRelease = { render: () => <Target initialStage="configure" /> };
export const NoInputs = { render: () => <Target initialWorkflow={NIGHTLY} initialStage="configure" /> };
export const RequiredPrompt = { render: () => <Target initialWorkflow={DOCS} initialStage="configure" /> };
export const InvalidWorkflow = {
  render: () => <Target entries={[{ ...RELEASE, error: 'The workflow file could not be parsed.' }]} />,
};
export const Empty = { render: () => <Target entries={[]} /> };
export const LaunchRequested = { render: () => <Target initialStage="requested" /> };

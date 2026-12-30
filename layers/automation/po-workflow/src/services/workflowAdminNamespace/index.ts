import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { Effect } from 'effect';
import { Check } from 'typebox/value';

import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { ScaffoldWorkflowSchema } from '../../schemas/scaffoldWorkflow';
import type { WorkflowTemplatePin } from '../scaffoldWorkflow';
import { runWorkflowBoundary } from '../workflowInvocation';
import { parseWorkflowSettingsEdit, type WorkflowSettings } from '../workflowSettings';
import type { WorkflowAdminNamespaceOptions, WorkflowSettingsTranslate } from './type';

const DECLARATIONS = `type WorkflowRecoverySource = 'workspace' | 'host' | 'default' | 'unreadable';
interface WorkflowRecoveryPolicy {
  /** true: a recovery refuses an edit that adds jobs before its restart job. */
  checkEdits: boolean;
  source: WorkflowRecoverySource;
  /** Why a config file could not be read; edits are then checked. */
  error?: string;
}
interface WorkflowSettingsFile {
  path: string;
  /** Absent when this file leaves the setting unset. */
  checkEdits?: boolean;
  error?: string;
}
interface WorkflowSettingsView {
  host: WorkflowSettingsFile;
  workspace?: WorkflowSettingsFile;
  /** What the next recovery in this workspace uses. */
  active: WorkflowRecoveryPolicy;
  /** What the files say now. */
  saved: WorkflowRecoveryPolicy;
  /** true after a hand edit or Settings page save: call reload(). */
  reloadNeeded: boolean;
  /** false: this host shares no settings, so a change reaches this session only. */
  shared: boolean;
}
interface WorkflowSettingsWriteResult {
  scope: 'host' | 'workspace';
  path: string;
  checkEdits: boolean | null;
  saved: true;
  /** false with error when the file was saved but assistants do not use it yet. */
  active: boolean;
  appliesTo: 'every session on this host' | 'this session only';
  error?: string;
}
interface WorkflowSettingsReloadResult {
  refreshed: number;
  failed: { file: string; error: string }[];
  appliesTo: 'every session on this host' | 'this session only';
}
declare const workflowAdmin: {
  /** Create a workflow YAML skeleton (dag, child-review, or dynamic-fanout) in the repo or a stored set; overwrites and stored creates need owner approval. */
  scaffold(input: {
    path: string;
    preset?: 'dag' | 'child-review' | 'dynamic-fanout';
    source?: string;
    force?: boolean;
  }): Promise<{ path: string }>;
  /** Saved host and workspace values for workflows.recovery.checkEdits, the value assistants use now, and whether a reload is needed. */
  read(): Promise<WorkflowSettingsView>;
  /** Write workflows.recovery.checkEdits; null removes the value so the next layer applies. Asks the person. */
  set(input: { scope: 'host' | 'workspace'; checkEdits: boolean | null }): Promise<WorkflowSettingsWriteResult>;
  /** Load hand edits into the copy every assistant reads. Policy changes need owner approval. */
  reload(): Promise<WorkflowSettingsReloadResult>;
};`;

const defaultTranslate: WorkflowSettingsTranslate = (_key, fallback, vars) => formatMessage(fallback, vars);
const field = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined;

const showCheckEdits = (t: WorkflowSettingsTranslate, value: unknown): string =>
  value === true
    ? t('workflow.settings.on', 'on')
    : value === false
      ? t('workflow.settings.off', 'off')
      : t('workflow.settings.unset', 'not set');

/** A recovery policy as a person reads it: the value, then the file or default it comes from. */
function showPolicy(t: WorkflowSettingsTranslate, { checkEdits, source }: { checkEdits: boolean; source: string }) {
  const origin =
    source === 'workspace'
      ? t('workflow.settings.fromWorkspace', 'set for this repository')
      : source === 'host'
        ? t('workflow.settings.fromHost', 'set for this Po host')
        : source === 'unreadable'
          ? t('workflow.settings.fromUnreadable', 'settings file could not be read')
          : t('workflow.settings.fromDefault', 'default');
  return `${showCheckEdits(t, checkEdits)} (${origin})`;
}

/** Every write changes how every assistant's recovery treats an edit, so the person approves each one. */
export function createWorkflowSettingsApproval(
  t: WorkflowSettingsTranslate,
): Readonly<Record<string, PoApprovalPolicy>> {
  const show = (value: unknown): string => showCheckEdits(t, value);
  return {
    set: {
      requirement: 'human',
      ownerOnly: true,
      verifyDevice: true,
      resolve: ([input]) => [parseWorkflowSettingsEdit(input)],
      describe: (input) => {
        const { scope, checkEdits } = parseWorkflowSettingsEdit(input);
        const details = field(input, '_workflowSettingsDetails') as { path: string; current?: boolean } | undefined;
        return {
          source: t('workflow.settings.source', 'Workflow'),
          title: t('workflow.settings.title', 'Change workflow edit checks ({scope})', { scope }),
          summary:
            scope === 'host'
              ? t(
                  'workflow.settings.hostReach',
                  'Every assistant on this Po host uses it on its next recovery, unless a workspace sets its own.',
                )
              : t(
                  'workflow.settings.workspaceReach',
                  'Every assistant in this repository uses it on its next recovery.',
                ),
          details: [
            ...(details ? [{ label: t('workflow.settings.file', 'File'), value: details.path }] : []),
            ...(details ? [{ label: t('workflow.settings.current', 'Now'), value: show(details.current) }] : []),
            {
              label: t('workflow.settings.next', 'Afterwards'),
              value:
                checkEdits === null
                  ? t('workflow.settings.removed', 'removed, so the next layer applies')
                  : show(checkEdits),
            },
          ],
        };
      },
    },
  };
}

const WRITES: readonly string[] = ['set', 'scaffold'];
const SETTINGS = ['read', 'set', 'reload'] as const;

function parseScaffoldInput(input: unknown): {
  path: string;
  preset?: 'dag' | 'child-review' | 'dynamic-fanout';
  source?: string;
  force?: boolean;
} {
  if (!Check(ScaffoldWorkflowSchema, input))
    throw new WorkflowConfigurationError({
      message:
        'workflowAdmin.scaffold takes { path, preset?, source?, force? }: path a nonempty string, preset dag, child-review or dynamic-fanout, force a boolean.',
      code: 'WORKFLOW_SCAFFOLD_INPUT_INVALID',
    });
  return {
    path: input.path,
    ...(input.preset !== undefined ? { preset: input.preset } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.force !== undefined ? { force: input.force } : {}),
  };
}

/** Overwrites and every create in a stored set (any source other than the repository) need approval. */
function requiresScaffoldApproval(input: { force?: unknown; source?: unknown }): boolean {
  return input.force === true || (input.source !== undefined && input.source !== 'repo');
}

function createScaffoldOverwriteApproval(
  t: WorkflowSettingsTranslate,
  options: WorkflowAdminNamespaceOptions,
): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    verifyDevice: true,
    applies: (input) => requiresScaffoldApproval({ force: field(input, 'force'), source: field(input, 'source') }),
    async resolve([input]) {
      const parsed = parseScaffoldInput(input);
      options.assertAvailable();
      if (!options.scaffoldApproval)
        throw new WorkflowLifecycleError({
          message: 'Workflow template approval is unavailable.',
          code: 'WORKFLOW_TEMPLATE_APPROVAL_UNAVAILABLE',
        });
      return [parsed, await options.scaffoldApproval(parsed.path, parsed)];
    },
    describe: (input, context) => {
      const parsed = parseScaffoldInput(input);
      const template = context?.arguments[1] as WorkflowTemplatePin | undefined;
      const overwrite = parsed.force === true;
      const reach = !overwrite
        ? t('workflow.scaffold.storedCreateReach', 'Creates a new definition in the stored "{source}" workflow set.', {
            source: parsed.source ?? '',
          })
        : parsed.source && parsed.source !== 'repo'
          ? t('workflow.scaffold.storedReach', 'Overwrites a definition in the stored "{source}" workflow set.', {
              source: parsed.source,
            })
          : t('workflow.scaffold.workspaceReach', 'Overwrites a workflow file in this workspace repository.');
      return {
        source: t('workflow.settings.source', 'Workflow'),
        title: overwrite
          ? t('workflow.scaffold.overwriteTitle', 'Overwrite workflow {path}', { path: parsed.path })
          : t('workflow.scaffold.storedCreateTitle', 'Create workflow {path} in stored set "{source}"', {
              path: parsed.path,
              source: parsed.source ?? '',
            }),
        summary: reach,
        details: [
          { label: t('workflow.scaffold.path', 'Path'), value: parsed.path },
          { label: t('workflow.scaffold.preset', 'Preset'), value: parsed.preset ?? 'dag' },
          ...(parsed.source ? [{ label: t('workflow.scaffold.source', 'Source'), value: parsed.source }] : []),
          ...(template
            ? [
                { label: t('workflow.scaffold.destination', 'Destination'), value: template.destination },
                {
                  label: t('workflow.scaffold.priorDigest', 'Existing file (SHA-256)'),
                  value:
                    template.destinationState.kind === 'absent'
                      ? t('workflow.scaffold.noExistingFile', 'none')
                      : template.destinationState.digest,
                },
                { label: t('workflow.scaffold.templateOrigin', 'Template from'), value: template.origin },
                ...(template.sourceId
                  ? [{ label: t('workflow.scaffold.templateSourceId', 'Template source'), value: template.sourceId }]
                  : []),
                ...(template.owner
                  ? [{ label: t('workflow.scaffold.templateOwner', 'Template owner'), value: template.owner }]
                  : []),
                { label: t('workflow.scaffold.templateDigest', 'Template digest (SHA-256)'), value: template.digest },
              ]
            : []),
          ...(overwrite
            ? [
                {
                  label: t('workflow.scaffold.force', 'Force'),
                  value: t('workflow.scaffold.forceValue', 'yes, replace the existing file'),
                },
              ]
            : []),
          ...(template?.destinationState.kind === 'present'
            ? [
                {
                  label: t('workflow.scaffold.undo', 'Undo'),
                  value: t(
                    'workflow.scaffold.undoValue',
                    'Po keeps no backup file. Put back the removed lines shown here, or restore the file from Git.',
                  ),
                },
              ]
            : []),
        ],
        ...(template?.diff ? { content: template.diff } : {}),
      };
    },
  };
}

/** Scaffold workflows and change workflows.recovery.checkEdits. Settings writes ask the person and run for the main agent. */
export function createWorkflowAdminNamespace(options: WorkflowAdminNamespaceOptions): PoCodemodeNamespace {
  const t = options.translate ?? defaultTranslate;
  const approval = createWorkflowSettingsApproval(t);
  const requireSettings = () => {
    options.assertAvailable();
    if (!options.settings)
      throw new WorkflowLifecycleError({
        message: 'This host keeps no workflow recovery settings.',
        code: 'WORKFLOW_SETTINGS_UNAVAILABLE',
      });
    return options.settings;
  };
  type ReloadDetails = Awaited<ReturnType<WorkflowSettings['reloadDetails']>>;
  return {
    name: 'workflowAdmin',
    guide: 'codemode-how-to-workflow-admin',
    access: { caller: 'main', effect: 'write', members: { read: { effect: 'read' } } },
    summary:
      'Scaffold a workflow YAML skeleton, and read, set or reload workflows.recovery.checkEdits. The owner approves overwrites, stored creates, settings writes and policy changes.',
    portable: true,
    declarations: DECLARATIONS,
    approval: {
      scaffold: createScaffoldOverwriteApproval(t, options),
      reload: {
        requirement: 'human',
        ownerOnly: true,
        verifyDevice: true,
        applies: async () => (await requireSettings().read()).reloadNeeded,
        resolve: async () => [await requireSettings().reloadDetails()],
        describe(input) {
          const { host, workspace, active, saved, appliesTo } = input as ReloadDetails;
          return {
            source: t('workflow.settings.source', 'Workflow'),
            title: t('workflow.settings.reloadTitle', 'Reload workflow edit checks'),
            summary:
              appliesTo === 'this session only'
                ? t('workflow.settings.reloadSession', 'Start using the saved setting in this session only.')
                : t(
                    'workflow.settings.reloadHost',
                    'Start using the saved setting in every session on this Po host. No file is changed.',
                  ),
            details: [
              { label: t('workflow.settings.current', 'Now'), value: showPolicy(t, active) },
              { label: t('workflow.settings.next', 'Afterwards'), value: showPolicy(t, saved) },
              { label: t('workflow.settings.hostFile', 'Host file'), value: host.path },
              ...(workspace
                ? [{ label: t('workflow.settings.workspaceFile', 'Repository file'), value: workspace.path }]
                : []),
            ],
          };
        },
      },
      set: {
        ...approval.set!,
        async resolve(args: readonly unknown[]) {
          const [input] = await approval.set!.resolve!(args);
          return [
            {
              ...(input as Record<string, unknown>),
              _workflowSettingsDetails: await requireSettings().approvalDetails(input),
            },
          ];
        },
      },
    },
    bind(run) {
      if (run.sessionId !== options.sessionId)
        throw new WorkflowAuthorizationError({
          message: 'workflowAdmin belongs to another session.',
          code: 'WORKFLOW_ADMIN_WRONG_SESSION',
        });
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (member: string) => {
        run.signal.throwIfAborted();
        if (disposed)
          throw new WorkflowLifecycleError({
            message: 'This code-mode run is over.',
            code: 'WORKFLOW_ADMIN_RUN_DISPOSED',
          });
        options.assertAvailable();
        if (run.caller !== 'main')
          throw new WorkflowAuthorizationError({
            message: `workflowAdmin.${member} needs the main agent.`,
            code: 'WORKFLOW_ADMIN_MAIN_AGENT_REQUIRED',
          });
      };
      const members: Record<string, unknown> = Object.create(null);
      members['scaffold'] = async (input?: unknown, approvedTemplate?: WorkflowTemplatePin) => {
        check('scaffold');
        const parsed = parseScaffoldInput(input);
        if (requiresScaffoldApproval(parsed) && (!run.approvedCall || !approvedTemplate)) {
          throw new WorkflowAuthorizationError({
            message: parsed.force
              ? 'An approved workflow template is required to overwrite. Request approval again.'
              : 'An approved workflow template is required to create a stored workflow. Request approval again.',
            code: 'WORKFLOW_SCAFFOLD_APPROVAL_REQUIRED',
          });
        }
        const runScaffold = () => options.scaffold(parsed.path, { ...parsed, signal: run.signal, approvedTemplate });
        const path = options.invocation
          ? await runWorkflowBoundary(
              options.invocation,
              'admin.scaffold',
              Effect.tryPromise({ try: runScaffold, catch: workflowBoundaryFailure }),
              { signal: run.signal },
            )
          : await runScaffold();
        return { path };
      };
      for (const name of SETTINGS) {
        members[name] = async (input?: unknown) => {
          check(name);
          const settings = requireSettings();
          const runSetting = async () => {
            if (name === 'read') return settings.read();
            if (name === 'set') {
              const details = field(input, '_workflowSettingsDetails');
              const path = field(details, 'path');
              const expectedHash = field(details, 'expectedHash');
              if (!run.approvedCall || typeof path !== 'string' || typeof expectedHash !== 'string')
                throw new WorkflowAuthorizationError({
                  message: 'Owner approval required to change workflow settings.',
                });
              return settings.set(input, { path, expectedHash });
            }
            if (!run.approvedCall) {
              const view = await settings.read();
              if (view.reloadNeeded)
                throw new WorkflowAuthorizationError({
                  message: 'Owner approval required to reload workflow settings.',
                });
              return {
                refreshed: 0,
                failed: [],
                appliesTo: view.shared ? 'every session on this host' : 'this session only',
              };
            }
            const current = await settings.reloadDetails();
            const approved = input as ReloadDetails | undefined;
            if (
              approved?.host?.path !== current.host.path ||
              approved.host.expectedHash !== current.host.expectedHash ||
              approved.workspace?.path !== current.workspace?.path ||
              approved.workspace?.expectedHash !== current.workspace?.expectedHash ||
              approved.active?.checkEdits !== current.active.checkEdits ||
              approved.active.source !== current.active.source ||
              approved.saved?.checkEdits !== current.saved.checkEdits ||
              approved.saved.source !== current.saved.source ||
              approved.appliesTo !== current.appliesTo
            )
              throw new WorkflowAuthorizationError({ message: 'Workflow settings changed. Request approval again.' });
            check(name);
            return settings.reload();
          };
          const result = options.invocation
            ? await runWorkflowBoundary(
                options.invocation,
                `admin.${name}`,
                Effect.tryPromise({ try: runSetting, catch: workflowBoundaryFailure }),
                { signal: run.signal },
              )
            : await runSetting();
          // A finished write is reported as done even if the session closed meanwhile.
          if (!WRITES.includes(name)) check(name);
          return JSON.parse(JSON.stringify(result ?? null)) as unknown;
        };
      }
      return members;
    },
  };
}

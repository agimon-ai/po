import { ArtifactAccessError, createArtifactText } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { createScaffoldTemplates, type ScaffoldSetSource } from '@agimon-ai/po-scaffold';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';

import { WORKFLOW_SKELETONS } from '../../constants/workflowSkeleton';
import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import type { ScaffoldWorkflowPreset } from '../../schemas/scaffoldWorkflow';
import { basename, dirname, join, resolve } from '../workflowHost/path';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowTemplatePin {
  origin: string;
  sourceId?: string;
  owner?: string;
  digest: string;
  destination: string;
  destinationState: { kind: 'absent' } | { kind: 'present'; digest: string };
  /** What the write changes, for the approval card. Computed from the same bytes the digests pin. */
  diff?: string;
}

export interface ScaffoldWorkflowOptions {
  force?: boolean;
  preset?: ScaffoldWorkflowPreset;
  /** A stored set the host keeps beside the repository, such as `org` or `personal`; the repository when absent. */
  source?: string;
  signal?: AbortSignal;
  approvedTemplate?: WorkflowTemplatePin;
}

const presets = Object.keys(WORKFLOW_SKELETONS) as ScaffoldWorkflowPreset[];

export const workflowTemplateSet: ScaffoldSetSource = {
  id: 'workflows',
  label: 'Workflows',
  description: 'Po workflow YAML skeletons.',
  async readTemplate(file) {
    if (file === 'scaffold.yaml') {
      return `boilerplate:\n${presets
        .map(
          (preset) => `  - name: ${preset}
    description: Create a ${preset} workflow.
    targetFolder: automations
    patterns:
      - "**/*.workflow.yaml"
    variables_schema:
      type: object
      properties:
        name:
          type: string
          default: ${preset}
      additionalProperties: false
    includes:
      - ${preset}.yaml->{{ name | kebabCase }}.workflow.yaml
`,
        )
        .join('')}`;
    }
    const preset = presets.find((entry) => file === `${entry}.yaml`);
    return preset === undefined ? '' : `{% raw %}${WORKFLOW_SKELETONS[preset]}{% endraw %}`;
  },
};

export function createWorkflowSkeleton(preset: ScaffoldWorkflowPreset = 'dag'): string {
  if (!Object.hasOwn(WORKFLOW_SKELETONS, preset))
    throw new WorkflowConfigurationError({ message: `Unknown workflow preset: ${preset}` });
  return WORKFLOW_SKELETONS[preset];
}

export async function resolveWorkflowTemplate(
  runtime: WorkflowRuntimeContext,
  path: string,
  { preset = 'dag', signal = new AbortController().signal }: ScaffoldWorkflowOptions = {},
) {
  signal.throwIfAborted();
  if (!runtime.templates) {
    return {
      origin: 'builtin',
      sourceId: workflowTemplateSet.id,
      owner: '@agimon-ai/po-workflow',
      content: createWorkflowSkeleton(preset),
    };
  }
  const { view, template, source } = await runtime.templates.openTemplate(
    { set: workflowTemplateSet.id, kind: 'boilerplate', name: preset },
    signal,
  );
  if (!runtime.path)
    throw new WorkflowConfigurationError({ message: 'Workflow scaffolding requires a host path service.' });
  const { files } = await createScaffoldTemplates({
    path: runtime.path,
    fs: runtime.fs,
    readTemplate: (file) => source.readTemplate(file),
    ...(source.write ? { write: source.write } : {}),
    workspaceRoot: runtime.cwd,
    setName: view.id,
  }).plan({ boilerplate: preset, variables: { name: basename(path).replace(/(?:\.workflow)?\.ya?ml$/u, '') } }, signal);
  const content = files[0]?.content;
  if (files.length !== 1 || typeof content !== 'string') {
    throw new WorkflowConfigurationError({ message: 'A workflow template must render exactly one text file.' });
  }
  return {
    origin: template.origin ?? view.origin,
    sourceId: template.sourceId ?? source.id,
    ...((template.owner ?? view.owner) ? { owner: template.owner ?? view.owner } : {}),
    content,
  };
}

function destinationFor(runtime: WorkflowRuntimeContext, path: string, options: ScaffoldWorkflowOptions) {
  const stored = options.source !== undefined && options.source !== 'repo';
  const set = stored ? runtime.library?.find((entry) => entry.source === options.source) : undefined;
  if (stored && !set) {
    const known = ['repo', ...(runtime.library ?? []).map((entry) => entry.source)].join(', ');
    throw new WorkflowConfigurationError({
      message: `Unknown workflow source "${String(options.source)}". This session has: ${known}.`,
    });
  }
  if (set && (basename(path) !== path || path === '.' || path === '..')) {
    throw new WorkflowConfigurationError({
      message: 'A stored workflow is a plain file name, such as review.workflow.yml, with no folders.',
    });
  }
  return { set, outputPath: set ? join(set.directory, path) : resolve(runtime.cwd, path) };
}

async function readDestination(
  runtime: WorkflowRuntimeContext,
  path: string,
): Promise<{ state: WorkflowTemplatePin['destinationState']; text: string }> {
  const result = await runtime.fs.readBinaryFile(path, runtime.ioContext);
  if (!result.ok && result.error.code === 'not_found') return { state: { kind: 'absent' }, text: '' };
  const bytes = getOrThrow(result);
  return { state: { kind: 'present', digest: sha256(bytes) }, text: new TextDecoder().decode(bytes) };
}

/** Every removed line is shown, so the diff and the new file together hold all of the old one. */
function approvalDiff(path: string, before: string, after: string): string {
  const diff = createTwoFilesPatch(path, path, before, after, undefined, undefined, {
    context: 3,
    headerOptions: FILE_HEADERS_ONLY,
  });
  if (diff.length > PO_APPROVAL_TEXT_LIMITS.content)
    throw new WorkflowConfigurationError({
      message: 'This workflow change is too large to show in an approval. Move the existing file aside first.',
    });
  return diff;
}

export async function workflowTemplatePin(
  runtime: WorkflowRuntimeContext,
  path: string,
  options: ScaffoldWorkflowOptions,
): Promise<WorkflowTemplatePin> {
  const { outputPath } = destinationFor(runtime, path, options);
  const { origin, sourceId, owner, content } = await resolveWorkflowTemplate(runtime, path, options);
  const { state, text } = await readDestination(runtime, outputPath);
  return {
    origin,
    sourceId,
    owner,
    digest: sha256(content),
    destination: outputPath,
    destinationState: state,
    diff: approvalDiff(basename(outputPath), text, content),
  };
}

export async function scaffoldWorkflow(
  runtime: WorkflowRuntimeContext,
  path: string,
  options: ScaffoldWorkflowOptions = {},
): Promise<string> {
  const { set, outputPath } = destinationFor(runtime, path, options);
  const template = await resolveWorkflowTemplate(runtime, path, options);
  const approved = options.approvedTemplate;
  if (approved) {
    if (
      approved.origin !== template.origin ||
      approved.digest !== sha256(template.content) ||
      approved.sourceId !== template.sourceId ||
      approved.owner !== template.owner ||
      approved.destination !== outputPath
    ) {
      throw new WorkflowConfigurationError({
        message: options.force
          ? 'The approved workflow template changed. Request approval again before overwriting.'
          : 'The approved workflow template changed. Request approval again before creating the stored workflow.',
      });
    }
  }
  options.signal?.throwIfAborted();
  if (!set) getOrThrow(await runtime.fs.createDir(dirname(outputPath), { recursive: true }, runtime.ioContext));
  options.signal?.throwIfAborted();
  if (approved && options.force) {
    const { state: current } = await readDestination(runtime, outputPath);
    const prior = approved.destinationState;
    if (
      prior.kind !== current.kind ||
      (prior.kind === 'present' && current.kind === 'present' && prior.digest !== current.digest)
    )
      throw new WorkflowConfigurationError({ message: 'The workflow destination changed. Request approval again.' });
    options.signal?.throwIfAborted();
  }
  if (options.force && approved?.destinationState.kind !== 'absent') {
    getOrThrow(await runtime.fs.writeFile(outputPath, template.content, runtime.ioContext));
  } else {
    try {
      if (set) {
        if (!runtime.path)
          throw new WorkflowConfigurationError({ message: 'Workflow scaffolding requires a host path service.' });
        await createArtifactText(runtime.path, set.directory, path, template.content, runtime.fs);
      } else await runtime.workflowHost.writeExclusive(outputPath, template.content);
    } catch (error) {
      if (
        (error instanceof ArtifactAccessError && error.status === 409) ||
        (error instanceof Error && 'code' in error && error.code === 'EEXIST')
      ) {
        throw new WorkflowConfigurationError({
          message: `Workflow file already exists: ${outputPath}. Pass --force to overwrite it.`,
          cause: error,
        });
      }
      throw error instanceof Error ? error : new Error('Failed to write workflow file.', { cause: error });
    }
  }
  return outputPath;
}

import type { Job, Step, Workflow } from '../../schemas/workflowEngine';
/**
 * WorkflowCatalogService
 *
 * The repository's workflows, and the parsed detail a surface needs to launch
 * one of them.
 *
 * WHY THIS LIVES HERE:
 * Listing workflow files and reading their triggers, inputs, jobs and runner
 * maps is the same work whichever surface asks: a terminal picker, a cockpit
 * drawer, or an agent choosing what to launch. Each of them used to parse the
 * YAML again in its own vocabulary, which is how two surfaces come to disagree
 * about what a workflow requires.
 *
 * DESIGN PATTERNS:
 * - Discovery reuses the list-workflows command, so the catalog and the tool
 *   can never find different files
 * - A parse failure is returned as `error`, never thrown: one unparseable file
 *   in a repository must not take a whole board down
 * - Parsing is injected, so a caller that already holds a parser reuses it and
 *   a test can supply a workflow object directly
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Paging here: a surface shows a repository's workflows, and repositories
 *   have tens of them, not thousands
 */
import { workflowRoleRequirements } from '../jobIdentity';
import { listWorkflows } from '../workflowDiscovery';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { collectReachableExecution } from '../workflowSelection';
import type {
  WorkflowArtifactSummary,
  WorkflowCatalogEntry,
  WorkflowInputSummary,
  WorkflowJobSummary,
  WorkflowSummaryDetail,
} from './types';

/** One page big enough for any repository, since this surface does not page. */
const CATALOG_PAGE_SIZE = 1000;
const CATALOG_PAGE = 1;
const WORKFLOW_DISPATCH_TRIGGER = 'workflow_dispatch';
const INPUTS_KEY = 'inputs';
const RUN_KEYS = ['interactiveRun', 'run'] as const;
const CUSTOM_RUN_KEY = 'customRun';
const INTERACTIVE_RUN_KEY = 'interactiveRun';

/** Parses one workflow file into the engine's own shape. */
export type WorkflowFileParser = (workflowPath: string) => Workflow | Promise<Workflow>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function triggerBlock(workflow: Workflow): Record<string, unknown> {
  return asRecord(workflow.on);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * The `workflow_dispatch` inputs a launch must collect.
 *
 * Read leniently: an input block that does not match the declared shape is
 * skipped rather than failing the whole read, because a surface that cannot
 * show one field is still more useful than one that shows none.
 */
export function describeWorkflowDispatch(workflow: Workflow): WorkflowInputSummary[] {
  const dispatch = triggerBlock(workflow)[WORKFLOW_DISPATCH_TRIGGER];
  const declarations = asRecord(asRecord(dispatch)[INPUTS_KEY]);
  const summaries: WorkflowInputSummary[] = [];
  for (const [name, declaration] of Object.entries(declarations)) {
    const definition = asRecord(declaration);
    summaries.push({
      name,
      ...(typeof definition.description === 'string' ? { description: definition.description } : {}),
      ...(typeof definition.required === 'boolean' ? { required: definition.required } : {}),
      ...(['string', 'boolean', 'number'].includes(typeof definition.default)
        ? { default: String(definition.default) }
        : {}),
      ...(typeof definition.type === 'string' ? { type: definition.type } : {}),
      ...(Array.isArray(definition.options) ? { options: stringArray(definition.options) } : {}),
    });
  }
  return summaries;
}

/** One step command map: the runner keys it names, and whether its step can run in-process instead. */
interface RunnerMap {
  keys: string[];
  custom: boolean;
}

/** A customRun keyed by runner, rather than one entry any runner runs. */
function isCustomRunMap(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && typeof (value as { prompt?: unknown }).prompt !== 'string';
}

/** Collects every runner map a workflow's step commands declare. */
function collectRunnerMaps(value: unknown, maps: RunnerMap[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRunnerMaps(item, maps);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const custom = CUSTOM_RUN_KEY in value;
  for (const [key, nested] of Object.entries(value)) {
    if (key === INPUTS_KEY || key === 'acceptance-criteria') continue;
    const isRunKey = (RUN_KEYS as readonly string[]).includes(key);
    if (isRunKey && nested && typeof nested === 'object' && !Array.isArray(nested)) {
      maps.push({ keys: Object.keys(nested), custom });
    } else if (key === CUSTOM_RUN_KEY && isCustomRunMap(nested)) {
      // Its runners are offered too; like any customRun step, it runs on the others as well.
      maps.push({ keys: Object.keys(nested), custom: true });
    } else {
      collectRunnerMaps(nested, maps);
    }
  }
}

/**
 * The runners every step of a workflow can run on, or undefined when it names
 * neither a runner map nor a custom runner.
 *
 * Undefined and an empty array mean different things: undefined is a workflow
 * whose steps take any runner, an empty array is one whose steps agree on none.
 * A step with a customRun takes any runner, since a runner its map does not name
 * runs it in-process; a named custom runner still needs every other map to name it.
 */
export function compatibleRunners(workflow: Workflow): string[] | undefined {
  const maps: RunnerMap[] = [];
  // Runner names are free-form, so a runner called `run` must not read as a step command map.
  collectRunnerMaps({ ...workflow, runners: undefined }, maps);
  const declared = Object.keys(workflow.runners ?? {});
  if (maps.length === 0 && declared.length === 0) return undefined;
  const candidates = new Set([...declared, ...maps.flatMap((map) => map.keys)]);
  return [...candidates].filter((runner) => maps.every((map) => map.custom || map.keys.includes(runner))).sort();
}

/** Collects the command names each templated interactiveRun offers. */
function collectCommandOffers(value: unknown, offers: string[][]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCommandOffers(item, offers);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (key === INPUTS_KEY || key === 'acceptance-criteria') continue;
    if (key === INTERACTIVE_RUN_KEY && Array.isArray(nested)) {
      offers.push(nested.map((entry) => asRecord(entry).command).filter((name) => typeof name === 'string'));
    } else {
      collectCommandOffers(nested, offers);
    }
  }
}

/**
 * The commands every templated step of a workflow offers, in the order the
 * first step lists them, or undefined when no step is templated. These are
 * the values a launch's `--command` accepts.
 */
export function compatibleCommands(workflow: Workflow): string[] | undefined {
  const offers: string[][] = [];
  // Command and choice names are free-form, so their declarations are not steps.
  collectCommandOffers({ ...workflow, commands: undefined, choices: undefined }, offers);
  if (offers.length === 0) return undefined;
  return (offers[0] ?? []).filter((name) => offers.every((offer) => offer.includes(name)));
}

/**
 * A step's label for a summary: its name, else what it uses, else its id, else
 * its position. A `run:` step without a name is identified by position rather
 * than by its command, which would put a shell line into a summary pane.
 */
function stepLabel(step: Step, index: number): string {
  if (step.name) return step.name;
  if (step.uses) return step.uses;
  if (step.id) return step.id;
  return `step ${index + 1}`;
}

function summarizeJobs(jobs: Record<string, Job>): WorkflowJobSummary[] {
  return Object.entries(jobs).map(([name, job]: [string, Job]) => ({
    name,
    ...(job['runs-on'] ? { runsOn: job['runs-on'] } : {}),
    steps: (job.steps ?? []).map((step, index) => stepLabel(step, index)),
    ...(job.identity ? { identity: { roles: [...job.identity.roles] } } : {}),
  }));
}

/** The run-directory entries a workflow declares, which are its deliverables. */
function summarizeArtifacts(workflow: Workflow): WorkflowArtifactSummary[] {
  return (workflow['run-directory']?.entries ?? []).map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    description: entry.description,
    producedBy: entry['produced-by'] ?? [],
  }));
}

/** Every workflow file under a directory, then the host's library folders, nearest name first. */
export async function readWorkflowCatalog(
  directory: string,
  runtime: WorkflowRuntimeContext,
): Promise<WorkflowCatalogEntry[]> {
  const listed = await listWorkflows(runtime, directory, {
    page: CATALOG_PAGE,
    pageSize: CATALOG_PAGE_SIZE,
    library: runtime.library,
  });
  return listed.workflows.map((workflow) => {
    const source = listed.sources?.find((entry) => entry.source === workflow.source);
    return {
      path: source ? workflow.path : `${listed.directory}/${workflow.path}`,
      relativePath: source ? `${source.source}/${workflow.path.slice(source.directory.length + 1)}` : workflow.path,
      name: workflow.name,
      description: workflow.description,
      tags: workflow.tags,
    };
  });
}

/**
 * One workflow's parsed detail, or the reason it could not be read.
 *
 * The parser is optional so a caller that already holds one reuses it rather
 * than building a second.
 */
export async function summarizeWorkflow(
  workflowPath: string,
  parse: WorkflowFileParser,
  selection?: { job?: string },
): Promise<WorkflowSummaryDetail> {
  try {
    const workflow = await parse(workflowPath);
    const reachable = collectReachableExecution(workflow, { job: selection?.job });
    const runners = compatibleRunners(reachable);
    const commands = compatibleCommands(reachable);
    const choices = Object.keys(workflow.choices ?? {});
    const identity = workflowRoleRequirements(workflow);
    return {
      triggers: Object.keys(triggerBlock(workflow)),
      inputs: describeWorkflowDispatch(workflow),
      jobs: summarizeJobs(workflow.jobs ?? {}),
      ...(workflow['child-jobs'] ? { childJobs: summarizeJobs(workflow['child-jobs']) } : {}),
      ...(workflow.repair ? { repair: summarizeJobs({ 'repair-triage': workflow.repair })[0]! } : {}),
      ...(identity.roles.length ? { identity } : {}),
      artifacts: summarizeArtifacts(workflow),
      ...(runners ? { runners } : {}),
      ...(commands ? { commands } : {}),
      ...(choices.length > 0 ? { choices } : {}),
    };
  } catch (cause) {
    return {
      triggers: [],
      inputs: [],
      jobs: [],
      artifacts: [],
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

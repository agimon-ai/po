import type { FileItem } from '@agimon-ai/po-web-components';

import type { WorkflowJobView, WorkflowRunView } from '../../../../../types/webWorkflows';
import { runState } from './workflowRunPresentation';

/** The folder of the session artifact folder every run's directory sits under. */
export const WORKFLOW_ARTIFACT_FOLDER = 'workflows';

/** A run creates its declared files blank before any job writes them; until then there is nothing to open. */
export const isBlankPlaceholder = (item: Pick<FileItem, 'size'>): boolean => item.size === 0;

/** Files the engine keeps beside a run's output, by what a person would call them. */
const ENGINE_FILES = {
  'engine.log': 'log',
  'steps.ndjson': 'steps',
  'changelog.md': 'changelog',
  'context.md': 'context',
  'fix.md': 'fix',
  'run.json': 'record',
} as const;
export type ArtifactEngineFile = (typeof ENGINE_FILES)[keyof typeof ENGINE_FILES];
/** The log comes first: it is what says why a run stopped. */
const ENGINE_ORDER: readonly ArtifactEngineFile[] = ['log', 'steps', 'changelog', 'context', 'fix', 'record'];

const ACTIVE_JOB_STATES: ReadonlySet<WorkflowJobView['status']> = new Set([
  'running',
  'resumed',
  'pause_requested',
  'paused',
]);
/** Words a file name spells in capitals that stay that way once the rest is sentence case. */
const INITIALISMS = /\b(?:ai|api|cli|css|csv|faq|html|json|pdf|pr|qa|seo|sql|ui|url|ux)\b/gu;

export type ArtifactRunState = 'waiting' | 'running' | 'failed' | 'stopped' | 'done';

export interface ArtifactRunFile {
  item: FileItem;
  /** A readable name, such as `SEO report` for `SEO_REPORT.md`. */
  label: string;
  /** Set for the engine's own files, which the view names in the person's language. */
  engine?: ArtifactEngineFile;
  /** The job that declares this file is still writing it, or is waiting for the person to review it. */
  activity?: 'writing' | 'review';
}

export interface ArtifactRun {
  /** `<workspace>/<runKey>`, unique. */
  key: string;
  title: string;
  /** The full run name, for telling apart runs of one workflow. */
  name: string;
  /** Absent for a folder no reported run claims. */
  state?: ArtifactRunState;
  /** The job a failed run stopped at. */
  failedAt?: string;
  /** When the run started, or when its newest file changed for a folder without a run. */
  at: number;
  started: boolean;
  /** What the person came for, newest first. */
  results: ArtifactRunFile[];
  /** Logs, older versions and working files. */
  other: ArtifactRunFile[];
  /** Declared files a live run has not written yet. */
  upcoming: number;
}

export function artifactRunState(run: WorkflowRunView): ArtifactRunState {
  const state = runState(run);
  if (state === 'waiting' || state === 'stopped') return state;
  if (state === 'failed' || state === 'stale') return 'failed';
  return run.stage === 'running' ? 'running' : 'done';
}

/** `SEO_REPORT.md` reads as `SEO report`, `copy-review.md` as `Copy review`. */
export function readableName(name: string): string {
  const stem = name.replace(/(?<=.)\.[^.]+$/u, '');
  const words = stem.replace(/[_\-\s]+/gu, ' ').trim();
  if (words === '') return name;
  // A name in capitals is shouting, not spelling; a mixed one keeps the capitals its writer chose.
  const spoken = (words === words.toUpperCase() ? words.toLowerCase() : words).replace(INITIALISMS, (word) =>
    word.toUpperCase(),
  );
  return spoken.charAt(0).toUpperCase() + spoken.slice(1);
}

/** `workflows/<workspace>/<runKey>/<rest>` split into its run folder and the path inside it. */
function runPathOf(item: FileItem): { key: string; inner: string } | undefined {
  const [root, workspace, runKey, ...rest] = item.path.split('/');
  return root === WORKFLOW_ARTIFACT_FOLDER && workspace && runKey && rest.length > 0
    ? { key: `${workspace}/${runKey}`, inner: rest.join('/') }
    : undefined;
}

function engineFile(inner: string): ArtifactEngineFile | undefined {
  return Object.hasOwn(ENGINE_FILES, inner) ? ENGINE_FILES[inner as keyof typeof ENGINE_FILES] : undefined;
}

/** The declared path a file belongs to: its own, or the folder a job declares. */
function declaredPath(inner: string, declared: ReadonlyMap<string, unknown>): string | undefined {
  for (let path = inner; path !== ''; path = path.slice(0, Math.max(0, path.lastIndexOf('/'))))
    if (declared.has(path)) return path;
  return undefined;
}

const newestFirst = (a: ArtifactRunFile, b: ArtifactRunFile) =>
  b.item.modifiedAt - a.item.modifiedAt || a.label.localeCompare(b.label);

/** Every file of one run, each in exactly one of the two lists, so the section's count is what a person can open. */
function sortFiles(
  files: ReadonlyMap<string, FileItem>,
  activity: ReadonlyMap<string, ArtifactRunFile['activity']>,
): Pick<ArtifactRun, 'results' | 'other'> {
  const engine: ArtifactRunFile[] = [];
  const output: { inner: string; file: ArtifactRunFile }[] = [];
  for (const [inner, item] of files) {
    const kind = engineFile(inner);
    if (kind !== undefined) engine.push({ item, label: item.name, engine: kind });
    else {
      const declared = declaredPath(inner, activity);
      const doing = declared === undefined ? undefined : activity.get(declared);
      output.push({ inner, file: { item, label: readableName(item.name), ...(doing ? { activity: doing } : {}) } });
    }
  }
  engine.sort((a, b) => ENGINE_ORDER.indexOf(a.engine!) - ENGINE_ORDER.indexOf(b.engine!));
  // Jobs declare their results or leave them at the top of the run folder; deeper files are how they got there.
  // When nothing is at the top, the deeper files are all there is, so they are the results.
  const isResult = ({ inner }: { inner: string }) =>
    !inner.includes('/') || declaredPath(inner, activity) !== undefined;
  const top = output.some(isResult) ? output.filter(isResult) : output;
  const deeper = output.filter((entry) => !top.includes(entry));
  const uses = new Map<string, number>();
  for (const { file } of top) uses.set(file.label, (uses.get(file.label) ?? 0) + 1);
  // A deeper file always names its folder, or an older version would read exactly like the current result.
  const placed = ({ inner, file }: (typeof output)[number]) => {
    const folder = inner.slice(0, Math.max(0, inner.lastIndexOf('/')));
    return { ...file, label: folder === '' ? file.item.name : `${file.label} (${folder})` };
  };
  return {
    results: top.map((entry) => (uses.get(entry.file.label)! > 1 ? placed(entry) : entry.file)).sort(newestFirst),
    other: [...engine, ...deeper.map(placed).sort(newestFirst)],
  };
}

/**
 * The session's runs as the Workflows section shows them, live ones first and then newest first, each with every
 * file it wrote to `workflows/<workspace>/<runKey>/`. Folders no run reports are listed the same way. A finished run
 * with nothing here is left out, and a search keeps only runs with a matching file.
 */
export function workflowArtifactRuns(
  runs: readonly WorkflowRunView[],
  items: readonly FileItem[],
  sessionId: string,
  query = '',
): ArtifactRun[] {
  const byRun = new Map<string, Map<string, FileItem>>();
  for (const item of items) {
    const place = isBlankPlaceholder(item) ? undefined : runPathOf(item);
    if (!place) continue;
    const files = byRun.get(place.key) ?? new Map<string, FileItem>();
    files.set(place.inner, item);
    byRun.set(place.key, files);
  }
  const searching = query.trim() !== '';
  const shown = new Map<string, ArtifactRun>();
  for (const run of runs) {
    // A run another session owns writes into that session's artifact folder, not this one.
    const key = `${run.workspace}/${run.runKey}`;
    if (shown.has(key) || (run.ownerSessionId !== undefined && run.ownerSessionId !== sessionId)) continue;
    const files = byRun.get(key) ?? new Map<string, FileItem>();
    const state = artifactRunState(run);
    if (files.size === 0 && (searching || state === 'done')) continue;
    const activity = new Map<string, ArtifactRunFile['activity']>();
    const expected = new Set<string>();
    for (const job of run.jobs) {
      const active = ACTIVE_JOB_STATES.has(job.status);
      // A parked run's current job is the one asking for the person's review.
      const doing =
        state === 'waiting' && (active || job.status === 'failed')
          ? 'review'
          : state === 'running' && active
            ? 'writing'
            : undefined;
      for (const artifact of job.artifacts ?? []) {
        const path = artifact.replace(/\/+$/u, '');
        activity.set(path, doing ?? activity.get(path));
        if (active || job.status === 'pending') expected.add(path);
      }
    }
    for (const inner of files.keys()) {
      const written = declaredPath(inner, activity);
      if (written !== undefined) expected.delete(written);
    }
    const live = state === 'running' || state === 'waiting';
    shown.set(key, {
      key,
      title: run.workflowName ?? run.displayName,
      name: run.displayName,
      state,
      ...(state === 'failed' && run.failedJob !== undefined ? { failedAt: readableName(run.failedJob) } : {}),
      at: Date.parse(run.startedAt) || 0,
      started: true,
      ...sortFiles(files, activity),
      upcoming: live && !searching ? expected.size : 0,
    });
  }
  for (const [key, files] of byRun) {
    if (shown.has(key)) continue;
    const runKey = key.slice(key.indexOf('/') + 1);
    shown.set(key, {
      key,
      title: runKey,
      name: key,
      at: Math.max(...[...files.values()].map((item) => item.modifiedAt)),
      started: false,
      ...sortFiles(files, new Map()),
      upcoming: 0,
    });
  }
  const rank = ({ state }: ArtifactRun) => (state === 'waiting' ? 0 : state === 'running' ? 1 : 2);
  return [...shown.values()].sort((a, b) => rank(a) - rank(b) || b.at - a.at);
}

/** Only the first run starts open, so a person sees results at once and still sees every other run. */
export function isArtifactRunOpen(
  key: string,
  index: number,
  chosen: Readonly<Record<string, boolean>> | undefined,
  query: string,
): boolean {
  return query.trim() !== '' || (chosen?.[key] ?? index === 0);
}

/** `4:16 pm` today, otherwise the day as well. */
export function artifactRunTime(at: number, now: number): string {
  const date = new Date(at);
  const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString([], time)
    : date.toLocaleString([], { day: 'numeric', month: 'short', ...time });
}

type Translate = (key: string, english: string, vars?: Readonly<Record<string, string | number>>) => string;

export function artifactFileLabel(file: ArtifactRunFile, t: Translate): string {
  switch (file.engine) {
    case 'log':
      return t('workflow.artifacts.log', 'Run log');
    case 'steps':
      return t('workflow.artifacts.steps', 'Step results');
    case 'changelog':
      return t('workflow.artifacts.changelog', 'Handoff notes');
    case 'context':
      return t('workflow.artifacts.context', 'Starting prompt');
    case 'fix':
      return t('workflow.artifacts.fix', 'Fix request');
    case 'record':
      return t('workflow.artifacts.record', 'Run record');
    default:
      return file.label;
  }
}

export function artifactRunStatus(run: ArtifactRun, t: Translate): string | undefined {
  switch (run.state) {
    case 'waiting':
      return t('workflow.artifacts.waiting', 'Waiting for you');
    case 'running':
      return t('workflow.artifacts.running', 'Running');
    case 'failed':
      return run.failedAt === undefined
        ? t('workflow.artifacts.failed', 'Failed')
        : t('workflow.artifacts.failedAt', 'Failed at {job}', { job: run.failedAt });
    case 'stopped':
      return t('workflow.artifacts.stopped', 'Stopped');
    case 'done':
      return t('workflow.artifacts.done', 'Done');
    default:
      return undefined;
  }
}

/** `Started 4:16 pm · 9 files`. */
export function artifactRunSummary(run: ArtifactRun, now: number, t: Translate): string {
  const time = artifactRunTime(run.at, now);
  const count = run.results.length + run.other.length;
  return [
    run.started
      ? t('workflow.artifacts.startedAt', 'Started {time}', { time })
      : t('workflow.artifacts.updatedAt', 'Updated {time}', { time }),
    count === 0
      ? t('workflow.artifacts.noFiles', 'No files')
      : count === 1
        ? t('workflow.artifacts.fileCountOne', '1 file')
        : t('workflow.artifacts.fileCountMany', '{count} files', { count }),
  ].join(' · ');
}

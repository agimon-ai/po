import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { ScaffoldTemplates } from '@agimon-ai/po-scaffold';
import { Cause, type Context, Deferred, Effect, Exit, type Path, type Scope } from 'effect';
import { FetchHttpClient } from 'effect/http';

import {
  VIDEO_SLUG_CAMEL_BOUNDARY,
  VIDEO_SLUG_NON_WORD,
  VIDEO_TITLE_MAX_LENGTH,
  VIDEO_TITLE_MIN_LENGTH,
} from '../../constants/videoSlug';
import { VideoEditorError } from '../../dataTypes/VideoEditorError';
import {
  HYPERFRAMES_SUFFIX,
  VIDEO_ARTIFACT_PREFIX,
  VIDEO_RENDER_QUALITIES,
  type VideoEditorContext,
  type VideoEditorErrorBody,
  type VideoLintFinding,
  type VideoRenderJob,
  type VideoRenderQuality,
} from '../../types/videoEditor';
import type { StudioHandle, StudioManager } from '../hyperframesStudio';
import { parseTimeline } from '../hyperframesTimeline';
import type { AssetSourceLocation, NodeFileGuard } from '../studioHost/type';
import { isHyperframesPath, type PoVideoEditorService } from './contract';

const MAX_SOURCE_BYTES = 5_000_000;
const MAX_FRAME_BYTES = 20_000_000;
/** Studio renders a frame in headless Chrome; the first one includes the browser launch. */
const FRAME_TIMEOUT_MS = 30_000;
const STUDIO_TIMEOUT_MS = 5_000;
/** Lint runs every rule over the whole folder; a large composition takes seconds. */
const LINT_TIMEOUT_MS = 60_000;
/** A short renders in under its own length; long cuts and a queue behind Studio's render lock take longer. */
const RENDER_TIMEOUT_MS = 30 * 60_000;
/** Studio waits up to 45 s for its renderer to stop before it answers a cancel. */
const CANCEL_TIMEOUT_MS = 50_000;
/** Studio names a job after its folder and the time, so any letters are allowed; it must stay one file name. */
const MAX_JOB_NAME = 200;
const BROWSER_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Each still is a headless-Chrome capture; a producer preview needs a handful, not a filmstrip. */
const MAX_STILLS = 24;
const THEME_HINT = 'metadata.videoEditor.theme in .po/workspaces.yaml';
/** Where the theme copy goes, relative to the composition: Studio serves only files inside its folder. */
const THEME_HREF = 'theme/theme.css';
const MAX_THEME_BYTES = 2_000_000;
const MAX_THEME_VARIABLES = 1_000;
const CUSTOM_PROPERTY = /(--[\w-]+)\s*:\s*([^;{}]+);/gu;
const ARTIFACT_URI_ATTR = /(?:src|href)\s*=\s*["'](artifact:[^"'\s]+)["']/giu;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/iu;

function extractUnresolvedMedia(html: string): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(ARTIFACT_URI_ATTR)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

export interface VideoEditorFiles {
  canonicalPath(filePath: string): Promise<string>;
  fileInfo(filePath: string): Promise<{ isFile: boolean; size: number }>;
  readTextFile(filePath: string): Promise<string>;
}

interface RenderProgress {
  status?: unknown;
  error?: unknown;
  audioLoweredDb?: unknown;
}

interface Composition {
  /** Workspace-relative with forward slashes, or `artifact:<relative>` for the session artifact folder. */
  path: string;
  absolutePath: string;
  dir: string;
  file: string;
  /** The checkout or the artifact folder, canonical. Studio's folder and every output stay inside it. */
  root: string;
}

interface PreparedRender {
  target: Composition;
  rendersDir: string;
  fps: number;
  quality: VideoRenderQuality;
}

const studioJson = Effect.fnUntraced(function* (
  studio: StudioHandle,
  path: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
  timeoutMs = STUDIO_TIMEOUT_MS,
) {
  const response = yield* io(() =>
    fetcher(`${studio.origin}/api/projects/${encodeURIComponent(studio.projectId)}${path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    }),
  );
  if (!response.ok)
    return yield* Effect.fail(
      new VideoEditorError({
        status: 503,
        message: `Studio answered ${response.status} for ${path}.`,
        code: 'studio_unavailable',
      }),
    );
  return yield* io(() => response.json());
});

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function lintFinding(value: unknown): VideoLintFinding {
  const item = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  return {
    code: text(item.code) ?? 'unknown',
    severity: text(item.severity) ?? 'error',
    message: text(item.message) ?? '',
    fixHint: text(item.fixHint),
    file: text(item.file),
  };
}

/**
 * Po places `<name>.hyperframes.html` beside `index.html`, so Studio's project-wide lint reports
 * `multiple_root_compositions` for that expected pair. Suppress only when those two files are the sole pair.
 */
function isExpectedRootPairFinding(finding: VideoLintFinding, compositionFile: string): boolean {
  if (finding.code !== 'multiple_root_compositions') return false;
  const match = /:\s*(.+?)\.\s/.exec(finding.message);
  if (!match) return false;
  const files = match[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return files.length === 2 && files.includes('index.html') && files.includes(compositionFile);
}

function isJobName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_JOB_NAME &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\\0]/u.test(value)
  );
}

function renderUrl(studio: StudioHandle, jobId: string, action: 'progress' | 'cancel'): string {
  return `${studio.origin}/api/render/${encodeURIComponent(jobId)}/${action}`;
}

const asError = (reason: unknown) => {
  const error = Cause.isUnknownError(reason) ? reason.cause : reason;
  return error instanceof Error ? error : new Error(String(error));
};
const io = <A>(attempt: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: attempt,
    catch: (error) => (error instanceof VideoEditorError ? error : new Cause.UnknownError(error)),
  });

/** Studio sends one JSON object per data line. Retain only an incomplete line and the latest event. */
const renderOutcome = Effect.fn('video.renderOutcome')(function* (
  studio: StudioHandle,
  jobId: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
) {
  const response = yield* io(() => fetcher(renderUrl(studio, jobId, 'progress'), { signal }));
  if (!response.ok) {
    if (response.body) yield* Effect.ignore(io(() => response.body!.cancel()));
    return yield* Effect.fail(
      new VideoEditorError({
        status: 503,
        message: 'Studio answered ' + response.status + ' for render ' + jobId + '.',
        code: 'studio_unavailable',
      }),
    );
  }
  const missing = new VideoEditorError({
    status: 503,
    message: 'Studio sent no progress for render ' + jobId + '.',
    code: 'studio_unavailable',
  });
  const body = response.body;
  if (!body) return yield* Effect.fail(missing);
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => body.getReader()),
    (reader) => Effect.ignore(io(() => reader.cancel())).pipe(Effect.ensuring(Effect.sync(() => reader.releaseLock()))),
  );
  const decoder = new TextDecoder();
  let pending = '';
  let last: RenderProgress | undefined;
  while (true) {
    const { done, value } = yield* io(() => reader.read());
    const lines = (pending + decoder.decode(value, { stream: !done })).split('\n');
    pending = done ? '' : lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5);
      const progress = yield* Effect.try({
        try: () => JSON.parse(data) as RenderProgress,
        catch: (error) => (error instanceof VideoEditorError ? error : new Cause.UnknownError(error)),
      });
      if (progress.status === 'complete' || progress.status === 'failed' || progress.status === 'cancelled')
        return progress;
      last = progress;
    }
    if (pending.length > 1024 * 1024)
      return yield* Effect.fail(
        new VideoEditorError({
          status: 503,
          message: 'Studio sent an oversized progress event.',
          code: 'studio_unavailable',
        }),
      );
    if (done) return last ?? (yield* Effect.fail(missing));
  }
}, Effect.scoped);

const cancelStudioRender = Effect.fnUntraced(
  function* (studio: StudioHandle, jobId: string, fetcher: typeof fetch) {
    const response = yield* io(() =>
      fetcher(renderUrl(studio, jobId, 'cancel'), { method: 'POST', signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) }),
    );
    return ((yield* io(() => response.json())) as { status?: unknown }).status;
  },
  Effect.orElseSucceed(() => undefined),
);

function slugFromTitle(title: string): string {
  return title
    .normalize('NFC')
    .replace(VIDEO_SLUG_CAMEL_BOUNDARY, '$1 $2')
    .split(VIDEO_SLUG_NON_WORD)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
    .join('-');
}

function errorBody(error: unknown): VideoEditorErrorBody {
  if (error instanceof VideoEditorError) return { error: error.message, ...(error.code ? { code: error.code } : {}) };
  return { error: error instanceof Error ? error.message : String(error) };
}

/**
 * Studio's own signature trails disk edits by seconds, so the source hash is appended:
 * the preview reloads as soon as the file it was read from changes.
 */
function compositionSignature(studio: { signature?: unknown }, source: string): string {
  const hash = sha256(source).slice(0, 16);
  return `${typeof studio.signature === 'string' ? studio.signature : ''}.${hash}`;
}

/** Custom properties a stylesheet sets, first value wins. Comments and at-rule nesting are ignored. */
function customProperties(css: string): Record<string, string> {
  const variables: Record<string, string> = Object.create(null);
  for (const match of css.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(CUSTOM_PROPERTY)) {
    if (Object.keys(variables).length >= MAX_THEME_VARIABLES) break;
    variables[match[1]] ??= match[2].trim();
  }
  return { ...variables };
}

export function createVideoEditorService(options: {
  invocation: Context.Service.Shape<typeof PoInvocation>;
  jobScope: Scope.Scope;
  sessionId: string;
  signal: AbortSignal;
  assertAvailable(): void;
  /** The session's checkout. Paths outside it are refused. */
  workspaceRoot(): string | undefined;
  /** The session's artifact folder, chosen by the host. `artifact:<relative>` paths open from here. */
  artifactRoot?(): string | undefined;
  /** Workflow visibility predicate from Artifacts, enforced on every artifact read. */
  workflowVisible?(): ArtifactWorkflowVisibility | undefined;
  /** Opens the effective `video-editor` scaffold templates for `POST /projects`. */
  openVideoScaffold?(
    resolved: { workspaceRoot?: string; artifactRoot: string; workflowVisible?: ArtifactWorkflowVisibility },
    signal: AbortSignal,
  ): Promise<Pick<ScaffoldTemplates, 'preview' | 'create'> | undefined>;
  /** `metadata.videoEditor.theme` of the session's workspace, as configured; undefined when unset. */
  themeSetting?(): Promise<unknown>;
  files: VideoEditorFiles;
  fileGuard: NodeFileGuard;
  path: Pick<Path.Path, 'basename' | 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'>;
  studios: StudioManager;
  fetch?: typeof fetch;
  /** Called after a write under the artifact folder, so an open Artifacts list rescans. */
  onArtifactChanged?(): void;
}): PoVideoEditorService {
  if (!options.sessionId.trim()) throw new Error('A session identity is required.');
  const { studios, files } = options;
  const {
    fileGuard,
    path: { basename, dirname, isAbsolute, join, relative, resolve, sep },
  } = options;
  function inside(root: string, target: string): boolean {
    const rel = relative(root, target);
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
  }

  const fetcher: typeof fetch = options.fetch ?? ((input, init) => FetchHttpClient.Fetch.defaultValue()(input, init));
  const paths = new Map<string, string>();
  /** One render per composition path, kept for the session's lifetime. */
  type JobEntry = { job: VideoRenderJob; cancel: AbortController; ready: Deferred.Deferred<VideoRenderJob, Error> };
  const jobs = new Map<string, JobEntry>();
  options.signal.addEventListener('abort', () => studios.dispose(), { once: true });
  async function run<A>(
    signal: AbortSignal | undefined,
    program: (combined: AbortSignal) => Effect.Effect<A, Error>,
  ): Promise<A> {
    const combined = active(signal);
    const exit = await options.invocation.runExit(program(combined), { signal: combined });
    combined.throwIfAborted();
    if (Exit.isFailure(exit)) throw asError(Cause.squash(exit.cause));
    return exit.value;
  }

  const wrote = (target: Composition) => {
    if (target.path.startsWith(VIDEO_ARTIFACT_PREFIX)) options.onArtifactChanged?.();
  };

  const active = (signal?: AbortSignal) => {
    const combined = signal === undefined ? options.signal : AbortSignal.any([options.signal, signal]);
    combined.throwIfAborted();
    options.assertAvailable();
    return combined;
  };

  const checkout = Effect.fnUntraced(function* () {
    const configured = options.workspaceRoot();
    if (configured === undefined || configured.trim() === '')
      return yield* Effect.fail(
        new VideoEditorError({ status: 403, message: 'This session has no workspace folder.', code: 'not_available' }),
      );
    return yield* io(() => files.canonicalPath(configured));
  });

  /** Both spellings of the artifact folder: as configured and canonical. */
  const artifactFolder = Effect.fnUntraced(function* () {
    const configured = yield* Effect.try({
      try: () => options.artifactRoot?.(),
      catch: (error) => new Cause.UnknownError(error),
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (configured === undefined || configured === '') return undefined;
    const real = yield* io(() => files.canonicalPath(configured)).pipe(Effect.orElseSucceed(() => configured));
    return { configured, bases: [configured, real] };
  });

  const artifactComposition = Effect.fnUntraced(function* (relativePath: string) {
    const folder = yield* artifactFolder();
    if (folder === undefined)
      return yield* Effect.fail(
        new VideoEditorError({ status: 403, message: 'This session has no artifact folder.', code: 'not_available' }),
      );
    const segments = relativePath.split('/');
    if (segments[0] === 'host')
      return yield* Effect.fail(
        new VideoEditorError({
          status: 403,
          message: 'Host artifacts do not open in the video editor.',
          code: 'not_available',
        }),
      );
    const { size } = yield* io(() =>
      fileGuard.inspectArtifact(folder.configured, relativePath, options.workflowVisible?.()),
    );
    if (size > MAX_SOURCE_BYTES)
      return yield* Effect.fail(
        new VideoEditorError({ status: 422, message: `${relativePath} is larger than ${MAX_SOURCE_BYTES} bytes.` }),
      );
    if (segments.length < 2)
      return yield* Effect.fail(
        new VideoEditorError({
          status: 400,
          message: 'Studio opens the whole folder, so a video needs its own folder inside Artifacts.',
          code: 'composition_at_root',
        }),
      );
    const root = folder.bases[1]!;
    const absolutePath = join(root, ...segments);
    return {
      path: `${VIDEO_ARTIFACT_PREFIX}${relativePath}`,
      absolutePath,
      dir: dirname(absolutePath),
      file: basename(absolutePath),
      root,
    };
  });

  /**
   * One identity per file. A workspace spelling inside the artifact folder is classified lexically, before any link
   * is followed, so both spellings reach the same guarded artifact read.
   */
  const composition = Effect.fnUntraced(function* (path: unknown) {
    if (typeof path !== 'string' || path.trim() === '')
      return yield* Effect.fail(new VideoEditorError({ status: 400, message: 'path must be a nonempty string.' }));
    if (!isHyperframesPath(path))
      return yield* Effect.fail(
        new VideoEditorError({ status: 400, message: `Only ${HYPERFRAMES_SUFFIX} files open in the video editor.` }),
      );
    if (path.startsWith(VIDEO_ARTIFACT_PREFIX))
      return yield* artifactComposition(path.slice(VIDEO_ARTIFACT_PREFIX.length));
    const root = yield* checkout();
    const lexical = resolve(root, path);
    const folder = yield* artifactFolder();
    const base = folder?.bases.find((candidate) => inside(candidate, lexical));
    if (base !== undefined) return yield* artifactComposition(relative(base, lexical).split(sep).join('/'));
    const absolutePath = yield* io(() => files.canonicalPath(lexical)).pipe(
      Effect.mapError(
        () => new VideoEditorError({ status: 404, message: `${path} does not exist.`, code: 'not_found' }),
      ),
    );

    // A link from the checkout into the artifact folder would skip the artifact guard.
    if (folder?.bases.some((candidate) => inside(candidate, absolutePath)))
      return yield* Effect.fail(
        new VideoEditorError({
          status: 403,
          message: 'Open this video from Artifacts > Videos.',
          code: 'not_available',
        }),
      );
    if (!inside(root, absolutePath) || !isHyperframesPath(absolutePath))
      return yield* Effect.fail(
        new VideoEditorError({
          status: 403,
          message: 'The composition must be inside the session workspace.',
          code: 'not_available',
        }),
      );
    const info = yield* io(() => files.fileInfo(absolutePath));
    if (!info.isFile)
      return yield* Effect.fail(new VideoEditorError({ status: 400, message: `${path} is not a file.` }));
    if (info.size > MAX_SOURCE_BYTES)
      return yield* Effect.fail(
        new VideoEditorError({ status: 422, message: `${path} is larger than ${MAX_SOURCE_BYTES} bytes.` }),
      );
    return {
      path: relative(root, absolutePath).split(sep).join('/'),
      absolutePath,
      dir: dirname(absolutePath),
      file: basename(absolutePath),
      root,
    };
  });

  /** The workspace's theme stylesheet, or undefined when the workspace sets none. */
  const themeSource = Effect.fnUntraced(function* () {
    const setting = options.themeSetting ? yield* io(() => options.themeSetting!()) : undefined;
    if (setting === undefined || setting === null) return undefined;
    if (typeof setting !== 'string' || !setting.toLowerCase().endsWith('.css') || isAbsolute(setting))
      return yield* Effect.fail(
        new VideoEditorError({ status: 422, message: `${THEME_HINT} must be a workspace-relative .css path.` }),
      );
    const root = yield* checkout();
    const absolutePath = yield* io(() => files.canonicalPath(resolve(root, setting))).pipe(
      Effect.mapError(
        () => new VideoEditorError({ status: 404, message: `${THEME_HINT} names ${setting}, which does not exist.` }),
      ),
    );

    if (!inside(root, absolutePath))
      return yield* Effect.fail(
        new VideoEditorError({ status: 422, message: `${THEME_HINT} must stay inside the workspace.` }),
      );
    const info = yield* io(() => files.fileInfo(absolutePath));
    if (!info.isFile || info.size > MAX_THEME_BYTES)
      return yield* Effect.fail(
        new VideoEditorError({
          status: 422,
          message: `${setting} is not a stylesheet under ${MAX_THEME_BYTES} bytes.`,
        }),
      );
    return { path: relative(root, absolutePath).split(sep).join('/'), absolutePath };
  });

  /**
   * Studio opens folders that contain an `index.html`. Keep read paths strictly read-only:
   * never create a stub file implicitly; require an existing regular `index.html` inside the workspace.
   */
  const assertStudioEntry = Effect.fnUntraced(function* (target: Composition) {
    const indexPath = join(target.dir, 'index.html');
    const stat = yield* io(() => fileGuard.inspectNoFollow(indexPath));
    if (!stat.exists) {
      return yield* Effect.fail(
        new VideoEditorError({
          status: 422,
          message:
            'HyperFrames Studio requires an index.html file in the composition folder. Add index.html there and try again.',
          code: 'missing_index_html',
        }),
      );
    }
    if (stat.isSymlink || !stat.isFile) {
      return yield* Effect.fail(
        new VideoEditorError({
          status: 400,
          message: 'index.html must be a regular file inside the session workspace.',
        }),
      );
    }
    const canonicalIndex = yield* io(() => files.canonicalPath(indexPath));
    if (!inside(target.root, canonicalIndex)) {
      return yield* Effect.fail(
        new VideoEditorError({ status: 400, message: 'index.html must stay inside the session workspace.' }),
      );
    }
  });

  const studioFor = Effect.fnUntraced(function* (target: Composition, signal: AbortSignal) {
    yield* assertStudioEntry(target);
    const studio = yield* io(() => studios.ensure(target.dir));
    signal.throwIfAborted();
    paths.set(target.dir, target.path);
    return studio;
  });

  const thumbnail = Effect.fnUntraced(function* (
    studio: StudioHandle,
    file: string,
    timeSeconds: number,
    signal: AbortSignal,
  ) {
    const project = encodeURIComponent(studio.projectId);
    const response = yield* io(() =>
      fetcher(
        `${studio.origin}/api/projects/${project}/thumbnail/${encodeURIComponent(file)}?t=${timeSeconds}&format=png`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(FRAME_TIMEOUT_MS)]) },
      ),
    );
    if (!response.ok || response.headers.get('content-type') !== 'image/png')
      return yield* Effect.fail(
        new VideoEditorError({
          status: 503,
          message: `Studio could not render the frame (${response.status}).`,
          code: 'studio_unavailable',
        }),
      );
    const data = new Uint8Array(yield* io(() => response.arrayBuffer()));
    if (data.byteLength === 0 || data.byteLength > MAX_FRAME_BYTES)
      return yield* Effect.fail(
        new VideoEditorError({
          status: 503,
          message: 'Studio returned an unusable frame.',
          code: 'studio_unavailable',
        }),
      );
    return data;
  });

  /** Synchronous preflight: everything that can refuse before Studio is involved. */
  const prepareRender = Effect.fnUntraced(function* (target: Composition, quality: unknown) {
    const chosen = (quality ?? 'standard') as VideoRenderQuality;
    if (!VIDEO_RENDER_QUALITIES.includes(chosen))
      return yield* Effect.fail(
        new VideoEditorError({ status: 400, message: `quality must be one of ${VIDEO_RENDER_QUALITIES.join(', ')}.` }),
      );
    yield* assertStudioEntry(target);
    // Establish destination directory confinement before posting to Studio.
    const rendersDir = yield* io(() => fileGuard.ensureSafeSubdir(target.root, target.dir, 'renders'));
    // Studio renders at 30 fps unless told otherwise, so pass the composition's own rate.
    const source = yield* io(() => files.readTextFile(target.absolutePath));
    const { fps } = parseTimeline(source);
    const sourceSha256 = sha256(source);
    return { target, rendersDir, fps, quality: chosen, sourceSha256 };
  });

  /**
   * The one render core. Studio's start and the MP4 check run under the session lifetime only; `cancel` stops the
   * wait and asks Studio to cancel.
   */
  const runRender = Effect.fnUntraced(function* (prepared: PreparedRender, cancel: AbortSignal) {
    const { target, rendersDir, fps, quality } = prepared;
    const studio = yield* studioFor(target, options.signal);
    if (cancel.aborted) return { outcome: 'cancelled' } as const;
    const started = Date.now();
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const response = yield* io(() =>
          fetcher(`${studio.origin}/api/projects/${encodeURIComponent(studio.projectId)}/render`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ composition: target.file, format: 'mp4', fps, quality }),
            signal: AbortSignal.any([options.signal, AbortSignal.timeout(STUDIO_TIMEOUT_MS)]),
          }),
        ).pipe(
          Effect.mapError((error) => {
            studios.stop(target.dir);
            return new VideoEditorError({
              status: 503,
              message: 'Studio did not answer the render request.',
              code: 'studio_unavailable',
              cause: error,
            });
          }),
        );
        const job = (yield* io(() => response.json()).pipe(Effect.orElseSucceed(() => ({})))) as {
          jobId?: unknown;
          error?: unknown;
        };

        if (!response.ok || !isJobName(job.jobId)) {
          const reason = text(job.error);
          return yield* Effect.fail(
            new VideoEditorError({
              status: 503,
              message: `Studio did not start the render (${response.status})${reason ? `: ${reason}` : ''}.`,
              code: 'studio_unavailable',
            }),
          );
        }
        const jobId = job.jobId;
        const signal = AbortSignal.any([options.signal, cancel, AbortSignal.timeout(RENDER_TIMEOUT_MS)]);
        const stopJob = cancelStudioRender(studio, jobId, fetcher).pipe(
          Effect.tap((answer) =>
            Effect.sync(() => {
              if (answer === undefined && cancel.aborted) studios.stop(target.dir);
            }),
          ),
        );
        // A body stream may not observe fetch cancellation after headers arrive.
        const aborted = Effect.callback<never, Error>((resume) => {
          const abort = () => resume(Effect.fail(asError(signal.reason)));
          if (signal.aborted) return abort();
          signal.addEventListener('abort', abort, { once: true });
          return Effect.sync(() => signal.removeEventListener('abort', abort));
        });
        const progress = yield* restore(Effect.raceFirst(renderOutcome(studio, jobId, signal, fetcher), aborted)).pipe(
          Effect.onInterrupt(() => (options.signal.aborted ? Effect.void : stopJob)),
          Effect.result,
        );
        let outcome: RenderProgress;
        if (progress._tag === 'Success') outcome = progress.success;
        else {
          const failure = progress.failure;
          if (options.signal.aborted) return yield* Effect.fail(failure);

          // Studio keeps rendering without a listener, so every way out of the wait asks it to stop.
          const answer = yield* stopJob;
          if (!cancel.aborted) return yield* Effect.fail(failure);

          if (answer === 'cancelled') return { outcome: 'cancelled' } as const;
          if (answer !== 'complete') return { outcome: 'cancel_requested' } as const;
          outcome = { status: 'complete' };
        }
        if (outcome.status === 'cancelled' && cancel.aborted) return { outcome: 'cancelled' } as const;
        if (outcome.status !== 'complete')
          return yield* Effect.fail(
            new VideoEditorError({
              status: 422,
              message: `Render ${text(outcome.status) ?? 'failed'}: ${text(outcome.error) ?? 'Studio gave no reason.'}`,
              code: 'render_failed',
            }),
          );
        const output = join(rendersDir, `${jobId}.mp4`);
        const info = yield* io(() => fileGuard.inspectNoFollow(output));
        if (!info.exists || info.isSymlink || !info.isFile || info.size === 0)
          return yield* Effect.fail(
            new VideoEditorError({
              status: 503,
              message: `Studio reported render ${jobId} complete, but its MP4 is missing or unsafe.`,
            }),
          );
        const canonicalOutput = yield* io(() => files.canonicalPath(output));
        if (!inside(target.root, canonicalOutput))
          return yield* Effect.fail(
            new VideoEditorError({ status: 503, message: `Render output ${jobId}.mp4 escaped the session workspace.` }),
          );
        options.signal.throwIfAborted();
        wrote(target);
        return {
          outcome: 'complete',
          result: {
            path: `${target.path.slice(0, -target.file.length)}renders/${jobId}.mp4`,
            jobId,
            fps,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            bytes: info.size,
            audioLoweredDb: typeof outcome.audioLoweredDb === 'number' ? outcome.audioLoweredDb : null,
          },
        } as const;
      }),
    );
  });

  return {
    status(signal) {
      active(signal);
      return {
        sessionId: options.sessionId,
        state: 'ready',
        studios: studios.running().map((studio) => ({
          path: paths.get(studio.dir) ?? studio.dir,
          projectId: studio.projectId,
          studioUrl: `${studio.origin}/#project/${encodeURIComponent(studio.projectId)}`,
        })),
      };
    },

    context(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const target = yield* composition(input?.path);
          const studio = yield* studioFor(target, combined);
          const [signature, selection, source] = yield* Effect.all(
            [
              studioJson(studio, '/signature', combined, fetcher) as Effect.Effect<{ signature?: unknown }, Error>,
              studioJson(studio, '/selection', combined, fetcher) as Effect.Effect<
                { selection?: unknown; updatedAt?: unknown },
                Error
              >,
              io(() => files.readTextFile(target.absolutePath)),
            ],
            { concurrency: 3 },
          );

          options.assertAvailable();
          const project = encodeURIComponent(studio.projectId);
          const comp = target.file.split('/').map(encodeURIComponent).join('/');
          const unresolvedMedia = extractUnresolvedMedia(source);
          const result: VideoEditorContext = {
            path: target.path,
            projectId: studio.projectId,
            studioUrl: `${studio.origin}/#project/${project}?comp=${encodeURIComponent(target.file)}`,
            previewUrl: `${studio.origin}/api/projects/${project}/preview/comp/${comp}`,
            signature: compositionSignature(signature, source),
            sourceSha256: sha256(source),
            selection: selection.selection ?? null,
            selectionUpdatedAt: typeof selection.updatedAt === 'string' ? selection.updatedAt : null,
            timeline: parseTimeline(source),
            ...(unresolvedMedia.length > 0 ? { unresolvedMedia } : {}),
          };
          return structuredClone(result);
        }),
      );
    },

    frame(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const target = yield* composition(input?.path);
          if (typeof input.timeSeconds !== 'number' || !Number.isFinite(input.timeSeconds) || input.timeSeconds < 0)
            return yield* Effect.fail(
              new VideoEditorError({
                status: 400,
                message: 'timeSeconds must be a finite number of seconds, zero or more.',
              }),
            );
          const studio = yield* studioFor(target, combined);
          const data = yield* thumbnail(studio, target.file, input.timeSeconds, combined);
          options.assertAvailable();
          return { data, contentType: 'image/png' as const };
        }),
      );
    },

    stills(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const target = yield* composition(input?.path);
          const frames: unknown = input.frames;
          if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_STILLS)
            return yield* Effect.fail(
              new VideoEditorError({ status: 400, message: `frames must list 1 to ${MAX_STILLS} frame numbers.` }),
            );
          const { fps, durationSeconds } = parseTimeline(yield* io(() => files.readTextFile(target.absolutePath)));
          const last = Math.max(0, Math.ceil(durationSeconds * fps) - 1);
          for (const frame of frames)
            if (!Number.isInteger(frame) || frame < 0 || frame > last)
              return yield* Effect.fail(
                new VideoEditorError({
                  status: 400,
                  message: `Frame ${String(frame)} is not a whole frame from 0 to ${last}.`,
                }),
              );
          const stillsDir = yield* io(() => fileGuard.ensureSafeSubdir(target.root, target.dir, 'stills'));
          const studio = yield* studioFor(target, combined);
          const folder = target.path.slice(0, -target.file.length);
          const stills = [];
          for (const frame of new Set(frames as number[])) {
            const timeSeconds = frame / fps;
            const name = `frame-${String(frame).padStart(6, '0')}.png`;
            const bytes = yield* thumbnail(studio, target.file, timeSeconds, combined);
            yield* io(() => fileGuard.writeFileNoFollow(join(stillsDir, name), bytes));
            stills.push({ frame, timeSeconds, path: `${folder}stills/${name}` });
          }
          wrote(target);
          options.assertAvailable();
          return { fps, stills };
        }),
      );
    },

    lint(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const target = yield* composition(input?.path);
          const studio = yield* studioFor(target, combined);
          const body = (yield* studioJson(studio, '/lint', combined, fetcher, LINT_TIMEOUT_MS)) as {
            findings?: unknown;
          };
          if (!Array.isArray(body.findings))
            return yield* Effect.fail(
              new VideoEditorError({ status: 503, message: 'Studio returned no lint findings.' }),
            );
          const findings = body.findings
            .map(lintFinding)
            .filter((finding) => !isExpectedRootPairFinding(finding, target.file));
          options.assertAvailable();
          return {
            errors: findings.filter((finding) => finding.severity === 'error').length,
            warnings: findings.filter((finding) => finding.severity === 'warning').length,
            findings,
          };
        }),
      );
    },

    render(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const prepared = yield* prepareRender(yield* composition(input?.path), input?.quality);
          combined.throwIfAborted();
          const finished = yield* runRender(prepared, combined);
          if (finished.outcome !== 'complete') combined.throwIfAborted();
          if (finished.outcome !== 'complete') {
            return yield* Effect.fail(
              new VideoEditorError({ status: 422, message: 'Render was cancelled.', code: 'render_failed' }),
            );
          }
          return finished.result;
        }),
      );
    },

    startRender(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          if (typeof input?.jobId !== 'string' || !BROWSER_JOB_ID.test(input.jobId))
            return yield* Effect.fail(new VideoEditorError({ status: 400, message: 'jobId must be a UUID.' }));
          const target = yield* composition(input.path);
          const stored = jobs.get(target.path);
          if (
            stored !== undefined &&
            (stored.job.jobId === input.jobId ||
              stored.job.status === 'rendering' ||
              stored.job.status === 'cancelling')
          ) {
            if (stored.job.sourceSha256 === undefined) return structuredClone(yield* Deferred.await(stored.ready));
            return structuredClone(stored.job);
          }

          // Reserve canonical composition path synchronously before async preflight so concurrent starts cannot duplicate.
          const entry: JobEntry = {
            job: { jobId: input.jobId, path: target.path, status: 'rendering', startedAt: new Date().toISOString() },
            cancel: new AbortController(),
            ready: Deferred.makeUnsafe<VideoRenderJob, Error>(),
          };
          const launch = Effect.gen(function* () {
            const prepared = yield* prepareRender(target, undefined);
            active(signal);
            entry.job = { ...entry.job, sourceSha256: prepared.sourceSha256 };
            yield* Deferred.succeed(entry.ready, entry.job);
            const finished = yield* runRender(prepared, entry.cancel.signal);
            settle(
              finished.outcome === 'complete'
                ? { status: 'complete', result: finished.result }
                : { status: finished.outcome },
            );
          });
          const settle = (end: Partial<VideoRenderJob>) => {
            if (jobs.get(target.path) === entry)
              entry.job = { ...entry.job, ...end, finishedAt: new Date().toISOString() };
          };
          jobs.set(target.path, entry);
          yield* launch.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const error = asError(Cause.squash(cause));
                if (entry.job.sourceSha256 === undefined && jobs.get(target.path) === entry) jobs.delete(target.path);
                else settle({ status: 'failed', error: errorBody(error) });
                yield* Deferred.fail(entry.ready, error);
              }),
            ),
            Effect.forkIn(options.jobScope),
          );
          return structuredClone(yield* Deferred.await(entry.ready));
        }),
      );
    },

    renderStatus(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          const stored = jobs.get((yield* composition(input?.path)).path);
          return stored === undefined ? null : structuredClone(stored.job);
        }),
      );
    },

    cancelRender(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          let key = typeof input?.path === 'string' ? input.path : undefined;
          if (key !== undefined && !jobs.has(key)) {
            const resolved = yield* Effect.result(composition(key));
            if (resolved._tag === 'Failure') {
              if (resolved.failure instanceof VideoEditorError) return null;
              return yield* Effect.fail(resolved.failure);
            }
            key = resolved.success.path;
          }
          const stored = key !== undefined ? jobs.get(key) : undefined;
          if (stored === undefined || stored.job.jobId !== input.jobId) return null;
          if (stored.job.status === 'rendering') {
            stored.job = { ...stored.job, status: 'cancelling' };
            stored.cancel.abort();
          }
          return structuredClone(stored.job);
        }),
      );
    },

    createProject(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const rawTitle = typeof input?.title === 'string' ? input.title.trim() : '';
          if (rawTitle.length < VIDEO_TITLE_MIN_LENGTH || rawTitle.length > VIDEO_TITLE_MAX_LENGTH) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 422,
                message: 'Title must be between 1 and 120 characters.',
                code: 'invalid_title',
              }),
            );
          }
          const slug = slugFromTitle(rawTitle);
          if (slug.length === 0) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 422,
                message: 'Title must contain at least one letter or number.',
                code: 'invalid_title',
              }),
            );
          }
          const folder = yield* artifactFolder();
          if (folder === undefined) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 403,
                message: 'This session has no artifact folder.',
                code: 'not_available',
              }),
            );
          }
          if (options.openVideoScaffold === undefined) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 403,
                message: 'The video-editor template set is not available.',
                code: 'scaffold_disabled',
              }),
            );
          }
          const configuredWorkspace = options.workspaceRoot();
          const wsRoot =
            configuredWorkspace !== undefined && configuredWorkspace.trim() !== ''
              ? yield* io(() => files.canonicalPath(configuredWorkspace))
              : undefined;
          const templates = yield* io(() =>
            options.openVideoScaffold!(
              {
                ...(wsRoot ? { workspaceRoot: wsRoot } : {}),
                artifactRoot: folder.configured,
                workflowVisible: options.workflowVisible?.(),
              },
              combined,
            ),
          );
          if (templates === undefined) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 403,
                message: 'The video-editor template set is turned off or unavailable.',
                code: 'scaffold_disabled',
              }),
            );
          }
          const plan = { boilerplate: 'video', variables: { title: rawTitle }, destination: 'artifact' as const };
          const scaffoldError = (reason: Error) => {
            const error = asError(reason);
            return 'code' in error && error.code === 'scaffold_target_exists'
              ? new VideoEditorError({
                  status: 409,
                  message: 'Project videos/' + slug + '/ already exists.',
                  code: 'project_exists',
                })
              : error;
          };
          const preview = yield* io(() => templates.preview(plan, combined)).pipe(Effect.mapError(scaffoldError));

          if (preview.existingFiles.length > 0) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 409,
                message: `Project videos/${slug}/ already exists.`,
                code: 'project_exists',
              }),
            );
          }
          const created = yield* io(() => templates.create(plan, combined)).pipe(Effect.mapError(scaffoldError));

          if (created.incomplete) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 500,
                message: 'Project creation was interrupted and may be incomplete.',
                code: 'project_incomplete',
              }),
            );
          }
          const compPath =
            created.createdFiles.find((file) => isHyperframesPath(file)) ??
            preview.files.find((file) => isHyperframesPath(file));
          if (compPath === undefined) {
            return yield* Effect.fail(
              new VideoEditorError({
                status: 500,
                message: 'Template did not produce a .hyperframes.html composition.',
                code: 'project_incomplete',
              }),
            );
          }
          const scopedPath = compPath.startsWith(VIDEO_ARTIFACT_PREFIX)
            ? compPath
            : `${VIDEO_ARTIFACT_PREFIX}${compPath}`;
          const rel = scopedPath.slice(VIDEO_ARTIFACT_PREFIX.length);
          const slash = rel.lastIndexOf('/');
          const projectFolder = slash < 0 ? rel : rel.slice(0, slash);
          options.onArtifactChanged?.();
          options.assertAvailable();
          return {
            path: scopedPath,
            folder: projectFolder,
            slug,
            files: [...created.createdFiles],
          };
        }),
      );
    },

    listAssets(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          const target = yield* composition(input?.path);
          const listing = yield* fileGuard.listProjectMedia({
            root: target.root,
            dir: target.dir,
            compositionFile: target.file,
          });
          options.assertAvailable();
          const prefix = target.path.slice(0, -target.file.length);
          return {
            path: target.path,
            sourceSha256: listing.sourceSha256,
            assets: listing.assets.map((item) => ({
              name: item.name,
              href: `assets/${item.name}`,
              path: `${prefix}assets/${item.name}`,
              kind: item.kind,
              size: item.size,
              updatedAt: item.updatedAt,
            })),
            assetsTruncated: listing.assetsTruncated,
            renders: listing.renders.map((item) => ({
              name: item.name,
              path: `${prefix}renders/${item.name}`,
              size: item.size,
              updatedAt: item.updatedAt,
            })),
            rendersTruncated: listing.rendersTruncated,
          };
        }),
      );
    },

    importAsset(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* (combined: AbortSignal) {
          const target = yield* composition(input?.path);
          if (typeof input?.source !== 'string' || input.source.trim() === '') {
            return yield* Effect.fail(
              new VideoEditorError({ status: 400, message: 'source must be a nonempty string.' }),
            );
          }
          if (
            input.targetName !== undefined &&
            (typeof input.targetName !== 'string' || input.targetName.trim() === '')
          ) {
            return yield* Effect.fail(
              new VideoEditorError({ status: 400, message: 'targetName must be a nonempty string when provided.' }),
            );
          }
          const rawSource = input.source;
          if (rawSource.includes('\\') || rawSource.includes('\0')) {
            return yield* Effect.fail(
              new VideoEditorError({ status: 400, message: 'source must use forward slashes.' }),
            );
          }
          let sourceLocation: AssetSourceLocation;
          let canonicalSource: string;
          let sourceCanonicalDir: string;
          let sourceFileName: string;

          if (rawSource.startsWith(VIDEO_ARTIFACT_PREFIX)) {
            const rel = rawSource.slice(VIDEO_ARTIFACT_PREFIX.length);
            const segments = rel.split('/');
            if (segments.length === 0 || segments.some((s) => s === '' || s === '.' || s === '..')) {
              return yield* Effect.fail(
                new VideoEditorError({ status: 400, message: 'Artifact source path is invalid.' }),
              );
            }
            if (segments[0] === 'host') {
              return yield* Effect.fail(
                new VideoEditorError({
                  status: 403,
                  message: 'Host artifacts cannot be imported into a video project.',
                  code: 'not_available',
                }),
              );
            }
            const folder = yield* artifactFolder();
            if (folder === undefined) {
              return yield* Effect.fail(
                new VideoEditorError({
                  status: 403,
                  message: 'This session has no artifact folder.',
                  code: 'not_available',
                }),
              );
            }
            sourceLocation = {
              scope: 'artifact',
              root: folder.configured,
              relative: rel,
              workflowVisible: options.workflowVisible?.(),
            };
            canonicalSource = `${VIDEO_ARTIFACT_PREFIX}${rel}`;
            const abs = join(folder.bases[1]!, ...segments);
            sourceCanonicalDir = dirname(abs);
            sourceFileName = basename(abs);
          } else {
            if (SCHEME_PREFIX.test(rawSource) || isAbsolute(rawSource)) {
              return yield* Effect.fail(
                new VideoEditorError({
                  status: 403,
                  message: 'Only session artifacts (artifact:<path>) and workspace files can be imported.',
                  code: 'not_available',
                }),
              );
            }
            const wsRoot = yield* checkout();
            const lexical = resolve(wsRoot, rawSource);
            const folder = yield* artifactFolder();
            const artifactBase = folder?.bases.find((candidate) => inside(candidate, lexical));
            if (artifactBase !== undefined) {
              const rel = relative(artifactBase, lexical).split(sep).join('/');
              const segments = rel.split('/');
              if (segments[0] === 'host') {
                return yield* Effect.fail(
                  new VideoEditorError({
                    status: 403,
                    message: 'Host artifacts cannot be imported into a video project.',
                    code: 'not_available',
                  }),
                );
              }
              sourceLocation = {
                scope: 'artifact',
                root: folder!.configured,
                relative: rel,
                workflowVisible: options.workflowVisible?.(),
              };
              canonicalSource = `${VIDEO_ARTIFACT_PREFIX}${rel}`;
              const abs = join(folder!.bases[1]!, ...segments);
              sourceCanonicalDir = dirname(abs);
              sourceFileName = basename(abs);
            } else {
              if (!inside(wsRoot, lexical)) {
                return yield* Effect.fail(
                  new VideoEditorError({
                    status: 403,
                    message: 'Source must be inside the session workspace or artifacts.',
                    code: 'not_available',
                  }),
                );
              }
              const rel = relative(wsRoot, lexical).split(sep).join('/');
              sourceLocation = {
                scope: 'workspace',
                root: wsRoot,
                relative: rel,
              };
              canonicalSource = rel;
              sourceCanonicalDir = dirname(lexical);
              sourceFileName = basename(lexical);
            }
          }

          const prefix = target.path.slice(0, -target.file.length);
          const targetAssetsDir = join(target.dir, 'assets');
          const finalName = input.targetName ?? sourceFileName;

          // Only immediate children of <composition-dir>/assets/ count as already_in_project;
          // other project-local files (such as stills/frame-00001.png) are copied into assets/.
          if (sourceCanonicalDir === targetAssetsDir && finalName === sourceFileName) {
            const validated = yield* io(() => fileGuard.validateMediaSource(sourceLocation));
            options.assertAvailable();
            return {
              status: 'already_in_project' as const,
              name: sourceFileName,
              href: `assets/${sourceFileName}`,
              path: `${prefix}assets/${sourceFileName}`,
              source: canonicalSource,
              kind: validated.kind,
              size: validated.size,
            };
          }

          const relDir = relative(target.root, target.dir);
          const destParentSegments = relDir === '' ? [] : relDir.split(sep).filter(Boolean);
          // The native copy observes combined. Await descriptor and partial-file cleanup even on abort.
          const imported = yield* Effect.uninterruptible(
            io(() =>
              fileGuard.importAssetFile({
                source: sourceLocation,
                destRoot: target.root,
                destParentSegments,
                targetName: finalName,
                signal: combined,
              }),
            ),
          );
          if (imported.status === 'copied') wrote(target);
          options.assertAvailable();
          return {
            status: imported.status,
            name: finalName,
            href: `assets/${finalName}`,
            path: `${prefix}assets/${finalName}`,
            source: canonicalSource,
            kind: imported.kind,
            size: imported.size,
          };
        }),
      );
    },

    theme(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          const target = yield* composition(input?.path);
          const source = yield* themeSource();
          if (source === undefined) return null;
          const css = yield* io(() => files.readTextFile(source.absolutePath));
          const themeDir = yield* io(() => fileGuard.ensureSafeSubdir(target.root, target.dir, dirname(THEME_HREF)));
          yield* io(() => fileGuard.writeFileNoFollow(join(themeDir, basename(THEME_HREF)), css));
          wrote(target);
          options.assertAvailable();
          return {
            source: source.path,
            path: `${target.path.slice(0, -target.file.length)}${THEME_HREF}`,
            href: THEME_HREF,
            variables: customProperties(css),
          };
        }),
      );
    },

    stop(input, signal) {
      return run(
        signal,
        Effect.fnUntraced(function* () {
          const target = yield* composition(input?.path);
          paths.delete(target.dir);
          return { stopped: studios.stop(target.dir) };
        }),
      );
    },
  };
}

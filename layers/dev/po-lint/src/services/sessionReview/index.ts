import { resolveAvailableModelCandidates } from '@agimon-ai/po-agent/modelFallback';
import { createPoConfigService, createReviewConfigService } from '@agimon-ai/po-config';
import { readPresetsConfig, readPackageConfigurations } from '@agimon-ai/po-config/presets';
import type { PoHeadlessEventName, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { LintCurrentVerdict } from '@agimon-ai/po-core/lintVerdict';
import { isModelTierName } from '@agimon-ai/po-core/modelTiers';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readBoundedFile,
  withAbortSignal,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';
import type { HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import type { ReviewerRegistration, ReviewerSnapshot } from '@agimon-ai/po-core/review';
import { splitLines } from '@agimon-ai/po-hashline';
import { Cause, Effect, Exit, Latch, Semaphore, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import { MAX_FILE_SIZE_BYTES, REQUEST_MESSAGE_TYPE, REVIEW_MESSAGE_TYPE } from '../../constants/codeReview';
import { CONFIG_FILENAMES } from '../../constants/config';
import { codeReviewRequestSchema } from '../../schemas/codeReview';
import { packageConfigSchema } from '../../schemas/packageConfig';
import type { EvalResult, ResolvedConfig } from '../../types/vibeLint';
import {
  buildCodeReviewView,
  buildReviewerSnapshot,
  codeFindingFingerprint,
  listFindings,
  requestMessage,
  reviewNotice,
} from '../codeReviewView';
import type { EvaluationOptions, ReviewCompletion } from '../evalEngine/type';
import { createLintCore, MAX_FILES } from '../lintCore';
import { runReviewAgent } from '../reviewAgent';
import { reviewEach, reviewIO, runReview, scopedCall, withReviewPermits } from '../reviewLimiter';
import type { ReviewFile, SessionReviewState } from '../reviewState/type';
import type { SessionReviewOptions, SessionReviewRuntime } from './type';

/** Types one hook the runtime registers itself, keeping the event payload precise. */
const defineHook = <TEvent extends PoHeadlessEventName>(
  hook: PoHeadlessHook<TEvent> & HookMetadata,
): PoHeadlessHook<TEvent> & HookMetadata => hook;

const SESSION_ID = /^[a-zA-Z0-9_-]+$/u;
const section = (heading: string, text: string) => (text ? `${heading}\n${text}` : '');
/** Return all errors and a bounded warning batch without dropping the remaining warnings from Review. */
const forAgent = (results: EvalResult[], warnings: number) => {
  let left = warnings;
  return results.map((result) => {
    const violations = result.violations.filter((item) => {
      if (item.severity !== 'warn') return true;
      left -= 1;
      return left >= 0;
    });
    const held = result.violations.length - violations.length;
    return held ? { ...result, violations, summary: `${result.summary} ${held} warning(s) not shown.` } : result;
  });
};
const HOOK_WARNINGS = 0;
const SCAFFOLD_PATTERN_HINTS = 10;
const TOOL_WARNINGS = 10;
/** Coalesces bursts of state changes, such as one edit tracking several files, into one cockpit frame. */
const PUBLISH_DELAY_MS = 100;
/** Polls for mount admission before a frame is built: about five seconds, then a refusal is reported as a failure. */
const ADMISSION_WAITS = 50;
const MIN_REVIEW_TIMEOUT_MS = 100;
const MAX_REVIEW_TIMEOUT_MS = 600_000;
const RESTORE_VALIDATION_CONCURRENCY = 8;
const OUTSIDE_WORKSPACE = 'outside the review workspace';

function reloadFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  const kind = '_tag' in error ? error._tag : error.name;
  return (
    kind === 'PluginGenerationFaultError' ||
    kind === 'PluginRetiredError' ||
    error.message.startsWith('Headless capability preparation is not ready.')
  );
}

// Retry only read-only preparation, never publication, journal writes or review requests.
async function prepareAfterReload<A>(signal: AbortSignal, read: () => Promise<A>): Promise<A> {
  try {
    return await read();
  } catch (error) {
    if (signal.aborted || !reloadFailure(error)) throw error;
    await runReview(Effect.sleep(200), undefined, signal);
    signal.throwIfAborted();
    return read();
  }
}

export async function createSessionReview(input: SessionReviewOptions): Promise<SessionReviewRuntime> {
  // A replacement restores files, config and the journal while its root is still building.
  // PoInvocation only accepts work after mount, including for loaders cached during restore.
  let initializing = input.execution.session.started;
  const invocation = input.invocation;
  const options: SessionReviewOptions =
    initializing && invocation
      ? {
          ...input,
          invocation: {
            runExit: (program, request) =>
              initializing
                ? runReview(Effect.exit(program), undefined, request?.signal)
                : invocation.runExit(program, request),
          },
        }
      : input;
  const { fs, execution, workspace, path, moduleLoader } = options;
  const digest = async (value: string | Uint8Array) => {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    if (options.digest && options.invocation) {
      const exit = await options.invocation.runExit(options.digest.digestHex(Digest.sha256, bytes), {
        signal: lifetime,
      });
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        throw error instanceof Error ? error : new Error('Lint digest failed', { cause: error });
      }
      return exit.value;
    }
    const result = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  const within = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  // One immutable config per directory and loader generation. Keep only the most recent live policy.
  const digests = new WeakMap<ResolvedConfig, { policy: string; pending: Promise<string> }>();
  const configFingerprint = (config: ResolvedConfig, reviewer?: EvaluationOptions) => {
    const policy = JSON.stringify([reviewer?.modelReference, reviewer?.policyIdentity, reviewer?.timeoutMs]);
    const cached = digests.get(config);
    if (cached?.policy === policy) return cached.pending;
    const pending = digest(
      JSON.stringify({
        root: config.configRoot,
        ignore: config.ignore ?? [],
        patterns: config.patterns,
        rules: [...config.rules],
        options: config.ruleOptions ? [...config.ruleOptions] : [],
        boundaries: config.boundaries,
        overrides: config.overrides,
        plugins: config.plugins.map((plugin) => ({
          name: plugin.name,
          patterns: plugin.patterns,
          rules: plugin.rules,
        })),
        model: reviewer?.modelReference,
        policy: reviewer?.policyIdentity,
        timeout: reviewer?.timeoutMs,
      }),
    ).catch((error: unknown) => {
      if (digests.get(config)?.pending === pending) digests.delete(config);
      throw error instanceof Error ? error : new Error('Lint digest failed', { cause: error });
    });
    digests.set(config, { policy, pending });
    return pending;
  };
  /** One line per violation, paths relative to the workspace root so the agent reads them as it would write them. */
  const formatResults = (results: EvalResult[], root: string) => {
    const failures = new Map<string, Set<string>>();
    const lines: string[] = [];
    for (const result of results) {
      if (result.degraded) {
        const reason = result.degradedReason ?? result.summary;
        const files = failures.get(reason) ?? new Set<string>();
        for (const file of result.failedFiles ?? result.filesReviewed) files.add(file);
        failures.set(reason, files);
      }
      for (const item of result.violations) {
        const attribution = item.reviewers?.length ? ' (' + item.reviewers.join(', ') + ')' : '';
        lines.push(
          `${path.relative(root, item.file)}${item.line ? `:${item.line}` : ''} [${item.ruleId}] ${item.message}${attribution}`,
        );
      }
    }
    for (const [reason, files] of failures) {
      lines.push('Lint incomplete: ' + reason + (files.size > 1 ? ' (' + files.size + ' files)' : ''));
    }
    return lines.join('\n');
  };

  const sharedLimiter = options.global;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([options.signal, controller.signal]);
  const canonicalRoot = await fs.canonicalPath(execution.repoRoot, BACKGROUND_CONTEXT);
  if (!canonicalRoot.ok) throw new Error(`Cannot resolve review workspace ${execution.repoRoot}.`);
  const root = canonicalRoot.value;
  const canonicalCwd = await fs.canonicalPath(execution.cwd, BACKGROUND_CONTEXT);
  if (!canonicalCwd.ok || !within(root, canonicalCwd.value))
    throw new Error('The admitted review cwd is outside its workspace.');
  const cwd = canonicalCwd.value;
  if (!SESSION_ID.test(execution.sessionId)) throw new Error('Invalid review session identity.');
  // Review state is bookkeeping, not conversation, so it stays out of the transcript the model and every reader load.
  // ponytail: removing a session leaves this small file; add it to session file cleanup if the directory grows.
  const stateFile = path.join(
    piAgentDirectory(execution.environment, options.homeDirectory, path),
    'po-lint',
    'sessions',
    `${execution.sessionId}.json`,
  );
  let policyInput: Record<string, unknown> = {};
  if (options.snapshot?.harness.root) {
    const presetsConfig = await readPresetsConfig(fs, options.snapshot.harness.root, BACKGROUND_CONTEXT, {
      path,
      homeDirectory: options.homeDirectory,
      environment: execution.environment,
      workspaceSource: workspace.engine?.presets,
    });
    const configs = await readPackageConfigurations(
      fs,
      presetsConfig,
      [...options.snapshot.harness.layers],
      '@agimon-ai/po-lint',
      BACKGROUND_CONTEXT,
      path,
    );
    policyInput = Object.assign({}, ...configs.map((config) => config.config));
  }
  // Concurrency belongs to this registration. Model selection and timeout are live policy.
  const policy = Schema.decodeUnknownSync(packageConfigSchema, { onExcessProperty: 'error' })({
    ...policyInput,
    reviewModel: undefined,
    reviewTimeoutMs: undefined,
  });
  const directConfig = !options.reviewConfig && options.snapshot ? createPoConfigService(options.snapshot) : undefined;
  const ownedConfig = options.reviewConfig
    ? undefined
    : createReviewConfigService({
        fs,
        path,
        homeDirectory: options.homeDirectory,
        environment: execution.environment,
        getConfigService: () => directConfig,
      });
  const reviewConfig = options.reviewConfig ?? ownedConfig!;
  const planning = () => execution.selection?.state?.['mode']?.includes('plan') === true;
  const preference = () => {
    const feature = reviewConfig.resolveFeature('code', { defaultEnabled: true });
    return planning() ? { ...feature, enabled: false } : feature;
  };
  const activePlan = () => JSON.stringify([...new Set(preference().models)].sort());
  const planIdentity = (reviewer: EvaluationOptions) =>
    JSON.stringify(reviewer.plan?.map((item) => item.modelReference) ?? []);
  const available = () => preference().enabled && !!options.reviewAgent();
  const timeoutFor = (value?: number) =>
    Math.min(MAX_REVIEW_TIMEOUT_MS, Math.max(MIN_REVIEW_TIMEOUT_MS, value ?? policy.reviewTimeoutMs));
  const makeCore = () =>
    createLintCore({
      engine: workspace.engine,
      fs,
      path,
      moduleLoader,
      workspaceRoot: root,
      homeDirectory: options.homeDirectory,
      invocation: options.invocation,
    });
  let core = makeCore();
  let epoch = new AbortController();
  // Memoize promises, not just results: concurrent boundary preparations share a directory lookup.
  const selection = (signal: AbortSignal) => {
    const feature = preference();
    const binding = feature.enabled ? options.reviewAgent() : undefined;
    const models = [...new Set(feature.models)].sort();
    const directories = new Map<string, Promise<EvaluationOptions>>();
    let catalog: ReturnType<NonNullable<typeof execution.getAvailableModels>> | undefined;
    const resolve = async (directory: string): Promise<EvaluationOptions> => {
      const config = binding ? await reviewConfig.resolve({ directory, signal }) : undefined;
      if (!models.length && config?.candidates.length) catalog ??= execution.getAvailableModels?.();
      const [match] = resolveAvailableModelCandidates(config?.candidates ?? [], (await catalog) ?? []);
      const model = match ? match.canonicalId + (match.thinking ? `:${match.thinking}` : '') : undefined;
      const timeoutMs = timeoutFor(match?.candidate.timeoutMs ?? config?.timeoutMs);
      const completion =
        (requested?: string): ReviewCompletion =>
        async (request) => {
          if (!binding) throw new Error('Review agent unavailable.');
          const runOnce = (model: string | undefined, strictModel: boolean) =>
            withReviewPermits(
              workspace.local,
              sharedLimiter,
              // Queue wait shares the serialized plan budget. Leave time for successful siblings to be delivered.
              AbortSignal.any([
                request.signal ?? lifetime,
                AbortSignal.timeout(timeoutMs * Math.max(1, models.length)),
              ]),
              (callSignal) => {
                if (!preference().enabled) throw new Error('Code review disabled.');
                return runReviewAgent(
                  binding,
                  {
                    prompt: `${request.systemPrompt}\n\n${request.input}`,
                    cwd,
                    timeoutMs,
                    model,
                    strictModel,
                    signal: AbortSignal.any([callSignal, AbortSignal.timeout(timeoutMs)]),
                  },
                  options.invocation,
                );
              },
              options.invocation,
            );
          if (!isModelTierName(requested)) return runOnce(requested, !!models.length);
          const tierService = options.modelTiers?.();
          const resolved = tierService
            ? await tierService.resolve({
                consumer: 'po-review',
                tier: requested,
                session: 'never',
                signal: request.signal ?? lifetime,
              })
            : undefined;
          const choices = resolved?.choices ?? [];
          if (!choices.length) throw new Error(`Review tier ${requested} has no available models.`);
          let lastError: unknown;
          for (const choice of choices) {
            if ((request.signal ?? lifetime).aborted) throw (request.signal ?? lifetime).reason;
            try {
              const output = await runOnce(choice.model, true);
              tierService?.report(choice.model, { ok: true });
              return output;
            } catch (error) {
              if ((request.signal ?? lifetime).aborted) throw error;
              lastError = error;
              tierService?.report(choice.model, { error: error instanceof Error ? error.message : String(error) });
            }
          }
          throw lastError instanceof Error ? lastError : new Error(`Review tier ${requested} failed.`);
        };
      return {
        policyIdentity: JSON.stringify([
          config?.identity,
          binding?.service.generation,
          models.length ? 'strict' : 'automatic',
        ]),
        modelReference: models.length ? JSON.stringify(models) : (model ?? 'team'),
        timeoutMs,
        ...(models.length
          ? { plan: models.map((modelReference) => ({ modelReference, completion: completion(modelReference) })) }
          : { completion: binding ? completion(model) : undefined }),
      };
    };
    return (file: string) => {
      signal.throwIfAborted();
      const directory = path.dirname(file);
      const pending = directories.get(directory) ?? resolve(directory);
      directories.set(directory, pending);
      return pending;
    };
  };
  const drains = new WeakMap<Map<string, unknown>, ReturnType<typeof selection>>();
  const reviewersFor = async (files: string[], signal: AbortSignal, drain = new Map<string, unknown>()) => {
    const select = drains.get(drain) ?? selection(signal);
    drains.set(drain, select);
    const reviewers = new Map<string, EvaluationOptions>();
    const freshness = options.reviewFreshness?.();
    const deadlines = new Map<string, number>();
    for (const file of files) {
      signal.throwIfAborted();
      const reviewer = await select(file);
      reviewers.set(file, { ...reviewer, freshness, relative });
      deadlines.set(
        JSON.stringify([reviewer.policyIdentity, reviewer.modelReference, reviewer.timeoutMs]),
        (reviewer.timeoutMs ?? policy.reviewTimeoutMs) * (reviewer.plan?.length ?? 1),
      );
    }
    const timeoutMs =
      Math.min(
        1800000,
        [...deadlines.values()].reduce((total, ms) => total + ms, 0),
      ) + 2000;
    return { reviewers, timeoutMs };
  };
  /** The canonical file, or undefined when it lies, or resolves, outside the session's review workspace. */
  const admitted = async (file: string, found?: Awaited<ReturnType<typeof fs.canonicalPath>>) => {
    lifetime.throwIfAborted();
    const absolute = path.resolve(cwd, file);
    if (!within(root, absolute) && !within(path.resolve(execution.repoRoot), absolute)) return undefined;
    const result = found ?? (await fs.canonicalPath(absolute, BACKGROUND_CONTEXT));
    if (!result.ok) throw new Error(`Cannot resolve review file ${file}.`);
    if (!within(root, result.value)) return undefined;
    const info = await fs.fileInfo(result.value, BACKGROUND_CONTEXT);
    if (!info.ok || info.value.kind !== 'file') throw new Error(`Review requires a regular file: ${file}`);
    return result.value;
  };
  const canonical = async (file: string) => {
    const resolved = await admitted(file);
    if (!resolved) throw new Error(`File is ${OUTSIDE_WORKSPACE}: ${file}`);
    return resolved;
  };
  const hash = async (file: string) => {
    const resolved = await canonical(file);
    const content = await readBoundedFile(
      fs,
      resolved,
      MAX_FILE_SIZE_BYTES,
      withAbortSignal(lifetime, BACKGROUND_CONTEXT),
    );
    return digest(content);
  };
  /** True when the file no longer exists, as opposed to failing to resolve for another reason. */
  const deleted = async (file: string) => {
    const found = await fs.canonicalPath(path.resolve(cwd, file), BACKGROUND_CONTEXT);
    return !found.ok && found.error.code === 'not_found';
  };
  const makeState = () =>
    workspace.attach({
      path,
      sessionId: execution.sessionId,
      timeoutMs: policy.reviewTimeoutMs,
      global: sharedLimiter,
      signal: lifetime,
      invocation: options.invocation,
      // A queued file deleted before its review leaves the queue instead of failing the batch.
      hash: async (file) => ((await deleted(file)) ? undefined : hash(file)),
      onChange: () => publishView(),
      async prepare(files, signal, drain) {
        const { reviewers, timeoutMs } = await reviewersFor(files, signal, drain);
        const fingerprints = new Map<string, string>();
        await reviewEach(
          files,
          async (file) => {
            const reviewer = reviewers.get(file)!;
            reviewer.configFingerprint = await configFingerprint(await core.load(file), reviewer);
            fingerprints.set(file, reviewer.configFingerprint);
          },
          options.invocation,
          signal,
        );
        return {
          timeoutMs,
          fingerprints,
          reviewerPlan: planIdentity(reviewers.get(files[0])!),
          review: (ready, requestSignal) => core.check(ready, { mode: 'full', path, reviewers, signal: requestSignal }),
        };
      },
    });
  let releaseGlobal: (() => void) | undefined;
  let releaseLocal: (() => void) | undefined;
  let state: SessionReviewState;
  const unregister = () => {
    releaseLocal?.();
    releaseGlobal?.();
    ownedConfig?.dispose();
  };
  try {
    lifetime.throwIfAborted();
    releaseGlobal = sharedLimiter.register(execution.sessionId, policy.globalReviewConcurrency);
    releaseLocal = workspace.local.register(execution.sessionId, policy.reviewConcurrency);
    state = makeState();
  } catch (error) {
    unregister();
    await core.close?.();
    throw error;
  }
  const requestedFrame = Latch.makeUnsafe();
  const background = input.invocation?.background;
  const publishingLifetime = background ? AbortSignal.any([lifetime, background.signal]) : lifetime;
  let publishing: Promise<void> | undefined;
  let viewFailureLogged = false;
  const readLines = async (file: string) => {
    try {
      const resolved = await canonical(file);
      const content = await readBoundedFile(
        fs,
        resolved,
        MAX_FILE_SIZE_BYTES,
        withAbortSignal(lifetime, BACKGROUND_CONTEXT),
      );
      return splitLines(new TextDecoder().decode(content));
    } catch (error) {
      if (lifetime.aborted) throw error;
      // A deleted or oversized file cannot show its line; the view marks the finding changed.
      return undefined;
    }
  };
  const relative = (file: string) => path.relative(root, file);
  const view = () =>
    buildCodeReviewView({
      relative,
      digest,
      reviewerDisabled: !preference().enabled,
      reviewerAvailable: options.reviewAgent() !== undefined,
      status: state.status(),
      findings: state.findings(),
      requested: state.requested(),
      readLines,
    });
  const snapshotListeners = new Set<() => void>();
  let snapshotGeneration = 0;
  let cachedSnapshot: { generation: number; snapshot: ReviewerSnapshot } | undefined;
  const reviewerSnapshot = async (): Promise<ReviewerSnapshot> => {
    const generation = snapshotGeneration;
    if (cachedSnapshot?.generation === generation) return cachedSnapshot.snapshot;
    const snapshot = buildReviewerSnapshot(await view());
    if (snapshotGeneration === generation) cachedSnapshot = { generation, snapshot };
    return snapshot;
  };
  let reloadWarning = false;
  // Delivery diagnostics must never publish another view or write to the conversation.
  async function logDeliveryFailure(
    source: 'cockpit view' | 'incomplete notification' | 'snapshot listener' | 'restore validation' | 'saved state',
    error: unknown,
  ) {
    if ((source === 'restore validation' || source === 'cockpit view') && reloadFailure(error)) {
      if (reloadWarning) return;
      reloadWarning = true;
    }
    const kind = error instanceof Error ? error.name : typeof error;
    const warning = Effect.logWarning(`Lint ${source} failed (${kind}).`);
    try {
      if (options.invocation) await options.invocation.runExit(warning);
      else await runReview(warning);
    } catch {
      // A retiring invocation cannot report its own failure. Still apply pending state.
    }
  }
  function publishView() {
    if (lifetime.aborted || navigating) return;
    snapshotGeneration += 1;
    cachedSnapshot = undefined;
    for (const listener of snapshotListeners) {
      try {
        listener();
      } catch (error) {
        // Listener failures must not stop publishing to other observers.
        void logDeliveryFailure('snapshot listener', error);
      }
    }
    if (!options.publish || publishingLifetime.aborted) return;
    requestedFrame.openUnsafe();
  }
  let activeFrame: Promise<void> | undefined;
  // One consumer belongs to this session. Only a new change can request another attempt.
  // Never hold an invocation lease while idle or waiting for the plugin to mount.
  async function publishFrames(publish: NonNullable<SessionReviewOptions['publish']>) {
    while (!publishingLifetime.aborted) {
      await runReview(requestedFrame.await, undefined, publishingLifetime);
      requestedFrame.closeUnsafe();
      if (navigating) continue;
      const signal = AbortSignal.any([publishingLifetime, epoch.signal]);
      try {
        const frame = await prepareAfterReload(signal, async () => {
          if (background) await runReview(background.ready, undefined, signal);
          else await admission(signal);
          let frame: Awaited<ReturnType<typeof view>> | undefined;
          activeFrame = runReview(
            Effect.gen(function* () {
              yield* Effect.sleep(PUBLISH_DELAY_MS);
              requestedFrame.closeUnsafe();
              frame = yield* Effect.scoped(scopedCall(signal, view));
            }),
            options.invocation,
            signal,
          );
          await activeFrame;
          return frame;
        });
        if (signal.aborted || frame === undefined) continue;
        publish(frame);
        reloadWarning = false;
        viewFailureLogged = false;
      } catch (error) {
        if (signal.aborted || viewFailureLogged) continue;
        viewFailureLogged = true;
        await logDeliveryFailure('cockpit view', error);
      } finally {
        activeFrame = undefined;
      }
    }
  }
  // The root publishes while it is still mounting, when Po refuses work with a bare interrupt.
  // Wait for admission instead of reporting that refusal as a broken cockpit.
  async function admission(signal: AbortSignal) {
    const invocation = options.invocation;
    if (!invocation) return;
    for (let waits = 0; waits < ADMISSION_WAITS; waits++) {
      const exit = await invocation.runExit(Effect.void, { signal });
      if (Exit.isSuccess(exit) || signal.aborted || !Cause.hasInterruptsOnly(exit.cause)) return;
      try {
        await runReview(Effect.sleep(PUBLISH_DELAY_MS), undefined, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (signal.aborted) return;
    }
  }
  const hinted = new Set<string>();
  const journal = Semaphore.makeUnsafe(1);
  const writes = new Set<Promise<unknown>>();
  let journalFingerprint = '';
  let navigating = false;
  const persist = (shutdown = false, signal = lifetime) => {
    const fingerprint = JSON.stringify(state.checkpoint());
    // Compare after admission, including queued duplicates. Never interrupt an atomic replacement in progress.
    const write = journal.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (fingerprint === journalFingerprint) return;
          yield* reviewIO(() => writeFileAtomic(fs, stateFile, fingerprint, BACKGROUND_CONTEXT, path));
          journalFingerprint = fingerprint;
        }),
      ),
    );
    return owned(runReview(write, options.invocation, shutdown ? undefined : signal), writes);
  };
  const describeFile = async (file: string, reviewer: EvaluationOptions) => {
    const [config, boundary, contentHash] = await Promise.all([core.load(file), core.boundary(file), hash(file)]);
    return {
      path: file,
      configRoot: boundary.configRoot,
      boundaryId: boundary.boundaryId,
      ...(boundary.boundaryName ? { boundaryName: boundary.boundaryName } : {}),
      contentHash,
      reviewerPlan: planIdentity(reviewer),
      configFingerprint: await configFingerprint(config, reviewer),
    };
  };
  const scans = new Set<Promise<unknown>>();
  const checks = new Set<Promise<unknown>>();
  const owned = async <A>(job: Promise<A>, jobs = scans) => {
    jobs.add(job);
    try {
      return await job;
    } finally {
      jobs.delete(job);
    }
  };
  const join = async () => {
    await Promise.allSettled([
      ...scans,
      ...checks,
      state.join(),
      reviewing?.done,
      lifetime.aborted ? publishing : activeFrame,
      ...writes,
      core.close?.(),
    ]);
  };
  let navigation = 0;
  const pause = async () => {
    navigation++;
    navigating = true;
    epoch.abort(new Error('Lint session navigation started.'));
    reviewing?.abort.abort(epoch.signal.reason);
    state.dispose();
    await join();
  };
  // Re-reads rules from disk and re-tracks every file, since a changed rule changes each file's config fingerprint.
  const refresh = async () => {
    const current = state;
    epoch.abort(new Error('Lint configuration changed.'));
    epoch = new AbortController();
    const signal = AbortSignal.any([lifetime, epoch.signal]);
    core.invalidate();
    if (preference().enabled) current.invalidate();
    hinted.clear();
    const select = selection(signal);
    await Promise.allSettled([current.join(), core.join?.(), ...checks]);
    for (const file of current.status().files) {
      signal.throwIfAborted();
      // A tracked file deleted since will never be reviewed; drop it rather than fail the whole reload.
      if (await deleted(file.path)) current.forget(file.path);
      else if (available()) {
        const resolved = await canonical(file.path);
        const item = await describeFile(resolved, await select(resolved));
        signal.throwIfAborted();
        if (item.contentHash === file.contentHash) current.track(item, 'queue-only');
        else current.forget(file.path);
      }
    }
  };
  const restore = async () => {
    const paused = pause();
    const generation = navigation;
    epoch = new AbortController();
    const signal = AbortSignal.any([lifetime, epoch.signal]);
    await paused;
    const loadStart = Date.now();
    const saved = await readState();
    if (generation !== navigation) return;
    lifetime.throwIfAborted();
    if (signal.aborted) {
      navigating = false;
      return;
    }
    core = makeCore();
    state = makeState();
    hinted.clear();
    if (saved !== undefined) state.restore(saved);
    // Restore advances in-memory generations even when the durable review is unchanged.
    journalFingerprint = JSON.stringify(state.checkpoint());
    const previous = state.status().files;
    const load_saved_ms = Math.max(0, Date.now() - loadStart);
    const validateStart = Date.now();
    let recompute_ms = 0;
    // Rebuild pending identity from admitted current files, not trusted persisted paths.
    let active = 0;
    let started = 0;
    const validate = async (old: (typeof previous)[number], select: ReturnType<typeof selection>) => {
      try {
        signal.throwIfAborted();
        const found = await fs.canonicalPath(path.resolve(cwd, old.path), BACKGROUND_CONTEXT);
        if (!found.ok && found.error.code === 'not_found') return 'forget' as const;
        const file = await admitted(old.path, found);
        if (!file) return 'invalidate' as const;
        signal.throwIfAborted();
        // Count overlapping recomputations only once in the wall-clock timing.
        if (active++ === 0) started = Date.now();
        try {
          const current = await describeFile(file, await select(file));
          return current.contentHash === old.contentHash ? current : ('forget' as const);
        } finally {
          if (--active === 0) recompute_ms += Math.max(0, Date.now() - started);
        }
      } catch (error) {
        if (reloadFailure(error)) throw error;
        if (!signal.aborted) await logDeliveryFailure('restore validation', error);
        return 'invalidate' as const;
      }
    };
    // Keep the same bound as reviewEach without creating a separate Effect scope per file.
    const results: Awaited<ReturnType<typeof validate>>[] = [];
    // Directory selection caches promises. Drain in-flight reads and retry
    // unresolved files with a fresh selection once, not once per worker.
    const batch = async () => {
      const select = selection(signal);
      let next = 0;
      let fault: unknown;
      const worker = async () => {
        while (!fault && next < previous.length && !signal.aborted && preference().enabled) {
          const index = next++;
          if (results[index] !== undefined) continue;
          try {
            results[index] = await validate(previous[index]!, select);
          } catch (error) {
            fault = error;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(RESTORE_VALIDATION_CONCURRENCY, previous.length) }, worker));
      if (fault) throw fault;
    };
    try {
      await owned(prepareAfterReload(signal, batch));
      reloadWarning = false;
    } catch (error) {
      if (!signal.aborted) {
        if (!reloadFailure(error)) throw error;
        results.length = 0;
        results.push('invalidate');
        await logDeliveryFailure('restore validation', error);
      }
    }
    lifetime.throwIfAborted();
    if (generation !== navigation) return;
    if (signal.aborted) {
      navigating = false;
      return;
    }
    if (preference().enabled) {
      for (const [index, result] of results.entries()) {
        try {
          if (result === 'forget') state.forget(previous[index]!.path);
          else if (result === 'invalidate') state.invalidate();
          else if (available()) state.track(result, 'queue-only');
        } catch {
          // The namespace exposes incomplete recovery instead of silently claiming coverage.
          state.invalidate();
        }
      }
    }
    navigating = false;
    const persistStart = Date.now();
    if (JSON.stringify(state.checkpoint()) !== journalFingerprint) await persist(false, signal);
    try {
      const diagnostic = Effect.logDebug('po_lint.restore').pipe(
        Effect.annotateLogs({
          session_id: execution.sessionId,
          load_saved_ms,
          validate_files_ms: Math.max(0, persistStart - validateStart - recompute_ms),
          recompute_ms,
          persist_ms: Math.max(0, Date.now() - persistStart),
        }),
      );
      if (options.invocation) await options.invocation.runExit(diagnostic);
      else await runReview(diagnostic);
    } catch {
      // Diagnostics must not fail restoration.
    }
  };
  const readState = async (): Promise<unknown> => {
    const saved = await fs.readTextFile(stateFile, BACKGROUND_CONTEXT);
    if (!saved.ok) return undefined;
    try {
      return JSON.parse(saved.value) as unknown;
    } catch (error) {
      // A torn or hand-edited file restores nothing: files reviewed before are tracked again when next touched.
      await logDeliveryFailure('saved state', error);
      return undefined;
    }
  };
  const newFindings = () => (preference().enabled ? state.consumeFindings() : []);
  const deliver = async (signal: AbortSignal, cleanSettled = false) => {
    if (!preference().enabled) return;
    const activity = options.reviewActivity?.();
    if (!activity) return;
    const pending = newFindings().filter(({ result }) => result.violations.some((item) => item.severity === 'error'));
    if (!pending.length) {
      if (
        cleanSettled &&
        !state.findings().some(({ result }) => result.violations.some((item) => item.severity === 'error'))
      ) {
        await activity.beginRound('code', []);
      }
      return;
    }
    if (!execution.session.admitMessage) return;
    const fingerprints = [
      ...new Set(
        pending.flatMap(({ result }) =>
          result.violations
            .filter((item) => item.severity === 'error')
            .map((violation) => codeFindingFingerprint({ ...violation, path: relative(violation.file) })),
        ),
      ),
    ];
    signal.throwIfAborted();
    const ticket = await activity.beginRound('code', fingerprints);
    if (!ticket.roundId || ticket.deliver.length === 0) return;
    const allowed = new Set(ticket.deliver);
    const admitted = pending
      .map((item) => ({
        key: item.key,
        result: {
          ...item.result,
          violations: item.result.violations.filter(
            (violation) =>
              violation.severity !== 'error' ||
              allowed.has(codeFindingFingerprint({ ...violation, path: relative(violation.file) })),
          ),
        },
      }))
      .filter(({ result }) => result.violations.some((violation) => violation.severity === 'error'));
    if (!admitted.length) {
      await activity.released(ticket.roundId);
      return;
    }
    const results = admitted.map((item) => item.result);
    const text = formatResults(forAgent(results, HOOK_WARNINGS), root);
    const keys = admitted.map((item) => item.key);
    const requestId = `po-lint/${await digest(keys.join(','))}`;
    try {
      signal.throwIfAborted();
      const held = results.reduce(
        (count, result) => count + result.violations.filter((item) => item.severity === 'warn').length,
        0,
      );
      const lead =
        "Po's architectural review found these errors in files you changed. Fix them, or explain why they should stay:";
      // A custom message, not a prompt: the model reads the findings, the transcript shows Po's notice.
      await execution.session.admitMessage(
        {
          type: REVIEW_MESSAGE_TYPE,
          text: `${lead}\n${text}`,
          display: true,
          details: { notice: reviewNotice(results, held, options.t) },
        },
        'followUp',
        requestId,
      );
    } catch (error) {
      await activity.released(ticket.roundId);
      throw error;
    }
    state.acknowledge(keys);
    // Never release after admission, even when persisting the commit fails.
    await activity.delivered(ticket.roundId);
  };
  const patternText = async (files: string[], limit = Infinity) => {
    const descriptions = new Set<string>();
    const hints: string[] = [];
    for (const file of files) {
      if (descriptions.size >= limit) break;
      if (hinted.has(file)) continue;
      const patterns = await core.patterns(file);
      hinted.add(file);
      const lines: string[] = [];
      for (const { description } of patterns) {
        if (descriptions.size >= limit) break;
        if (descriptions.has(description)) continue;
        descriptions.add(description);
        lines.push(description);
      }
      if (lines.length) hints.push(section(`Lint patterns for ${path.relative(root, file)}:`, lines.join('\n')));
    }
    return hints.join('\n');
  };
  const reportIncomplete = async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    await execution.client?.notify({
      // no-untranslated-surface-copy: ignore - English compatibility body; delivery uses localization.body below.
      body: `Lint incomplete: ${message}`,
      level: 'warning',
      localization: {
        body: {
          key: 'lint.notification.scanIncomplete',
          fallback: 'Lint incomplete: {error}',
          vars: { error: message },
        },
      },
    });
  };
  const trackChanges = async (files: string[]) => {
    if (files.some((file) => (CONFIG_FILENAMES as readonly string[]).includes(path.basename(file)))) await refresh();
    // Without a review agent nothing could ever clear a pending file.
    if (!available()) return;
    const current = state;
    const signal = AbortSignal.any([lifetime, epoch.signal]);
    const select = selection(signal);
    const descriptions = await reviewEach(
      files,
      async (file) => {
        try {
          return await describeFile(file, await select(file));
        } catch (error) {
          signal.throwIfAborted();
          await reportIncomplete(error);
          return undefined;
        }
      },
      options.invocation,
      signal,
    );
    signal.throwIfAborted();
    if (!available()) return;
    current.trackMany(descriptions.filter((item) => item !== undefined));
  };
  const collectChanges = async (paths: readonly string[]) => {
    if (navigating || lifetime.aborted || planning()) return;
    const current = state;
    const resolved = await reviewEach(
      paths,
      async (supplied) => {
        try {
          return await admitted(supplied);
        } catch (error) {
          await reportIncomplete(error);
          return undefined;
        }
      },
      options.invocation,
      lifetime,
    );
    if (!navigating && current === state)
      await trackChanges([...new Set(resolved.filter((file) => file !== undefined))]);
  };
  // Serialize notifications even when canonicalization or hashing takes longer for an older edit.
  const scan = Semaphore.makeUnsafe(1);
  const observeChanges = (paths: readonly string[]) =>
    owned(
      runReview(
        scan.withPermit(Effect.scoped(scopedCall(lifetime, () => collectChanges(paths)))),
        options.invocation,
        lifetime,
      ),
    );
  // The settled hook only starts the review. While it runs it is po-lint background work, which holds the session.
  let reviewing: { done: Promise<void>; abort: AbortController } | undefined;
  let rerun = false;
  const reviewInBackground = (): void => {
    if (reviewing) {
      rerun = true;
      return;
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([lifetime, abort.signal]);
    const drain = Effect.gen(function* () {
      do {
        rerun = false;
        const current = state;
        const changes = options.fileChanges?.();
        if (changes) yield* Effect.scoped(scopedCall(signal, () => changes.flush()));
        if (!available()) return;
        const settled = yield* reviewIO((interrupt) =>
          current.settle(AbortSignal.any([signal, interrupt]), activePlan()),
        );
        if (signal.aborted || navigating || state !== current) return;
        yield* Effect.scoped(
          scopedCall(signal, (request) =>
            deliver(
              request,
              settled.some((result) => !result.degraded),
            ),
          ),
        );
        if (signal.aborted || navigating || state !== current) return;
        yield* Effect.scoped(scopedCall(signal, (request) => persist(false, request)));
      } while (rerun && !signal.aborted);
    });
    const done = runReview(drain, options.invocation, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        return reportIncomplete(error).catch((failure: unknown) =>
          logDeliveryFailure('incomplete notification', failure),
        );
      })
      .finally(() => {
        reviewing = undefined;
        options.holdChanged?.();
      });
    reviewing = { done, abort };
    // Published before the settled hook returns, so the session is never reported finished in between.
    options.holdChanged?.();
  };
  const verdicts = new Map<string, LintCurrentVerdict>();
  const verdictKey = (name: string, revision: string, stamp: string) => JSON.stringify([name, revision, stamp]);
  const currentVerdict = (name: string, revision: string, sourceStamp?: string): LintCurrentVerdict | undefined => {
    if (sourceStamp === undefined) return undefined;
    return verdicts.get(verdictKey(name, revision, sourceStamp));
  };
  const hooks: PoHeadlessHook[] = [
    defineHook<'operation_before'>({
      name: 'lint-check-extension-build',
      description: 'Check each local package before asking for layer approval and again before approved activation.',
      event: 'operation_before',
      handle: async ({ operation, args }) => {
        if (operation.kind !== 'codemode' || operation.name !== 'extensions.enable') return;
        const fail = (reason: string, code = 'lint/unresolved') => ({ block: { code, reason } });
        try {
          const input = args[0];
          const layer = input && typeof input === 'object' && 'layer' in input ? input.layer : undefined;
          if (typeof layer !== 'string') return fail('Lint could not identify the layer.');
          const offer = await options.inspectSessionExtension?.(layer);
          if (!offer?.packages.length) return fail(`Lint could not inspect layer ${layer}.`);
          for (const { packageName, contentRevision, source } of offer.packages) {
            if (source?.kind === 'registry') continue;
            if (!source?.root) return fail(`Lint could not determine the source of ${packageName}.`);
            if (!source.buildCurrent)
              return fail(`${packageName}: source changed since the last build, run po sync.`, 'lint/stale-build');
            // Unmeasured builds are already refused by the approval policy. Do not emit clean evidence for them.
            if (contentRevision === null) continue;
            // Preflight never needs the authenticated model catalog.
            const configPolicy = await reviewConfig.resolve({ directory: source.root, signal: lifetime });
            const signal = AbortSignal.any([lifetime, AbortSignal.timeout(timeoutFor(configPolicy.timeoutMs))]);
            const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
            const excluded = new Set(['node_modules', 'dist', 'coverage', '.git']);
            const files: string[] = [];
            const walk = async (dir: string): Promise<void> => {
              const entries = getOrThrow(await fs.listDir(dir, io));
              for (const entry of entries) {
                if (entry.kind === 'symlink') continue;
                const name = path.basename(entry.path);
                if (entry.kind === 'directory') {
                  if (!excluded.has(name)) await walk(entry.path);
                } else if (entry.kind === 'file') {
                  files.push(entry.path);
                  if (files.length > 10000) throw new Error(`Lint could not list all files in ${packageName}.`);
                }
              }
            };
            await walk(source.root);
            const checker = createLintCore({
              engine: workspace.engine,
              fs,
              path,
              moduleLoader,
              workspaceRoot: source.root,
              homeDirectory: options.homeDirectory,
              invocation: options.invocation,
            });
            const configurations = new Map<string, string>();
            const checkedFiles: string[] = [];
            let reviewed = 0;
            for (let start = 0; start < files.length; start += MAX_FILES) {
              const batch = files.slice(start, start + MAX_FILES);
              for (const file of batch) {
                const config = await checker.load(file);
                configurations.set(file, await configFingerprint(config));
              }
              const result = await checker.check(batch, { mode: 'preflight', signal });
              const errors = result.violations.filter(({ severity }) => severity === 'error');
              if (result.degraded || errors.length)
                return fail(`${packageName}: ${formatResults([{ ...result, violations: errors }], source.root)}`);
              reviewed += result.filesReviewed.length;
              checkedFiles.push(...result.filesReviewed);
            }
            if (reviewed === 0) return fail(`Lint found no files to review in ${packageName}.`);
            checkedFiles.sort();
            const rulesHash = await digest(JSON.stringify({ configurations: [...configurations], checkedFiles }));
            const key = verdictKey(packageName, contentRevision, source.sourceStamp);
            verdicts.delete(key);
            verdicts.set(key, {
              rulesHash,
              sourceStamp: source.sourceStamp,
              files: reviewed,
              checkedAt: new Date().toISOString(),
            });
            if (verdicts.size > 128) {
              const oldest = verdicts.keys().next().value;
              if (oldest !== undefined) verdicts.delete(oldest);
            }
          }
        } catch (error) {
          return fail(`Lint incomplete: ${error instanceof Error ? error.message : String(error)}`);
        }
        return undefined;
      },
    }),
    defineHook<'session_tree'>({
      name: 'lint-restore-review-state-after-navigation',
      description: 'Pause reviews during session navigation and restore review state when navigation finishes.',
      event: 'session_tree',
      handle: (event) => {
        if (event.status === 'started') {
          return pause();
        }
        return restore();
      },
    }),
    defineHook<'operation_after'>({
      name: 'lint-track-file-operations',
      description: 'Show file rules on reads, track successful writes, run preflight, and surface new review findings.',
      event: 'operation_after',
      after: ['observe-edit-presence'],
      handle: async (event) => {
        if (navigating || event.outcome !== 'executed') return;
        const current = state;
        const { name, kind } = event.operation;
        const fileCall = kind === 'codemode' && ['files.read', 'files.write', 'files.edit'].includes(name);
        const toolName = fileCall ? name.slice('files.'.length) : name;
        const direct = kind === 'tool';
        const fsWrite =
          kind === 'codemode' && ['fs.writeFile', 'fs.appendFile', 'fs.copyFile', 'fs.rename'].includes(toolName);
        const scaffoldWrite = kind === 'codemode' && ['scaffold.create', 'scaffold.add'].includes(toolName);
        const result = event.result;
        const finish = (extra = '') => {
          if (navigating || current !== state) return;
          if (event.caller !== 'child' && !event.background && !planning() && preference().enabled) {
            const findings = current.takeUnfolded(TOOL_WARNINGS);
            if (findings.length) extra += '\n' + section('New review findings:', formatResults(findings, root));
          }
          if (!extra.trim()) return;
          // Preserve tool UI details and content; code-mode values stay their original type.
          if (direct && result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)) {
            return {
              result: { ...result, content: [...result.content, { type: 'text' as const, text: extra.trim() }] },
            };
          }
          return { notes: [extra.trim()] };
        };
        if (!(direct && ['read', 'write', 'edit'].includes(toolName)) && !fileCall && !fsWrite && !scaffoldWrite)
          return finish();
        if (result && typeof result === 'object' && 'isError' in result && result.isError) return finish();
        if (
          scaffoldWrite &&
          result &&
          typeof result === 'object' &&
          'destination' in result &&
          result.destination === 'artifact'
        )
          return finish();
        const args = event.args[0];
        const supplied = fsWrite
          ? event.args[['fs.copyFile', 'fs.rename'].includes(toolName) ? 1 : 0]
          : args && typeof args === 'object' && 'path' in args
            ? args.path
            : undefined;
        const created =
          scaffoldWrite &&
          result &&
          typeof result === 'object' &&
          'createdFiles' in result &&
          Array.isArray(result.createdFiles)
            ? result.createdFiles.filter((file): file is string => typeof file === 'string')
            : [];
        const paths = scaffoldWrite
          ? created.map((file) => path.resolve(root, file))
          : typeof supplied === 'string'
            ? [supplied]
            : [];
        if (paths.length === 0) return finish();
        let extra = '';
        try {
          // Temp logs, run artifacts, and other repositories are not this session's code.
          const files = [
            ...new Set(
              (await reviewEach(paths, (file) => admitted(file), options.invocation, lifetime)).filter(
                (file) => file !== undefined,
              ),
            ),
          ];
          if (!files.length) return finish();
          if (toolName === 'read') extra = await patternText(files);
          else {
            if (navigating || current !== state) return;
            await owned(trackChanges(files));
            const preflight: EvalResult[] = [];
            for (let start = 0; start < files.length; start += MAX_FILES) {
              preflight.push(
                await core.check(files.slice(start, start + MAX_FILES), { mode: 'preflight', signal: lifetime }),
              );
            }
            extra = section('Lint preflight:', formatResults(forAgent(preflight, HOOK_WARNINGS), root));
            if (scaffoldWrite) extra += `\n${await patternText(files, SCAFFOLD_PATTERN_HINTS)}`;
            else if (toolName === 'write' || fsWrite) extra += `\n${await patternText(files)}`;
          }
        } catch (error) {
          extra = `Lint incomplete: ${error instanceof Error ? error.message : String(error)}`;
        }
        return finish(extra);
      },
    }),
    defineHook<'turn_end'>({
      name: 'lint-persist-review-state',
      description: 'Persist tracked review state at the end of each turn.',
      event: 'turn_end',
      handle: () => persist(),
    }),
    defineHook<'agent_settled'>({
      name: 'lint-settle-pending-reviews',
      description:
        'Start a background review of pending files; the session stays held until findings are delivered and state is persisted.',
      event: 'agent_settled',
      handle: () => {
        if (navigating || lifetime.aborted || !available()) return;
        reviewInBackground();
      },
    }),
    defineHook<'session_shutdown'>({
      name: 'lint-persist-review-state-on-shutdown',
      description: 'Persist final review state when the session shuts down.',
      event: 'session_shutdown',
      handle: async () => {
        // Join a running review before the final write, so a late result never lands after it.
        controller.abort(new Error('Lint session is shutting down.'));
        try {
          await join();
          if (!navigating) await persist(true);
        } finally {
          runtime.dispose();
          await runtime.join?.();
        }
      },
    }),
  ];
  const check: SessionReviewRuntime['check'] = async (input, signal) => {
    const parent = AbortSignal.any([signal, lifetime, epoch.signal]);
    parent.throwIfAborted();
    const ledger = state;
    const resolved = await reviewEach(
      input.files,
      async (file) => [file, await admitted(file)] as const,
      options.invocation,
      parent,
    );
    const files = [...new Set(resolved.flatMap(([, found]) => (found ? [found] : [])))];
    // Reported per file so a caller can tell skipped-by-design from a missing review.
    const skipped = resolved.flatMap(([file, found]) => (found ? [] : [{ file, reason: OUTSIDE_WORKSPACE }]));
    if (!files.length)
      return { violations: [], summary: `Every requested file is ${OUTSIDE_WORKSPACE}.`, filesReviewed: [], skipped };
    const full = input.mode === undefined || input.mode === 'full';
    parent.throwIfAborted();
    const skipLLM = full && !preference().enabled;
    const { reviewers, timeoutMs } =
      full && !skipLLM
        ? await reviewersFor(files, parent)
        : { reviewers: undefined, timeoutMs: policy.reviewTimeoutMs };
    const combined = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
    const currentFiles = new Map(ledger.status().files.map((file) => [file.path, file]));
    // Only a full review is recorded, so only it hashes content; rules and preflight never read a large file here.
    const snapshot: ReviewFile[] = reviewers
      ? await reviewEach(
          files,
          async (file) => ({
            ...(await describeFile(file, reviewers.get(file)!)),
            generation: currentFiles.get(file)?.generation ?? 0,
            status: 'pending' as const,
          }),
          options.invocation,
          combined,
        )
      : [];
    combined.throwIfAborted();
    for (const file of snapshot) reviewers!.get(file.path)!.configFingerprint = file.configFingerprint;
    let result = await core.check(files, {
      mode: input.mode ?? 'full',
      path,
      reviewers,
      skipLLM,
      signal: combined,
    });
    combined.throwIfAborted();
    if (full && !skipLLM) {
      const current: ReviewFile[] = [];
      const stale = new Set<string>();
      const changed = new Map<string, string | undefined>();
      const hashes = await reviewEach(
        snapshot,
        async (file) => {
          try {
            return (await deleted(file.path)) ? undefined : await hash(file.path);
          } catch {
            return null;
          }
        },
        options.invocation,
        combined,
      );
      for (const [index, actual] of hashes.entries()) {
        const file = snapshot[index];
        if (actual !== file.contentHash) stale.add(file.path);
        // A failed hash read must leave the file failed, never clean or silently deleted.
        if (actual === null || actual === file.contentHash) current.push(file);
        else changed.set(file.path, actual);
      }
      combined.throwIfAborted();
      if (stale.size) {
        const versions = new Map(ledger.status().files.map((file) => [file.path, file.generation]));
        for (const file of snapshot) {
          if (!changed.has(file.path)) continue;
          if ((versions.get(file.path) ?? 0) !== file.generation) continue;
          ledger.forget(file.path);
        }
        const reason = 'Files changed or could not be verified during review.';
        result = {
          ...result,
          filesReviewed: result.filesReviewed.filter((file) => !changed.has(file)),
          violations: result.violations.filter((item) => !stale.has(item.file)),
          summary: 'Review incomplete.',
          degraded: true,
          degradedReason: [result.degradedReason, reason].filter(Boolean).join('; '),
          failedFiles: [
            ...new Set([...(result.failedFiles ?? (result.degraded ? result.filesReviewed : [])), ...stale]),
          ],
        };
      }
      ledger.acceptExplicit(
        current.filter((file) => currentFiles.has(file.path)),
        result,
        currentFiles,
      );
    }
    const reviewed = forAgent([result], TOOL_WARNINGS)[0];
    ledger.markFolded(reviewed.violations);
    if (full && !skipLLM) await persist(false, combined);
    return skipped.length ? { ...reviewed, skipped } : reviewed;
  };
  let disposed = false;
  let closing: Promise<void> | undefined;
  const runtime: SessionReviewRuntime = {
    hooks,
    restore,
    observeChanges,
    check: (input, signal) => owned(check(input, signal), checks),
    async patterns(input, signal) {
      const combined = AbortSignal.any([signal, lifetime]);
      combined.throwIfAborted();
      const values = await reviewEach(
        input.files,
        (file, request) => core.patternsForPath(path.resolve(cwd, file), request),
        options.invocation,
        combined,
      );
      combined.throwIfAborted();
      return Object.fromEntries(values);
    },
    async reviewPending(signal) {
      const current = state;
      if (!preference().enabled) return [];
      if (!options.reviewAgent())
        throw new Error(
          'No review agent is bound. Ask the person to add the Team layer; check() still runs rules and preflight.',
        );
      const parent = AbortSignal.any([signal, lifetime, epoch.signal]);
      parent.throwIfAborted();
      const changes = options.fileChanges?.();
      if (changes)
        await runReview(
          reviewIO(() => changes.flush()),
          options.invocation,
          parent,
        );
      if (navigating || current !== state) throw new Error('Lint session navigation in progress.');
      if (!preference().enabled) return [];
      const results = await state.settle(parent, activePlan());
      parent.throwIfAborted();
      const findings = newFindings();
      state.acknowledge(findings.map((item) => item.key));
      const reviewed = forAgent(
        [
          ...new Map(
            [...results, ...findings.map((item) => item.result)].map((result) => [JSON.stringify(result), result]),
          ).values(),
        ],
        TOOL_WARNINGS,
      );
      current.markFolded(reviewed.flatMap((result) => result.violations));
      await persist(false, parent);
      return reviewed;
    },
    status: () => ({
      ...state.status(),
      reviewer: !preference().enabled ? 'disabled' : options.reviewAgent() ? 'available' : 'unavailable',
    }),
    async reload(signal) {
      signal.throwIfAborted();
      await refresh();
      await persist(false, AbortSignal.any([signal, lifetime]));
      publishView();
      return runtime.status();
    },
    view,
    async request(input) {
      const { kind, keys, comment } = Schema.decodeUnknownSync(codeReviewRequestSchema, { onExcessProperty: 'error' })(
        input,
      );
      const wanted = new Set(keys);
      const entries = (await listFindings(state.findings(), digest)).filter((entry) => wanted.has(entry.key));
      if (!entries.length) throw new Error('None of these findings are current any more.');
      if (!execution.session.admitMessage) throw new Error('This session cannot take a request from the cockpit.');
      const message = requestMessage(kind, entries, relative, comment, options.t);
      await execution.session.admitMessage(
        { type: REQUEST_MESSAGE_TYPE, text: message.text, display: true, details: { notice: message.notice } },
        'followUp',
        `po-lint/request/${await digest(`${kind}\0${[...wanted].sort().join(',')}\0${comment?.trim() ?? ''}`)}`,
      );
      // ponytail: a result only partly requested is resent whole; acknowledge per violation if that causes trouble.
      const asked = new Set(entries.map((entry) => entry.key));
      const errors = (
        await listFindings(
          state.findings().filter((finding) => !finding.delivered),
          digest,
        )
      ).filter((entry) => entry.violation.severity === 'error');
      const covered = new Set(errors.map((entry) => entry.resultKey));
      for (const entry of errors) if (!asked.has(entry.key)) covered.delete(entry.resultKey);
      if (covered.size) state.acknowledge([...covered]);
      state.request(entries.map((entry) => entry.key));
      await persist();
      return { requested: entries.length };
    },
    publishView,
    reviewer: {
      id: 'code',
      label: 'Code',
      escalateAfter: 3,
      snapshot: reviewerSnapshot,
      subscribe(listener) {
        snapshotListeners.add(listener);
        return () => {
          snapshotListeners.delete(listener);
        };
      },
      async act(action, signal) {
        if (action.kind !== 'fix-suggestions' && action.kind !== 'change-rule') return;
        signal?.throwIfAborted();
        const wanted = new Set(action.fingerprints);
        const entries = await listFindings(state.findings(), digest);
        let keys = entries
          .filter((entry) =>
            wanted.has(
              codeFindingFingerprint({
                path: relative(entry.violation.file),
                ruleId: entry.violation.ruleId,
                anchor: entry.violation.anchor,
                message: entry.violation.message,
              }),
            ),
          )
          .map((entry) => entry.key);
        if (!keys.length && action.kind === 'change-rule' && action.ruleId) {
          keys = entries.filter((entry) => entry.violation.ruleId === action.ruleId).map((entry) => entry.key);
        }
        if (!keys.length) throw new Error('None of these findings are current any more.');
        await runtime.request({ kind: action.kind === 'fix-suggestions' ? 'fix' : 'rules', keys });
      },
    } satisfies ReviewerRegistration,
    lintVerdict: {
      sessionId: execution.sessionId,
      currentVerdict,
    },
    listActiveWork: () =>
      reviewing ? [{ id: 'review', sessionId: execution.sessionId, label: 'Code review', status: 'running' }] : [],
    join: () => closing ?? Promise.resolve(),
    dispose() {
      if (disposed) return;
      disposed = true;
      stopSelection?.();
      controller.abort(new Error('Lint session disposed.'));
      state.dispose();
      closing = join();
      unregister();
    },
  };
  const stopSelection = options.subscribeSelection?.(() => {
    if (planning()) {
      const reason = new Error('Code review paused in Plan mode.');
      epoch.abort(reason);
      epoch = new AbortController();
      reviewing?.abort.abort(reason);
      state.suspend();
    }
    publishView();
  });
  // A package reload into a running session never emits session_start again.
  try {
    if (initializing) await restore();
    initializing = false;
    lifetime.throwIfAborted();
    if (options.publish) {
      publishing = publishFrames(options.publish).catch(async (error: unknown) => {
        if (!publishingLifetime.aborted) await logDeliveryFailure('cockpit view', error);
      });
    }
    return runtime;
  } catch (error) {
    runtime.dispose();
    await runtime.join?.();
    throw error;
  }
}

import { PO_REVIEW_CONFIG_CONTRACT, resolveStoryCandidates, storyConsentMatches } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { resolveToolingVersions, type StyleSystemHost } from '@agimon-ai/po-style-system-tooling';

import { createStoryReview } from '.';
import { STORY_FILE_CHANGES, STYLE_SYSTEM_HEADLESS_HOST, type StoryFileChanges } from '../../schemas/contracts';
import type { RenderProvenance } from '../../types/renderProvenance';
import { createDesignCheckFiles } from '../designOperations/shared';
import type { RenderImagesStore } from '../renderImages';
import { resolveStoryReviewContext } from '../storyReviewContext';
import type { StoryReviewInput } from '../storyReviewContext/type';
import { STORY_REVIEW_LIMITER_CONTRACT } from '../storyReviewLimiter';
import { createStoryReviewRequests } from '../storyReviewRequests';
import type { createStoryReviewRubric } from '../storyReviewRubric';
import { createStoryReviewState } from '../storyReviewState';
import { createStoryRuleProposal } from '../storyRuleProposal';
import { createStoryTargetApproval } from '../storyTargetApproval';
import type { StyleSystemPath } from '../stylePath';
import { StyleSystemCatalogService } from '../styleSystemCatalog';
import { createStoryReviewerRegistration } from './activity';
import type { StoryPolicy, StoryReview } from './type';

export function createReviewSession({
  scope,
  owner,
  fs,
  path,
  host,
  root,
  sessionId,
  home,
  environment,
  signal,
  renders,
  measure,
  rubric,
}: {
  owner: Pick<PoHeadlessHostService, 'registerHook' | 'subscribeSelection'> | undefined;
  scope: PoServerScopeService;
  fs: FileSystem;
  path: StyleSystemPath;
  host?: StyleSystemHost;
  root: string;
  sessionId: string;
  home: string | undefined;
  environment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  renders: RenderImagesStore;
  measure: (metric: string) => void;
  rubric: ReturnType<typeof createStoryReviewRubric>;
}) {
  const agent = () => scope.resolve(STYLE_SYSTEM_HEADLESS_HOST)?.context;
  const planning = () => agent()?.selection?.state?.['mode']?.includes('plan') === true;
  const config = () => scope.resolve(PO_REVIEW_CONFIG_CONTRACT);
  const feature = () => config()?.resolveFeature('story', { defaultEnabled: false });
  const reviewEnabled = () => feature()?.enabled === true;
  async function policy(): Promise<StoryPolicy> {
    const current = feature();
    if (!current?.enabled || planning()) return { status: 'disabled', automatic: false, models: [] };
    const catalog = (await agent()?.getAvailableModels?.()) ?? [];
    const models = resolveStoryCandidates(
      current,
      catalog.map(({ provider, id, input }) => ({ value: provider + '/' + id, input })),
    );
    const consent = await config()?.readStoryConsent?.();
    return {
      status: storyConsentMatches(consent, current, models) && !planning() ? 'ready' : 'needs-confirmation',
      automatic: current.trigger !== 'on-demand',
      models,
    };
  }
  const resolver = (checkout: string, catalog: StyleSystemCatalogService) => async (input: StoryReviewInput) =>
    resolveStoryReviewContext(
      checkout,
      createDesignCheckFiles(fs, signal),
      await catalog.read({ refresh: true }),
      input,
      path,
      host,
    );
  let lookup: (id: string) => Promise<unknown> = async () => undefined;
  const proposal = createStoryRuleProposal({ fs, path, checkoutRoot: root, lookup: (id) => lookup(id) });
  const fallback = { proposal, planning, reviewEnabled, resolver, dispose: async () => {} };
  if (!home) return fallback;
  const state = createStoryReviewState<StoryReview>({
    fs,
    path,
    sessionId,
    piAgentDirectory: piAgentDirectory(environment, home, path),
  });
  const readFrame = (framePath: string) => renders.readFrame(framePath, signal);
  const context = async (p: RenderProvenance) => {
    if (JSON.stringify(p.toolingVersions) !== JSON.stringify(await resolveToolingVersions())) return;
    const files = createDesignCheckFiles(fs, signal);
    const resolve = resolver(p.checkoutRoot, new StyleSystemCatalogService(p.checkoutRoot, files, undefined, { path }));
    const result = await resolve({
      storyPath: p.storyPath,
      storyExport: p.storyExport,
      appPath: p.renderHostPath,
      darkMode: p.resolvedColorScheme === 'dark',
      ...p.viewport,
      selector: p.selector,
    });
    return result.status === 'ready' && result.context.renderContextFingerprint === p.renderContextFingerprint
      ? result.context
      : undefined;
  };
  const target = createStoryTargetApproval({
    fs,
    path,
    state,
    resolveApproval: () => scope.resolve(PO_APPROVAL_CONTRACT),
    checkoutRoot: root,
    current: async (p) => !!(await context(p)),
    readFrame,
  });
  let hold: { update(): void } | undefined;
  const activityListeners = new Set<() => void>();
  const notifyActivity = () => {
    for (const listener of activityListeners) {
      try {
        listener();
      } catch {
        // Keep notifying the other observers so ledger updates continue, but record the failure.
        measure('activity_listener_failed');
      }
    }
  };
  const reviews = createStoryReview({
    signal,
    measure,
    sessionId,
    state,
    rubric,
    root,
    policy,
    context,
    readFrame,
    changed: () => {
      hold?.update();
      notifyActivity();
    },
    limiter: () => scope.resolve(STORY_REVIEW_LIMITER_CONTRACT),
    reviewer: () => scope.resolve(PO_REVIEW_CONTRACT),
    activity: () => scope.resolve(PO_REVIEW_ACTIVITY_CONTRACT),
    admit,
  });
  async function admit(text: string, requestId: string) {
    const session = agent()?.session;
    if (!session?.admitMessage || planning() || signal.aborted) throw new Error('Session unavailable.');
    await session.admitMessage({ type: 'story-review', text, display: true }, 'followUp', requestId);
  }
  const current = async (row: StoryReview) => !!(await context(row.provenance));
  const requests = createStoryReviewRequests({
    state,
    root,
    guard: reviews.guard,
    admit,
    proposal,
    current,
    readFrame,
  });
  lookup = (id) => requests.lookup(id);
  // Rebinding detaches the old service before attaching the new one. Read the
  // final binding once, and never turn session teardown into a withdrawal.
  let disposed = false;
  let refreshing = false;
  function approvalChanged() {
    if (disposed || refreshing) return;
    refreshing = true;
    queueMicrotask(() => {
      refreshing = false;
      if (!disposed) void target.reconcile().catch(() => measure('approval_reconcile_failed'));
    });
  }
  const edits = new Map<string, string>();
  let changes: StoryFileChanges | undefined;
  const stops = [
    scope.follow(STORY_FILE_CHANGES, (feed) => {
      if (feed.sessionId !== sessionId) return;
      changes = feed;
      const unsubscribe = feed.subscribe(async (paths) => {
        if (!reviewEnabled() || planning() || feature()?.trigger === 'on-demand') return;
        const files = createDesignCheckFiles(fs, signal);
        for (const file of paths) {
          if (!/\.[cm]?[jt]sx?$/u.test(file) || /\.(?:stories|d)\.[cm]?[jt]sx?$/u.test(file)) continue;
          const actual = await files.realpath(path.resolve(root, file)).catch(() => undefined);
          if (!actual) continue;
          const relative = path.relative(root, actual).split(path.sep).join('/');
          if (path.isAbsolute(relative) || relative.startsWith('../')) continue;
          // Pin the attributed edit, not a later write by another session to this path.
          const bytes = await files.readFile(actual).catch(() => undefined);
          if (bytes) edits.set(relative, sha256(bytes));
          else edits.delete(relative);
        }
      });
      return () => {
        unsubscribe();
        if (changes === feed) changes = undefined;
      };
    }),
    scope.follow(PO_APPROVAL_CONTRACT, () => {
      approvalChanged();
      return approvalChanged;
    }),
    scope.follow(PO_BACKGROUND_WORK_CONTRACT, (work) => {
      const handle = work.register({ provider: 'po-style-system', listActiveWork: reviews.listActiveWork });
      hold = handle;
      return () => {
        if (hold === handle) hold = undefined;
        handle.dispose();
      };
    }),
    state.subscribe((row) => {
      if (row.provenance.checkoutRoot === root) notifyActivity();
    }),
    scope.follow(PO_REVIEW_ACTIVITY_CONTRACT, (activity) => {
      const registration = activity.register(
        createStoryReviewerRegistration({
          root,
          list: () => state.list(),
          subscribe: (listener) => {
            activityListeners.add(listener);
            return () => {
              activityListeners.delete(listener);
            };
          },
          isEnabled: reviewEnabled,
          isChecking: () => reviews.listActiveWork().length > 0,
        }),
      );
      return () => registration.dispose();
    }),
    scope.follow(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, (registry) =>
      registry.onHostWrite?.(() => {
        reviews.cancel();
        notifyActivity();
      }),
    ),
    scope.follow(PO_REVIEW_CONFIG_CONTRACT, () => {
      notifyActivity();
      return () => {
        reviews.cancel();
        notifyActivity();
      };
    }),
    scope.follow(PO_REVIEW_CONTRACT, () => reviews.cancel),
  ];
  // Only the descriptor's host view can register hooks for this generation.
  if (owner) {
    const selection = owner.subscribeSelection?.(() => {
      if (planning()) reviews.cancel();
    });
    let recovered = false;
    const stopRecovery = agent()?.session?.onAdmissionReady?.(async () => {
      if (recovered) return;
      recovered = true;
      await target.reconcile();
      await reviews.recover();
    });
    const tree = owner.registerHook({
      name: 'story-target-recovery',
      description: 'Reconcile Story target approvals after navigation.',
      event: 'session_tree',
      handle: async (event) => {
        if (event?.status === 'started') return;
        await target.reconcile();
      },
    });
    const settled = owner.registerHook({
      name: 'story-review-settled',
      description: 'Deliver advisory Story review findings.',
      event: 'agent_settled',
      handle: async () => {
        await target.reconcile();
        if (reviewEnabled() && !planning() && feature()?.trigger !== 'on-demand') await changes?.flush();
        await reviews.settled(edits);
      },
    });
    stops.push(() => {
      selection?.();
      stopRecovery?.();
      tree.dispose();
      settled.dispose();
      reviews.cancel();
    });
  }
  return {
    ...fallback,
    reviews,
    state,
    readFrame,
    requests,
    current,
    root,
    sessionId,
    target,
    async dispose() {
      disposed = true;
      for (const stop of stops) stop();
      await reviews.flush();
    },
  };
}

export type StoryReviewSession = Extract<ReturnType<typeof createReviewSession>, { reviews: unknown }>;
export const STORY_REVIEW_SESSION_CONTRACT = defineServiceContract<StoryReviewSession>()('po/story-review-session', {
  scope: 'session',
  description: 'Inspect Story evidence, enqueue advisory reviews, and record person requests.',
});

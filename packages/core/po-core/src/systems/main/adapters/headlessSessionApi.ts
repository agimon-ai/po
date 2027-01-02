import { PO_BACKGROUND_WORK_CONTRACT } from '../../../exports/backgroundWork';
import { PO_LANG_CONTRACT } from '../../../schemas/lang';
import { canonicalLocale } from '../../../schemas/locale';
import { isColorScheme } from '../../../schemas/personColorScheme';
import { isTimeZone } from '../../../schemas/personTimeZone';
import type { SessionFrame } from '../../../types/server/session';
import type { HeadlessSessionHost } from '../types/headlessSessionHost';
import { scopedSubmission } from './headlessSessionAdmission';
import { readAssistantInstructions } from './headlessSessionComposition';
import type { PackageClosures } from './headlessSessionPackages';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';
import type { SessionSurfaces } from './headlessSessionSurfaces';
import { waitReader } from './scopedWaitFacts';

/** The session host composeHeadlessSessionHost returns. */
export function createSessionHostApi(
  shared: HeadlessSessionState,
  services: SessionServices,
  packages: PackageClosures,
  surfaces: SessionSurfaces,
): HeadlessSessionHost {
  const {
    options,
    runtime,
    sessionContext,
    childSessionProvider,
    listeners,
    selectionListeners,
    backgroundWorkListeners,
  } = shared;
  const waits = waitReader(shared);
  const { entriesNewestFirst } = services;
  const { preparePackages, activatePackages } = packages;
  const { toolSurface, mcpSurface, dispose } = surfaces;
  return {
    runtime,
    allowProfileHandoff: options.allowProfileHandoff,
    translate(key, fallback) {
      return shared.mcpServiceRoot?.resolve(PO_LANG_CONTRACT)?.t(shared.deviceLocale, key, fallback) ?? fallback;
    },
    async runIfIdle(action) {
      let released = false;
      await runtime.runIfIdle(() => {
        // Provider snapshots are synchronous, so human or background work cannot interleave with teardown.
        const work = shared.mcpServiceRoot?.resolve(PO_BACKGROUND_WORK_CONTRACT)?.snapshot(options.sessionId);
        if (work !== undefined && (work.items.length > 0 || work.errors.length > 0)) return;
        action();
        released = true;
      });
      return released;
    },
    async readMessages(limit) {
      const entries: Record<string, unknown>[] = [];
      for await (const entry of entriesNewestFirst({ type: 'message', limit })) entries.push(entry);
      return entries;
    },
    submitScoped: scopedSubmission(shared, services, waits),
    async readExecutionState() {
      const state = await runtime.readState();
      const usage = await runtime.getSessionUsage?.();
      const backgroundWork = shared.mcpServiceRoot?.resolve(PO_BACKGROUND_WORK_CONTRACT)?.snapshot(options.sessionId);
      return {
        isIdle: state.isIdle === true,
        hasPendingMessages: state.pendingMessageCount !== 0,
        ...waits(),
        ...(backgroundWork === undefined ? {} : { backgroundWork }),
        ...(usage === undefined ? {} : { usage }),
      };
    },
    ...(sessionContext === undefined ? {} : { sessionContext }),
    get host() {
      return shared.headlessHost;
    },
    toolSurface,
    mcpSurface,
    quiesce: surfaces.quiesce,
    installInventory: packages.installInventory,
    async prepareAdmission(current) {
      const permitted = () =>
        current() &&
        !shared.disposed &&
        !runtime.storageQuarantined &&
        shared.preparation.phase === 'preparing' &&
        !options.startupSignal?.aborted;
      if (
        !runtime.recoverAdmission ||
        !runtime.lookupPromptReceipt ||
        !permitted() ||
        options.parentSessionId ||
        options.workflowContext ||
        options.interaction === 'unattended'
      )
        return;
      await runtime.recoverAdmission();
      // Native admit resumes scheduling. Do not release recovered jobs, queued input or a Stop hold early.
      if (!(await runtime.runIfIdle(() => {})) || (await runtime.readState()).queuePaused) return;
      if (!permitted() || !(await shared.switchBinding.canAdmitOpening()) || !permitted()) return;
      return {
        async lookup(clientRequestId, actorKey) {
          if (!permitted()) return;
          const receipt = await runtime.lookupPromptReceipt!(clientRequestId, actorKey);
          return permitted() ? receipt : undefined;
        },
        async submit(text, actor, request) {
          const authorized = () => permitted() && request.permitted();
          if (
            !authorized() ||
            !text.trim() ||
            text.trimStart().startsWith('/') ||
            !request.clientRequestId.trim() ||
            request.clientRequestId.length > 256 ||
            !actor ||
            (runtime.assistantParticipation && (await runtime.assistantParticipation()) !== 'on') ||
            !authorized()
          )
            throw new Error('Opening prompt admission unavailable.');
          const pending = runtime.submitPrompt(
            text,
            undefined,
            'followUp',
            undefined,
            actor,
            undefined,
            undefined,
            undefined,
            {
              clientRequestId: request.clientRequestId,
              actorKey: request.actorKey,
              permitted: authorized,
              executionPermitted: request.executionPermitted,
            },
          );
          shared.preparation.track(pending.then((admission) => admission.settled));
          return pending;
        },
      };
    },
    async preparePackages(scope) {
      try {
        return await preparePackages(scope);
      } catch (error) {
        shared.preparation.fail(error);
        throw error;
      }
    },
    async activatePackages(installed) {
      try {
        return await activatePackages(installed);
      } catch (error) {
        shared.preparation.fail(error);
        throw error;
      }
    },
    async reloadPackages(next, installedPackages, replacement) {
      if (shared.headlessHost === undefined || shared.disposed) throw new Error('The session is not running.');
      shared.candidates = next;
      shared.installedServerPackages = installedPackages;
      shared.headlessHost.replaceCandidates(next);
      shared.headlessHost.setAvailableSources(installedPackages);
      if (replacement) options.mcpPlugins = replacement.mcpPlugins;
      const refresh = replacement?.refresh;
      const inherited = replacement?.inherited ?? {};
      await shared.headlessHost.select(shared.headlessHost.inheritedPatch(inherited), { refresh });
      shared.notifyAdmission();
    },
    async refreshSelection(axes) {
      if (shared.headlessHost === undefined || shared.disposed) throw new Error('The session is not running.');
      await shared.headlessHost.select({}, { refresh: axes });
    },
    async refreshProjectContext() {
      // A workflow step's own instructions file replaced the discovered ones; it stays pinned.
      if (shared.disposed || options.workflowContext?.instructions !== undefined) return;
      const files = shared.models.reloadProjectContextFiles?.();
      if (files !== undefined) shared.projectContextFiles = files;
      try {
        shared.assistantInstructions = await readAssistantInstructions(shared.platform, options.repoRoot);
      } catch (error) {
        shared.reportFailure('ASSISTANTS.md could not be re-read; keeping the last copy', error);
      }
    },
    canDispatch: () => shared.admissionOpen && shared.canAdmit(),
    childThread: (runId) => childSessionProvider.get().thread(runId),
    watchChildThread: (runId, ready) => childSessionProvider.get().watchThread(runId, ready),
    takeNotificationLocalization: (ref) => shared.client?.takeNotificationLocalization(ref),
    onPresentationFrame(listener) {
      listeners.add(listener);
      shared.client?.replay(listener);
      return () => listeners.delete(listener);
    },
    onSelection(listener) {
      selectionListeners.add(listener);
      listener(shared.latestSelection);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    get backgroundJobs() {
      return shared.backgroundJobs;
    },
    onBackgroundWork(listener) {
      if (shared.disposed) return () => undefined;
      backgroundWorkListeners.add(listener);
      listener(shared.backgroundWorkActive);
      return () => backgroundWorkListeners.delete(listener);
    },
    respondToExtensionUi(frame) {
      return shared.client?.receive(frame as SessionFrame) ?? false;
    },
    setDeviceTimeZone(timeZone) {
      if (isTimeZone(timeZone)) shared.deviceTimeZone = timeZone;
    },
    setDeviceLocale(locale) {
      shared.deviceLocale = canonicalLocale(locale);
    },
    setDeviceColorScheme(scheme) {
      if (isColorScheme(scheme)) shared.deviceColorScheme = scheme;
    },
    dispose,
  };
}

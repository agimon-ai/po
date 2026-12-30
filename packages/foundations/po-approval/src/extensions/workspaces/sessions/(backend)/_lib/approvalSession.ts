import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createApprovalFolderService } from '../../../../../services/approvalFolder';
import {
  APPROVAL_ESCALATE_TOOL,
  APPROVAL_WITHDRAW_TOOL,
  createApprovalNamespace,
} from '../../../../../services/approvalNamespace';
import { APPROVAL_ROOT_CONTRACT } from '../../../../../services/approvalRoot/type';
import { createApprovalSession as createSession } from '../../../../../services/approvalSession';
import {
  APPROVAL_CONTINUATION_CONTRACT,
  APPROVAL_PARTICIPATION_CONTRACT,
  type ApprovalSession,
  type ApprovalSessionOptions,
  type ApprovalSessionRoot,
} from '../../../../../services/approvalSession/type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

interface ApprovalArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}
/** The slice of po-artifact's `po/artifacts` storage approvals read to place `approvals/<folder>/` bundles. */
const APPROVAL_ARTIFACT_CONTRACT = defineServiceContract<ApprovalArtifactStorage>()('po/artifacts', {
  scope: 'host',
  description: 'Session artifact storage; approvals write their report folders under it when it is bound.',
});

/**
 * Binds approvals where an agent session runs on a host that keeps the global queue. Elsewhere nothing is bound,
 * so the gate refuses `human` calls as before. The binding follows the host queue: it attaches when the queue
 * arrives and rebinds when the host rebuilds it.
 */
export const createApprovalSession = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  // The per-package owner view: hooks and restrictions registered through it end with this generation.
  const agent: PoHeadlessHostService | undefined = yield* PoHeadlessHost;
  const execution = agent?.context;
  const sessionId = host.context.sessionId;
  let session: ApprovalSession | undefined;
  let stopSessionChanged: (() => void) | undefined;
  const changeListeners = new Set<() => void>();
  let translate: NonNullable<ApprovalSessionOptions['translate']> = (_key, fallback, vars) =>
    formatMessage(fallback, vars);
  const notifyChanged = (): void => {
    for (const listener of Array.from(changeListeners)) {
      try {
        listener();
      } catch (error) {
        host.context.onNotice(`Approval listener: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const report = (stage: string) => (error: unknown) =>
    host.context.onNotice(`Approval ${stage}: ${error instanceof Error ? error.message : String(error)}`);
  /** Every pending detach, so the root's finalizer waits for the last withdraw. */
  const detaching = new Set<Promise<void>>();
  const stopBinding = scope.follow(APPROVAL_ROOT_CONTRACT, (root) => {
    if (execution === undefined || agent === undefined || sessionId === undefined) return undefined;
    const fs = scope.resolve(PO_FS_CONTRACT);
    translate = (key, fallback, vars) =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
      formatMessage(fallback, vars);
    const created = createSession({
      root,
      sessionId,
      session: execution.session,
      participation: scope.resolve(APPROVAL_PARTICIPATION_CONTRACT),
      continuation: scope.resolve(APPROVAL_CONTINUATION_CONTRACT),
      notify: (request) => execution.client.notify(request),
      onError: (stage, error) => report(stage)(error),
      translate: (key, fallback, vars) => translate(key, fallback, vars),
      ...(fs === undefined
        ? {}
        : {
            folders: createApprovalFolderService({
              fs,
              fsContext: BACKGROUND_CONTEXT,
              // Fails open: without artifact storage bound here, no folder is made.
              artifactRoot: async () =>
                scope.resolve(APPROVAL_ARTIFACT_CONTRACT)?.rootForSession(sessionId, host.context.environment ?? {}),
              onError: report('folder'),
            }),
          }),
    });
    session = created;
    stopSessionChanged?.();
    stopSessionChanged = created.onChanged(notifyChanged);
    notifyChanged();
    const withdrawn = scope.provide(PO_APPROVAL_CONTRACT, created.service);
    void withdrawn.catch(report('provide'));
    let attached = false;
    const unsubscribe = execution.session.onAdmissionReady?.(() => {
      if (
        session !== created ||
        execution.session.admissionSignal?.aborted ||
        execution.session.admissionReady === false
      )
        return;
      // Attach schedules the initial drain. Later edges serialize behind any in-flight dispatch.
      if (attached) void root.drain(sessionId).catch(report('resume'));
      else {
        attached = true;
        created.start();
      }
    });
    return () => {
      unsubscribe?.();
      const wasCurrent = session === created;
      if (wasCurrent) {
        stopSessionChanged?.();
        stopSessionChanged = undefined;
        session = undefined;
        translate = (_key, fallback, vars) => formatMessage(fallback, vars);
      }
      const detach = withdrawn
        .then((withdraw) => withdraw())
        .catch(report('withdraw'))
        .finally(() => {
          created.dispose();
          if (wasCurrent) notifyChanged();
          detaching.delete(detach);
        });
      detaching.add(detach);
    };
  });
  // The namespace covers every action of `approval_withdraw`, so the tool is withdrawn for the same span.
  const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    if (agent === undefined || sessionId === undefined) return undefined;
    const lifetime = new AbortController();
    const registration = codemode.register(
      '@agimon-ai/po-approval',
      createApprovalNamespace({
        sessionId,
        current: () => {
          lifetime.signal.throwIfAborted();
          agent.assertActive('@agimon-ai/po-approval');
          return session;
        },
      }),
    );
    const restriction = agent.registerToolRestriction({
      excludedTools: [APPROVAL_WITHDRAW_TOOL, APPROVAL_ESCALATE_TOOL],
    });
    return () => {
      lifetime.abort();
      restriction.dispose();
      registration.dispose();
    };
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      stopCodemode();
      stopBinding();
      await Promise.all(detaching);
      stopSessionChanged?.();
      stopSessionChanged = undefined;
      changeListeners.clear();
    }),
  );
  const value: ApprovalSessionRoot = {
    current: () => session,
    translate: (key, fallback) => translate(key, fallback),
    onChanged: (listener) => {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
  };
  return value;
});

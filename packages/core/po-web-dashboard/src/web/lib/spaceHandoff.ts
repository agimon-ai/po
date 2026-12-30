import type {
  SpaceHandoffOutcome,
  SpaceHandoffRequest,
  SpaceTransportBinding,
  TransientTab,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { Effect } from 'effect';

import { splitHostId } from './hostIdentity';

export interface OriginHostResolver {
  readonly defaultHostId: () => string | undefined;
  readonly isPairedHost: (hostId: string) => boolean;
  readonly hostLabel: (hostId: string) => string | undefined;
  readonly localRequest: SpaceTransportBinding['request'];
  readonly hostRequest: (hostId: string) => SpaceTransportBinding['request'];
}

/**
 * Constructs a strict origin-bound Space transport.
 * Binds to qualified `pageHostId`, target `sessionId`'s host (including General sessions on non-default hosts),
 * or `workspaceId`'s host. Fails closed with zero network requests if a non-default host is unpaired.
 */
export function createOriginBoundSpaceTransport(
  context: {
    readonly pageHostId?: string;
    readonly sessionId: string | null;
    readonly workspaceId?: string;
  },
  resolver: OriginHostResolver,
): SpaceTransportBinding {
  const sessionHost = context.sessionId !== null ? splitHostId(context.sessionId)?.hostId : undefined;
  const workspaceHost = context.workspaceId !== undefined ? splitHostId(context.workspaceId)?.hostId : undefined;
  const explicitHostId = context.pageHostId ?? sessionHost ?? workspaceHost;
  const defaultHost = resolver.defaultHostId();

  if (explicitHostId !== undefined) {
    const isDefault = defaultHost !== undefined && explicitHostId === defaultHost;
    if (!isDefault && !resolver.isPairedHost(explicitHostId)) {
      return {
        hostId: explicitHostId,
        hostLabel: resolver.hostLabel(explicitHostId),
        request: async () => {
          throw new Error('The origin computer is unavailable or unpaired.');
        },
      };
    }
    return {
      hostId: explicitHostId,
      hostLabel: resolver.hostLabel(explicitHostId),
      request: resolver.hostRequest(explicitHostId),
    };
  }

  if (defaultHost !== undefined) {
    return {
      hostId: defaultHost,
      hostLabel: resolver.hostLabel(defaultHost),
      request: resolver.hostRequest(defaultHost),
    };
  }

  return {
    hostId: 'local',
    hostLabel: 'This computer',
    request: resolver.localRequest,
  };
}

export interface AuthorOpenSourceAdapter {
  createTab?(input: { sessionId: string; path: string }): TransientTab | undefined;
  createCanvasTab?(
    input: { sessionId: string; path: string },
    slotData?: WebPluginSlotProps['slotData'],
  ): TransientTab | undefined;
  /** Bounded confirmation hook resolving true once the authorized document loads for editing. */
  confirmDocumentLoad?(input: {
    sessionId: string;
    path: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; reason?: string }>;
}

export interface SpaceHandoffHostPorts {
  readonly originHostId: string | undefined;
  readonly defaultHostId?: string;
  readonly isHostAvailable: (hostId: string) => boolean;
  readonly createSession: (input: {
    hostId?: string;
    workspaceId?: string;
  }) => Promise<{ sessionId: string } | { error: string }>;
  readonly waitForSession: (sessionId: string) => Promise<boolean>;
  readonly navigateToSession: (sessionId: string) => void;
  readonly openTransientTab: (sessionId: string, tab: TransientTab) => void;
  readonly getAuthorOpenSource: (sessionId: string) => AuthorOpenSourceAdapter | undefined;
  readonly getTargetSlotData?: (sessionId: string) => WebPluginSlotProps['slotData'] | undefined;
  readonly openPreviewTab?: (sessionId: string, request: SpaceHandoffRequest) => boolean;
  readonly subscribePluginRegistry: (listener: () => void) => () => void;
  readonly authorRegistrationTimeoutMs?: number;
}

function effectiveHostId(id: string, defaultHostId: string | undefined): string {
  return splitHostId(id)?.hostId ?? defaultHostId ?? 'local';
}

/**
 * Shell-owned Space-to-Session handoff coordinator.
 * - Validates destination session and workspace host against the bound origin host before navigation or dispatch.
 * - Retains created `sessionId` on timeout/failure so the person can still open the created session.
 * - Waits briefly for late-registering `author.open-source` on the target session.
 * - Reports `'editor'` ONLY after target Author confirms the authorized document loaded for editing.
 * - Reports `'preview-only'` ONLY when an actual preview tab was opened.
 * - Cleans up subscriptions and timers immediately on any terminal outcome.
 */
export async function executeSpaceHandoff(
  request: SpaceHandoffRequest,
  ports: SpaceHandoffHostPorts,
): Promise<SpaceHandoffOutcome> {
  const targetHostId = request.hostId ?? ports.originHostId;
  if (targetHostId && targetHostId !== 'local' && !ports.isHostAvailable(targetHostId)) {
    return {
      outcome: 'failed',
      reasonCode: 'host_unavailable',
      reason: 'The origin computer is unavailable or unpaired.',
    };
  }

  if (request.workspaceId && targetHostId) {
    const workspaceHost = effectiveHostId(request.workspaceId, ports.defaultHostId);
    if (workspaceHost !== targetHostId) {
      return {
        outcome: 'failed',
        reasonCode: 'cross_host',
        reason: 'The selected workspace belongs to a different computer.',
      };
    }
  }

  if (!request.createNew && request.sessionId && targetHostId) {
    const sessionHost = effectiveHostId(request.sessionId, ports.defaultHostId);
    if (sessionHost !== targetHostId) {
      return {
        outcome: 'failed',
        reasonCode: 'cross_host',
        reason: 'The selected session belongs to a different computer.',
      };
    }
  }

  let targetSessionId = request.sessionId;
  if (request.createNew || !targetSessionId) {
    const created = await ports.createSession({
      ...(targetHostId && targetHostId !== 'local' ? { hostId: targetHostId } : {}),
      ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
    });
    if ('error' in created) {
      return { outcome: 'failed', reasonCode: 'author_load_failed', reason: created.error };
    }
    targetSessionId = created.sessionId;
    const appeared = await ports.waitForSession(targetSessionId);
    if (!appeared) {
      return {
        outcome: 'failed',
        reasonCode: 'author_load_failed',
        sessionId: targetSessionId,
        reason: 'The session was created but did not finish loading. You can open it directly.',
      };
    }
  }

  ports.navigateToSession(targetSessionId);

  const authorPath = `space:${request.spaceId}/${request.path}`;
  const timeoutMs = ports.authorRegistrationTimeoutMs ?? 4_000;

  // Wait for `author.open-source` registration on the target session, cancelling immediately on any terminal state.
  let disposed = false;
  const action = await Effect.runPromise(
    Effect.callback<AuthorOpenSourceAdapter | undefined>((resume) => {
      const immediate = ports.getAuthorOpenSource(targetSessionId);
      if (immediate) {
        resume(Effect.succeed(immediate));
        return;
      }
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        unsubscribe?.();
        if (timer !== undefined) clearTimeout(timer);
      };
      const finish = (found: AuthorOpenSourceAdapter | undefined) => {
        if (disposed) return;
        disposed = true;
        cleanup();
        resume(Effect.succeed(found));
      };
      unsubscribe = ports.subscribePluginRegistry(() => {
        const next = ports.getAuthorOpenSource(targetSessionId);
        if (next) finish(next);
      });
      timer = setTimeout(() => finish(undefined), timeoutMs);
      return Effect.sync(() => {
        disposed = true;
        cleanup();
      });
    }),
  );

  const targetSlotData = ports.getTargetSlotData?.(targetSessionId);
  const tab =
    action?.createCanvasTab?.({ sessionId: targetSessionId, path: authorPath }, targetSlotData) ??
    action?.createTab?.({ sessionId: targetSessionId, path: authorPath });

  if (!tab) {
    if (ports.openPreviewTab?.(targetSessionId, request)) {
      return {
        outcome: 'preview-only',
        reasonCode: 'preview_only',
        sessionId: targetSessionId,
        reason: action
          ? 'This file format is preview-only in Author.'
          : 'Author is not active in this session. Opened as preview only.',
      };
    }
    return {
      outcome: 'failed',
      reasonCode: 'author_load_failed',
      sessionId: targetSessionId,
      reason: action
        ? 'Author could not open this file in the session.'
        : 'Author is not active in this session. Opened session directly.',
    };
  }

  ports.openTransientTab(targetSessionId, tab);

  if (!action?.confirmDocumentLoad) {
    return {
      outcome: 'failed',
      reasonCode: 'author_load_failed',
      sessionId: targetSessionId,
      reason: 'Opened session, but Author could not confirm the editor is ready.',
    };
  }

  const controller = new AbortController();
  const confirmTimer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const confirmed = await action.confirmDocumentLoad({
      sessionId: targetSessionId,
      path: authorPath,
      signal: controller.signal,
    });
    if (!confirmed.ok) {
      return {
        outcome: 'failed',
        reasonCode: 'author_load_failed',
        sessionId: targetSessionId,
        reason: confirmed.reason ?? 'Author could not load this Space file.',
      };
    }
  } catch (error) {
    return {
      outcome: 'failed',
      reasonCode: 'author_load_failed',
      sessionId: targetSessionId,
      reason: controller.signal.aborted
        ? 'Opened session, but Author timed out before confirming the editor.'
        : error instanceof Error
          ? error.message
          : 'Author could not load this Space file.',
    };
  } finally {
    clearTimeout(confirmTimer);
  }

  return { outcome: 'editor', sessionId: targetSessionId };
}

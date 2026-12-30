import type { PoHubChannel, PoHubChannelSource } from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import type { FileEditStorage } from '../../types/fileEditStorage';
import { filesChannelType, type FilesItemView } from '../../types/webFiles';
import { runFileEdit, fileIo } from '../fileEditIo';

/** The two things the channel asks the host for. */
export type FilesChannelStorage = Pick<FileEditStorage, 'paths' | 'sessionFiles'>;

/**
 * The changed-files channel consumes snapshots emitted by the owning session's
 * server plugin. Durable timeline reads seed a channel that starts after session
 * startup.
 */

function filesPayload(value: unknown): value is { items: FilesItemView[] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as { items?: unknown }).items);
}

/**
 * The files data channel: one direct-event subscription per managed session,
 * published as { items } payloads under the 'file_edits' frame type.
 */
export function createFilesChannel(storage: FilesChannelStorage, invocation?: PoInvocation['Service']): PoHubChannel {
  return {
    frameType: filesChannelType,
    start(host) {
      const latest = new Map<string, FilesItemView[]>();
      const subscriptions = new Map<string, () => void>();
      const channelSource: PoHubChannelSource = {
        payloadFor(scope) {
          const items = latest.get(scope.sessionId);
          return items === undefined ? undefined : { items };
        },
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          const paths = storage.paths({ ...scope.environment, HOME: host.homeDirectory ?? scope.environment?.HOME });
          let current = true;
          let receivedDirect = false;
          const unsubscribe = host.directEvents.subscribe(
            filesChannelType,
            scope.sessionId,
            (payload) => {
              if (!filesPayload(payload)) return;
              receivedDirect = true;
              latest.set(scope.sessionId, payload.items);
              host.publish(scope.sessionId, payload);
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, () => {
            current = false;
            unsubscribe();
          });
          if (receivedDirect) return;
          const seed = Effect.gen(function* () {
            const timelinePath = yield* fileIo(() => paths.timelinePath(scope.cwd, paths.sessionKey(scope.sessionId)));
            if (!current || receivedDirect) return [];
            return yield* fileIo(() => storage.sessionFiles(timelinePath, scope.cwd, invocation));
          });
          // Channel callbacks are synchronous. The subscription invalidates a stale seed;
          // a direct replay always wins over an older on-disk timeline.
          void runFileEdit(
            invocation,
            Effect.catch(seed, () => Effect.succeed([])),
          )
            .then((items) => {
              if (!current || receivedDirect) return;
              latest.set(scope.sessionId, items);
              host.publish(scope.sessionId, { items });
            })
            .catch((error: unknown) => {
              if (current) host.onNotice(`File-edit channel seed failed: ${String(error)}`);
            });
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
        },
      };
      return channelSource;
    },
  };
}

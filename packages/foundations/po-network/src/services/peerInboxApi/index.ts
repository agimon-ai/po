import type { PoHostProcessService } from '@agimon-ai/po-contract';
import { poApiCallerFrom, type PoApi, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { RosterPeerLinks } from '@agimon-ai/po-mesh/rosterPeerLink';
import { type Path, Cause, Effect, Exit, Fiber, FiberMap, Schedule, Scope } from 'effect';

import { NetworkOperationError } from '../../dataTypes/NetworkOperationError';
import type { PeerInboxRegistry } from '../peerInbox';
import { activePeer, createPeerLink, type PeerLinkControl } from '../peerLink';
import {
  createPeerReplayGuardAsync,
  peerCapacityResponse,
  parseSessionPeerEnvelope,
  peerSessionReference,
  peerRequestHeaders,
  readSessionPeerConfigAsync,
  verifyPeerRequest,
  type PeerTransportCrypto,
  type SessionPeerConfig,
  type SessionPeerReplayGuardAsync,
} from '../peerTransport';
import { createSealedPeerChannels } from '../sealedPeerChannel';
import { parseCandidateGroupIds, type SessionGroupBridge } from '../sessionGroupBridge';
import type { SessionPeers } from '../sessionPeers';

const MAX_BODY_BYTES = 64 * 1024;
const DELIVERY_TYPES: readonly string[] = Object.freeze(['po/session-delivery/envelope', 'po/session-delivery/ack']);

function response(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

interface PeerInboxState {
  readonly scope: Scope.Closeable;
  readonly config: SessionPeerConfig | undefined;
  readonly replay: SessionPeerReplayGuardAsync | undefined;
}

export const makePeerPollScheduler = FiberMap.makeRuntime<never, symbol, never, void>();

/** Narrow HMAC-authenticated endpoint that a trusted tunnel may forward without device authentication. */
export function createPeerInboxApi(platform: {
  path: Path.Path;
  readonly inboxes: PeerInboxRegistry;
  readonly invocation: { runExit<A, E>(work: Effect.Effect<A, E>): Promise<Exit.Exit<A, E>> };
  readonly fs: FileSystem;
  readonly hostProcess?: Pick<PoHostProcessService, 'fileMode'>;
  readonly database: ScopedPoDbNamespace;
  readonly hostCrypto: PeerTransportCrypto;
  readonly peers?: SessionPeers;
  readonly network?: RosterPeerLinks;
  readonly hosts?: Parameters<typeof createPeerLink>[0]['hosts'];
  readonly groups?: () => SessionGroupBridge | undefined;
  readonly origin?: () => string | undefined;
  readonly fetch?: typeof fetch;
  readonly schedulePoll?: (key: symbol, work: Effect.Effect<void>) => Fiber.Fiber<void>;
  readonly runAdvertPass?: (work: Effect.Effect<void>) => Promise<void>;
}): PoApi {
  return {
    basePath: 'session-peer',
    start(context): PoApiHandler {
      const homeDirectory = context.homeDirectory;
      const environment = context.environment ?? {};
      // Opened once on first use: the handler starts synchronously, the platform services are async.
      let opened: Promise<PeerInboxState> | undefined;
      let closing: Promise<void> | undefined;
      const active = new Set<Promise<Response>>();
      const channels = createSealedPeerChannels();
      let link: PeerLinkControl | undefined;
      const polls: Fiber.Fiber<void>[] = [];
      const openFailures = (error: unknown) => context.onNotice(`Peer link maintenance failed: ${String(error)}`);
      const poll = (period: number, operation: () => Promise<void>) => {
        const tick = Effect.gen(function* () {
          if (closing) return;
          yield* Effect.tryPromise({
            try: open,
            catch: (cause) => new NetworkOperationError({ cause }),
          });
          if (!closing)
            yield* Effect.tryPromise({
              try: operation,
              catch: (cause) => new NetworkOperationError({ cause }),
            });
        }).pipe(
          Effect.catch((error) => Effect.sync(() => openFailures(error.cause))),
          Effect.uninterruptible,
        );
        const fiber = platform.schedulePoll?.(
          Symbol(),
          Effect.repeat(tick, Schedule.spaced(period)).pipe(Effect.asVoid),
        );
        if (fiber) polls.push(fiber);
      };
      const run = async <A, E>(work: Effect.Effect<A, E>): Promise<A> => {
        const exit = await platform.invocation.runExit(Effect.uninterruptible(work));
        if (Exit.isFailure(exit)) {
          const cause = Cause.squash(exit.cause);
          throw cause instanceof Error ? cause : new Error('Peer inbox operation failed.', { cause });
        }
        return exit.value;
      };
      const acquire = Effect.gen(function* () {
        if (homeDirectory === undefined) return { config: undefined, replay: undefined };
        const config = platform.peers
          ? platform.peers.current()
          : yield* Effect.tryPromise({
              try: () =>
                readSessionPeerConfigAsync(
                  platform.path,
                  platform.fs,
                  homeDirectory,
                  BACKGROUND_CONTEXT,
                  environment,
                  platform.hostProcess,
                ),
              catch: (cause) => new NetworkOperationError({ cause }),
            });
        const replay = yield* Effect.tryPromise({
          try: () => createPeerReplayGuardAsync(platform.database),
          catch: (cause) => new NetworkOperationError({ cause }),
        });
        const peers = platform.peers;
        if (peers)
          link = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createPeerLink({
                peers,
                hostCrypto: platform.hostCrypto,
                network: platform.network,
                hosts: platform.hosts,
                groups: platform.groups,
                replay,
                channels,
                origin: platform.origin ?? (() => undefined),
                fetch: platform.fetch,
                runAdvertPass: platform.runAdvertPass,
              }),
            ),
            (control) => Effect.sync(() => control.close()),
          );
        return { config, replay };
      });
      // Each attempt owns its resources until initialization fails or ingress drains.
      const open = (): Promise<PeerInboxState> =>
        (opened ??= run(
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const state = yield* acquire.pipe(
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
            );
            return { ...state, scope };
          }),
        ).catch((error: unknown) => {
          // A failed open is retried by the next request rather than cached.
          opened = undefined;
          const unwrapped = error instanceof NetworkOperationError ? error.cause : error;
          throw unwrapped instanceof Error ? unwrapped : new Error('Peer inbox failed to open.', { cause: unwrapped });
        }));
      if (platform.peers && platform.origin) {
        poll(1_000, async () => {
          await link?.announce();
        });
        if (platform.hosts)
          poll(60_000, async () => {
            await link?.auto();
          });
      }
      if (platform.peers) void open().catch(openFailures);
      const handle = async (request: Request): Promise<Response> => {
        const pathname = new URL(request.url).pathname;
        const openedState = await open();
        const config = platform.peers ? platform.peers.current() : openedState.config;
        const replay = openedState.replay;
        if (request.method === 'GET' && pathname === '/links' && platform.peers) {
          if (!poApiCallerFrom(request.headers)) return response(403, 'An authenticated caller is required.');
          return Response.json({
            hostId: config?.hostId,
            peers: config?.peers.map(({ hostId, url, urlGeneration }) => ({ hostId, url, urlGeneration })) ?? [],
          });
        }
        if (
          request.method !== 'POST' ||
          !['/inbox', '/control', '/link/prepare', '/link/accept', '/link/unlink', '/link/hint'].includes(pathname)
        )
          return response(404, 'Not found.');
        const length = request.headers.get('content-length');
        if (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_BODY_BYTES))
          return response(413, 'Request body is too large.');
        const body = await request.text();
        if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES)
          return response(413, 'Request body is too large.');
        if (pathname.startsWith('/link/')) {
          const caller = poApiCallerFrom(request.headers);
          if (!caller || (caller.locality === 'remote' && pathname !== '/link/hint' && caller.stepUp !== 'verified'))
            return response(403, 'Linking hosts needs a fresh peer.link step-up.');
          if (!link) return response(503, 'Host links are unavailable.');
          try {
            const input = (body === '' ? {} : JSON.parse(body)) as {
              invite?: unknown;
              hostId?: unknown;
              url?: unknown;
            };
            if (pathname === '/link/prepare') return Response.json(await link.prepare());
            if (pathname === '/link/accept') {
              await link.accept(input.invite as Parameters<PeerLinkControl['accept']>[0]);
              return Response.json({ linked: true });
            }
            if (typeof input.hostId !== 'string') return response(400, 'A host identity is required.');
            if (pathname === '/link/unlink') {
              await link.unlink(input.hostId);
              return Response.json({ unlinked: true });
            }
            if (typeof input.url !== 'string') return response(400, 'A URL hint is required.');
            return Response.json({ rebound: await link.hint(input.hostId, input.url) });
          } catch (error) {
            return response(400, error instanceof Error ? error.message : 'Host link failed.');
          }
        }
        if (pathname === '/control') {
          if (!link) return response(503, 'Host links are unavailable.');
          try {
            return await link.control(request, body);
          } catch (error) {
            return response(400, error instanceof Error ? error.message : 'Invalid peer control.');
          }
        }
        if (!config) return response(503, 'Paired Session delivery is not configured.');
        const peer = verifyPeerRequest(config, request, body, Date.now(), platform.hostCrypto);
        if (!peer) return response(401, 'Paired Session request is unauthorized.');
        const admission = await replay?.admitResult(request);
        if (admission === 'capacity_exceeded') return peerCapacityResponse();
        if (admission !== 'accepted') return response(409, 'Paired Session request was already received.');
        let parsed: unknown;
        try {
          parsed = JSON.parse(body) as unknown;
        } catch {
          return response(400, 'Paired Session request is malformed.');
        }
        let peerChannel: ReturnType<typeof channels.take>;
        if (peer.linkGeneration) {
          const sealed = parsed as { epochId?: unknown; envelope?: unknown } | null;
          peerChannel = typeof sealed?.epochId === 'string' ? channels.take(peer, sealed.epochId) : undefined;
          const opened = await peerChannel?.open(sealed?.envelope);
          if (!opened?.ok) return response(401, 'A fresh sealed peer channel is required.');
          try {
            parsed = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(opened.plaintext)) as unknown;
          } catch {
            return response(400, 'Invalid sealed peer envelope.');
          }
        }
        const envelope = parseSessionPeerEnvelope(parsed);
        if (!envelope || !DELIVERY_TYPES.includes(envelope.type))
          return response(400, 'Paired Session envelope is invalid.');
        // Replay admission yields. Do not authorize using an earlier grant or revoked generation.
        const active = platform.peers ? activePeer(platform.peers, peer, config.hostId) : peer;
        if (!active || (!active.linkGeneration && !active.allowedSessionIds.includes(envelope.targetSessionId)))
          return response(403, 'Peer is not granted this session.');
        const source = peerSessionReference(peer.hostId, envelope.sourceSessionId);
        if (active.linkGeneration) {
          const shared = platform.groups?.()?.sharedGroupIds(envelope.targetSessionId, source) ?? [];
          if (!shared.length) return response(403, 'No live shared group.');
          if (envelope.type === 'po/session-delivery/envelope') {
            const metadata = (envelope.payload as { metadata?: Record<string, string> } | null)?.metadata;
            if (
              metadata?.sourceReference !== source ||
              metadata.targetReference !== peerSessionReference(config.hostId, envelope.targetSessionId) ||
              !parseCandidateGroupIds(metadata)?.some((id) => shared.includes(id))
            )
              return response(403, 'Invalid peer group routing.');
          }
        }
        const state = await platform.inboxes.deliver(envelope.targetSessionId, source, envelope.type, envelope.payload);
        if (state !== undefined && peerChannel) {
          const sealed = await peerChannel.seal(new TextEncoder().encode(JSON.stringify({ accepted: true, state })));
          if (!sealed.ok) return response(503, 'Peer acknowledgement could not be sealed.');
          const text = JSON.stringify(sealed.envelope);
          return new Response(text, {
            headers: peerRequestHeaders(
              config.hostId,
              peer,
              'RESPONSE',
              '/inbox',
              text,
              Date.now(),
              platform.hostCrypto,
            ),
          });
        }
        return state === undefined
          ? response(404, 'Target Session is unavailable.')
          : Response.json({ accepted: true, state }, { status: 202 });
      };
      return {
        fetch(request) {
          if (closing) return Promise.resolve(response(503, 'Session peer ingress is closed.'));
          const running = handle(request);
          active.add(running);
          const release = () => {
            active.delete(running);
          };
          void running.then(release, release);
          return running;
        },
        close() {
          return (closing ??= run(
            Effect.gen(function* () {
              yield* Fiber.interruptAll(polls);
              yield* Effect.promise(() => Promise.allSettled(active));
              const pending = opened;
              if (!pending) return;
              const state = yield* Effect.tryPromise({
                try: () => pending,
                catch: (cause) => new NetworkOperationError({ cause }),
              }).pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    context.onNotice(`Host links could not finish opening: ${String(error.cause)}`);
                  }),
                ),
              );
              if (state) yield* Scope.close(state.scope, Exit.void);
            }),
          ));
        },
      };
    },
  };
}

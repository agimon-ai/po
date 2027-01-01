import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import {
  defineEffectServerPlugin,
  defineRoot,
  defineServerTool,
  type PoEffectServerPlugin,
} from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_SESSION_OPERATIONS_CONTRACT, type SessionOperations } from '@agimon-ai/po-network';
import { Effect } from 'effect';

/** Session-bound cross-object operations. Caller identity never comes from tool input. */
export interface CloudTeam {
  list(): Promise<unknown>;
  read(sessionId: string): Promise<unknown>;
  send(sessionId: string, message: string): Promise<void>;
}

/** Bind the existing network DO capability to Session, not the optional Team package. A subagent session also offers
 * its parent-bound tools here. */
export function cloudSessionPlugin(
  base: PoEffectServerPlugin,
  remote?: CloudTeam,
  parentTools: readonly PoHeadlessTool[] = [],
): PoEffectServerPlugin {
  const baseSession = base.session ?? { roots: [], contributions: {} };
  const parentContributions = parentTools.map((tool) => defineServerTool(tool));
  if (!remote)
    return parentContributions.length === 0
      ? base
      : defineEffectServerPlugin({
          ...base,
          session: {
            roots: baseSession.roots,
            contributions: {
              ...baseSession.contributions,
              tools: [...(baseSession.contributions.tools ?? []), ...parentContributions],
            },
          },
        });
  // The intercom root is outermost so the session package resolves these operations at use time.
  const intercomRoot = defineRoot(
    Effect.gen(function* () {
      const scope = yield* PO_SERVER_SCOPE_CONTRACT;
      const host = yield* PO_SERVER_HOST_CONTRACT;
      const lifetime = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      const context = { signal: lifetime.signal, sessionId: host.context.sessionId };
      const operations: SessionOperations = {
        fallbackToolName: 'intercom',
        declarations: {
          listRow: "{ sessionId: string; name: string; workspaceId: string; sessionProvenance?: 'coordinator' }",
          sendNote:
            'Queued follow-up to an exact session ID (1 to 8,000 characters). No durable queue, lanes, or ask/logbook ledger.',
          sendResult: '{ to: string; delivered: true; sender: string }',
          readResult:
            '{ live: false } | { live: true; state?: { isIdle: boolean; hasPendingMessages: boolean; backgroundWork?: { items: { provider: string; id: string; sessionId: string; label?: string; status?: string }[]; errors: { provider: string; message: string }[] }; usage?: { tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }; costUsd?: number; toolCount?: number } } }',
        },
        async list(signal) {
          signal.throwIfAborted();
          return remote.list();
        },
        async read(id, signal) {
          signal.throwIfAborted();
          return remote.read(id);
        },
        async send(id, text, signal) {
          signal.throwIfAborted();
          const trimmed = text.trim();
          if (!trimmed || trimmed.length > 8000) throw new Error('Expected a message of 1 to 8000 characters.');
          await remote.send(id, trimmed);
          return { to: id, delivered: true, sender: context.sessionId };
        },
      };
      const intercom: PoHeadlessTool = {
        name: 'intercom',
        effect: 'session',
        label: 'Intercom',
        mainAgentOnly: true,
        description:
          'List related Cloud sessions, read execution state, or queue follow-up guidance. No stop capability.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['members', 'read', 'send'] },
            to: { type: 'string' },
            message: { type: 'string', maxLength: 8000 },
          },
          required: ['action'],
          additionalProperties: false,
        },
        async execute(_id, raw, signal) {
          signal?.throwIfAborted();
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected intercom input.');
          const input = raw as Record<string, unknown>;
          if (Object.keys(input).some((key) => !['action', 'to', 'message'].includes(key)))
            throw new Error('Unknown intercom field.');
          const active = signal ?? context.signal;
          let result: unknown;
          if (input.action === 'members') result = { members: await operations.list(active) };
          else {
            if (typeof input.to !== 'string' || !input.to.trim()) throw new Error('Expected a session ID.');
            if (input.action === 'read') result = await operations.read!(input.to.trim(), active);
            else if (input.action === 'send') {
              if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 8000)
                throw new Error('Expected a message of 1 to 8000 characters.');
              result = await operations.send(input.to.trim(), input.message.trim(), active);
            } else throw new Error('Unsupported intercom action.');
          }
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        },
      };
      yield* Effect.acquireRelease(
        Effect.tryPromise(() => scope.provide(PO_SESSION_OPERATIONS_CONTRACT, operations)),
        (release) => Effect.promise(release),
      );
      return intercom;
    }),
  );
  return defineEffectServerPlugin({
    ...base,
    session: {
      roots: [intercomRoot, ...baseSession.roots],
      contributions: {
        ...baseSession.contributions,
        tools: [
          ...(baseSession.contributions.tools ?? []),
          ...parentContributions,
          defineServerTool(Effect.map(intercomRoot.tag, (tool) => tool)),
        ],
      },
    },
  });
}

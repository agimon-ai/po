import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type, type Static } from 'typebox';
const base = { service: 'blockers.home', scope: 'host', direction: 'client-to-server' } as const;
const strict = { additionalProperties: false };
const item = Type.Object(
  {
    id: Type.String(),
    sessionId: Type.Optional(Type.String()),
    workspaceId: Type.Optional(Type.String()),
    revision: Type.Integer(),
    action: Type.String(),
    impact: Type.Optional(Type.String()),
    decision: Type.Optional(Type.String()),
    category: Type.Union([
      Type.Literal('decision'),
      Type.Literal('technical'),
      Type.Literal('access'),
      Type.Literal('information'),
      Type.Literal('externalDependency'),
      Type.Literal('internalDependency'),
    ]),
    createdAt: Type.Number(),
    state: Type.Union([Type.Literal('open'), Type.Literal('recovering'), Type.Literal('escalated')]),
    nextRetryAt: Type.Optional(Type.Number()),
    owner: Type.String(),
    affectedCount: Type.Integer(),
    lastAttemptAt: Type.Optional(Type.Number()),
    canRetry: Type.Boolean(),
    canResolve: Type.Boolean(),
  },
  strict,
);
export type HomeBlocker = Static<typeof item>;
const input = Type.Object(
  { blockerId: Type.String({ minLength: 1, maxLength: 128 }), expectedRevision: Type.Integer({ minimum: 1 }) },
  strict,
);
const output = Type.Object(
  {
    status: Type.Union([Type.Literal('accepted'), Type.Literal('conflict'), Type.Literal('unavailable')]),
    events: Type.Optional(Type.Array(Type.Object({ type: Type.String(), timestamp: Type.Number() }, strict))),
  },
  strict,
);
const snapshot = Type.Object(
  {
    coverage: Type.Union([Type.Literal('complete'), Type.Literal('partial'), Type.Literal('unavailable')]),
    items: Type.Array(item),
  },
  strict,
);
export type HomeBlockerSnapshot = Static<typeof snapshot>;
export type HomeBlockerRequest = Static<typeof input>;
export type HomeBlockerResult = Static<typeof output>;
export const homeBlockerMethods = {
  snapshot: definePoPluginMethod({ ...base, method: 'snapshot', input: Type.Object({}, strict), output: snapshot }),
  details: definePoPluginMethod({ ...base, method: 'details', input, output }),
  retryNow: definePoPluginMethod({ ...base, method: 'retryNow', input, output }),
  resolve: definePoPluginMethod({ ...base, method: 'resolve', input, output }),
};

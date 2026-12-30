import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

import { iosUiService } from '../types/iosUi';

const address = { service: iosUiService, scope: 'session', direction: 'client-to-server' } as const;
const Hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
const CapturedAt = Type.Number({ minimum: 0 });

export const IosActivitySchema = Type.Object({
  supported: Type.Boolean(),
  devices: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      kind: Type.Union([Type.Literal('simulator'), Type.Literal('device')]),
      detail: Type.String(),
      state: Type.Union([
        Type.Literal('owned'),
        Type.Literal('other-session'),
        Type.Literal('available'),
        Type.Literal('disconnected'),
      ]),
      leaseId: Type.Optional(Type.String()),
      capture: Type.Union([Type.Literal('available'), Type.Literal('unsupported')]),
    }),
  ),
  build: Type.Optional(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      size: Type.Integer({ minimum: 0 }),
      artifactPath: Type.String(),
      registeredAt: Type.String(),
    }),
  ),
  error: Type.Optional(Type.String()),
});

export const iosStatusMethod = definePoPluginMethod({
  ...address,
  method: 'status',
  input: Type.Object({}, { additionalProperties: false }),
  output: IosActivitySchema,
});

export const iosFrameMethod = definePoPluginMethod({
  ...address,
  method: 'frame',
  input: Type.Object(
    { leaseId: Type.String({ minLength: 1, maxLength: 128 }), since: Type.Optional(Hash) },
    { additionalProperties: false },
  ),
  output: Type.Union([
    Type.Object({
      state: Type.Literal('ok'),
      src: Type.String({ maxLength: 6 * 1024 * 1024 }),
      hash: Hash,
      capturedAt: CapturedAt,
    }),
    Type.Object({ state: Type.Literal('unchanged'), hash: Hash, capturedAt: CapturedAt }),
    Type.Object({ state: Type.Literal('released') }),
    Type.Object({ state: Type.Literal('capture-unavailable'), message: Type.String() }),
    Type.Object({ state: Type.Literal('error'), message: Type.String() }),
  ]),
});

export const iosShareBuildMethod = definePoPluginMethod({
  ...address,
  method: 'shareBuild',
  input: Type.Object({ buildId: Type.String({ minLength: 16, maxLength: 128 }) }, { additionalProperties: false }),
  output: Type.Union([
    Type.Object({ ok: Type.Literal(true), url: Type.String(), expiresAt: Type.Number() }),
    Type.Object({
      ok: Type.Literal(false),
      reason: Type.Union([
        Type.Literal('remote-off'),
        Type.Literal('changed'),
        Type.Literal('missing'),
        Type.Literal('unavailable'),
      ]),
      message: Type.String(),
    }),
  ]),
});

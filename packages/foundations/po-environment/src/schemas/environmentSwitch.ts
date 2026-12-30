import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

import { ACCOUNT_CHANGES, ENVIRONMENT_SWITCH_ERRORS } from '../types/environmentSettings';

const id = Type.String({ minLength: 1, pattern: '\\S' });
const generation = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const profileId = Type.Union([id, Type.Null()]);
const correlation = { sessionId: id, requestId: id };
const closed = { additionalProperties: false };
const address = {
  service: 'environment',
  scope: 'session',
  direction: 'client-to-server',
  output: Type.Union([
    Type.Object({ ...correlation, ok: Type.Literal(true), profileId, generation }, closed),
    Type.Object(
      {
        ...correlation,
        ok: Type.Literal(false),
        error: Type.Enum(ENVIRONMENT_SWITCH_ERRORS),
      },
      closed,
    ),
  ]),
} as const;
export const switchMethod = definePoPluginMethod({
  ...address,
  method: 'switch',
  input: Type.Object({ ...correlation, profileId, expectedGeneration: generation }, closed),
});
export const readSwitchMethod = definePoPluginMethod({
  ...address,
  method: 'readSwitch',
  input: Type.Object(correlation, closed),
});

export const previewSwitchMethod = definePoPluginMethod({
  ...address,
  method: 'previewSwitch',
  input: Type.Object({ ...correlation, profileId, expectedGeneration: generation, targetId: id }, closed),
  output: Type.Object(
    {
      ...correlation,
      targetId: id,
      generation,
      accounts: Type.Array(
        Type.Object({ name: id, change: Type.Enum(ACCOUNT_CHANGES), inherited: Type.Boolean() }, closed),
      ),
    },
    closed,
  ),
});

import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

export const voiceGreetingMethod = definePoPluginMethod({
  service: 'voice',
  method: 'greeting',
  scope: 'session',
  direction: 'client-to-server',
  input: Type.Object({ phrase: Type.Integer({ minimum: 0, maximum: 4 }) }, { additionalProperties: false }),
  output: Type.Object({ wav: Type.Optional(Type.String({ maxLength: 256_000 })) }, { additionalProperties: false }),
});

export const voiceWorkCueMethod = definePoPluginMethod({
  service: 'voice',
  method: 'workCue',
  scope: 'session',
  direction: 'client-to-server',
  input: Type.Object({ cue: Type.Literal('working') }, { additionalProperties: false }),
  output: voiceGreetingMethod.output,
});

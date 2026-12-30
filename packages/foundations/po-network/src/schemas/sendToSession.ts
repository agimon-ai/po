import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

/** The person's own words, steered into another live session and shown there as "From you, via <from>". */
export const sendToSessionMethod = definePoPluginMethod({
  service: 'sessions',
  method: 'sendToSession',
  scope: 'host',
  direction: 'client-to-server',
  input: Type.Object(
    {
      /** The session whose composer the person typed in; it names the message, nothing more. */
      from: Type.String({ minLength: 1 }),
      to: Type.String({ minLength: 1 }),
      text: Type.String({ minLength: 1, maxLength: 100_000 }),
    },
    { additionalProperties: false },
  ),
  output: Type.Object({ to: Type.String(), name: Type.String() }),
});

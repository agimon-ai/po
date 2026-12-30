import { Type } from 'typebox';

import type { PoSocketContract } from './apiContracts';
import { PoPluginWireCallSchema } from './pluginProtocol';

/**
 * The protocol the socket speaks. Its message format belongs to the po-transport release Po ships with, so these documents
 * name it rather than restate it; clients use Po's protocol client instead of reading messages.
 */
export const CHORD_WIRE_VERSION = '1.5';

const Json = Type.Unknown({
  description: 'JSON value; its application shape is defined by the addressed contract member.',
});
const WireError = Type.Object({ code: Type.String(), message: Type.String(), reason: Type.Optional(Type.String()) });
const ProtocolMessage = Type.Array(Type.Unknown(), {
  description: `A Chord ${CHORD_WIRE_VERSION} link message: one JSON array per text message. Its format is Chord's.`,
});

export const transportSocketContracts: PoSocketContract[] = [
  {
    id: 'chord.client',
    scope: 'host',
    service: '$chord',
    member: 'client',
    direction: 'client-to-server',
    kind: 'channel',
    input: ProtocolMessage,
    description:
      'Protocol message from a client, sealed for remote delivery. Hold `po.hub` ({}) and `po.session` ({ sessionId }) through the Po protocol client.',
  },
  {
    id: 'chord.server',
    scope: 'host',
    service: '$chord',
    member: 'server',
    direction: 'server-to-client',
    kind: 'channel',
    input: ProtocolMessage,
    description: 'Protocol message from the server.',
  },
  {
    id: 'plugin.invoke',
    scope: 'host',
    service: 'po.hub',
    member: 'invoke',
    direction: 'client-to-server',
    kind: 'method',
    input: PoPluginWireCallSchema,
    output: Json,
    errors: WireError,
    description: 'Invoke the selected scoped plugin method. Its declaration supplies input and output shapes.',
  },
];

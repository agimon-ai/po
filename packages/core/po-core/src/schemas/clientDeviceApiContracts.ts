import { Type } from 'typebox';

import type { PoHttpContract } from './apiContracts';
import { jsonApiResponses } from './httpApiContracts';

const Text = Type.String();
const NumberValue = Type.Number();

export const ClientDeviceSchema = Type.Object({
  deviceId: Text,
  deviceName: Text,
  nameUpdatedAt: NumberValue,
  clientKind: Type.Union([Type.Literal('web'), Type.Literal('desktop'), Type.Literal('ios'), Type.Literal('android')]),
  browser: Type.Optional(Text),
  platform: Type.Optional(Text),
  firstSeen: NumberValue,
  lastSeen: NumberValue,
});

const availability = 'Host provides clientDevices';

/** The host's observed client devices, listed and renamed by their owner. */
export const clientDeviceHttpContracts: PoHttpContract[] = [
  {
    id: 'clientDevices.list',
    path: '/api/client-devices',
    method: 'GET',
    scope: 'host',
    authentication: 'owner',
    description: 'clientDevices.list',
    availability,
    responses: jsonApiResponses(Type.Object({ devices: Type.Array(ClientDeviceSchema) })),
  },
  {
    id: 'clientDevices.rename',
    path: '/api/client-devices/{deviceId}',
    method: 'PATCH',
    scope: 'host',
    authentication: 'owner',
    description: 'clientDevices.rename',
    availability,
    parameters: [
      { name: 'deviceId', in: 'path', required: true, schema: Text },
      { name: 'x-po-csrf', in: 'header', required: true, schema: Type.Literal('1') },
    ],
    body: {
      contentType: 'application/json',
      required: true,
      // The host strips control and format characters before counting.
      schema: Type.Object({ deviceName: Type.String({ minLength: 1, maxLength: 64 }) }),
    },
    responses: jsonApiResponses(Type.Object({ device: ClientDeviceSchema })),
  },
];

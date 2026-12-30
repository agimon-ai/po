import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

const Availability = Type.Union([Type.Literal('available'), Type.Literal('excluded')]);
const Pool = Type.Object({
  minBooted: Type.Number(),
  maxBooted: Type.Number(),
  maxDevices: Type.Number(),
  idleShutdownMinutes: Type.Number(),
  waitTimeoutSeconds: Type.Number(),
  deviceType: Type.Optional(Type.String()),
  runtime: Type.Optional(Type.String()),
});

/** Read-only activation snapshot and discovered inventory. Never starts signing, leases or runtimes. */
export const iosSettingsMethod = definePoPluginMethod({
  service: 'ios',
  method: 'settings',
  scope: 'host',
  direction: 'client-to-server',
  input: Type.Object({}, { additionalProperties: false }),
  output: Type.Object({
    active: Type.Boolean(),
    configFile: Type.String(),
    applied: Type.Optional(
      Type.Object({
        pool: Pool,
        developmentTeam: Type.Optional(Type.String()),
        availability: Type.Record(Type.String(), Availability),
      }),
    ),
    phones: Type.Array(
      Type.Object({
        udid: Type.String(),
        name: Type.String(),
        paired: Type.Boolean(),
        connected: Type.Boolean(),
        leased: Type.Boolean(),
        availability: Availability,
      }),
    ),
    runtimes: Type.Array(
      Type.Object({
        identifier: Type.String(),
        name: Type.String(),
        isAvailable: Type.Boolean(),
        models: Type.Array(Type.Object({ identifier: Type.String(), name: Type.String() })),
      }),
    ),
    inventoryError: Type.Optional(Type.String()),
    runtimeError: Type.Optional(Type.String()),
  }),
});

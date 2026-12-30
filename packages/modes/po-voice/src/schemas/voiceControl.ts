import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { NarrationRequestSchema } from '@agimon-ai/po-session/narration';
import { Type } from 'typebox';

export const narrationInput = Type.Object(
  {
    ...NarrationRequestSchema.properties,
    phase: Type.Optional(Type.Union([Type.Literal('update'), Type.Literal('final')])),
  },
  { additionalProperties: false },
);
export const voiceStatusInput = Type.Object({}, { additionalProperties: false });

const target = Type.Integer({ minimum: 1 });
const revision = Type.String({ minLength: 1, maxLength: 128 });
const deviceId = Type.String({ minLength: 1, maxLength: 64 });
const registrationId = Type.String({ minLength: 1, maxLength: 128 });
const deviceSelection = {
  targetDeviceId: Type.Optional(deviceId),
  registrationId: Type.Optional(registrationId),
  deviceCatalogRevision: Type.Optional(revision),
};
export const voiceTransferInput = Type.Object(
  { target, revision, ...deviceSelection },
  { additionalProperties: false },
);

export const fastSwitchMethod = definePoPluginMethod({
  service: 'voice',
  method: 'fastSwitch',
  scope: 'session',
  direction: 'client-to-server',
  input: Type.Object({}, { additionalProperties: false }),
  output: Type.Object({}, { additionalProperties: false }),
});

export const voiceControlMethod = definePoPluginMethod({
  service: 'voice',
  method: 'control',
  scope: 'session',
  direction: 'client-to-server',
  input: Type.Object(
    {
      action: Type.Union(
        [
          'status',
          'manual',
          'activate',
          'deactivate',
          'switch',
          'mute',
          'unmute',
          'interrupt',
          'transfer',
          'cancelTransfer',
          'moveNow',
        ].map((value) => Type.Literal(value)),
      ),
      /** The voice to start (`activate`) or move to (`switch`). `switch` requires it. */
      mode: Type.Optional(Type.Union([Type.Literal('legacy'), Type.Literal('live')])),
      browser: Type.Optional(
        Type.Object(
          {
            clientId: Type.String({ minLength: 1, maxLength: 200 }),
            connectionId: Type.String({ minLength: 1, maxLength: 200 }),
          },
          { additionalProperties: false },
        ),
      ),
      takeoverGeneration: Type.Optional(Type.Integer({ minimum: 0 })),
      transferId: Type.Optional(revision),
      target: Type.Optional(target),
      revision: Type.Optional(revision),
      ...deviceSelection,
    },
    { additionalProperties: false },
  ),
  output: Type.Object(
    {
      state: Type.String(),
      status: Type.Optional(Type.Literal('accepted')),
      id: Type.Optional(Type.String()),
      mode: Type.String(),
      manual: Type.String(),
      muted: Type.Boolean(),
      catalog: Type.Optional(
        Type.Object({
          revision: Type.String(),
          devices: Type.Array(
            Type.Object({
              logicalDeviceId: Type.String(),
              registrationId: Type.String(),
              registrationGeneration: Type.Integer(),
              label: Type.String(),
              deviceCatalogRevision: Type.String(),
            }),
          ),
          targets: Type.Array(Type.Object({ sessionId: Type.String(), order: Type.Integer(), label: Type.String() })),
        }),
      ),
      error: Type.Optional(Type.String()),
      ownershipConflict: Type.Optional(
        Type.Object(
          {
            code: Type.Literal('VOICE_OWNERSHIP_CONFLICT'),
            owner: Type.Object(
              {
                deviceId: Type.String({ minLength: 1, maxLength: 64 }),
                instanceId: Type.String({ minLength: 1, maxLength: 64 }),
                connectionId: Type.String({ minLength: 1, maxLength: 200 }),
                generation: Type.Integer({ minimum: 0 }),
                deviceName: Type.String({ minLength: 1, maxLength: 64 }),
              },
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
});

export const voiceControlCapabilities = {
  controlV2: true,
  releaseRecovery: true,
  switchRequestCorrelation: true,
  outputSuppressionControl: true,
} as const;

const requestId = Type.String({ minLength: 1, maxLength: 256 });
const switchOutcome = Type.Object(
  {
    id: Type.Optional(Type.String()),
    status: Type.Union([
      Type.Literal('accepted'),
      Type.Literal('joined'),
      Type.Literal('queued'),
      Type.Literal('unchanged'),
      Type.Literal('superseded'),
      Type.Literal('rejected'),
    ]),
    terminalPhase: Type.Optional(Type.Union([Type.Literal('complete'), Type.Literal('failed')])),
    failedAxes: Type.Array(Type.String()),
    collapsed: Type.Boolean(),
  },
  { additionalProperties: false },
);
const obligation = Type.Union([
  Type.Literal('device'),
  Type.Literal('provider'),
  Type.Literal('desktop'),
  Type.Literal('sessionRevocation'),
]);
const retirementGeneration = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const voiceControlV2Method = definePoPluginMethod({
  service: 'voice',
  method: 'controlV2',
  scope: 'session',
  direction: 'client-to-server',
  input: Type.Union([
    voiceControlMethod.input,
    Type.Object(
      {
        ...voiceControlMethod.input.properties,
        action: Type.Union([Type.Literal('activate'), Type.Literal('deactivate'), Type.Literal('switch')]),
        requestId,
      },
      { additionalProperties: false },
    ),
    Type.Object({ action: Type.Literal('outcome'), requestId }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('silenceOutput') }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('unsilenceOutput') }, { additionalProperties: false }),
    Type.Object(
      {
        action: Type.Literal('recoverRelease'),
        retirementGeneration,
        obligation,
        confirmLocalReset: Type.Optional(Type.Literal(true)),
        acquisitionToken: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        hardwareReleased: Type.Optional(Type.Boolean()),
        peerClosed: Type.Optional(Type.Boolean()),
        teardownError: Type.Optional(Type.String({ maxLength: 512 })),
      },
      { additionalProperties: false },
    ),
  ]),
  output: Type.Object(
    {
      ...voiceControlMethod.output.properties,
      capabilities: Type.Object(
        {
          controlV2: Type.Boolean(),
          releaseRecovery: Type.Boolean(),
          switchRequestCorrelation: Type.Boolean(),
          outputSuppressionControl: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
      obligations: Type.Array(
        Type.Object({ retirementGeneration, obligations: Type.Array(obligation) }, { additionalProperties: false }),
      ),
      requestId: Type.Optional(requestId),
      switchOutcome: Type.Optional(switchOutcome),
      outputSuppressed: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
});

export const voiceDictationAck = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 128 }),
    registrationGeneration: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    delivered: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

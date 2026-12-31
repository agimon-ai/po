import { defineServiceContract } from '@agimon-ai/po-contract/serverContract';
import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import type { PoExtensionContext } from '@agimon-ai/po-core/pluginAbi';
import { RecordFromPattern, type Static, Type } from 'typebox';

export const MODE_CATALOG_SOURCE = '@agimon-ai/po/mode-catalog';
export const PO_MODE_CATALOG_SERVICE = 'po/mode-catalog';
export const MODE_TOOL_NAME = 'mode';
export const MODE_ACTION_TIMEOUT_MS = 30_000;
export const MODE_MAX_RECORDS = 128;
export const MODE_MAX_ACTIONS = 16;
export const MODE_MAX_PARAMETERS = 16;
export const MODE_MAX_ENUM_CHOICES = 32;
export const MODE_MAX_ARGUMENT_LENGTH = 4_096;

const MAX_SOURCE_LENGTH = 128;
const MAX_ID_LENGTH = 128;
const MAX_GENERATION_LENGTH = 256;
const MAX_LABEL_LENGTH = 48;
const MAX_DESCRIPTION_LENGTH = 240;
const MAX_DETAIL_LENGTH = 160;

export const MODE_ERROR_CODE = {
  actionAborted: 'MODE_ACTION_ABORTED',
  actionDisabled: 'MODE_ACTION_DISABLED',
  actionNotFound: 'MODE_ACTION_NOT_FOUND',
  actionTimeout: 'MODE_ACTION_TIMEOUT',
  invalidArguments: 'MODE_INVALID_ARGUMENTS',
  modeBusy: 'MODE_BUSY',
  modeNotFound: 'MODE_NOT_FOUND',
  ownerFailed: 'MODE_OWNER_FAILED',
  registrationConflict: 'MODE_REGISTRATION_CONFLICT',
  sessionReplaced: 'MODE_SESSION_REPLACED',
  staleRegistration: 'MODE_STALE_REGISTRATION',
  unsupportedContext: 'MODE_UNSUPPORTED_CONTEXT',
} as const;

export const ModeSourceSchema = Type.String({
  minLength: 1,
  maxLength: MAX_SOURCE_LENGTH,
  pattern: '^[A-Za-z0-9@][A-Za-z0-9@/._:-]*$',
});
export const ModeIdSchema = Type.String({
  minLength: 1,
  maxLength: MAX_ID_LENGTH,
  pattern: '^[a-z0-9][a-z0-9._:-]*$',
});
const modeParameterPattern: string = '^[a-z][A-Za-z0-9._:-]*$';
export const ModeParameterNameSchema = Type.String({
  minLength: 1,
  maxLength: MAX_ID_LENGTH,
  pattern: modeParameterPattern,
});
const GenerationSchema = Type.String({ minLength: 1, maxLength: MAX_GENERATION_LENGTH });
const LabelSchema = Type.String({ minLength: 1, maxLength: MAX_LABEL_LENGTH });
const DescriptionSchema = Type.String({ minLength: 1, maxLength: MAX_DESCRIPTION_LENGTH });
const OperationIdSchema = Type.String({ minLength: 1, maxLength: MAX_GENERATION_LENGTH });

export const ModeTextColorSchema = Type.Union([
  Type.Literal('accent'),
  Type.Literal('warning'),
  Type.Literal('mdHeading'),
  Type.Literal('muted'),
  Type.Literal('dim'),
]);
export type ModeTextColor = Static<typeof ModeTextColorSchema>;

export const ModeSessionKindSchema = Type.Union([Type.Literal('tui'), Type.Literal('headless')]);
export type ModeSessionKind = Static<typeof ModeSessionKindSchema>;

export const ModeActivationSchema = Type.Union([
  Type.Literal('inactive'),
  Type.Literal('activating'),
  Type.Literal('active'),
  Type.Literal('deactivating'),
]);
export type ModeActivation = Static<typeof ModeActivationSchema>;

export const ModeConditionSchema = Type.Union([
  Type.Literal('ready'),
  Type.Literal('paused'),
  Type.Literal('blocked'),
  Type.Literal('limited'),
  Type.Literal('queued'),
  Type.Literal('degraded'),
  Type.Literal('failed'),
]);
export type ModeCondition = Static<typeof ModeConditionSchema>;

export const ModeScalarSchema = Type.Union([
  Type.String({ maxLength: MODE_MAX_ARGUMENT_LENGTH }),
  Type.Number(),
  Type.Boolean(),
]);
export type ModeScalar = Static<typeof ModeScalarSchema>;

const MessageKeySchema = Type.String({ minLength: 1, maxLength: 240, pattern: '^[a-z][\\w-]*(?:\\.[\\w-]+)+$' });

const ParameterBase = {
  name: ModeParameterNameSchema,
  label: LabelSchema,
  labelKey: Type.Optional(MessageKeySchema),
  description: Type.Optional(DescriptionSchema),
  descriptionKey: Type.Optional(MessageKeySchema),
  required: Type.Boolean(),
};

export const ModeActionParameterSchema = Type.Union([
  Type.Object(
    {
      ...ParameterBase,
      kind: Type.Literal('string'),
      minLength: Type.Optional(Type.Integer({ minimum: 0, maximum: MODE_MAX_ARGUMENT_LENGTH })),
      maxLength: Type.Optional(Type.Integer({ minimum: 1, maximum: MODE_MAX_ARGUMENT_LENGTH })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ParameterBase,
      kind: Type.Literal('number'),
      integer: Type.Optional(Type.Boolean()),
      minimum: Type.Optional(Type.Number()),
      maximum: Type.Optional(Type.Number()),
    },
    { additionalProperties: false },
  ),
  Type.Object({ ...ParameterBase, kind: Type.Literal('boolean') }, { additionalProperties: false }),
  Type.Object(
    {
      ...ParameterBase,
      kind: Type.Literal('enum'),
      choices: Type.Array(
        Type.Object(
          {
            value: Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }),
            label: LabelSchema,
            labelKey: Type.Optional(MessageKeySchema),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: MODE_MAX_ENUM_CHOICES },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type ModeActionParameter = Static<typeof ModeActionParameterSchema>;

export const ModeActionDescriptorSchema = Type.Object(
  {
    id: ModeIdSchema,
    /** Bind a plugin action to a session switch without exposing its implementation to clients. */
    transition: Type.Optional(Type.Union([Type.Literal('activate'), Type.Literal('deactivate')])),
    label: LabelSchema,
    labelKey: Type.Optional(MessageKeySchema),
    description: DescriptionSchema,
    descriptionKey: Type.Optional(MessageKeySchema),
    contexts: Type.Array(ModeSessionKindSchema, { minItems: 1, maxItems: 2, uniqueItems: true }),
    parameters: Type.Array(ModeActionParameterSchema, { maxItems: MODE_MAX_PARAMETERS }),
  },
  { additionalProperties: false },
);
export type ModeActionDescriptor = Static<typeof ModeActionDescriptorSchema>;

export const ModeDescriptorSchema = Type.Object(
  {
    source: ModeSourceSchema,
    id: ModeIdSchema,
    label: LabelSchema,
    labelKey: Type.Optional(MessageKeySchema),
    description: DescriptionSchema,
    descriptionKey: Type.Optional(MessageKeySchema),
    order: Type.Integer({ minimum: 0, maximum: 1_000 }),
    actions: Type.Array(ModeActionDescriptorSchema, { maxItems: MODE_MAX_ACTIONS }),
    /** The agent may ask the person to turn this mode on through the code-mode modes namespace. */
    agentRequestable: Type.Optional(Type.Boolean()),
    /** One line the approval card shows about what turning this mode on changes. */
    activationSummary: Type.Optional(DescriptionSchema),
  },
  { additionalProperties: false },
);
export type ModeDescriptor = Static<typeof ModeDescriptorSchema>;

export const ModeActionAvailabilitySchema = Type.Object(
  {
    id: ModeIdSchema,
    enabled: Type.Boolean(),
    disabledReason: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_DETAIL_LENGTH })),
    suggestions: Type.Optional(
      Type.Array(
        Type.Object(
          {
            parameter: ModeParameterNameSchema,
            choices: Type.Array(
              Type.Object(
                {
                  label: LabelSchema,
                  value: Type.String({ minLength: 1, maxLength: MODE_MAX_ARGUMENT_LENGTH }),
                },
                { additionalProperties: false },
              ),
              { maxItems: MODE_MAX_ENUM_CHOICES },
            ),
            /** Offer only these choices: no free-text entry. The owner still validates the value. */
            closed: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        { maxItems: MODE_MAX_PARAMETERS },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ModeActionAvailability = Static<typeof ModeActionAvailabilitySchema>;

export const ModeStateSchema = Type.Object(
  {
    activation: ModeActivationSchema,
    condition: ModeConditionSchema,
    detail: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_DETAIL_LENGTH })),
    color: Type.Optional(ModeTextColorSchema),
    modelContextVariant: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH })),
    actions: Type.Array(ModeActionAvailabilitySchema, { maxItems: MODE_MAX_ACTIONS }),
  },
  { additionalProperties: false },
);
export type ModeState = Static<typeof ModeStateSchema>;

export const ModeRegistrationRefSchema = Type.Object(
  {
    source: ModeSourceSchema,
    id: ModeIdSchema,
    ownerGeneration: GenerationSchema,
    registrationId: GenerationSchema,
  },
  { additionalProperties: false },
);
export type ModeRegistrationRef = Static<typeof ModeRegistrationRefSchema>;

export const ModeRecordSchema = Type.Object(
  {
    descriptor: ModeDescriptorSchema,
    state: ModeStateSchema,
    ownerGeneration: GenerationSchema,
    registrationId: GenerationSchema,
    stateRevision: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type ModeRecord = Static<typeof ModeRecordSchema>;

export const ModeCatalogSnapshotSchema = Type.Object(
  {
    hostGeneration: GenerationSchema,
    revision: Type.Integer({ minimum: 0 }),
    modes: Type.Array(ModeRecordSchema, { maxItems: MODE_MAX_RECORDS }),
  },
  { additionalProperties: false },
);
export type ModeCatalogSnapshot = Static<typeof ModeCatalogSnapshotSchema>;

export const ModeArgumentsSchema = Object.assign(RecordFromPattern(modeParameterPattern, ModeScalarSchema), {
  maxProperties: MODE_MAX_PARAMETERS,
});
export type ModeArguments = Static<typeof ModeArgumentsSchema>;

export const ModeToolInputSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('list'), Type.Literal('invoke')]),
    source: Type.Optional(ModeSourceSchema),
    id: Type.Optional(ModeIdSchema),
    ownerGeneration: Type.Optional(GenerationSchema),
    registrationId: Type.Optional(GenerationSchema),
    modeAction: Type.Optional(ModeIdSchema),
    arguments: Type.Optional(ModeArgumentsSchema),
  },
  { additionalProperties: false },
);
export type ModeToolInput = Static<typeof ModeToolInputSchema>;
export const ModeToolResultSchema = Type.Unknown();

export const ModeActionRequestSchema = Type.Object(
  {
    operationId: OperationIdSchema,
    mode: ModeRegistrationRefSchema,
    actionId: ModeIdSchema,
    arguments: ModeArgumentsSchema,
  },
  { additionalProperties: false },
);
export type ModeActionRequest = Static<typeof ModeActionRequestSchema>;

export const ModeActionResponseSchema = Type.Object(
  {
    operationId: OperationIdSchema,
    catalogRevision: Type.Integer({ minimum: 0 }),
    switchId: Type.Optional(Type.String()),
    mode: ModeRecordSchema,
    message: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_DETAIL_LENGTH })),
  },
  { additionalProperties: false },
);
export type ModeActionResponse = Static<typeof ModeActionResponseSchema>;

/**
 * The custom session entry the catalog host journals whenever its projection
 * changes. It rides Pi's entry_appended frames, so any RPC client (the web
 * cockpit) sees mode state live and on replay without a new protocol.
 */
export const PO_MODE_ENTRY_TYPE = 'po-modes';

export interface ModeActionProjection {
  readonly transition?: ModeActionDescriptor['transition'];
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  /** Whether invoking it needs arguments a client must ask for first. */
  readonly needsInput: boolean;
}

export interface ModeRecordProjection {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly order: number;
  readonly activation: ModeActivation;
  readonly condition: ModeCondition;
  readonly detail?: string;
  readonly actions: readonly ModeActionProjection[];
}

export interface ModeProjection {
  readonly version: 1;
  readonly revision: number;
  readonly modes: readonly ModeRecordProjection[];
}

export interface ModeOwnerActionResult {
  switchId?: string;
  message?: string;
}

export interface ModeOwnerActionContext<ExtensionContext extends PoExtensionContext> {
  context: ExtensionContext;
  operationId: string;
  sessionKind: ModeSessionKind;
  signal: AbortSignal;
  /** The device that sent the command, when it came from a connected client. Never authorization. */
  clientMetadata?: PoClientMetadata;
  readonly mediaRegistration?: PoHubMediaRegistration;
}

export interface ModeOwnerDefinition<ExtensionContext extends PoExtensionContext> {
  descriptor: ModeDescriptor;
  initialState: ModeState;
  handleAction(
    actionId: string,
    argumentsValue: ModeArguments,
    execution: ModeOwnerActionContext<ExtensionContext>,
  ): ModeOwnerActionResult | void | Promise<ModeOwnerActionResult | void>;
  onError?(error: unknown): void;
}

export interface ModeOwnerHandle {
  getState(): ModeState;
  publish(state: ModeState): void;
  /** Await the session projection before accepting a runtime handoff. */
  flushProjection?(): Promise<void>;
  publishDefinition?(descriptor: ModeDescriptor, state: ModeState): void;
  dispose(): void;
}

export interface ModeInvokeOptions {
  readonly signal?: AbortSignal;
}

/** Direct session-local catalog, published as PO_MODE_CATALOG_CONTRACT. */
export interface ModeCatalogService {
  readonly generation: string;
  getSnapshot(): ModeCatalogSnapshot;
  list(): ModeRecord[];
  subscribe(listener: () => void): () => void;
  registerOwner<ExtensionContext extends PoExtensionContext>(
    definition: ModeOwnerDefinition<ExtensionContext>,
  ): ModeOwnerHandle;
  invoke(
    request: ModeActionRequest,
    requesterSource: string,
    signal?: AbortSignal,
    clientMetadata?: PoClientMetadata,
    mediaRegistration?: PoHubMediaRegistration,
  ): Promise<ModeActionResponse>;
  dispose(): void;
}

/** The session mode catalog: mode owners register here and clients read and switch modes through it. */
export const PO_MODE_CATALOG_CONTRACT = defineServiceContract<ModeCatalogService>()('po/mode-catalog', {
  scope: 'session',
  description: 'The session mode catalog: register mode owners, list modes and invoke mode actions.',
});

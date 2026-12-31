import type { PoMethodSchemas } from '@agimon-ai/po-contract';
import { RecordFromPattern, StringKey, Type, type Static, type TProperties, type TSchema } from 'typebox';

import type { PoSocketContract } from './apiContracts';
import { ChannelFrameSchema, PoChannelsStateSchema } from './protocolChannelsContract';
import { PoHubStateSchema } from './protocolHubContract';
import { PoThreadFrameSchema } from './protocolThreadContract';
import { SessionHistoryMethodSchemas } from './sessionHistoryMethods';
import type { JsonValue, SessionLifecycle, SessionStats } from './sessionProtocol';

const Text = Type.String();
const NumberValue = Type.Number();
const NullableNumber = Type.Union([NumberValue, Type.Null()]);
const Flag = Type.Boolean();
const Json = Type.Unsafe<JsonValue>(
  Type.Unknown({
    description:
      'Strict JSON application value supplied by the active tool, journal entry, or extension; validated by the Pi codec.',
  }),
);
const Optional = Type.Optional;
const Strings = Type.Array(Text);
// ponytail: `name` and `reasoning` ride as extra keys; listing them here would change the fingerprint and refuse older clients.
const Model = Type.Object({ provider: Text, id: Text });
const Thinking = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('max'),
  Type.Literal('xhigh'),
]);
const Phase = Type.Union([
  Type.Literal('idle'),
  Type.Literal('turn'),
  Type.Literal('compaction'),
  Type.Literal('retry'),
]);
const Image = Type.Object({ type: Type.Literal('image'), data: Text, mimeType: Text });
const TextPart = Type.Object({ type: Type.Literal('text'), text: Text });
const ThinkingPart = Type.Object({
  type: Type.Literal('thinking'),
  thinking: Text,
  redacted: Optional(Type.Literal(true)),
});
const Content = Type.Union([Image, TextPart]);
const Usage = Type.Object({
  input: NumberValue,
  output: NumberValue,
  cacheRead: NumberValue,
  cacheWrite: NumberValue,
  total: NumberValue,
});
/**
 * `timeZone` is the sender's device IANA zone, `locale` the BCP 47 language the person reads Po in, and `colorScheme`
 * the light or dark scheme they see; all additive and optional. Text, so a bad value is dropped, not refused.
 */
const Message = Type.Object({
  text: Text,
  images: Optional(Type.Array(Image)),
  timeZone: Optional(Text),
  locale: Optional(Text),
  colorScheme: Optional(Text),
});
// Type the optional transport key without changing either v1 prompt schema or fingerprint.
const promptMessage = <T extends TProperties>(properties: T) => {
  const schema = Type.Object({
    ...properties,
    waitFor: Optional(Type.Union([Type.Literal('accepted'), Type.Literal('settled')])),
  });
  return Type.Unsafe<Static<typeof schema> & { requestId?: string }>(schema);
};
const Lifecycle = Type.Object({
  revision: NumberValue,
  operation: Type.Union([
    Type.Null(),
    Type.Object({
      id: Text,
      kind: Type.Union([Type.Literal('run'), Type.Literal('compaction'), Type.Literal('navigation')]),
      status: Type.Union([Type.Literal('open'), Type.Literal('aborting')]),
    }),
  ]),
  paused: Flag,
  queue: Type.Array(
    Type.Object({
      id: Text,
      text: Text,
      images: Optional(Type.Array(Image)),
      delivery: Type.Union([Type.Literal('steer'), Type.Literal('followUp'), Type.Literal('nextRun')]),
      scheduling: Type.Union([Type.Literal('automatic'), Type.Literal('held')]),
      disposition: Type.Union([Type.Literal('pending'), Type.Literal('handoff')]),
    }),
  ),
});
const Frame = Type.Intersect([Type.Object({ type: Text }), RecordFromPattern(StringKey, Json)], {
  description: 'Discriminated extension presentation frame; selected channel schemas describe package payloads.',
});
const ProtocolEvent = Type.Object({ sequence: NumberValue, frame: Frame });
export const SessionServiceStateSchema = Type.Object({
  snapshot: Type.Object({
    fastMode: Flag,
    locked: Flag,
    // Optional negotiated lifecycle metadata rides as extra keys; preserve the legacy fingerprint.
    lifecycle: Optional(Type.Unsafe<SessionLifecycle>(Lifecycle)),
  }),
  presentation: Optional(
    Type.Object({
      revision: NumberValue,
      dropped: NumberValue,
      resetRevision: Optional(NumberValue),
      events: Type.Array(ProtocolEvent),
      projections: Type.Array(ProtocolEvent),
    }),
  ),
  live: Optional(
    Type.Object({
      phase: Phase,
      message: Optional(
        Type.Object({
          role: Type.Literal('assistant'),
          content: Type.Array(Type.Union([TextPart, ThinkingPart])),
          model: Text,
          timestamp: NumberValue,
        }),
      ),
      tools: RecordFromPattern(
        StringKey,
        Type.Object({
          toolCallId: Text,
          toolName: Text,
          args: Json,
          partialResult: Optional(Type.Object({ content: Type.Array(Content), details: Optional(Json) })),
        }),
      ),
    }),
  ),
});
/** Argument and result schemas of the `po.session` methods; the protocol contract and the API docs both read them. */
export const SessionMethodSchemas = {
  readTranscriptPage: {
    args: Type.Object({
      cursor: Optional(Text),
      direction: Optional(Type.Union([Type.Literal('older'), Type.Literal('newer')])),
      limit: Optional(NumberValue),
      threadId: Optional(Text),
      entryId: Optional(Text),
    }),
    result: Type.Object({
      entries: Type.Array(Json),
      startCursor: Type.Union([Text, Type.Null()]),
      endCursor: Type.Union([Text, Type.Null()]),
      olderCursor: Type.Union([Text, Type.Null()]),
      newerCursor: Type.Union([Text, Type.Null()]),
      generation: NumberValue,
      revision: NumberValue,
      context: Type.Array(Json),
    }),
  },
  prompt: { args: Type.Union([Text, promptMessage(Message.properties)]) },
  steer: { args: Type.Union([Text, Message]) },
  abort: {},
  abortOperation: { args: Type.Object({ operationId: Text }) },
  setModel: { args: Model },
  setThinking: { args: Thinking },
  setFastMode: { args: Flag },
  setAgentLock: { args: Flag },
  followUp: { args: Message },
  enqueueAutomatic: { args: Message, result: Type.Object({ id: Text }) },
  removeQueued: {
    args: Type.Object({ id: Text }),
    result: Type.Union([
      Type.Literal('removed'),
      Type.Literal('in_flight'),
      Type.Literal('already_consumed'),
      Type.Literal('not_found'),
    ]),
  },
  promoteQueued: {
    args: Type.Object({ id: Text, operationId: Optional(Text) }),
    result: Type.Union([
      Type.Literal('promoted'),
      Type.Literal('in_flight'),
      Type.Literal('target_changed'),
      Type.Literal('not_found'),
    ]),
  },
  resumeQueue: {},
  clearQueue: { result: Type.Object({ steering: Strings, followUp: Strings }) },
  rewind: {
    args: Type.Object({
      itemId: Text,
      summarize: Optional(Flag),
      customInstructions: Optional(Text),
      replaceInstructions: Optional(Flag),
      label: Optional(Text),
    }),
    result: Type.Object({
      editorText: Optional(Text),
      cancelled: Flag,
      aborted: Optional(Flag),
      summaryEntry: Optional(
        Type.Object({
          id: Text,
          parentId: Type.Union([Text, Type.Null()]),
          timestamp: Text,
          fromId: Text,
          summary: Text,
          details: Optional(Json),
          usage: Optional(Usage),
          fromHook: Optional(Flag),
        }),
      ),
    }),
  },
  extensionUiResponse: {
    args: Type.Union([
      Type.Object({ id: Text, value: Text }),
      Type.Object({ id: Text, confirmed: Flag }),
      Type.Object({ id: Text, cancelled: Type.Literal(true) }),
    ]),
  },
  getState: {
    result: Type.Object({
      model: Optional(Model),
      thinkingLevel: Thinking,
      fastMode: Flag,
      agentLocked: Optional(Flag),
      isStreaming: Flag,
      isCompacting: Flag,
      steeringMode: Type.Union([Type.Literal('all'), Type.Literal('one-at-a-time')]),
      followUpMode: Type.Union([Type.Literal('all'), Type.Literal('one-at-a-time')]),
      sessionId: Text,
      sessionName: Optional(Text),
      autoCompactionEnabled: Flag,
      messageCount: NumberValue,
      pendingMessageCount: NumberValue,
      operationId: Optional(Text),
      executionStatus: Optional(Type.Union([Type.Literal('open'), Type.Literal('aborting')])),
      queuePaused: Optional(Flag),
      queueRevision: Optional(NumberValue),
    }),
  },
  getSessionStats: {
    // costBreakdown rides as optional metadata outside the pinned po.session@1 fingerprint.
    result: Type.Unsafe<SessionStats>(
      Type.Object({
        sessionId: Text,
        totalMessages: NumberValue,
        tokens: Usage,
        cost: NumberValue,
        contextUsage: Optional(
          Type.Object({ tokens: NullableNumber, contextWindow: NumberValue, percent: NullableNumber }),
        ),
      }),
    ),
  },
  getCommands: {
    result: Type.Array(
      Type.Object({
        name: Text,
        description: Optional(Text),
        source: Type.Union([Type.Literal('extension'), Type.Literal('prompt'), Type.Literal('skill')]),
        sourceInfo: Optional(
          Type.Object({
            path: Text,
            source: Text,
            scope: Type.Union([Type.Literal('user'), Type.Literal('project'), Type.Literal('temporary')]),
            origin: Type.Union([Type.Literal('package'), Type.Literal('top-level')]),
            baseDir: Optional(Text),
          }),
        ),
      }),
    ),
  },
  getAvailableModels: { result: Type.Array(Model) },
  getAvailableThinkingLevels: { result: Type.Array(Thinking) },
  compact: {
    args: Type.Object({
      customInstructions: Optional(Text),
      clear: Optional(Flag),
      waitFor: Optional(Type.Union([Type.Literal('accepted'), Type.Literal('completed')])),
      commandId: Optional(Text),
    }),
    result: Json,
  },
  setName: { args: Text },
  setGroups: { args: Type.Array(Text) },
};
const Cursor = Type.Union([Text, Type.Null()]);
const GroupedTranscriptItem = Type.Union([
  Type.Object({ kind: Type.Literal('entry'), entry: Json }),
  Type.Object({
    kind: Type.Literal('activity'),
    id: Text,
    records: Type.Array(Json),
    calls: Type.Array(Type.Object({ toolCallId: Text, callEntryId: Optional(Text), resultEntryId: Optional(Text) })),
    continuesOlder: Flag,
    continuesNewer: Flag,
  }),
]);
/** `po.session.transcript` methods. Separate from `po.session` so its pinned fingerprint never moves. */
export const SessionTranscriptMethodSchemas = {
  readGroupedTranscriptPage: {
    args: Type.Object({
      cursor: Optional(Type.String({ minLength: 1 })),
      direction: Optional(Type.Union([Type.Literal('older'), Type.Literal('newer')])),
      limit: Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }),
    result: Type.Object({
      items: Type.Array(GroupedTranscriptItem),
      startCursor: Cursor,
      endCursor: Cursor,
      olderCursor: Cursor,
      newerCursor: Cursor,
      generation: NumberValue,
      revision: NumberValue,
      context: Type.Array(Json),
    }),
  },
};
export { SessionHistoryMethodSchemas } from './sessionHistoryMethods';
const ErrorSchema = Type.Object({ code: Text, message: Text });
const documented = (
  id: string,
  service: string,
  member: string,
  direction: PoSocketContract['direction'],
  input: TSchema,
  description: string,
): PoSocketContract => ({
  id,
  scope: service === 'po.hub' ? 'host' : 'session',
  service,
  member,
  direction,
  kind: direction === 'server-to-client' ? 'state' : 'method',
  input,
  ...(direction === 'server-to-client' ? {} : { errors: ErrorSchema }),
  description,
});
// Separate schemas keep the po.session@1 contract and fingerprint intact.
const requestId = Type.String({ minLength: 1, maxLength: 256 });
const revision = Type.Integer({ minimum: 0 });
const revisions = RecordFromPattern(StringKey, revision);
const winners = Optional(RecordFromPattern(StringKey, Type.Object({ requestId, revision })));
const switchAdmission = Type.Object({
  id: Text,
  status: Type.Union([Type.Literal('accepted'), Type.Literal('unchanged')]),
  disposition: Type.Union([
    Type.Literal('started'),
    Type.Literal('queued'),
    Type.Literal('joined'),
    Type.Literal('unchanged'),
  ]),
  winners,
  revisions,
});
const retry = Type.Object({ id: Text, requestId, withoutCompaction: Optional(Flag) }, { additionalProperties: false });
export const TargetedSteer = Type.Object({
  ...Message.properties,
  requestId,
  targetOperationId: Type.String({ minLength: 1 }),
  displayedRevisions: Optional(revisions),
});
const interactive = Type.Object({ ...Message.properties, displayedRevisions: revisions });
export const SessionSwitchMethods = {
  setModelSettings: {
    args: Type.Object({ requestId, model: Optional(Model), thinkingLevel: Optional(Thinking), fast: Optional(Flag) }),
    result: switchAdmission,
  },
  retry: { args: retry, result: switchAdmission },
  dismiss: { args: Type.Object({ id: Text, requestId }), result: switchAdmission },
  outcome: {
    args: Type.Object({ requestId }),
    result: Type.Union([
      Type.Null(),
      Type.Object({
        id: Text,
        requestId,
        winners,
        reason: Optional(Text),
        status: Type.Union([
          Type.Literal('accepted'),
          Type.Literal('queued'),
          Type.Literal('joined'),
          Type.Literal('unchanged'),
          Type.Literal('superseded'),
          Type.Literal('rejected'),
        ]),
      }),
    ]),
  },
  revisions: { result: revisions },
  modelCapabilities: { args: Model, result: Type.Object({ thinkingLevels: Type.Array(Thinking), fast: Flag }) },
  prompt: { args: promptMessage(interactive.properties) },
  steer: { args: interactive },
  followUp: { args: interactive },
  enqueueAutomatic: { args: interactive, result: SessionMethodSchemas.enqueueAutomatic.result },
  promoteQueued: {
    args: Type.Object({ id: Text, operationId: Optional(Text), displayedRevisions: revisions }),
    result: SessionMethodSchemas.promoteQueued.result,
  },
  confirmQueued: { args: Type.Object({ id: Text, displayedRevisions: revisions }) },
} satisfies Record<string, PoMethodSchemas>;

export const sessionSocketContracts: PoSocketContract[] = [
  ...Object.entries<PoMethodSchemas>(SessionSwitchMethods).map(([member, { args, result }]): PoSocketContract => ({
    id: 'session.switch.' + member,
    scope: 'session',
    service: 'po.session.switch',
    member,
    direction: 'client-to-server',
    kind: 'method',
    description: 'Negotiated session settings and revision-aware messages: ' + member + '.',
    input: Type.Tuple(args === undefined ? [] : ([args] as TSchema[])),
    ...(result === undefined ? {} : { output: result }),
    errors: ErrorSchema,
  })),
  ...Object.entries<PoMethodSchemas>(SessionMethodSchemas).map(([member, { args, result }]): PoSocketContract => ({
    id: `session.${member}`,
    scope: 'session',
    service: 'po.session',
    member,
    direction: 'client-to-server',
    kind: 'method',
    description: `Session ${member}. The protocol call carries the argument; a void result is null.`,
    input: Type.Tuple(args === undefined ? [] : ([args] as TSchema[])),
    ...(result === undefined ? {} : { output: result }),
    errors: ErrorSchema,
  })),
  ...Object.entries<PoMethodSchemas>(SessionTranscriptMethodSchemas).map(
    ([member, { args, result }]): PoSocketContract => ({
      id: `session.transcript.${member}`,
      scope: 'session',
      service: 'po.session.transcript',
      member,
      direction: 'client-to-server',
      kind: 'method',
      description: 'One page of saved records grouped into whole tool activity runs, bounded like readTranscriptPage.',
      input: Type.Tuple(args === undefined ? [] : ([args] as TSchema[])),
      ...(result === undefined ? {} : { output: result }),
      errors: ErrorSchema,
    }),
  ),
  ...Object.entries<PoMethodSchemas>(SessionHistoryMethodSchemas).map(
    ([member, { args, result }]): PoSocketContract => ({
      id: `session.history.${member}`,
      scope: 'session',
      service: 'po.session.history',
      member,
      direction: 'client-to-server',
      kind: 'method',
      description: 'Turn-aligned transcript items, and the omitted records of a cut activity run.',
      input: Type.Tuple(args === undefined ? [] : ([args] as TSchema[])),
      ...(result === undefined ? {} : { output: result }),
      errors: ErrorSchema,
    }),
  ),
  documented(
    'session.state',
    'po.session',
    'state',
    'server-to-client',
    SessionServiceStateSchema,
    'The `state` member of `po.session`, as the Po protocol client follows it.',
  ),
  documented(
    'hub.state',
    'po.hub',
    'state',
    'server-to-client',
    PoHubStateSchema,
    'Sessions and workspaces this connection may see, and notices it has not acknowledged.',
  ),
  documented(
    'thread.frame',
    'po.thread',
    'frame',
    'server-to-client',
    PoThreadFrameSchema,
    'The latest frame of one child thread: transcript_state while it runs, transcript_ready once finished.',
  ),
  documented(
    'channels.latest',
    'po.channels',
    'latest',
    'server-to-client',
    PoChannelsStateSchema,
    'The latest payload of each extension channel frame type for one session.',
  ),
  documented(
    'channels.receive',
    'po.channels',
    'receive',
    'client-to-server',
    Type.Tuple([ChannelFrameSchema]),
    'Send one extension channel frame to the session.',
  ),
];

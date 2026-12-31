import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { Struct } from 'effect';
import { RecordFromPattern, StringKey, Type, type Static } from 'typebox';

import type { HomeSnapshot } from './home';
import { NativeCompositionSchema, SessionSummarySchema, WorkspaceSchema } from './httpApiContracts';
import { PoPluginWireCallSchema } from './pluginProtocol';
import type { JsonValue } from './sessionProtocol';

const Text = Type.String();
const Json = Type.Unsafe<JsonValue>({});

/** A live session frame every hub client needs (notification entries and agent dialogs) until it is acknowledged. */
export const HubNoticeSchema = Type.Object({ id: Text, sessionId: Text, frame: RecordFromPattern(StringKey, Json) });
export type HubNotice = Static<typeof HubNoticeSchema>;
/**
 * Native UI delivery, bot settings and assistant identity are not part of the pinned po.hub@1 wire shape. Changing that
 * shape refuses every installed client, so `identity`, `pendingAsks`, `workflowStep` and `workflows` ride as optional extra keys that older clients
 * ignore. A new `SessionSummarySchema` field must be omitted here and added to `HubSessionView` the same way.
 * `backgroundWorkActive` keeps its pinned optional boolean shape here; explicit unknown rides as `backgroundWorkUnknown: true`.
 */
export const HubSessionSchema = Type.Object({
  // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
  ...Struct.omit(SessionSummarySchema.properties, [
    // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
    'bot',
    'botRevision',
    'identity',
    'pendingAsks',
    'workflowStep',
    'workflows',
    'backgroundWorkActive',
  ]),
  backgroundWorkActive: Type.Optional(Type.Boolean()),
  nativeComposition: Type.Optional(Type.Object(Struct.omit(NativeCompositionSchema.properties, ['uiEntry']))),
});
// Written out: naming the summary schema here would pull most of po-core into every sessionProtocol consumer's types.
export type HubSessionView = Static<typeof HubSessionSchema> & {
  identity?: { personaName?: string; position?: { id: string; title: string } };
  pendingAsks?: Record<string, number>;
  /** The run and job a workflow step session works on; omitted for other sessions and by older hosts. */
  workflowStep?: { runId: string; workflow: string; job: string; step: string; parentJob?: string };
  /** Unfinished workflow runs of this session; omitted when none and by older hosts. */
  workflows?: { runId: string; name: string; state: 'running' | 'paused' | 'waiting'; job?: string }[];
  /** Present and true when backgroundWorkActive is explicitly unknown; omitted when reported or on older hosts. */
  backgroundWorkUnknown?: true;
};
/** Instructions are HTTP-only so existing po.hub@1 clients keep the same wire contract. */
export const HubWorkspaceSchema = Type.Object(Struct.omit(WorkspaceSchema.properties, ['instructions']));
export type HubWorkspaceView = Static<typeof HubWorkspaceSchema>;

/** Per shared mount (`global` on the wire for the host, `workspace:<id>`), a counter that rises when its plugin composition changes. */
export const HubCompositionsSchema = RecordFromPattern(StringKey, Type.Integer({ minimum: 0 }));

const HubState = {
  sessions: RecordFromPattern(StringKey, HubSessionSchema),
  workspaces: RecordFromPattern(StringKey, HubWorkspaceSchema),
  pending: Type.Array(HubNoticeSchema),
  compositions: HubCompositionsSchema,
};
export const PoHubStateSchema = Type.Object(HubState);

/** What one connection may see: its sessions, its workspaces, and the notices it has not acknowledged. */
export const PoHubContract = definePoContract('po.hub', {
  version: 1,
  params: {},
  state: HubState,
  methods: {
    readHome: {
      args: Type.Object({
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1 })),
        source: Type.Optional(Text),
        workspaceId: Type.Optional(Text),
      }),
      result: Type.Unsafe<HomeSnapshot>({}),
    },
    invoke: { args: PoPluginWireCallSchema, result: Json },
    ackNotice: { args: Type.Object({ id: Text }) },
  },
});

export type HubRef = PoRef<typeof PoHubContract>;

/**
 * Per topic (`global:<name>` on the wire for the host, `workspace:<id>:<name>`), a counter the host raises when that data changes, so a
 * client fetches it again instead of polling. A separate contract: a host without it leaves clients on
 * fetch-on-open rather than refusing the whole hub as out of date.
 */
export const HubRevisionsSchema = RecordFromPattern(StringKey, Type.Integer({ minimum: 0 }));

export const PoHubRevisionsContract = definePoContract('po.hub.revisions', {
  version: 1,
  params: {},
  state: { revisions: HubRevisionsSchema },
  methods: {},
});

export type HubRevisionsRef = PoRef<typeof PoHubRevisionsContract>;

/** Caller-specific UI permissions. Separate so existing po.hub@1 schemas remain unchanged. */
export const PoHubAccessContract = definePoContract('po.hub.access', {
  version: 1,
  params: {},
  state: { interact: RecordFromPattern(StringKey, Type.Boolean()) },
  methods: {},
});

/** Optional host-to-sandbox bot metadata. The fixed hub feed connects without this contract. */
// po-assistant-terminology: ignore - po.hub.bot-settings is the fenced contract id
export const PoHubAssistantSettingsContract = definePoContract('po.hub.bot-settings', {
  version: 1,
  params: {},
  state: {
    // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
    settings: RecordFromPattern(
      StringKey,
      Type.Object(Struct.pick(SessionSummarySchema.properties, ['bot', 'botRevision'])),
    ),
  },
  methods: {},
});
export type HubAssistantSettingsRef = PoRef<typeof PoHubAssistantSettingsContract>;

/** Optional, caller-authorized startup state. Kept outside the pinned po.hub@1 shape. */
export const HubLifecycleSnapshotSchema = Type.Object({
  sessionId: Text,
  state: Type.Union([
    Type.Literal('dormant'),
    Type.Literal('opening'),
    Type.Literal('waiting_profile'),
    Type.Literal('waiting_provider'),
    Type.Literal('waiting_plugin'),
    Type.Literal('ready'),
    Type.Literal('stopping'),
    Type.Literal('failed'),
    Type.Literal('paused'),
    Type.Literal('removed'),
  ]),
  since: Text,
  attemptId: Type.Integer({ minimum: 0 }),
  trigger: Type.Optional(
    Type.Union([Type.Literal('create'), Type.Literal('boot'), Type.Literal('wake'), Type.Literal('retry')]),
  ),
  reason: Type.Optional(
    Type.Union([
      Type.Literal('profile_timeout'),
      Type.Literal('recovery_timeout'),
      Type.Literal('profile_source_failed'),
      Type.Literal('profile_changed'),
      Type.Literal('provider_not_ready'),
      Type.Literal('plugin_not_ready'),
      Type.Literal('profile_missing'),
      Type.Literal('profile_not_applied'),
      Type.Literal('open_failed'),
      Type.Literal('stop_failed'),
    ]),
  ),
});
export type HubLifecycleSnapshot = Static<typeof HubLifecycleSnapshotSchema>;

export const PoHubLifecycleContract = definePoContract('po.hub.lifecycle', {
  version: 1,
  params: {},
  state: { sessions: RecordFromPattern(StringKey, HubLifecycleSnapshotSchema) },
  methods: {},
});

/** Optional notification delivery acknowledgement contract. Kept outside the pinned po.hub@1 shape. */
export const PoHubNotificationsContract = definePoContract('po.hub.notifications', {
  version: 1,
  params: {},
  state: {},
  methods: {
    ackNotificationDelivery: {
      args: Type.Object({
        sessionId: Text,
        eventKey: Text,
      }),
    },
  },
});
export type HubNotificationsRef = PoRef<typeof PoHubNotificationsContract>;

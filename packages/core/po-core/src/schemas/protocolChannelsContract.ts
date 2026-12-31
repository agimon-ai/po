import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { RecordFromPattern, StringKey, Type } from 'typebox';

import type { JsonValue } from './sessionProtocol';

const Json = Type.Unsafe<JsonValue>({});

export const ChannelFrameSchema = Type.Object({ type: Type.String({ minLength: 1 }), payload: Json });
/** Latest payload per extension channel frame type. */
export const PoChannelsStateSchema = RecordFromPattern(StringKey, Json);

/** A session's extension channels as seen by one connection. */
export const PoChannelsContract = definePoContract('po.channels', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: { latest: PoChannelsStateSchema },
  methods: { receive: { args: ChannelFrameSchema } },
});

export type ChannelsRef = PoRef<typeof PoChannelsContract>;

/** Bounded canonical channel selection sidecar for visibility-gated Activity feeds. */
export const PoChannelsSelectContract = definePoContract('po.channels.select', {
  version: 1,
  params: {
    sessionId: Type.String({ minLength: 1 }),
    types: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64 }),
  },
  state: { latest: PoChannelsStateSchema },
  methods: { receive: { args: ChannelFrameSchema } },
});

export type ChannelsSelectRef = PoRef<typeof PoChannelsSelectContract>;

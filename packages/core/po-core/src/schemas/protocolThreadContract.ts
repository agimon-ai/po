import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { RecordFromPattern, StringKey, Type } from 'typebox';

import type { JsonValue } from './sessionProtocol';

/** The thread's latest frame: `transcript_state` while its child runs, `transcript_ready` once it has finished. */
export const PoThreadFrameSchema = Type.Union([
  Type.Null(),
  Type.Intersect([Type.Object({ type: Type.String() }), RecordFromPattern(StringKey, Type.Unsafe<JsonValue>({}))]),
]);

/** One child thread of a session, followed only while someone holds it. */
export const PoThreadContract = definePoContract('po.thread', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }), threadId: Type.String({ minLength: 1 }) },
  state: { frame: PoThreadFrameSchema },
  methods: {},
});

export type ThreadRef = PoRef<typeof PoThreadContract>;

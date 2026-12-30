import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { Type } from 'typebox';

import {
  SessionSwitchMethods,
  TargetedSteer,
  SessionMethodSchemas,
  SessionServiceStateSchema,
  SessionTranscriptMethodSchemas,
  SessionHistoryMethodSchemas,
} from './sessionApiContracts';

/** One live session. `alive` turns false when the runtime behind the object exits. */
export const PoSessionContract = definePoContract('po.session', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  // state is null until the runtime behind the object has projected its first state.
  state: { state: Type.Union([Type.Null(), SessionServiceStateSchema]), alive: Type.Boolean() },
  methods: SessionMethodSchemas,
});

export type SessionRef = PoRef<typeof PoSessionContract>;

/** A separate capability so a legacy host cannot ignore the run fence. */
export const PoSessionTargetedSteerContract = definePoContract('po.session.targetedSteer', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: {},
  methods: { steer: { args: TargetedSteer } },
});
export type SessionTargetedSteerRef = PoRef<typeof PoSessionTargetedSteerContract>;

/** Read-only grouped history for one session. A host without it is refused, and clients fall back to flat pages. */
export const PoSessionTranscriptContract = definePoContract('po.session.transcript', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: {},
  methods: SessionTranscriptMethodSchemas,
});

export type SessionTranscriptRef = PoRef<typeof PoSessionTranscriptContract>;

/** Turn-aligned item history for one session. A host without it is refused, and clients fall back to grouped pages. */
export const PoSessionHistoryContract = definePoContract('po.session.history', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: {},
  methods: SessionHistoryMethodSchemas,
});

export type SessionHistoryRef = PoRef<typeof PoSessionHistoryContract>;

/** Optional sidecar. A missing contract leaves the original session usable. */
export const PoSessionSwitchContract = definePoContract('po.session.switch', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: {},
  methods: SessionSwitchMethods,
});
export type SessionSwitchRef = PoRef<typeof PoSessionSwitchContract>;

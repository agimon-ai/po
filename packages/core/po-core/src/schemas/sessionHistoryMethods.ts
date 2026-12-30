import { Type } from 'typebox';

import type { JsonValue } from './sessionProtocol';

const Text = Type.String();
const NumberValue = Type.Number();
const Flag = Type.Boolean();
const Json = Type.Unsafe<JsonValue>(
  Type.Unknown({
    description:
      'Strict JSON application value supplied by the active tool, journal entry, or extension; validated by the Pi codec.',
  }),
);
const Optional = Type.Optional;
const Strings = Type.Array(Text);
const Cursor = Type.Union([Text, Type.Null()]);
const Direction = Type.Union([Type.Literal('older'), Type.Literal('newer')]);
const HistoryToolCallLink = Type.Object({
  toolCallId: Text,
  callEntryId: Optional(Text),
  resultEntryId: Optional(Text),
  ordinal: Optional(Type.Integer({ minimum: 0 })),
});
const HistoryItem = Type.Union([
  Type.Object({ kind: Type.Literal('entry'), entry: Json }),
  Type.Object({
    kind: Type.Literal('activity'),
    id: Text,
    head: Optional(Type.Array(Json)),
    gap: Optional(
      Type.Object({ groupCursor: Type.String({ minLength: 1 }), omittedCalls: Type.Integer({ minimum: 0 }) }),
    ),
    records: Type.Array(Json),
    calls: Type.Array(HistoryToolCallLink),
    ordinalBase: Type.Union([Type.Literal('start'), Type.Literal('unknown')]),
    totals: Optional(
      Type.Object({
        calls: Type.Integer({ minimum: 0 }),
        failed: Type.Integer({ minimum: 0 }),
        names: Strings,
        complete: Flag,
      }),
    ),
  }),
]);
/** `po.session.history` methods: turn-aligned item pages and on-demand activity runs. A sidecar so older contracts never move. */
export const SessionHistoryMethodSchemas = {
  readTranscriptItems: {
    args: Type.Object({
      cursor: Optional(Type.String({ minLength: 1 })),
      direction: Optional(Direction),
      items: Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    result: Type.Object({
      items: Type.Array(HistoryItem),
      turnHead: Optional(Type.Array(HistoryItem)),
      turnHeadMissing: Optional(Flag),
      turnAligned: Flag,
      startCursor: Cursor,
      endCursor: Cursor,
      olderCursor: Cursor,
      newerCursor: Cursor,
      generation: NumberValue,
      revision: NumberValue,
      context: Type.Array(Json),
    }),
  },
  readActivityRun: {
    args: Type.Object({
      groupCursor: Type.String({ minLength: 1 }),
      direction: Optional(Direction),
      limit: Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }),
    result: Type.Object({
      records: Type.Array(Json),
      calls: Type.Array(HistoryToolCallLink),
      olderCursor: Cursor,
      newerCursor: Cursor,
    }),
  },
};

// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs codex-api/src/search.rs SearchCommands: closed objects and size bounds added.

import { type Static, type TSchema, Type } from 'typebox';

const MAX_TEXT = 2048;
const MAX_OPERATIONS = 10;

const text = (description?: string) => Type.String({ maxLength: MAX_TEXT, description });
const count = (description?: string) => Type.Integer({ minimum: 0, description });
const closed = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const operations = <T extends TSchema>(item: T, description: string | undefined, maxItems = MAX_OPERATIONS) =>
  Type.Optional(Type.Array(item, { maxItems, description }));
const oneOf = <const T extends readonly string[]>(values: T, description?: string) =>
  Type.Union(
    values.map((value) => Type.Literal(value)),
    { description },
  );

const SearchQuery = closed({
  q: text(),
  recency: Type.Optional(count('Only results from the last N days.')),
  domains: Type.Optional(
    Type.Array(Type.String({ maxLength: 253 }), {
      maxItems: 20,
      description: 'Restrict to these domains.',
    }),
  ),
});

export const WebRunParamsSchema = Type.Object(
  {
    search_query: operations(SearchQuery, undefined, 4),
    image_query: operations(SearchQuery, undefined, 4),
    open: operations(
      closed({
        ref_id: text('Reference id or URL.'),
        lineno: Type.Optional(count()),
      }),
      undefined,
    ),
    click: operations(
      closed({
        ref_id: text('Reference id of the opened page.'),
        id: count('Numbered link id.'),
      }),
      undefined,
    ),
    find: operations(closed({ ref_id: text(), pattern: text() }), undefined),
    screenshot: operations(closed({ ref_id: text(), pageno: count('Zero-indexed PDF page.') }), 'PDF pages only.'),
    finance: operations(
      closed({
        ticker: text(),
        type: oneOf(['equity', 'fund', 'crypto', 'index']),
        market: Type.Optional(text('ISO 3166-1 alpha-3 country code, "OTC", or "" for cryptocurrency.')),
      }),
      undefined,
    ),
    weather: operations(
      closed({
        location: text('"Country, Area, City".'),
        start: Type.Optional(text('YYYY-MM-DD, default today.')),
        duration: Type.Optional(count('Days, default 7.')),
      }),
      undefined,
    ),
    sports: operations(
      closed({
        tool: Type.Optional(oneOf(['sports'])),
        fn: oneOf(['schedule', 'standings']),
        league: oneOf(['nba', 'wnba', 'nfl', 'nhl', 'mlb', 'epl', 'ncaamb', 'ncaawb', 'ipl']),
        team: Type.Optional(text('3 or 4 letter broadcast alias, e.g. GSW.')),
        opponent: Type.Optional(text()),
        date_from: Type.Optional(text('YYYY-MM-DD.')),
        date_to: Type.Optional(text('YYYY-MM-DD.')),
        num_games: Type.Optional(count()),
        locale: Type.Optional(text()),
      }),
      undefined,
    ),
    time: operations(closed({ utc_offset: text('Like "+03:00".') }), undefined),
    response_length: Type.Optional(oneOf(['short', 'medium', 'long'])),
  },
  { additionalProperties: false, minProperties: 1 },
);

export type WebRunParams = Static<typeof WebRunParamsSchema>;

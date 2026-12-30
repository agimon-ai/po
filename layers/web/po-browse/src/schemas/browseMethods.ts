import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

import { browseMethodService } from '../types/webBrowseActivity';

const Address = { service: browseMethodService, scope: 'session', direction: 'client-to-server' } as const;
const TabId = Type.String({ minLength: 3, maxLength: 256 });

const FrameSeq = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/**
 * One frame of a tab this session owns, as a data URL. With `since`, a frame
 * that is still current answers `unchanged` instead of the image.
 */
export const browseFrameMethod = definePoPluginMethod({
  ...Address,
  method: 'frame',
  input: Type.Object({ tabId: TabId, since: Type.Optional(FrameSeq) }, { additionalProperties: false }),
  output: Type.Union([
    Type.Object({ state: Type.Literal('ok'), src: Type.String(), seq: Type.Optional(FrameSeq) }),
    Type.Object({ state: Type.Literal('unchanged'), seq: FrameSeq }),
    Type.Object({ state: Type.Literal('closed') }),
    Type.Object({ state: Type.Literal('timeout') }),
    Type.Object({ state: Type.Literal('error') }),
  ]),
});

/** Saves a PNG of a tab under the session's .tmp/po-browse and returns its cwd-relative path. */
export const browseSnapshotMethod = definePoPluginMethod({
  ...Address,
  method: 'snapshot',
  input: Type.Object(
    {
      tabId: TabId,
      identity: Type.String({ minLength: 1, maxLength: 256 }),
      host: Type.String({ maxLength: 256 }),
    },
    { additionalProperties: false },
  ),
  output: Type.Union([
    Type.Object({ ok: Type.Literal(true), path: Type.String() }),
    Type.Object({ ok: Type.Literal(false), message: Type.String() }),
  ]),
});

/**
 * Closes tabs this session owns. Closing a browser sends all of its tabs, so a browser
 * shared with another session keeps that session's tabs, and its identity id, so the dock
 * stops showing it as asleep until Po uses it again. Answers how many tabs closed.
 */
export const browseCloseMethod = definePoPluginMethod({
  ...Address,
  method: 'close',
  input: Type.Object(
    {
      tabIds: Type.Array(TabId, { maxItems: 100 }),
      identityIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 100 })),
    },
    { additionalProperties: false },
  ),
  output: Type.Object({ closed: Type.Integer({ minimum: 0 }) }),
});

const Unit = Type.Number({ minimum: 0, maximum: 1 });
const Delta = Type.Number({ minimum: -5000, maximum: 5000 });

/**
 * One input from the person on a tab this session owns, with points normalized to its viewport.
 * Printable characters arrive as `type`; `key` takes only the named keys browse-tool allows.
 */
export const browseInteractMethod = definePoPluginMethod({
  ...Address,
  method: 'interact',
  input: Type.Object(
    {
      tabId: TabId,
      action: Type.Union([
        Type.Object(
          { kind: Type.Union([Type.Literal('click'), Type.Literal('dblclick')]), x: Unit, y: Unit },
          { additionalProperties: false },
        ),
        Type.Object(
          { kind: Type.Literal('wheel'), x: Unit, y: Unit, deltaX: Delta, deltaY: Delta },
          { additionalProperties: false },
        ),
        Type.Object(
          { kind: Type.Literal('key'), key: Type.String({ minLength: 1, maxLength: 32 }) },
          { additionalProperties: false },
        ),
        Type.Object(
          { kind: Type.Literal('type'), text: Type.String({ minLength: 1, maxLength: 1000 }) },
          { additionalProperties: false },
        ),
        Type.Object(
          { kind: Type.Union([Type.Literal('back'), Type.Literal('forward'), Type.Literal('reload')]) },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  output: Type.Object({
    state: Type.Union([
      Type.Literal('ok'),
      Type.Literal('closed'),
      Type.Literal('unsupported'),
      Type.Literal('locked'),
      Type.Literal('invalid'),
      Type.Literal('error'),
    ]),
  }),
});

const ProfileName = Type.String({ minLength: 1, maxLength: 256 });
const Outcome = Type.Union([
  Type.Object({ ok: Type.Literal(true) }),
  Type.Object({ ok: Type.Literal(false), message: Type.String() }),
]);

/** Saves a profile browser's logins and closes it, so the dock shows it asleep with its tabs. */
export const browseSleepMethod = definePoPluginMethod({
  ...Address,
  method: 'sleep',
  input: Type.Object({ profileName: ProfileName }, { additionalProperties: false }),
  output: Outcome,
});

/**
 * Opens a profile browser with or without a window. A live one reopens the tabs it held; an asleep
 * one reopens `urls`, the tabs the dock remembers for it.
 */
export const browseRelaunchMethod = definePoPluginMethod({
  ...Address,
  method: 'relaunch',
  input: Type.Object(
    {
      profileName: ProfileName,
      headless: Type.Boolean(),
      urls: Type.Array(Type.String({ pattern: '^https?://', maxLength: 2048 }), { maxItems: 20 }),
    },
    { additionalProperties: false },
  ),
  output: Outcome,
});

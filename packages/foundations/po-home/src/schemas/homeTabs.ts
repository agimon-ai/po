import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type, type Static } from 'typebox';

const strict = { additionalProperties: false };
const slug = Type.String({ minLength: 1, maxLength: 48, pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' });
const title = Type.String({ minLength: 1, maxLength: 60, pattern: '\\S' });
const line = Type.String({ minLength: 1, maxLength: 200 });
const short = Type.String({ minLength: 1, maxLength: 40 });

/** Data only. Po draws every widget, so an assistant never supplies markup, links or code. */
export const WidgetContent = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String({ minLength: 1, maxLength: 2000 }) }, strict),
  Type.Object(
    {
      type: Type.Literal('list'),
      rows: Type.Array(
        Type.Object(
          { title: line, detail: Type.Optional(line), agent: Type.Optional(short), at: Type.Optional(short) },
          strict,
        ),
        { maxItems: 20 },
      ),
    },
    strict,
  ),
  Type.Object(
    { type: Type.Literal('progress'), label: line, percent: Type.Number({ minimum: 0, maximum: 100 }) },
    strict,
  ),
  Type.Object(
    {
      type: Type.Literal('stats'),
      stats: Type.Array(Type.Object({ label: short, value: short }, strict), { minItems: 1, maxItems: 8 }),
    },
    strict,
  ),
]);

const column = Type.Union([Type.Literal('main'), Type.Literal('side')]);
const requestedBy = Type.Union([Type.Literal('person'), Type.Literal('assistant')]);
const position = Type.Integer({ minimum: 0, maximum: 100 });

export const AddTab = Type.Object({ id: slug, title, requestedBy: Type.Optional(requestedBy) }, strict);
export const UpdateTab = Type.Object(
  { tabId: slug, title: Type.Optional(title), position: Type.Optional(position) },
  strict,
);
export const PutWidget = Type.Object(
  {
    tabId: slug,
    id: slug,
    title,
    column: Type.Optional(column),
    position: Type.Optional(position),
    content: WidgetContent,
  },
  strict,
);
export const RemoveWidget = Type.Object({ tabId: slug, id: slug }, strict);
export const RemoveTab = Type.Object({ tabId: slug }, strict);
/** What the person saw when they approved. A changed tab needs a fresh request. */
export const ApprovedRemoveTab = Type.Object({ tabId: slug, seen: Type.String({ minLength: 1 }) }, strict);

const Widget = Type.Object(
  {
    id: Type.String(),
    title: Type.String(),
    column,
    content: WidgetContent,
    updatedAt: Type.Number(),
    /** Absent once the session that filled the widget is gone. */
    updatedBy: Type.Optional(Type.String()),
  },
  strict,
);
const Tab = Type.Object({ id: Type.String(), title: Type.String(), requestedBy, widgets: Type.Array(Widget) }, strict);
const Snapshot = Type.Object(
  { coverage: Type.Union([Type.Literal('ready'), Type.Literal('unavailable')]), tabs: Type.Array(Tab) },
  strict,
);

export type HomeWidgetContent = Static<typeof WidgetContent>;
export type HomeTabsSnapshot = Static<typeof Snapshot>;
export type AddTabInput = Static<typeof AddTab>;
export type UpdateTabInput = Static<typeof UpdateTab>;
export type PutWidgetInput = Static<typeof PutWidget>;
export type RemoveWidgetInput = Static<typeof RemoveWidget>;

/** The tabs after Today. Today is built in, so clients always draw it first themselves. */
export const snapshotMethod = definePoPluginMethod({
  service: 'home.tabs',
  method: 'snapshot',
  scope: 'host',
  direction: 'client-to-server',
  input: Type.Object({}, strict),
  output: Snapshot,
});

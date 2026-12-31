import { Option, Schema } from 'effect';
import { type Static, Type } from 'typebox';

const closed = { additionalProperties: false } as const;
const nonBlank = Type.String({ pattern: '\\S' });
const field = (description: string) => Type.String({ pattern: '\\S', description });
export const ActorAction = Type.Object(
  {
    kind: field('Operation before the colon in an offered action.'),
    elementRef: Type.Optional(
      field('Exact alias after the colon, e.g. e1_2. Never a label. Omit for launch or recording.'),
    ),
    app: Type.Optional(field('Launch only: exact app name or bundle ID.')),
    text: Type.Optional(field('Type only: literal text for the empty focused field.')),
    key: Type.Optional(field('Key press only: use an offered key.')),
    direction: Type.Optional(field('Scroll only: up, down, left or right.')),
    amount: Type.Optional(field('Scroll only: line or page.')),
    action: Type.Optional(field('Perform only: exact offered AX action.')),
    value: Type.Optional(field('Set_value or select only: literal field value or choice.')),
    asked: Type.Optional(
      field('Check, uncheck and toggle only: the exact words of the person or a direction that ask for this change.'),
    ),
    expect: field('Visible result to check after this action.'),
    region: Type.Optional(
      Type.Array(field('One bare alias such as e1_2.'), {
        description: 'Optional action aliases only, without labels. Omit for full screen.',
        maxItems: 16,
        uniqueItems: true,
      }),
    ),
  },
  closed,
);
const inputText = Schema.String.check(Schema.isPattern(/\S/u));
const ActorIn = Schema.Struct({
  goal: Schema.mutableKey(inputText),
  turn: Schema.mutableKey(Schema.optional(inputText)),
  state: Schema.mutableKey(inputText),
  actions: Schema.mutableKey(Schema.mutable(Schema.Array(inputText)).check(Schema.isUnique())),
});
export type ActorIn = typeof ActorIn.Type;
const decodeActorIn = Schema.decodeUnknownOption(ActorIn, { onExcessProperty: 'error' });
export function isActorIn(input: unknown): input is ActorIn {
  return Option.isSome(decodeActorIn(input));
}
const fact = field('Current evidence or missing fact, not a prediction.');
const evidence = Type.Optional(fact);
/** The Actor chooses steps. Only the main agent decides that a task is done. */
export const ActorOut = Type.Union([
  Type.Object({ fact, action: ActorAction }, closed),
  Type.Object({ look: nonBlank, fact: evidence }, closed),
  Type.Object({ wait: nonBlank, fact: evidence }, closed),
  Type.Object({ reply: nonBlank, fact: evidence }, closed),
  Type.Object({ ask: nonBlank, fact: evidence }, closed),
  Type.Object({ check: nonBlank, fact: evidence }, closed),
  Type.Object({ critic: nonBlank, fact: evidence }, closed),
  Type.Object({ plan: nonBlank, fact: evidence }, closed),
  Type.Object({ goal: nonBlank, fact: evidence }, closed),
]);
export type ActorAction = Static<typeof ActorAction>;
export type ActorOut = Static<typeof ActorOut>;

/** Host-only native input. The model may not provide a desktop action. */
export const DesktopKind = Schema.Literals([
  'press',
  'focus',
  'type',
  'set_value',
  'key_press',
  'toggle',
  'check',
  'uncheck',
  'expand',
  'collapse',
  'select',
  'scroll',
  'scroll_to',
  'perform',
  'enter_fullscreen',
  'exit_fullscreen',
  'launch',
]);
export const isDesktopKind = Schema.is(DesktopKind);
export type DesktopInput = {
  kind: typeof DesktopKind.Type;
  ref?: string;
  text?: string;
  key?: string;
  direction?: string;
  amount?: string;
  action?: string;
  app?: string;
};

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
export const ActorIn = Type.Object(
  {
    goal: nonBlank,
    turn: Type.Optional(nonBlank),
    state: nonBlank,
    actions: Type.Array(nonBlank, { uniqueItems: true }),
  },
  closed,
);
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
export type ActorIn = Static<typeof ActorIn>;
export type ActorOut = Static<typeof ActorOut>;

/** Host-only native input. The model may not provide a desktop action. */
export const DesktopInput = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('press'),
      Type.Literal('focus'),
      Type.Literal('type'),
      Type.Literal('set_value'),
      Type.Literal('key_press'),
      Type.Literal('toggle'),
      Type.Literal('check'),
      Type.Literal('uncheck'),
      Type.Literal('expand'),
      Type.Literal('collapse'),
      Type.Literal('select'),
      Type.Literal('scroll'),
      Type.Literal('scroll_to'),
      Type.Literal('perform'),
      Type.Literal('enter_fullscreen'),
      Type.Literal('exit_fullscreen'),
      Type.Literal('launch'),
    ]),
    ref: Type.Optional(Type.String({ description: 'The short ref from this screen, e.g. e3_7. Not used for launch.' })),
    text: Type.Optional(
      Type.String({
        description: 'For type and set_value. For Enter, the exact intended field value to verify, never typed.',
      }),
    ),
    key: Type.Optional(
      Type.String({ enum: ['Enter', 'Tab', 'Escape'], description: 'For key_press on the focused field.' }),
    ),
    direction: Type.Optional(Type.String({ enum: ['up', 'down', 'left', 'right'] })),
    amount: Type.Optional(Type.String({ enum: ['line', 'page'] })),
    action: Type.Optional(Type.String({ description: 'For perform: a native action listed on the element.' })),
    app: Type.Optional(
      Type.String({ description: 'For launch: the app name. It comes to the front, and opens when needed.' }),
    ),
  },
  closed,
);
export type DesktopInput = Static<typeof DesktopInput>;

import type { ReadSnapshot } from './reads';

/** Overlapping Actors each need a conversation of their own. More of them would each start without a cache. */
const LANES = 3;
/** After any of these a lane starts over from the full state. Nothing is lost, because the state holds all of it. */
const MAX_TURNS = 24;
const MAX_CHARACTERS = 240_000;
const MAX_PICTURE_CHARACTERS = 4_000_000;
/** A change this large is easier to read as a whole. */
const MOSTLY = 0.6;
/** These name one control per line. */
const NAMED: readonly string[] = ['screen', 'actions'];
/** These mention controls anywhere. */
const MENTIONS: readonly string[] = ['previousEffect', 'toolResult', 'alreadyChanged'];
const GONE = 'gone';
/** After this many turns the current screen is given as a whole again. Behind several older ones, a model starts to take
 * controls from the wrong one. */
const REPEAT_AFTER = 3;
/** At most this many lines of an unchanged screen are repeated because the request mentions them. */
const MAX_MENTIONED = 6;

type Calls = readonly { id?: string; name: string; arguments: unknown }[];
type Pictures = ReadSnapshot['images'];

interface Lane {
  readonly id: string;
  readonly model: string;
  turns: number;
  characters: number;
  busy: boolean;
  sections: ReadonlyMap<string, string>;
  /** One name for each control as long as the lane lasts, so an unchanged control costs nothing. */
  readonly names: Map<string, string>;
  readonly refs: Map<string, string>;
  readonly pictures: Set<string>;
  pictureCharacters: number;
  /** Turns since the whole screen was last given. */
  sinceWhole: number;
}

export interface Exchange {
  readonly conversation: { readonly id: string; readonly turns: number };
  readonly input: string;
  readonly images: Pictures;
  /** Turns the names of this conversation into those of the current look. */
  resolve<T extends Calls>(calls: T): T;
  /** The model answered, so it knows this state from now on. */
  answered(): void;
  /** The host no longer holds this conversation. */
  lost(): void;
  release(): void;
}

const ALIAS = /\be\d+_\d+\b/gu;
const keyOf = (line: string): string => line.split(' ', 1)[0]!;
/** Only this file may begin a section. */
const contained = (text: string): string => text.replace(/^## /gmu, ' ## ');

/** The state as named parts. A part that says nothing is left out. */
function sectionsOf(read: ReadSnapshot, feedback: string, name: (alias: string) => string): Map<string, string> {
  const { constraints, ...evidence } = read.evidence;
  const sections = new Map<string, string>();
  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === '') return;
    let text = typeof value === 'string' ? value : JSON.stringify(value);
    if (NAMED.includes(key))
      text = text.replace(/^((?:[a-z_]+:)?)(e\d+_\d+)\b/gmu, (_, kind: string, alias: string) => kind + name(alias));
    else if (MENTIONS.includes(key)) text = text.replace(ALIAS, name);
    sections.set(key, contained(text));
  };
  add('goal', read.step ?? read.goal.objective);
  if (read.turn?.disposition === 'open') add('turn', read.turn.words);
  for (const [key, value] of Object.entries(evidence)) add(key, value);
  add('roleContext', read.projection);
  add('actions', Array.isArray(constraints) ? constraints.join('\n') : '');
  add('correction', feedback.trim());
  return sections;
}

function changedLines(before: string, after: string): string | undefined {
  const old = new Map(before.split('\n').map((line) => [keyOf(line), line]));
  const lines = after.split('\n');
  const now = new Set(lines.map(keyOf));
  if (now.size !== lines.length || old.size !== before.split('\n').length) return;
  // A control that moved keeps its line, so its new place would be lost.
  const kept = [...old.keys()].filter((key) => now.has(key));
  if (
    kept.join(' ') !==
    lines
      .map(keyOf)
      .filter((key) => old.has(key))
      .join(' ')
  )
    return;
  return [
    ...[...old.keys()].filter((key) => !now.has(key)).map((key) => '- ' + key),
    ...lines.flatMap((line, index) => {
      const key = keyOf(line);
      if (old.get(key) === line) return [];
      if (old.has(key)) return ['+ ' + line];
      return ['+ after ' + (index ? keyOf(lines[index - 1]!) : 'nothing') + ': ' + line];
    }),
  ].join('\n');
}

/** The part of a list that is not the same as before. Lists mostly grow, and their last line can still change. */
function laterLines(before: string, after: string): { kept: number; text: string } | undefined {
  const old = before.split('\n');
  const lines = after.split('\n');
  let kept = 0;
  while (kept < old.length && kept < lines.length && old[kept] === lines[kept]) kept++;
  return kept ? { kept, text: lines.slice(kept).join('\n') } : undefined;
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The lines that share the most words with the request. They save a search through a long list given turns ago. */
function mentioned(screen: string, request: string): string[] {
  const wanted = new Set(wordsOf(request));
  let most = 0;
  let found: string[] = [];
  for (const line of screen.split('\n')) {
    // The alias and the role are not what the person sees.
    const words = new Set(wordsOf(line.slice(line.indexOf('"'))));
    const count = [...wanted].filter((word) => words.has(word)).length;
    if (!count || count < most) continue;
    if (count > most) found = [];
    most = count;
    found.push(line);
  }
  return found.length <= MAX_MENTIONED ? found.map((line) => '= ' + line) : [];
}

function render(sections: ReadonlyMap<string, string>, before: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  const whole = (key: string, text: string) => parts.push('## ' + key + '\n' + text);
  for (const [key, text] of sections) {
    const old = before.get(key);
    if (old === undefined) whole(key, text);
    // Without this the model takes a screen that is not repeated for one it cannot see, and looks again.
    else if (old === text && NAMED.includes(key))
      parts.push(
        [
          '## ' + key + ' (unchanged)',
          ...(key === 'screen' ? mentioned(text, sections.get('turn') ?? sections.get('goal') ?? '') : []),
        ].join('\n'),
      );
    else if (old !== text) {
      if (NAMED.includes(key)) {
        const lines = changedLines(old, text);
        if (lines !== undefined && lines.length < text.length * MOSTLY)
          parts.push('## ' + key + ' (changes)\n' + lines);
        else whole(key, text);
        continue;
      }
      const later = laterLines(old, text);
      if (later && later.text.length < text.length * MOSTLY)
        parts.push('## ' + key + ' (after its first ' + later.kept + ' lines)\n' + later.text);
      else whole(key, text);
    }
  }
  for (const key of before.keys()) if (!sections.has(key)) parts.push('## ' + key + ' (gone)');
  return parts.join('\n');
}

/**
 * A few lasting conversations with the Actor model. The first turn of each holds the full state. Every later turn only
 * says what changed since that lane last answered, so the provider has the rest in its cache. An Actor that is
 * cancelled leaves its lane as it was.
 */
export class Lanes {
  readonly #lanes: Lane[] = [];

  /** Undefined when every lane is busy. That Actor then works from the full state alone. */
  open(model: string, read: ReadSnapshot, feedback = ''): Exchange | undefined {
    for (let index = this.#lanes.length - 1; index >= 0; index--) {
      const lane = this.#lanes[index]!;
      const full =
        lane.turns >= MAX_TURNS || lane.characters > MAX_CHARACTERS || lane.pictureCharacters > MAX_PICTURE_CHARACTERS;
      if (!lane.busy && (full || lane.model !== model)) this.#lanes.splice(index, 1);
    }
    let lane = this.#lanes.filter(({ busy }) => !busy).sort((one, other) => other.turns - one.turns)[0];
    if (!lane) {
      if (this.#lanes.length >= LANES) return;
      lane = {
        id: crypto.randomUUID(),
        model,
        turns: 0,
        characters: 0,
        busy: false,
        sections: new Map(),
        names: new Map(),
        refs: new Map(),
        pictures: new Set(),
        pictureCharacters: 0,
        sinceWhole: 0,
      };
      this.#lanes.push(lane);
    }
    return this.#exchange(lane, read, feedback);
  }

  #exchange(lane: Lane, read: ReadSnapshot, feedback: string): Exchange {
    lane.busy = true;
    const name = (alias: string): string => {
      const ref = Object.hasOwn(read.aliases, alias) ? read.aliases[alias] : undefined;
      if (ref === undefined) return alias;
      let known = lane.names.get(ref);
      if (!known) {
        known = alias;
        // Two looks can number different controls alike.
        for (let next = 1; lane.refs.has(known); next++)
          known = alias.replace('_', String(next).padStart(3, '0') + '_');
        lane.names.set(ref, known);
        lane.refs.set(known, ref);
      }
      return known;
    };
    const sections = sectionsOf(read, feedback, name);
    const known = new Map(lane.sections);
    if (lane.sinceWhole >= REPEAT_AFTER) for (const key of NAMED) known.delete(key);
    const input = render(sections, known);
    const images = read.images.filter(({ data }) => !lane.pictures.has(data));
    const current = new Map(Object.entries(read.aliases).map(([alias, ref]) => [ref, alias]));
    const resolved = (value: unknown): unknown => {
      if (typeof value !== 'string') return value;
      const ref = lane.refs.get(value);
      return ref === undefined ? value : (current.get(ref) ?? GONE);
    };
    const drop = () => {
      const index = this.#lanes.indexOf(lane);
      if (index >= 0) this.#lanes.splice(index, 1);
    };
    return {
      conversation: { id: lane.id, turns: lane.turns },
      input,
      images,
      resolve: <T extends Calls>(calls: T) =>
        calls.map((call) => {
          let args = call.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {
              return call;
            }
          }
          const action = (args as { action?: unknown } | null)?.action;
          if (!action || typeof action !== 'object') return call;
          const { elementRef, region } = action as { elementRef?: unknown; region?: unknown };
          return {
            ...call,
            arguments: {
              ...(args as object),
              action: {
                ...action,
                ...(elementRef === undefined ? {} : { elementRef: resolved(elementRef) }),
                ...(Array.isArray(region) ? { region: region.map(resolved) } : {}),
              },
            },
          };
        }) as unknown as T,
      answered: () => {
        lane.turns++;
        lane.characters += input.length;
        lane.sections = sections;
        lane.sinceWhole = /^## screen$/mu.test(input) ? 0 : lane.sinceWhole + 1;
        for (const { data } of images) {
          lane.pictures.add(data);
          lane.pictureCharacters += data.length;
        }
      },
      lost: drop,
      release: () => {
        lane.busy = false;
      },
    };
  }
}

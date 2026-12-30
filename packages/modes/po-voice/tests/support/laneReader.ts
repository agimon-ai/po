/** Reads the turns of a lane exactly as the prompt explains them to the model. What it returns must always be the whole
 * state, so a test that uses it also proves that a turn leaves nothing out. */
export class LaneReader {
  readonly #lanes = new Map<string, Map<string, string>>();
  readonly #pictures = new Map<string, readonly Picture[]>();

  pictures({ id, turns }: { id: string; turns: number }, added: readonly Picture[]): readonly Picture[] {
    const steps = (turns ? (this.#pictures.get(id) ?? []) : []).filter(({ caption }) => caption !== 'the screen now:');
    const all = [...steps, ...added];
    this.#pictures.set(id, all);
    return all;
  }

  read({ id, turns }: { id: string; turns: number }, input: string): ReadonlyMap<string, string> {
    const known = new Map(turns ? this.#lanes.get(id) : undefined);
    if (turns && !known.size) throw new Error('The lane has no earlier turn.');
    for (const part of input ? input.split(/^## /mu).slice(1) : []) {
      const [head = '', ...rest] = part.replace(/\n$/u, '').split('\n');
      const text = rest.join('\n');
      const [, name = '', how = ''] = /^(\S+)(?: \((.*)\))?$/u.exec(head) ?? [];
      if (how === 'unchanged') {
        if (!known.has(name)) throw new Error('Nothing is known of ' + name);
      } else if (how === 'gone') known.delete(name);
      else if (how === 'changes') known.set(name, changed(known.get(name)!, text));
      else if (how) {
        const kept = known
          .get(name)!
          .split('\n')
          .slice(0, Number(/first (\d+) lines/u.exec(how)![1]));
        known.set(name, [...kept, ...(rest.length ? [text] : [])].join('\n'));
      } else known.set(name, text);
    }
    this.#lanes.set(id, known);
    return known;
  }
}

const keyOf = (line: string) => line.split(' ', 1)[0]!;

function changed(before: string, edits: string): string {
  const lines = before.split('\n');
  const at = (key: string) => {
    const index = lines.findIndex((line) => keyOf(line) === key);
    if (index < 0) throw new Error('No line ' + key);
    return index;
  };
  for (const edit of edits.split('\n')) {
    const added = /^\+ after (\S+): (.*)$/u.exec(edit);
    if (edit.startsWith('- ')) lines.splice(at(edit.slice(2)), 1);
    else if (added) lines.splice(added[1] === 'nothing' ? 0 : at(added[1]!) + 1, 0, added[2]!);
    else if (edit.startsWith('+ ')) lines[at(keyOf(edit.slice(2)))] = edit.slice(2);
    else throw new Error('Unknown edit ' + edit);
  }
  return lines.join('\n');
}

type Picture = { data: string; caption?: string };
export type LaneRequest = {
  input: string;
  systemPrompt: string;
  tools: { name: string }[];
  signal: AbortSignal;
  images?: readonly Picture[];
  conversation?: { id: string; turns: number };
};

/** The request as one that says everything at once. */
export function whole(lanes: LaneReader, request: LaneRequest): LaneRequest {
  const { conversation } = request;
  if (!conversation) return request;
  const { goal, turn, actions, correction, ...state } = Object.fromEntries(lanes.read(conversation, request.input));
  const value = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  // Earlier pictures of a step stay in the conversation. Only the latest one shows the screen now.
  const images = lanes.pictures(conversation, request.images ?? []);
  return {
    ...request,
    ...(images.length ? { images } : {}),
    systemPrompt: request.systemPrompt + (correction ?? ''),
    input: JSON.stringify({
      goal,
      ...(turn === undefined ? {} : { turn }),
      state: JSON.stringify({
        ...Object.fromEntries(Object.entries(state).map(([key, text]) => [key, value(text)])),
        constraints: actions?.split('\n') ?? [],
      }),
      actions: actions?.split('\n').map((line) => line.split(' ')[0]) ?? [],
    }),
  };
}

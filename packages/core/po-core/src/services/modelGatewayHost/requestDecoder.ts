// Gateway v1 sends compact JSON. A boundary may split a string between escaped slices,
// never an escape, number or literal. Decode the current token, not a joined request.
const MAX_DEPTH = 256;

function invalid(): never {
  throw new Error('Invalid chunked model request.');
}

function* tokens(): Generator<undefined, unknown, string> {
  let text = yield;
  let index = 0;
  function* peek(): Generator<undefined, string, string> {
    if (index === text.length) {
      text = yield;
      index = 0;
    }
    return text[index] ?? invalid();
  }
  function* string(): Generator<undefined, string, string> {
    index++;
    let value = '';
    for (;;) {
      const start = index;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\') index++;
        index++;
      }
      if (index > text.length) invalid();
      value += JSON.parse('"' + text.slice(start, index) + '"') as string;
      if (index < text.length) {
        index++;
        return value;
      }
      text = yield;
      index = 0;
    }
  }
  function* read(depth: number): Generator<undefined, unknown, string> {
    if (depth > MAX_DEPTH) invalid();
    const first = yield* peek();
    if (first === '"') return yield* string();
    if (first !== '{' && first !== '[') {
      const start = index;
      while (index < text.length && !',]}'.includes(text[index]!)) index++;
      const raw = text.slice(start, index);
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      if (raw === 'null') return null;
      if (!/^[0-9E.e+-]+$/u.test(raw)) invalid();
      const number: unknown = JSON.parse(raw);
      if (!Number.isFinite(number)) invalid();
      return number;
    }
    index++;
    const close = first === '[' ? ']' : '}';
    const result: unknown[] | Record<string, unknown> = first === '[' ? [] : {};
    if ((yield* peek()) !== close) {
      for (;;) {
        if (Array.isArray(result)) result.push(yield* read(depth + 1));
        else {
          if ((yield* peek()) !== '"') invalid();
          const key = yield* string();
          if ((yield* peek()) !== ':') invalid();
          index++;
          // Own data properties, including __proto__, just like JSON.parse.
          Object.defineProperty(result, key, {
            value: yield* read(depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const next = yield* peek();
        if (next === close) break;
        if (next !== ',') invalid();
        index++;
      }
    }
    index++;
    return result;
  }
  if ((yield* peek()) !== '{') invalid();
  const request = yield* read(0);
  if (index !== text.length) invalid();
  return request;
}

export function requestDecoder() {
  const parser = tokens();
  parser.next();
  return (text: string, done: boolean) => {
    const result = parser.next(text);
    if (Boolean(result.done) !== done) invalid();
    return result.value;
  };
}

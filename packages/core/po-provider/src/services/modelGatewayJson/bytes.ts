const { isRawJSON } = JSON as JSON & { isRawJSON?: (value: unknown) => value is { rawJSON: string } };

// Count the quotes and escapes emitted by well-formed JSON.stringify, not the input text.
function stringBytes(text: string, raw = false): number {
  let bytes = raw ? 0 : 2;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (raw && code < 128) bytes++;
    else if (code < 32) bytes += (code >= 8 && code <= 10) || code === 12 || code === 13 ? 2 : 6;
    else if (code < 128) bytes += code === 34 || code === 92 ? 2 : 1;
    else if (code < 2048) bytes += 2;
    else if (code > 0xffff) {
      bytes += 4;
      i++;
    } else bytes += code >= 0xd800 && code <= 0xdfff ? 6 : 3;
  }
  return bytes;
}

function jsonValue(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint')) {
    const serialize = (value as { toJSON?: unknown }).toJSON;
    if (typeof serialize === 'function') value = Reflect.apply(serialize, value, [key]);
  }
  if (value instanceof Number) return +value;
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  if (value instanceof BigInt) return BigInt.prototype.valueOf.call(value);
  return value;
}

type Frame = {
  target: object;
  keys?: string[];
  length: number;
  index: number;
  comma: number;
};

/** UTF-8 size without building a serialized request or buffering its encoded bytes. */
export function jsonBytes(input: unknown): number {
  const stack: Frame[] = [];
  const ancestors = new Set<object>();
  let bytes = 0;
  function visit(value: unknown, key: string, parent?: Frame) {
    value = jsonValue(value, key);
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      if (!parent || parent.keys) return;
      value = null;
    }
    if (parent) {
      bytes += parent.comma;
      parent.comma = 1;
      if (parent.keys) bytes += stringBytes(key) + 1;
    }
    if (typeof value === 'string') bytes += stringBytes(value);
    else if (value === null || typeof value !== 'object') bytes += JSON.stringify(value).length;
    else if (isRawJSON?.(value)) bytes += stringBytes(value.rawJSON, true);
    else {
      if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
      ancestors.add(value);
      bytes += 2;
      const keys = Array.isArray(value) ? undefined : Object.keys(value);
      stack.push({ target: value, keys, length: keys?.length ?? (value as unknown[]).length, index: 0, comma: 0 });
    }
  }
  visit(input, '');
  // Snapshot keys/length on entry, but read each property only when reached, like JSON.stringify.
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.length) {
      ancestors.delete(frame.target);
      stack.pop();
    } else {
      const key = frame.keys?.[frame.index] ?? String(frame.index);
      frame.index++;
      visit(Reflect.get(frame.target, key), key, frame);
    }
  }
  return bytes;
}

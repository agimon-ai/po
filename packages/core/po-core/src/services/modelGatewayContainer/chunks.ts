import { MODEL_GATEWAY_CHUNK_UNITS } from '../../constants/modelGateway';
import { ModelGatewayError } from '../../dataTypes/ModelGatewayError';
import type { ModelGatewayRequest } from '../../schemas/modelGateway';
import { utf8Length } from '../toolOutput';

const SLICE_UNITS = 4096;

// The snapshot contains only JSON data. Escape bounded slices, never bisect a
// surrogate pair, and let the reader's demand drive traversal of the prompt.
function* quoted(text: string): Generator<string> {
  yield '"';
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + SLICE_UNITS, text.length);
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    yield JSON.stringify(text.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

function* parts(value: unknown): Generator<string> {
  if (typeof value === 'string') yield* quoted(value);
  else if (!value || typeof value !== 'object') yield JSON.stringify(value);
  else if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i) yield ',';
      yield* parts(value[i]);
    }
    yield ']';
  } else {
    yield '{';
    let comma = false;
    for (const key of Object.keys(value)) {
      if (comma) yield ',';
      comma = true;
      yield* quoted(key);
      yield ':';
      yield* parts(Reflect.get(value, key));
    }
    yield '}';
  }
}

/** Each chunk ends on a complete escaped slice, so concatenation preserves exact UTF-8. */
export function* jsonChunks(payload: unknown, units = SLICE_UNITS): Generator<string> {
  let text = '';
  for (const part of parts(payload)) {
    text += part;
    if (text.length >= units) {
      yield text;
      text = '';
    }
  }
  if (text) yield text;
}

interface PendingRequest {
  request: ModelGatewayRequest | undefined;
  pending: { bytes: number };
  transfer?: { source: Generator<string>; seq: number; remaining: number };
}

export function take(stream: PendingRequest) {
  const { request } = stream;
  if (!request) throw new ModelGatewayError({ message: 'The host already took this model request.' });
  stream.request = undefined;
  return request;
}

export function takeChunk(stream: PendingRequest, seq: number) {
  if (seq === 0)
    stream.transfer = {
      source: jsonChunks(take(stream), MODEL_GATEWAY_CHUNK_UNITS),
      seq,
      remaining: stream.pending.bytes,
    };
  const transfer = stream.transfer;
  if (!transfer || transfer.seq !== seq) throw new ModelGatewayError({ message: 'Unexpected model request chunk.' });
  const part = transfer.source.next();
  if (part.done) throw new ModelGatewayError({ message: 'Incomplete model request.' });
  transfer.seq++;
  transfer.remaining -= utf8Length(part.value);
  const done = transfer.remaining === 0;
  if (done) stream.transfer = undefined;
  return { seq, text: part.value, done };
}

import { crc32, deflateSync } from 'node:zlib';

import type { Message } from '@earendil-works/pi-ai';
import { countTokens as tokens } from 'gpt-tokenizer';

/** Local provider content accounting. Image bytes are measured on the wire, not as base64 text tokens. */
export function countTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const { content } of messages) {
    if (typeof content === 'string') {
      total += tokens(content);
      continue;
    }
    for (const part of content) {
      if (part.type === 'text') total += tokens(part.text);
      if (part.type === 'thinking') total += tokens(part.thinking);
      if (part.type === 'toolCall') total += tokens(JSON.stringify(part));
    }
  }
  return total;
}

function chunk(type: string, bytes: Buffer) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4);
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// Deterministic, incompressible RGB pixels exercise real attachment storage and serialization.
function png(next: () => number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(256);
  header.writeUInt32BE(256, 4);
  header.set([8, 2], 8);
  const pixels = Buffer.alloc(256 * 769);
  for (let i = 0; i < pixels.length; i++) {
    if (i % 769 !== 0) pixels[i] = next() >>> 24;
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

export function fixture(shape: string, target: number, id: string): Message[] {
  if (shape === 'empty') return [];
  if (!['text', 'prose', 'code', 'tool', 'unicode', 'single', 'mixed', 'repeated', 'paged'].includes(shape)) {
    throw new Error(`Unknown fixture shape: ${shape}`);
  }
  let seed = crc32(id);
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const timestamp = 1700000000000;
  const messages: Message[] = [{ role: 'user', content: `Read session ${id}`, timestamp }];
  if (shape === 'tool') {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    messages.push({
      role: 'assistant',
      timestamp: timestamp + 1,
      api: 'openai-completions',
      provider: 'openai',
      model: 'local',
      content: [{ type: 'toolCall', id: 'call_read', name: 'read', arguments: { path: id } }],
      stopReason: 'toolUse',
      usage: { ...usage, totalTokens: 0, cost: { ...usage, total: 0 } },
    });
  }
  const remaining = target - countTokens(messages);
  if (!Number.isSafeInteger(remaining) || remaining < 1) throw new RangeError('Invalid fixture token budget');
  if (shape === 'prose' || shape === 'code' || shape === 'unicode') {
    const sentence =
      shape === 'prose'
        ? ' The application records each request, validates permissions and releases the session when work is complete.'
        : shape === 'code'
          ? ' const pending = requests.filter(item => item.active).map(item => item.id);'
          : ' The engineer reviewed the change. 上海的工程师检查了代码。 Dữ liệu được lưu an toàn.';
    const block = sentence.repeat(512);
    const blockSize = tokens(block);
    let left = remaining;
    const content = [];
    while (left >= blockSize) {
      content.push({ type: 'text' as const, text: block });
      left -= blockSize;
    }
    const repeats = Math.floor(left / tokens(sentence));
    if (repeats) {
      const text = sentence.repeat(repeats);
      content.push({ type: 'text' as const, text });
      left -= tokens(text);
    }
    if (left) content.push({ type: 'text' as const, text: ' red'.repeat(left) });
    messages.push({ role: 'user', timestamp: timestamp + 1, content });
    return messages;
  }
  // Each space-prefixed word is a single token in the pinned tokenizer.
  const words = 'red blue green white black gold sun moon sky lake road field light water tree stone'
    .split(' ')
    .map((word) => ` ${word}`);
  const parts = Array.from({ length: remaining }, () => words[(next() >>> 28) % words.length]);
  if (shape === 'paged') {
    // Cross two scan boundaries before adding the oversized tail to avoid replaying it on each append.
    for (let i = 0; i < 512; i++) {
      messages.push({ role: 'user', timestamp: timestamp + i + 1, content: parts.slice(i * 8, i * 8 + 8).join('') });
    }
    messages.push({ role: 'user', timestamp: timestamp + 513, content: parts.slice(512 * 8).join('') });
    return messages;
  }
  // Split large turns into bounded content blocks without reducing the token budget.
  const chunkTokens = 32000;
  const texts = [];
  for (let offset = 0; offset < remaining; offset += chunkTokens) {
    texts.push({ type: 'text' as const, text: parts.slice(offset, offset + chunkTokens).join('') });
  }
  if (shape === 'tool') {
    messages.push({
      role: 'toolResult',
      toolCallId: 'call_read',
      toolName: 'read',
      isError: false,
      content: texts,
      timestamp: timestamp + 2,
    });
  } else {
    const images: string[] = [];
    if (shape === 'single' || shape === 'mixed' || shape === 'repeated') {
      const first = png(next);
      images.push(first);
      if (shape !== 'single') images.push(shape === 'mixed' ? png(next) : first);
    }
    messages.push({
      role: 'user',
      timestamp: timestamp + 1,
      content: [...texts, ...images.map((data) => ({ type: 'image' as const, mimeType: 'image/png', data }))],
    });
  }
  return messages;
}

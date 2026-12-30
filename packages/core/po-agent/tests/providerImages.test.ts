import type { Message } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';

import { createImageFitter } from '../src/services/providerImages/fitter';

const image = (data: string) => ({ type: 'image' as const, data, mimeType: 'image/png' });

it('bounds overlapping floods across messages and parts, preserving order and cache reuse', async () => {
  const messages = (suffix: string): Message[] =>
    Array.from({ length: 64 }, (_, i) => {
      const content = [
        image('shared' + suffix),
        { type: 'text' as const, text: 'caption' },
        ...Array.from({ length: 16 }, (_, j) => image(`${i}/${j}${suffix}`)),
      ];
      return i % 2
        ? { role: 'user', timestamp: i, content }
        : { role: 'toolResult', toolCallId: String(i), toolName: 'read', isError: false, timestamp: i, content };
    });
  let active = 0;
  let peak = 0;
  let calls = 0;
  const fit = createImageFitter(async (part) => {
    calls++;
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return image(part.data + '!');
  });
  const input = messages('');
  const output = await Promise.all(Array.from({ length: 8 }, () => fit(input)));
  expect(peak).toBe(1);
  expect(active).toBe(0);
  expect(calls).toBe(1025);
  expect(input).toEqual(messages(''));
  for (const result of output) expect(result).toEqual(messages('!'));
});

it('stops queued requests and remaining images on disposal', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const fit = createImageFitter(async () => {
    calls++;
    started.resolve();
    await release.promise;
    return undefined;
  }, controller.signal);
  const input: Message[] = [{ role: 'user', timestamp: 1, content: [image('one'), image('two')] }];
  const first = fit(input);
  await started.promise;
  const queued = fit(input);
  controller.abort();
  await expect(queued).rejects.toBeDefined();
  release.resolve();
  await expect(first).rejects.toBeDefined();
  expect(calls).toBe(1);
});

it('distinguishes MIME types and never substitutes a previous unchanged attachment', async () => {
  const fit = createImageFitter(async (part) => (part.mimeType === 'image/png' ? undefined : image('converted')));
  const input: Message = { role: 'user', timestamp: 1, content: [image('same')] };
  await fit([structuredClone(input)]);
  const jpeg = { ...input, content: [{ ...image('same'), mimeType: 'image/jpeg' }] };
  const [original, converted] = await fit([input, jpeg]);
  expect(original).toBe(input);
  expect(converted).toEqual({ ...jpeg, content: [image('converted')] });
});

it('bounds aggregate cached base64 while still fitting repeated parts once per request', async () => {
  const calls: string[] = [];
  const fit = createImageFitter(async (part) => {
    calls.push(part.data);
    return image(part.data.repeat(3 * 1024 * 1024));
  });
  const input: Message[] = [{ role: 'user', timestamp: 1, content: [image('a'), image('b'), image('b')] }];
  const first = await fit(input);
  const second = await fit(input);
  expect(calls).toEqual(['a', 'b', 'b']);
  expect(second).toEqual(first);
});

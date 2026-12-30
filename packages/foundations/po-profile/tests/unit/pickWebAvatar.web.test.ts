import { currentLocale, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

import { pickWebAvatar } from '../../src/extensions/(frontend)/_lib/pickWebAvatar.web';

function setup(file?: { type: string; size: number }) {
  const events = new Map<string, () => void>();
  const input = {
    type: '',
    accept: '',
    hidden: false,
    files: file ? [file] : [],
    remove: vi.fn(),
    click: vi.fn(),
    addEventListener: (event: string, callback: () => void) => events.set(event, callback),
  };
  vi.stubGlobal('document', { createElement: () => input, body: { append: vi.fn() } });
  const windowEvents = new Map<string, () => void>();
  vi.stubGlobal('window', {
    addEventListener: (event: string, callback: () => void) => windowEvents.set(event, callback),
    removeEventListener: (event: string) => windowEvents.delete(event),
  });
  const read = vi.fn();
  class Reader {
    result: string | null = 'data:image/png;base64,iVBORw0KGgo=';
    onload?: () => void;
    readAsDataURL() {
      read();
      this.onload?.();
    }
  }
  vi.stubGlobal('FileReader', Reader);
  return { input, events, read, windowEvents };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('settles as no choice when focus returns without a file, so the form never stays locked', async () => {
  vi.useFakeTimers();
  const { input, windowEvents, read } = setup();
  const pending = pickWebAvatar();
  windowEvents.get('focus')?.();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(pending).resolves.toBeNull();
  expect(input.remove).toHaveBeenCalledOnce();
  expect(windowEvents.has('focus')).toBe(false);
  expect(read).not.toHaveBeenCalled();
});
it('opens only a local file chooser and reads an allowed bounded image', async () => {
  const { input, events, read } = setup({ type: 'image/png', size: 8 });
  const pending = pickWebAvatar();
  expect(input.type).toBe('file');
  expect(input.accept).not.toContain('svg');
  expect(input.click).toHaveBeenCalledOnce();
  events.get('change')?.();
  await expect(pending).resolves.toBe('data:image/png;base64,iVBORw0KGgo=');
  expect(read).toHaveBeenCalledOnce();
  expect(input.remove).toHaveBeenCalledOnce();
});
it.each(['cancel', 'change'])('handles %s without a selected file', async (event) => {
  const { events, input, read } = setup();
  const pending = pickWebAvatar();
  events.get(event)?.();
  await expect(pending).resolves.toBeNull();
  expect(input.remove).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});
it.each([
  ['SVG', { type: 'image/svg+xml', size: 100 }],
  ['unknown type', { type: '', size: 100 }],
  ['oversized', { type: 'image/png', size: 262144 }],
] as const)('refuses %s before reading', async (_label, file) => {
  const { events, read } = setup(file);
  const pending = pickWebAvatar();
  events.get('change')?.();
  await expect(pending).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('reports the validation error in the selected language when the chooser returns', async () => {
  const previous = currentLocale();
  const remove = registerLocaleCatalog('zh-CN', { 'profile.avatar.unsupportedFormat': '不支持 SVG 图片。' });
  try {
    const { events, read } = setup({ type: 'image/svg+xml', size: 100 });
    const pending = pickWebAvatar();
    setLocale('zh-CN');
    events.get('change')?.();
    await expect(pending).rejects.toThrow('不支持 SVG 图片。');
    expect(read).not.toHaveBeenCalled();
  } finally {
    remove();
    setLocale(previous);
  }
});

it('allows a full 256 KiB raw account image but excludes GIF from account uploads', async () => {
  const { input, events, read } = setup({ type: 'image/png', size: 262_144 });
  const pending = pickWebAvatar(true);
  expect(input.accept).toBe('image/png,image/jpeg,image/webp');
  events.get('change')?.();
  await expect(pending).resolves.toBe('data:image/png;base64,iVBORw0KGgo=');
  expect(read).toHaveBeenCalledOnce();
  const gif = setup({ type: 'image/gif', size: 10 });
  const rejected = pickWebAvatar(true);
  gif.events.get('change')?.();
  await expect(rejected).rejects.toThrow('Choose a PNG, JPEG or WebP image.');
  expect(gif.read).not.toHaveBeenCalled();
});

it('refuses an oversized raw account image before reading it', async () => {
  const { events, read } = setup({ type: 'image/png', size: 262_145 });
  const pending = pickWebAvatar(true);
  events.get('change')?.();
  await expect(pending).rejects.toThrow('smaller image');
  expect(read).not.toHaveBeenCalled();
});

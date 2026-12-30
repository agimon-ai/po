import { messageCards } from '@agimon-ai/po-web-dashboard/core';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-native-components/shell', () => ({ AttachmentCardStack: 'AttachmentCardStack' }));

const { nativeAttachmentCards } = await import('../src/components/MessageCardStack');
const { isNativeContinuation, nativeContinuations } = await import('../src/components/senderRuns');

const t = (_key: string, fallback: string, values?: Record<string, string | number>) =>
  fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? ''));

describe('nativeAttachmentCards', () => {
  it('maps images through their read state: loading, error with retry, then ready and openable', () => {
    const image = { mimeType: 'image/png', ref: { entryId: 'e', part: 0 } } as const;
    const { cards } = messageCards({ kind: 'user', text: 'look', images: [image] });
    const retry = vi.fn();
    const base = { t, entryId: 'e', images: [image], retryImages: retry };
    expect(nativeAttachmentCards(cards, { ...base, imageStatus: 'loading' })[0]).toMatchObject({ status: 'loading' });
    const failed = nativeAttachmentCards(cards, { ...base, imageStatus: 'error' })[0];
    expect(failed).toMatchObject({ status: 'error', onRetry: retry });
    const openImage = vi.fn();
    const ready = nativeAttachmentCards(cards, {
      ...base,
      images: [{ ...image, data: 'cGl4' }],
      imageStatus: 'ready',
      actions: { sessionId: 's', openImage },
    })[0];
    expect(ready).toMatchObject({ status: 'ready', thumbnailUrl: 'data:image/png;base64,cGl4' });
    ready?.onOpen?.();
    expect(openImage).toHaveBeenCalledWith({ uri: 'data:image/png;base64,cGl4', name: 'Attachment 1' });
  });

  it('opens explicit references through the session file links, and falls back for unclaimed context', () => {
    const open = vi.fn();
    const { cards } = messageCards({ kind: 'assistant', text: 'See @artifact:reports/q1.pdf' });
    const [mention] = nativeAttachmentCards(cards, {
      t,
      entryId: 'e',
      images: [],
      imageStatus: 'ready',
      actions: {
        sessionId: 's',
        openReference: (reference) => (reference === 'artifact:reports/q1.pdf' ? open : undefined),
      },
    });
    expect(mention).toMatchObject({ kind: 'mention', title: 'q1.pdf', subtitle: 'artifact:reports/q1.pdf' });
    mention?.onOpen?.();
    expect(open).toHaveBeenCalledOnce();

    const context = nativeAttachmentCards(
      [{ kind: 'context', id: 'context:0:Notes', note: { label: 'Notes', body: 'first line\nsecond' } }],
      { t, entryId: 'e', images: [], imageStatus: 'ready', contextFor: () => undefined },
    );
    expect(context[0]).toMatchObject({ kind: 'context', title: 'Context: Notes', subtitle: 'first line second' });
  });

  it('draws a claimed context item with its plugin card and opener', () => {
    const openCard = vi.fn();
    const Card = () => null;
    const slotProps = { sessionId: 's' } as never;
    const [card] = nativeAttachmentCards(
      [{ kind: 'context', id: 'c', note: { label: 'Author', body: 'Author document: a.md', requestId: 'r1' } }],
      {
        t,
        entryId: 'e',
        images: [],
        imageStatus: 'ready',
        actions: { sessionId: 's', slotProps },
        contextFor: () => ({ claims: () => true, component: Card, open: openCard }),
      },
    );
    expect(card?.render).toBeTypeOf('function');
    card?.onOpen?.();
    expect(openCard).toHaveBeenCalledWith(
      { sessionId: 's', entryId: 'e', label: 'Author', body: 'Author document: a.md', requestId: 'r1' },
      slotProps,
    );
  });
});

describe('attached file cards', () => {
  const file = { name: 'notes.pdf', mimeType: 'application/pdf', size: 3, path: '/a/notes.pdf' };
  const cards = [{ kind: 'file' as const, id: 'file:0:/a/notes.pdf', file }];
  const base = { t, entryId: 'e', images: [], imageStatus: 'ready' as const };
  it('opens when ready, shows loading, stays calm when expired, and retries other failures', () => {
    const openFile = vi.fn();
    const ready = nativeAttachmentCards(cards, { ...base, openFile })[0];
    expect(ready).toMatchObject({ status: 'ready', title: 'notes.pdf' });
    ready?.onOpen?.();
    expect(openFile).toHaveBeenCalledWith('file:0:/a/notes.pdf', {
      path: '/a/notes.pdf',
      name: 'notes.pdf',
      mimeType: 'application/pdf',
    });
    const status = (value: 'loading' | 'error' | 'expired') =>
      nativeAttachmentCards(cards, { ...base, openFile, fileStatus: { 'file:0:/a/notes.pdf': value } })[0];
    expect(status('loading')).toMatchObject({ status: 'loading' });
    expect(status('expired')?.onRetry).toBeUndefined();
    expect(status('expired')?.onOpen).toBeUndefined();
    status('error')?.onRetry?.();
    expect(openFile).toHaveBeenCalledTimes(2);
  });
  it('treats only an expired read as final', async () => {
    const { attachmentFailure } = await import('../src/components/MessageCardStack');
    expect(attachmentFailure({ kind: 'expired' })).toBe('expired');
    expect(attachmentFailure({ kind: 'offline' })).toBe('error');
    expect(attachmentFailure(new Error('x'))).toBe('error');
  });
});

describe('native sender runs', () => {
  const user = (id: string, timestamp: number, turnId = 't') => ({
    id,
    role: 'user' as const,
    text: id,
    timestamp,
    turnId,
  });
  it('collapses the same sender within five minutes in one turn, and keeps anchored headers', () => {
    expect(isNativeContinuation(user('a', 0), user('b', 60_000))).toBe(true);
    expect(isNativeContinuation(user('a', 0), user('b', 6 * 60_000))).toBe(false);
    expect(isNativeContinuation(user('a', 0, 't1'), user('b', 1, 't2'))).toBe(false);
    const reply = { id: 'r', role: 'assistant' as const, text: '', timestamp: 1, turnId: 't' };
    expect(isNativeContinuation(user('a', 0), reply)).toBe(false);
    const rows = [user('a', 0), user('b', 1), user('c', 2)];
    expect([...nativeContinuations(rows)]).toEqual(['b', 'c']);
    expect([...nativeContinuations(rows, new Set(['b']))]).toEqual(['c']);
  });
});

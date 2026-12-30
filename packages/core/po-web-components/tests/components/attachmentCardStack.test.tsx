import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  ATTACHMENT_CARD_SWIPE_THRESHOLD,
  type AttachmentCard,
  AttachmentCardStack,
  clampCardIndex,
  swipeTarget,
} from '../../src/components/AttachmentCardStack';

const card = (over: Partial<AttachmentCard>): AttachmentCard => ({ id: 'a', kind: 'file', title: 'a.txt', ...over });
const FRAME = 'h-[196px] max-sm:h-[168px]';

describe('AttachmentCardStack', () => {
  it('keeps the same fixed frame in every state', () => {
    for (const status of ['loading', 'ready', 'error', 'expired'] as const) {
      const html = renderToStaticMarkup(<AttachmentCardStack cards={[card({ status, onRetry: () => {} })]} />);
      expect(html).toContain(FRAME);
      expect(html).toContain(`data-state="${status}"`);
    }
  });

  it('offers Try again on error but never on expired', () => {
    const error = renderToStaticMarkup(<AttachmentCardStack cards={[card({ status: 'error', onRetry: () => {} })]} />);
    expect(error).toContain('Try again');
    const expired = renderToStaticMarkup(
      <AttachmentCardStack cards={[card({ status: 'expired', onRetry: () => {} })]} />,
    );
    expect(expired).toContain('No longer available (kept 7 days)');
    expect(expired).not.toContain('Try again');
  });

  it('shows navigation and the count only for more than one card', () => {
    expect(renderToStaticMarkup(<AttachmentCardStack cards={[card({})]} />)).not.toContain('attachment-card-next');
    const html = renderToStaticMarkup(<AttachmentCardStack cards={[card({}), card({ id: 'b' })]} index={1} />);
    expect(html).toContain('2 / 2');
    expect(html).toMatch(/data-slot="attachment-card-next"[^>]*disabled/u);
  });

  it('renders the context slot and nothing for an empty stack', () => {
    const html = renderToStaticMarkup(
      <AttachmentCardStack cards={[card({ kind: 'context', render: () => <b>slot body</b> })]} />,
    );
    expect(html).toContain('<b>slot body</b>');
    expect(renderToStaticMarkup(<AttachmentCardStack cards={[]} />)).toBe('');
  });

  it('uses the jade focus ring and reduced-motion instant swap', () => {
    const html = renderToStaticMarkup(<AttachmentCardStack cards={[card({ onOpen: () => {} })]} />);
    expect(html).toContain('focus-visible:ring-po-green/70');
    expect(html).toContain('motion-reduce:transition-none');
  });

  it('resolves swipes past the threshold and clamps at the ends', () => {
    expect(swipeTarget(0, -ATTACHMENT_CARD_SWIPE_THRESHOLD, 3)).toBe(1);
    expect(swipeTarget(1, ATTACHMENT_CARD_SWIPE_THRESHOLD, 3)).toBe(0);
    expect(swipeTarget(1, 10, 3)).toBe(1);
    expect(swipeTarget(2, -100, 3)).toBe(2);
    expect(clampCardIndex(5, 0)).toBe(0);
  });
});

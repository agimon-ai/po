import { expect, it } from 'vitest';

import { reviewSignature, similarRetry } from '../../../src/services/reviewSimilarity';

const intro =
  'Yesterday our survey team followed the eastern river trail to document flood damage and mark unstable crossings before the school trip next month.';
const body =
  'The bridge near the old mill needs new boards and a handrail. We also found loose rocks above the narrow section just below the dam.';
const closing =
  'Please ask the council to schedule repairs this week and send a revised walking map to all teachers before the next planning meeting.';
const draft = [intro, body, closing].join('\n');
const unicode = 'Café Straße 東京の静かな朝に散歩しました。 Chúng tôi đã đến thăm bảo tàng vào sáng thứ hai.';
const salt = 'private-session-A:scope:target-A';
const signature = (text?: string) => reviewSignature(text, salt);
const matches = (left?: string, right?: string) =>
  similarRetry(signature(left), [{ lineageId: 'retry', signature: signature(right) }]);

it('gates unrelated merges independently of missed edits', () => {
  const template =
    'Thank you for contacting our customer support department. We have reviewed your request and would like to share the following update.';
  const unrelated = [
    draft,
    unicode,
    template +
      ' Your replacement bicycle wheel shipped from our warehouse today and should arrive by Friday afternoon.',
    template + ' The annual membership fee has been refunded to the credit card used for your original purchase.',
    'Prepare the onions by slicing them thinly and cooking them over low heat until golden. Add the remaining vegetables and stir in the stock before simmering for another twenty minutes.',
  ];
  const falsePositives = unrelated.flatMap((left, i) => unrelated.slice(i + 1).filter((right) => matches(left, right)));
  expect(falsePositives).toEqual([]);

  const edits = [
    ['small edit', draft, draft.replace('eastern', 'western')],
    ['normalization', unicode, unicode.normalize('NFD').toUpperCase().replaceAll(' ', '   ')],
    ['paragraph reorder', draft, [body, closing, intro].join(' ')],
    [
      'sentence rewrite',
      draft,
      draft.replace(body, 'Our inspection revealed several serious hazards along the trail.'),
    ],
  ] as const;
  const misses = edits.filter(([, left, right]) => !matches(left, right)).map(([label]) => label);
  expect(misses).toEqual(['sentence rewrite']);
});

it('declines tiny, repetitive, image-only and oversized inputs', () => {
  for (const text of ['Yes, thanks!', 'ok '.repeat(100), undefined, draft.repeat(30)]) {
    expect(signature(text)).toBeUndefined();
  }
});

it('isolates identical text under different session and target salts without returning raw text', () => {
  const current = signature(draft);
  expect(current).toHaveLength(64);
  expect(current?.every(Number.isInteger)).toBe(true);
  for (const other of ['private-session-B:scope:target-A', 'private-session-A:scope:target-B']) {
    const prior = reviewSignature(draft, other);
    expect(prior).not.toEqual(current);
    expect(similarRetry(current, [{ lineageId: 'foreign', signature: prior }])).toBeUndefined();
  }
});

it('requires 55 of 64 votes and a seven-vote lead within the newest 32 candidates', () => {
  const current = Array<number>(64).fill(1);
  const candidate = (votes: number) => ({
    lineageId: String(votes),
    signature: current.map((value, i) => (i < votes ? value : 0)),
  });
  expect(similarRetry(current, [candidate(54)])).toBeUndefined();
  expect(similarRetry(current, [candidate(55), candidate(49)])).toBeUndefined();
  expect(similarRetry(current, [candidate(48), candidate(55)])).toBe('55');
  expect(similarRetry(current, [...Array.from({ length: 32 }, () => candidate(1)), candidate(64)])).toBeUndefined();
});

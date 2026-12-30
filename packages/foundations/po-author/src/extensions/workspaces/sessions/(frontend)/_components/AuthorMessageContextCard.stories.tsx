// Fixed fixtures, no clock reads, so every render matches.
import type { ReactNode } from 'react';

import type { AuthorCaptureView } from '../../../../../types/authorApi';
import type { AuthorMessageContextItem } from '../_lib/authorMessageContext';
import { AuthorMessageContextCardView } from './AuthorMessageContextCard';

const RECEIVED = 1_717_000_000_000;

const SENT: AuthorMessageContextItem['annotations'] = [
  { regionId: 'r1', ordinal: 1, comment: 'Say how long the backoff waits.' },
  { regionId: 'r2', ordinal: 2, comment: 'Make this friendlier.' },
  { regionId: 'r3', ordinal: 3, comment: 'Link the live dashboard.' },
];
const capture: AuthorCaptureView = {
  captureId: 'cap-mixed',
  path: 'docs/spec.md',
  receivedAt: RECEIVED,
  annotations: [
    { ...SENT[0]!, status: 'addressed', note: 'Named the 2s backoff.', resolvedAt: RECEIVED + 60_000 },
    { ...SENT[1]!, status: 'unclear', note: 'Friendlier for operators or end users?', resolvedAt: RECEIVED + 60_000 },
    { ...SENT[2]!, status: 'open' },
  ],
};
const MATCHED: AuthorMessageContextItem[] = [{ path: 'docs/spec.md', annotations: SENT, capture }];
const FALLBACK: AuthorMessageContextItem[] = [{ path: 'docs/spec.md', annotations: SENT }];
const TWO_CAPTURES: AuthorMessageContextItem[] = [
  { path: 'docs/spec.md', annotations: SENT, capture },
  { path: 'docs/spec.md', annotations: [{ regionId: 'r9', ordinal: 1, comment: 'Shorten the intro.' }] },
];

const frame = (children: ReactNode) => <div className="w-80 bg-po-bg p-6">{children}</div>;

const meta = {
  title: 'Author/AuthorMessageContextCard',
  component: AuthorMessageContextCardView,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Matched = {
  render: () => frame(<AuthorMessageContextCardView items={MATCHED} onOpen={() => undefined} />),
};
export const NotesSent = { render: () => frame(<AuthorMessageContextCardView items={FALLBACK} />) };
export const TwoCaptures = {
  render: () => frame(<AuthorMessageContextCardView items={TWO_CAPTURES} onOpen={() => undefined} />),
};

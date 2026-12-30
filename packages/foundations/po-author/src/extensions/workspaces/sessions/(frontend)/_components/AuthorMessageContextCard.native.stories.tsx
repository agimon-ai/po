// Fixed fixtures, no clock reads, so every render matches.
import type { AuthorCaptureView } from '../../../../../types/authorApi';
import type { AuthorMessageContextItem } from '../_lib/authorMessageContext';
import { AuthorStoryFrame } from '../_lib/authorStoryFrame.native';
import { AuthorMessageContextCardView } from './AuthorMessageContextCard.native';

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

const meta = {
  title: 'Native/Author/AuthorMessageContextCard',
  component: AuthorMessageContextCardView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Matched = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorMessageContextCardView items={MATCHED} />
    </AuthorStoryFrame>
  ),
};
export const NotesSent = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorMessageContextCardView items={FALLBACK} />
    </AuthorStoryFrame>
  ),
};
export const TwoCaptures = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorMessageContextCardView items={TWO_CAPTURES} />
    </AuthorStoryFrame>
  ),
};

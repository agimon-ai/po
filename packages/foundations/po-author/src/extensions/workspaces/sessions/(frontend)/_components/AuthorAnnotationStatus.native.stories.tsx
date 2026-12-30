// Fixed fixtures, no clock reads, so every render matches.
import type { AuthorCaptureView } from '../../../../../types/authorApi';
import { AuthorStoryFrame } from '../_lib/authorStoryFrame.native';
import { AuthorAnnotationStatus } from './AuthorAnnotationStatus.native';

const RECEIVED = 1_717_000_000_000;

const capture = (
  captureId: string,
  path: string,
  annotations: AuthorCaptureView['annotations'],
): AuthorCaptureView => ({ captureId, path, alias: 'review', receivedAt: RECEIVED, annotations });

const ALL_OPEN = [
  capture('cap-open', 'docs/spec.md', [
    { regionId: 'r1', ordinal: 1, comment: 'Say how long the backoff waits.', status: 'open' },
    { regionId: 'r2', ordinal: 2, comment: 'Drop the duplicate note.', status: 'open' },
  ]),
];

const MIXED = [
  capture('cap-mixed', 'docs/spec.md', [
    {
      regionId: 'r1',
      ordinal: 1,
      comment: 'Say how long the backoff waits.',
      status: 'addressed',
      note: 'Named the 2s backoff between retries.',
      evidenceRef: 'docs/spec.md#L12-L14',
      resolvedAt: RECEIVED + 60_000,
    },
    {
      regionId: 'r2',
      ordinal: 2,
      comment: 'Make this friendlier.',
      status: 'unclear',
      note: 'Friendlier for operators or end users?',
      resolvedAt: RECEIVED + 60_000,
    },
    {
      regionId: 'r3',
      ordinal: 3,
      comment: 'Link the live dashboard.',
      status: 'impossible',
      note: 'The dashboard URL is not in this repository.',
      resolvedAt: RECEIVED + 60_000,
    },
    { regionId: 'r4', ordinal: 4, comment: 'Shorten the intro.', status: 'open' },
  ]),
];

const ALL_ADDRESSED = [
  capture('cap-done', 'docs/spec.md', [
    {
      regionId: 'r1',
      ordinal: 1,
      comment: 'Say how long the backoff waits.',
      status: 'addressed',
      note: 'Named the 2s backoff between retries.',
      resolvedAt: RECEIVED + 60_000,
    },
    {
      regionId: 'r2',
      ordinal: 2,
      comment: 'Drop the duplicate note.',
      status: 'addressed',
      note: 'Removed the second copy.',
      resolvedAt: RECEIVED + 60_000,
    },
  ]),
];

const ERROR = 'Annotation status is unavailable.';

const meta = {
  title: 'Native/Author/AuthorAnnotationStatus',
  component: AuthorAnnotationStatus,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const AllOpen = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorAnnotationStatus captures={ALL_OPEN} />
    </AuthorStoryFrame>
  ),
};
export const Mixed = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorAnnotationStatus captures={MIXED} initialExpanded="cap-mixed\nr1" />
    </AuthorStoryFrame>
  ),
};
export const AllAddressed = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorAnnotationStatus captures={ALL_ADDRESSED} />
    </AuthorStoryFrame>
  ),
};
export const Empty = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorAnnotationStatus captures={[]} />
    </AuthorStoryFrame>
  ),
};
export const Error = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorAnnotationStatus captures={[]} error={ERROR} />
    </AuthorStoryFrame>
  ),
};

/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Fixed fixtures, no clock reads.
 */
import type { ReactNode } from 'react';

import type { AuthorCaptureView } from '../../../../../types/authorApi';
import { AuthorAnnotationStatus } from './AuthorAnnotationStatus';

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

const frame = (children: ReactNode) => <div className="w-96 bg-po-bg p-6">{children}</div>;

const meta = {
  title: 'Author/AuthorAnnotationStatus',
  component: AuthorAnnotationStatus,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const AllOpen = { render: () => frame(<AuthorAnnotationStatus captures={ALL_OPEN} />) };
export const Mixed = {
  render: () => frame(<AuthorAnnotationStatus captures={MIXED} initialExpanded="cap-mixed\nr1" />),
};
export const AllAddressed = { render: () => frame(<AuthorAnnotationStatus captures={ALL_ADDRESSED} />) };
export const Empty = { render: () => frame(<AuthorAnnotationStatus captures={[]} />) };
export const Error = { render: () => frame(<AuthorAnnotationStatus captures={[]} error={ERROR} />) };

import { Type, type Static } from 'typebox';

import type { StoryReview, StoryRuntimeOptions } from '../storyReview/type';
import type { createStoryRuleProposal } from '../storyRuleProposal';

const id = Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\u0000-\\u001f]+$' });
const text = Type.String({ minLength: 1, maxLength: 4096, pattern: '\\S' });
const strict = { additionalProperties: false };
const fence = { reviewId: id, reviewRevision: Type.Integer({ minimum: 1 }) };
export const StoryRequest = Type.Object(
  {
    ...fence,
    requestId: id,
    kind: Type.Union([Type.Literal('fix'), Type.Literal('propose-rule')]),
    findingIds: Type.Array(id, { minItems: 1, maxItems: 20, uniqueItems: true }),
    notes: Type.Optional(Type.Array(Type.Object({ findingId: id, text }, strict), { maxItems: 20 })),
  },
  strict,
);
export type StoryRequest = Static<typeof StoryRequest>;
export const PersonDisposition = Type.Object(
  { ...fence, findingId: id, status: Type.Union([Type.Literal('confirm'), Type.Literal('reopen')]) },
  strict,
);
export type PersonDisposition = Static<typeof PersonDisposition>;
export const AssistantDisposition = Type.Object(
  {
    ...fence,
    findingId: id,
    status: Type.Union([Type.Literal('addressed'), Type.Literal('unresolved'), Type.Literal('blocked')]),
    reason: Type.Optional(text),
    replacementArtifactId: Type.Optional(id),
    replacementFrameId: Type.Optional(id),
  },
  strict,
);
export type AssistantDisposition = Static<typeof AssistantDisposition>;
export interface RequestOptions extends Pick<StoryRuntimeOptions, 'state' | 'root' | 'admit' | 'readFrame'> {
  guard(row: StoryReview): Promise<void>;
  current(row: StoryReview): Promise<boolean>;
  proposal: Pick<ReturnType<typeof createStoryRuleProposal>, 'build'>;
}
export type RequestRecord = StoryRequest & {
  requestedAt: number;
  delivery: 'pending' | 'sent' | 'failed' | 'prepared';
  proposal?: Awaited<ReturnType<RequestOptions['proposal']['build']>>;
};
export function requireReview(ok: unknown, message = 'unverified-replacement', status = 422): asserts ok {
  if (!ok) throw Object.assign(new Error(message), { status });
}

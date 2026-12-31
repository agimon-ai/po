import { describe, expect, it } from 'vitest';

import { isObjectiveSetup } from '../../../src/schemas/objectiveAdmin';
import { isImprovementRequest, isObjectiveReview } from '../../../src/schemas/objectiveReviews';
import { isObjectiveAction, isObjectiveReportQuery, ObjectiveToolSchema } from '../../../src/schemas/objectives';

describe('objective input validation', () => {
  it('counts Unicode code points and accepts explicit undefined on optional fields', () => {
    const positionId = '😀'.repeat(200);
    expect(isObjectiveReportQuery({ positionId, periodStart: undefined })).toBe(true);
    expect(isObjectiveReportQuery({ positionId: positionId + 'x' })).toBe(false);
    expect(isObjectiveReportQuery({ periodStart: 0.5 })).toBe(false);
    expect(isObjectiveReportQuery({ periodStart: Infinity })).toBe(false);
    expect(isObjectiveSetup({ reason: 'why' })).toBe(false);
    expect(isObjectiveSetup({ reason: 'why', rules: undefined })).toBe(true);
  });

  it('rejects unknown nested keys, mixed alternatives and duplicate references', () => {
    const review = { day: '2026-01-01', lesson: { text: 'lesson', evidence: ['ref'] } };
    expect(isObjectiveReview(review)).toBe(true);
    expect(isObjectiveReview({ ...review, lesson: { ...review.lesson, other: undefined } })).toBe(false);
    expect(isObjectiveReview({ ...review, noChange: 'none' })).toBe(false);
    expect(isImprovementRequest({ request: 'change', lessons: ['a', 'a'] })).toBe(false);
  });

  it('keeps the provider object schema while validating each action strictly', () => {
    expect(ObjectiveToolSchema).toMatchObject({
      type: 'object',
      required: ['action'],
      additionalProperties: false,
      properties: { actual: { minimum: 0 } },
    });
    expect(isObjectiveAction({ action: 'status', actual: 1 })).toBe(false);
    expect(isObjectiveAction({ action: 'status', runId: undefined })).toBe(true);
  });
});

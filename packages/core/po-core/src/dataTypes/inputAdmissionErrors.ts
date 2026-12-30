import { Schema } from 'effect';

export const AdmissionReason = Schema.Literals(['Stopped', 'TargetEnded', 'Closed', 'Uncertain']);
export type AdmissionReason = typeof AdmissionReason.Type;

export class AdmissionError extends Schema.TaggedError<AdmissionError>()('AdmissionError', {
  reason: AdmissionReason,
  requestId: Schema.String,
  message: Schema.optional(Schema.String),
}) {}

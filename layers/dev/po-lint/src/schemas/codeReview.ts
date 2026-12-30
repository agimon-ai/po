import { z } from 'zod';

/** The cockpit's ask, validated where it enters the session from the browser. */
export const codeReviewRequestSchema = z
  .object({
    kind: z.enum(['fix', 'rules']),
    keys: z.array(z.string().min(1).max(128)).min(1).max(200),
    /** The person's own words about the findings, passed to Po as written. */
    comment: z.string().max(2000).optional(),
  })
  .strict();

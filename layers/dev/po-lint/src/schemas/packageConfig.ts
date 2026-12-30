import { z } from 'zod';

const modelReference = z.string().regex(/^[^/\s]+\/.+$/);

export const packageConfigSchema = z
  .object({
    reviewConcurrency: z.number().int().min(1).max(128).default(3),
    globalReviewConcurrency: z.number().int().min(1).max(128).optional(),
    /**
     * Overrides the review agent's own model. Absent means the agent definition decides. A list orders the
     * models content review tries; code review uses the first.
     */
    reviewModel: z.union([modelReference, z.array(modelReference).min(1).max(8)]).optional(),
    /** `any` lets content review fall back to any other signed-in model; `configured` keeps it to the ones named. */
    reviewFallback: z.enum(['any', 'configured']).default('any'),
    reviewTimeoutMs: z.number().int().min(100).max(600000).default(120000),
    /**
     * Ignored. Reviews run through the review agent, whose definition sets its own limits. Still accepted
     * because a strict schema would otherwise reject a config written for the earlier release and turn
     * vibe-lint off for the whole session.
     */
    maxTokens: z.number().int().optional(),
  })
  .strict();

export type VibeLintPackageConfig = z.infer<typeof packageConfigSchema>;

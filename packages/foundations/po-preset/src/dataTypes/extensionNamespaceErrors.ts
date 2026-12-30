import { Data } from 'effect';

export class LintEvidenceFailure extends Data.TaggedError('LintEvidenceFailure')<{ cause: unknown }> {}

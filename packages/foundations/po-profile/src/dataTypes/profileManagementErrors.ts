import { Data } from 'effect';

const EDIT_REFUSED_MESSAGES = {
  400: 'Invalid profile edit',
  403: 'Profile section is read-only',
  404: 'Unknown profile',
  409: 'Profile configuration changed. Reload before saving again.',
  500: 'Some changes were saved and could not be undone. Reload to see what changed.',
  503: 'Profile storage unavailable',
} as const;

export class EditRefused extends Data.TaggedError('EditRefused')<{
  readonly status: 400 | 403 | 404 | 409 | 500 | 503;
}> {
  override get message(): string {
    return EDIT_REFUSED_MESSAGES[this.status];
  }
}

import { t } from '@agimon-ai/po-core/native';
import { Data } from 'effect';

/** Read when it is thrown, so it follows the language. */
export class CloudSignedOutError extends Data.TaggedError('CloudSignedOutError')<{}> {
  override get message(): string {
    return t('native.cloud.signedOut', 'Sign in again to reach Po Cloud.');
  }
}

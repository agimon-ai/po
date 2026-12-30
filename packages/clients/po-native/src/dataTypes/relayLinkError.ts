import { t } from '@agimon-ai/po-core/native';
import { Data } from 'effect';

/**
 * A scanned relay link: relay links no longer pair phones, so the phone should sign in to Po Cloud instead.
 * Typed so the connect card offers sign-in from `code`, never by matching translated text.
 */
export class RelayLinkError extends Data.TaggedError('RelayLinkError')<{}> {
  readonly code = 'relay_link' as const;

  override get message(): string {
    return t(
      'native.hostRuntimes.relaySignIn',
      'Sign in to Po Cloud to use this computer. Relay links no longer pair phones.',
    );
  }
}

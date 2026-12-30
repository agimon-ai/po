import { Data } from 'effect';

import type { VaultErrorCode } from '../services/vault/type';

const MESSAGES: Readonly<Record<VaultErrorCode, string>> = {
  locked: 'The vault is locked.',
  corrupt: 'The vault entry is unreadable.',
  expired: 'The vault entry expired.',
  revoked: 'Access was revoked.',
  denied: 'Access was denied.',
  unsupported: 'The vault operation is not supported.',
  unreachable: 'The vault could not be reached.',
  uncertain: 'The previous redemption could not be confirmed.',
  unavailable: 'The vault is unavailable.',
  invalid: 'The vault request is invalid.',
  conflict: 'The vault entry changed.',
};

/**
 * Every vault failure. The message is fixed per code, so no key, value or upstream cause can
 * reach a log or a response through it. Consumers match on `code`.
 */
export class VaultError extends Data.TaggedError('VaultError')<{
  readonly code: VaultErrorCode;
}> {
  override get message(): string {
    return MESSAGES[this.code];
  }
}

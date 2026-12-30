import { t } from '@agimon-ai/po-core/native';
import { Data } from 'effect';

export class HostLinkApiUnavailable extends Data.TaggedError('HostLinkApiUnavailable')<{
  readonly phoneUUID: string;
}> {
  override get message(): string {
    return t(
      'native.hostLinks.updateRequired',
      'Update Po on this host to use host links. Its paired sessions remain available.',
    );
  }
}

export class HostLinkConfirmationNeeded extends Data.TaggedError('HostLinkConfirmationNeeded')<{
  readonly message: string;
}> {}

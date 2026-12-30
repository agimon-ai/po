import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Schema } from 'effect';

const decodeHex = Schema.decodeSync(Schema.Uint8ArrayFromHex);
const encodeKey = Schema.encodeSync(Schema.Uint8ArrayFromBase64Url);

export function sha256Base64Url(value: string): string {
  return encodeKey(decodeHex(sha256(value)));
}

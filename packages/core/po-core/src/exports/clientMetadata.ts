export type { PoClientMetadata, PoClientMetadataResult, PoClientMetadataSource } from '../schemas/clientMetadata';
export {
  PO_CLIENT_METADATA_HEADER,
  MAX_PO_CLIENT_METADATA_ENCODED_BYTES,
  isPoClientToken,
  normalizeClientDeviceName,
  encodePoClientMetadata,
  poClientMetadataFrom,
  poClientMetadataPreface,
} from '../services/clientMetadata/_lib/codec';
export { clientDeviceLabelsFor, deviceLabelFor } from '../services/clientMetadata/_lib/deviceLabel';

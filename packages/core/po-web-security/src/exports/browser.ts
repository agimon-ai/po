export {
  type BundleAssetVerificationFailure,
  type BundleAssetVerificationResult,
  type BundleVerificationFailure,
  type BundleVerificationResult,
  verifyAttestation,
  verifyBundleAsset,
  verifySignedBundleManifest,
} from '../services/browserBundleVerifier';
export {
  ATTESTATION_TAG,
  BUNDLE_MANIFEST_ROUTE,
  BUNDLE_MANIFEST_VERSION,
  type BundleAsset,
  type BundleManifest,
  type BundleProfile,
  NATIVE_COMPOSITION_MAX_BYTES,
  NATIVE_ENTRY_CONTENT_TYPE,
  NATIVE_ENTRY_PATH,
  type SignedBundleManifest,
  WEB_ENTRY_PATH,
  assetFor,
  attestationBytes,
  canonicalManifest,
  digestFor,
  isBundleManifest,
  isSignedBundleManifest,
} from '../types/bundleManifest';
export { DEFAULT_REPLAY_WINDOW, SEALED_HTTP_REPLAY_WINDOW, type SealedChannelOptions } from '../types/sealedChannel';
export {
  type OpenResult,
  type SealResult,
  type SealedChannel,
  channelFromSecret,
  connectSealedChannel,
  deriveEcdhSecret,
  deriveHkdfBits,
  encodeBase64Url,
  generateEcdhKeyPair,
  prepareSealedChannel,
} from '../services/browserSealedChannel';
export {
  type SealedTransport,
  createSealedTransport,
  poRequestInit,
  bindBrowserTransport,
  browserTransport,
  browserTransportForHost,
} from '../services/sealedTransport';
export { connectAdmittedPrivateRelay, connectPrivateRelay } from '../services/privateRelay/client';
export type { PrivateRelayClient, PrivateRelayClientOptions } from '../services/privateRelay/type';

export {
  createClientIdentity,
  createBrowserClientIdentity,
  bindClientMetadata,
  clientMetadata,
  updateClientDeviceName,
  refreshClientDeviceName,
} from '../services/clientIdentity';
export type { ClientIdentity, ClientIdentityOptions, BrowserIdentityOptions } from '../services/clientIdentity/type';

export { federationEnvelopeFields, validOrgClaims, type FederationOrgClaims } from '../types/federation';
export { FEDERATION_FRESHNESS } from '../types/federation';
export {
  type PasskeyOutcome,
  type StepUpStatus,
  STEP_UP_HEADER,
  assertionFor,
  assertionOutcomeFor,
  fetchWithStepUp,
  fetchWithStepUpForHost,
  fetchWithStepUpOutcome,
  passkeysAvailable,
  registerPasskey,
  signInWithPasskey,
} from '../services/passkeyClient';
export { type SecurityLogger } from '../services/securityLogger';

export { validTime as validFederationTime } from '../types/federation';

// P-256 proofs shared by Node and workerd, without filesystem-backed bundle signing.
export { verifyDeviceSignature } from '../services/deviceSignature';
export { signEnvelope, verifyEnvelope } from '../services/federationEnvelope';
export {
  createFederationVerifier,
  federationDigest,
  federationKeyThumbprint,
  fetchFirstOrigin,
  hostOrigins,
  isFederationIssuerOrigin,
} from '../services/federationVerifier';
export type {
  FederationCaller,
  FederationConsentGrant,
  FederationTokenClaims,
  FederationReplayStore,
  FederationJwk,
  FederationIssuerPin,
  FederationAuthority,
  FederationVerifierPorts,
  FederationVerifyInput,
  FederationRequestProof,
} from '../services/federationVerifier/type';
export { createFederationIssuerHttp } from '../services/federationIssuerHttp';
export type {
  FederationDeviceKeyProof,
  FederationDeviceKeyResponse,
  FederationRevocation,
  FederationFeedState,
  FederationIssuerHttpPorts,
} from '../services/federationIssuerHttp/type';
export {
  WEB_SECURITY_CRYPTO_SERVICE,
  WebSecurityCrypto,
  resolveWebSecurityCrypto,
  type WebSecurityCipher,
  type WebSecurityCryptoInput,
  type WebSecurityCryptoService,
  type WebSecurityDecipher,
  type WebSecurityEcdh,
  type WebSecurityHash,
  type WebSecurityJwk,
  type WebSecurityKeyObject,
  type WebSecurityPublicKey,
} from '../services/hostBindings';

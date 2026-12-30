import { defineApiContract, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';

/** own-hub-link is reserved for phase 5 and currently refused. */
export type PersonalOrgTrigger = 'cloud-workspace' | 'own-hub-link';
export interface IdentityWorkspaceAllocation {
  orgId: string;
  workspaceId: string;
}
export interface IdentityWorkspaceCreationIntent {
  name?: string;
  coordinatorHome?: boolean;
}
export interface IdentityWorkspaceProvisioningResult extends IdentityWorkspaceAllocation {
  provisioningJobId?: string;
  created: boolean;
}
export interface IdentityProvisioningItem {
  id: string;
  kind: 'materialize-workspace';
  payload: IdentityWorkspaceAllocation & IdentityWorkspaceCreationIntent;
}
/** Trusted host API, not an HTTP authentication boundary. Hosts authenticate the subject first. */
export interface IdentityProvisioningApi {
  ensurePersonalOrg(subject: string, trigger: PersonalOrgTrigger): Promise<IdentityWorkspaceAllocation>;
  allocateWorkspace(
    subject: string,
    orgId: string,
    intent?: IdentityWorkspaceCreationIntent,
  ): Promise<IdentityWorkspaceProvisioningResult>;
  materializeWorkspaceAllocation(input: IdentityWorkspaceAllocation & { jobId?: string }): Promise<void>;
  listOrgWorkspaces(subject: string, orgId: string): Promise<IdentityWorkspaceAllocation[]>;
  isWorkspaceAllocatedToOrg(subject: string, orgId: string, workspaceId: string): Promise<boolean>;
  listProvisioningOutbox(): Promise<IdentityProvisioningItem[]>;
  ackProvisioningOutbox(id: string): Promise<void>;
}

const proof = {
  type: 'object',
  required: ['deviceId', 'org', 'issuedAt', 'expiresAt', 'nonce', 'signature'],
  properties: {
    deviceId: { type: 'string' },
    org: { type: 'string' },
    issuedAt: { type: 'integer' },
    expiresAt: { type: 'integer' },
    nonce: { type: 'string' },
    signature: { type: 'string' },
    publicKey: { type: 'string' },
    assurance: { type: 'string', enum: ['hardware', 'software'] },
    name: { type: 'string', minLength: 1, maxLength: 64 },
    model: { type: 'string', minLength: 1, maxLength: 64 },
    targetDeviceId: { type: 'string' },
    grant: { type: 'object' },
    approval: { type: 'object' },
    hubEnrollment: { type: 'object' },
  },
};
const post = (
  path: string,
  description: string,
  schema: object,
  authentication: PoHttpContract['authentication'],
): PoHttpContract => ({
  id: `identity:${path}`,
  scope: 'host',
  path: `/api/auth/${path}`,
  method: 'POST',
  description,
  authentication,
  availability: 'Only when the identity issuer is composed',
  body: { contentType: 'application/json', required: true, schema },
  responses: {
    '200': { description: 'Identity operation completed', contentType: 'application/json', schema: { type: 'object' } },
    '400': { description: 'Invalid input' },
    '401': { description: 'Authentication or fresh proof required' },
    '403': { description: 'Current authority required' },
    '409': { description: 'Ownership transfer or Apple credential required' },
  },
});

/** Data-only contracts. Better Auth owns its version-pinned plugin protocol schemas. */
export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'identity:providers',
      scope: 'host',
      path: '/api/auth/providers',
      method: 'GET',
      description: 'Configured sign-in provider names only',
      authentication: 'none',
      responses: {
        '200': { description: 'Configured providers', contentType: 'application/json', schema: { type: 'object' } },
      },
    },
    ...(['jwks', 'revocations'] as const).map((path): PoHttpContract => ({
      id: `identity:${path}`,
      scope: 'host',
      path: `/api/auth/${path}`,
      method: 'GET',
      description: path === 'jwks' ? 'Issuer public signing keys' : 'Cursor-based issuer revocations without addresses',
      authentication: 'none',
      responses: {
        '200': {
          description: 'Issuer public state',
          contentType: 'application/json',
          schema: path === 'jwks' ? { type: 'object' } : { type: 'array', items: { type: 'object' } },
        },
      },
      ...(path === 'revocations'
        ? {
            parameters: [
              { name: 'after', in: 'query' as const, required: false, schema: { type: 'integer', minimum: 0 } },
            ],
          }
        : {}),
    })),
    {
      ...post(
        'device-key',
        'Resolve an in-scope device key with a fresh enrolled hub signature, without a person cookie',
        { type: 'object', required: ['proof'], properties: { proof: { type: 'object' } } },
        'device',
      ),
      responses: {
        '200': {
          description: 'Registry device key and current recovery epoch',
          contentType: 'application/json',
          schema: { type: 'object' },
        },
        '404': { description: 'Unknown, unauthorized or out-of-scope key or host proof' },
      },
    },
    post(
      'devices/enroll',
      'Enroll with an account session and new-key enroll proof; later devices require C10 approval or trusted-hub attestation',
      proof,
      'owner',
    ),
    {
      id: 'identity:devices',
      scope: 'host',
      path: '/api/auth/devices',
      method: 'GET',
      description: 'List same-person devices, without keys or routing metadata',
      authentication: 'owner',
      responses: { '200': { description: 'Device list', contentType: 'application/json', schema: { type: 'object' } } },
    },
    post(
      'devices/approval/request',
      'Create a five-minute same-person approval rendezvous using new-key approval-request proof',
      { type: 'object', required: ['proof'], properties: { proof } },
      'owner',
    ),
    post(
      'devices/approval',
      'Submit trusted device approval for an opaque rendezvous code',
      {
        type: 'object',
        required: ['code', 'approval'],
        properties: { code: { type: 'string' }, approval: { type: 'object' } },
      },
      'device',
    ),
    {
      id: 'identity:devices/approval:lookup',
      scope: 'host',
      path: '/api/auth/devices/approval',
      method: 'GET',
      description: 'Same-person approval challenge lookup and polling',
      authentication: 'owner',
      parameters: [{ name: 'code', in: 'query', required: true, schema: { type: 'string' } }],
      responses: {
        '200': { description: 'Approval challenge', contentType: 'application/json', schema: { type: 'object' } },
      },
    },
    post(
      'devices/approval/reject',
      'Reject a pending request with trusted approval-reject proof targeting its deviceId',
      { type: 'object', required: ['code', 'proof'], properties: { code: { type: 'string' }, proof } },
      'device',
    ),
    post(
      'devices/recovery/rotate',
      'Rotate the recovery code with trusted rotate-recovery-code proof',
      { type: 'object', required: ['proof'], properties: { proof } },
      'device',
    ),
    post(
      'hubs/claim',
      'Record an enrolled-device-signed claim and nested QR hub attestation',
      { type: 'object', required: ['claim'], properties: { claim: { type: 'object' } } },
      'device',
    ),
    post(
      'devices/recovery/code',
      'Immediately recover with a single-use code and new-key recover-code proof',
      { type: 'object', required: ['proof', 'recoveryCode'], properties: { proof, recoveryCode: { type: 'string' } } },
      'owner',
    ),
    post(
      'devices/recovery/start',
      'Start a durable 72-hour wait with new-key recover-start proof',
      { type: 'object', required: ['proof'], properties: { proof } },
      'owner',
    ),
    post(
      'devices/recovery/cancel',
      'Cancel by email token or trusted cancel-recovery proof targeting recoveryId',
      { type: 'object', properties: { cancelToken: { type: 'string' }, proof } },
      'none',
    ),
    post(
      'devices/recovery/admin-approve',
      'Current enrolled org-admin proof targeting recoveryId; grants only that org',
      { type: 'object', required: ['proof'], properties: { proof } },
      'device',
    ),
    post('devices/revoke', 'Revoke a same-person device using an enrolled device signature', proof, 'device'),
    post(
      'identity-token',
      'Mint device-bound C1 for a current member with a fresh enrolled-device proof',
      proof,
      'device',
    ),
    post(
      'delegated-token',
      'Mint C2 with fresh calling-host proof and a current owner-device-signed C5 grant',
      proof,
      'device',
    ),
    post(
      'personal-org',
      'Provision the authenticated personal org; cloud-workspace trigger atomically allocates its first workspace',
      { type: 'object', properties: { trigger: { type: 'string', enum: ['cloud-workspace'] } } },
      'owner',
    ),
    post(
      'delete-account',
      'Delete identity after sole-company-owner checks and durable Apple/purge outbox admission',
      { type: 'object' },
      'owner',
    ),
    post(
      'email-otp/send-verification-otp',
      'Send an email code through the configured sender port',
      {
        type: 'object',
        required: ['email', 'type'],
        properties: { email: { type: 'string' }, type: { type: 'string' } },
      },
      'none',
    ),
    post(
      'sign-in/email-otp',
      'Verify an email code and create an account or session without an organization',
      {
        type: 'object',
        required: ['email', 'otp'],
        properties: { email: { type: 'string' }, otp: { type: 'string' } },
      },
      'none',
    ),
    post(
      'sign-in/social',
      'Provider sign-in; native Apple also requires authorizationCode and a nonce-bound idToken',
      {
        type: 'object',
        required: ['provider'],
        properties: {
          provider: { type: 'string' },
          idToken: { type: 'object' },
          authorizationCode: { type: 'string' },
        },
      },
      'none',
    ),
  ],
  sockets: [],
  dynamic: [
    'Better Auth 1.7.12 organization, OAuth callback, Expo, email/magic-link, OIDC/SAML and optional web-passkey endpoint schemas are supplied by the composed Better Auth plugins.',
  ],
});
export default apiContracts;

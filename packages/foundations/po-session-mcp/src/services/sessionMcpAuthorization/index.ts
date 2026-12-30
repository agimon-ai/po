import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { Result } from 'effect';
import { Base64Url, Hex } from 'effect/encoding';

import { SessionMcpOAuthError } from '../../dataTypes/SessionMcpOAuthError';
import type { SessionMcpRouting } from '../../types/sessionMcp';
import { opaque } from './opaque';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
const AUTHORIZATION_CODE_TTL_MS = 5 * 60_000;
const CLIENT_ID_BYTES = 18;
const CLIENT_SECRET_BYTES = 32;
const DEFAULT_MAX_RECORDS = 10_000;
const GRANT_ID_BYTES = 18;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
const TOKEN_BYTES = 32;
const URL_TOKEN_HEADER = Base64Url.encode(textEncoder.encode('{"alg":"HS256","typ":"JWT"}'));
const URL_TOKEN_ISSUER = 'po-session-mcp';
const URL_TOKEN_MAX_LENGTH = 4096;

export type SessionMcpScope = 'restricted' | 'session';
export type { SessionMcpRouting } from '../../types/sessionMcp';

/**
 * Preserve conversation routing for old registrations, including the former session wire value.
 */
export function sessionMcpRouting(value: unknown): SessionMcpRouting {
  if (value === 'single_session') return value;
  if (value === undefined || value === 'session' || value === 'conversation') return 'conversation';
  throw new SessionMcpOAuthError({ code: 'invalid_request', message: 'Session MCP routing is not supported.' });
}

const SESSION_MCP_TOOL_PREFIX_MAX_LENGTH = 24;
const SESSION_MCP_TOOL_PREFIX = /^[a-z0-9]+(?:_[a-z0-9]+)*$/u;
const FALLBACK_TOOL_PREFIXES = Object.freeze([
  'alba',
  'bruno',
  'cora',
  'dex',
  'elio',
  'fern',
  'gus',
  'hana',
  'ivo',
  'juno',
  'kai',
  'lena',
  'milo',
  'nora',
  'otto',
  'pia',
]);

/**
 * Remote tool names are `${prefix}_${name}`. The prefix keeps them distinct from
 * the remote agent's native tools and stays inside OpenAI and MCP name rules.
 */
export function sessionMcpToolPrefix(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length > SESSION_MCP_TOOL_PREFIX_MAX_LENGTH ||
    !SESSION_MCP_TOOL_PREFIX.test(value)
  ) {
    throw new SessionMcpOAuthError({
      code: 'invalid_request',
      message: `Tool prefix must be 1 to ${SESSION_MCP_TOOL_PREFIX_MAX_LENGTH} lowercase letters or digits, joined by single underscores.`,
    });
  }
  return value;
}

function randomIndex(length: number): number {
  const limit = Math.floor(0x1_0000_0000 / length) * length;
  const buffer = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(buffer);
    value = buffer[0]!;
  } while (value >= limit);
  return value % length;
}

/** Normalized session name, or a random readable word when the name is empty or the CLI default. */
export function defaultSessionMcpToolPrefix(sessionName: string): string {
  const prefix = sessionName
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, SESSION_MCP_TOOL_PREFIX_MAX_LENGTH)
    .replace(/_+$/u, '');
  if (prefix !== '' && prefix !== 'untitled') return prefix;
  return FALLBACK_TOOL_PREFIXES[randomIndex(FALLBACK_TOOL_PREFIXES.length)]!;
}

export interface SessionMcpClient {
  readonly clientId: string;
  readonly name: string;
  readonly redirectUri: string;
  readonly tokenEndpointAuthMethod: 'client_secret_post' | 'api_key' | 'url_token';
  readonly createdAt: number;
}

export interface CreatedSessionMcpClient extends SessionMcpClient {
  /** Returned once. Only a SHA-256 digest is retained by the service. */
  readonly clientSecret: string;
}

export interface SessionMcpAuthorizationBinding {
  readonly clientId: string;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly audience: string;
  readonly scope: SessionMcpScope;
  /** Fixed at registration. Legacy persisted values are normalized at read time. */
  readonly routing?: SessionMcpRouting;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  /** Fixed at creation. Absent on legacy registrations, which keep bare tool names. */
  readonly toolPrefix?: string;
  /** Durable server identity for stable MCP server bindings; absent on legacy session-addressed bindings. */
  readonly serverId?: string;
  /** Monotonic server binding revision; incremented on every durable server move. */
  readonly bindingRevision?: number;
}

export type CreateSessionMcpAuthorizationBindingInput = Omit<
  SessionMcpAuthorizationBinding,
  'scope' | 'tools' | 'skills'
> &
  (
    | { readonly scope: 'session'; readonly tools?: never; readonly skills?: never }
    | { readonly scope?: 'restricted'; readonly tools: readonly string[]; readonly skills: readonly string[] }
  );

export interface SessionMcpGrant extends SessionMcpAuthorizationBinding {
  readonly id: string;
  readonly createdAt: number;
}

export interface SessionMcpAccessGrant extends SessionMcpGrant {
  readonly expiresAt: number;
}

export interface SessionMcpTokenResponse {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresIn: number;
  readonly grant: SessionMcpGrant;
}

export interface SessionMcpAuthorizationServiceOptions {
  readonly now?: () => number;
  readonly authorizationCodeTtlMs?: number;
  readonly accessTokenTtlMs?: number;
  readonly refreshTokenTtlMs?: number;
  /** Maximum combined authorization codes, grants, tokens, and refresh-token tombstones. */
  readonly maxRecords?: number;
  /** Host synchronous crypto service used for SHA-256, HMAC-SHA-256, and constant-time equality. */
  readonly hostCrypto?: PoHostCryptoService;
}

export type CreateSessionMcpClientInput =
  | { readonly name: string; readonly redirectUri: string; readonly authMethod?: 'oauth' }
  | { readonly name: string; readonly authMethod: 'api_key' | 'url_token'; readonly redirectUri?: never };

export interface IssueSessionMcpAuthorizationCodeInput {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
}

export type SessionMcpTokenRequest =
  | {
      readonly grantType: 'authorization_code';
      readonly clientId: string;
      readonly clientSecret: string;
      readonly code: string;
      readonly redirectUri: string;
      readonly codeVerifier: string;
    }
  | {
      readonly grantType: 'refresh_token';
      readonly clientId: string;
      readonly clientSecret: string;
      readonly refreshToken: string;
    };

export interface SessionMcpAuthorizationCode {
  readonly code: string;
  readonly grant: SessionMcpGrant;
  readonly expiresAt: number;
}

export interface SessionMcpPersistentRegistration {
  readonly client: SessionMcpClient;
  readonly secretHash: string;
  readonly workspaceId: string;
  readonly binding: Omit<SessionMcpAuthorizationBinding, 'sessionGeneration'>;
  readonly verifiedAt: number;
}

export interface SessionMcpAuthorizationService {
  createClient(input: CreateSessionMcpClientInput): CreatedSessionMcpClient;
  readClient(clientId: string): SessionMcpClient | undefined;
  listClients(): readonly SessionMcpClient[];
  revokeClient(clientId: string): boolean;
  createAuthorizationBinding(input: CreateSessionMcpAuthorizationBindingInput): SessionMcpAuthorizationBinding;
  readAuthorizationBinding(clientId: string): SessionMcpAuthorizationBinding | undefined;
  persistentRegistration(
    clientId: string,
    workspaceId: string,
    verifiedAt: number,
  ): SessionMcpPersistentRegistration | undefined;
  restorePersistentRegistration(registration: SessionMcpPersistentRegistration, sessionGeneration: number): boolean;
  issueAuthorizationCode(input: IssueSessionMcpAuthorizationCodeInput): SessionMcpAuthorizationCode;
  exchangeToken(request: SessionMcpTokenRequest): SessionMcpTokenResponse;
  issueUrlToken(clientId: string): string;
  authenticateUrlToken(token: string, audience: string): SessionMcpAccessGrant | undefined;
  authenticateAccessToken(token: string, audience: string): SessionMcpAccessGrant | undefined;
  revokeGrant(grantId: string): boolean;
  revokeSessionGeneration(sessionId: string, sessionGeneration: number): number;
  revokeSession(sessionId: string): number;
  rebindServerClients(
    serverId: string,
    targetSessionId: string,
    targetGeneration: number,
    bindingRevision: number,
  ): readonly string[];
  revokeServerClients(serverId: string): readonly string[];
}

interface StoredClient extends SessionMcpClient {
  readonly secretHash: Uint8Array;
}

interface StoredCode {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly grant: SessionMcpGrant;
  readonly expiresAt: number;
}

interface StoredAccessToken {
  readonly grant: SessionMcpGrant;
  readonly familyId: string;
  readonly expiresAt: number;
}

interface StoredRefreshToken extends StoredAccessToken {
  readonly familyExpiresAt: number;
}

interface ConsumedRefreshToken {
  readonly clientId: string;
  readonly grantId: string;
  readonly familyId: string;
  readonly expiresAt: number;
}

interface SessionMcpUrlTokenClaims {
  readonly aud: string;
  readonly iat: number;
  readonly iss: typeof URL_TOKEN_ISSUER;
  readonly sid: string;
  readonly sub: string;
}

function parseUrlToken(
  token: string,
): { readonly claims: SessionMcpUrlTokenClaims; readonly input: string; readonly signature: Uint8Array } | undefined {
  if (token.length > URL_TOKEN_MAX_LENGTH) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [header, payload, encodedSignature] = parts;
  if (
    header !== URL_TOKEN_HEADER ||
    !/^[A-Za-z0-9_-]{1,2048}$/u.test(payload!) ||
    !/^[A-Za-z0-9_-]{43}$/u.test(encodedSignature!)
  )
    return undefined;
  try {
    const payloadBytes = Result.getOrThrow(Base64Url.decode(payload!));
    const signature = Result.getOrThrow(Base64Url.decode(encodedSignature!));
    if (
      Base64Url.encode(payloadBytes) !== payload ||
      signature.length !== 32 ||
      Base64Url.encode(signature) !== encodedSignature
    )
      return undefined;
    const value: unknown = JSON.parse(textDecoder.decode(payloadBytes));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const claims = value as Partial<SessionMcpUrlTokenClaims>;
    if (
      Object.keys(value).sort().join(',') !== 'aud,iat,iss,sid,sub' ||
      claims.iss !== URL_TOKEN_ISSUER ||
      typeof claims.sub !== 'string' ||
      claims.sub === '' ||
      typeof claims.sid !== 'string' ||
      claims.sid === '' ||
      typeof claims.aud !== 'string' ||
      claims.aud === '' ||
      typeof claims.iat !== 'number' ||
      !Number.isSafeInteger(claims.iat)
    )
      return undefined;
    return { claims: claims as SessionMcpUrlTokenClaims, input: `${header}.${payload}`, signature };
  } catch {
    return undefined;
  }
}

function requireHttpsUrl(value: string, label: string, allowQuery: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SessionMcpOAuthError({ code: 'invalid_request', message: `${label} must be an absolute HTTPS URL.` });
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    (!allowQuery && parsed.search !== '')
  ) {
    throw new SessionMcpOAuthError({
      code: 'invalid_request',
      message: `${label} must be an absolute HTTPS URL without credentials, a query, or a fragment.`,
    });
  }
  return parsed.href;
}

function requireName(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === '')
    throw new SessionMcpOAuthError({ code: 'invalid_request', message: `${label} must not be empty.` });
  return normalized;
}

function exactUniqueGrants(values: readonly string[], label: string): readonly string[] {
  if (values.some((value) => value === '' || value !== value.trim())) {
    throw new SessionMcpOAuthError({
      code: 'invalid_request',
      message: `${label} grants must contain exact non-empty names.`,
    });
  }
  return Object.freeze([...new Set(values)]);
}

/** In-memory restricted OAuth authority. It intentionally has no discovery or client registration surface. */
export function createSessionMcpAuthorizationService(
  options: SessionMcpAuthorizationServiceOptions = {},
): SessionMcpAuthorizationService {
  const now = options.now ?? Date.now;
  const codeTtl = options.authorizationCodeTtlMs ?? AUTHORIZATION_CODE_TTL_MS;
  const accessTtl = options.accessTokenTtlMs ?? ACCESS_TOKEN_TTL_MS;
  const refreshTtl = options.refreshTokenTtlMs ?? REFRESH_TOKEN_TTL_MS;
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 3) {
    throw new Error('Session MCP authorization maxRecords must be a safe integer of at least 3.');
  }
  const hostCrypto = options.hostCrypto;
  if (!hostCrypto?.sha256Sync || !hostCrypto.hmacSha256Sync) {
    throw new Error(
      'Session MCP authorization requires injected hostCrypto with synchronous SHA-256 and HMAC-SHA-256.',
    );
  }
  const cryptoApi = {
    sha256: (value: string): Uint8Array => hostCrypto.sha256Sync!(textEncoder.encode(value)),
    hmacSha256: (key: Uint8Array, value: string): Uint8Array =>
      hostCrypto.hmacSha256Sync!(key, textEncoder.encode(value)),
    timingSafeEqual: (left: Uint8Array, right: Uint8Array): boolean =>
      left.byteLength === right.byteLength && hostCrypto.timingSafeEqual(left, right),
  };
  const digest = (value: string): Uint8Array => cryptoApi.sha256(value);
  const tokenKey = (value: string): string => Hex.encode(digest(value));
  const exactSecret = (actual: string, expectedHash: Uint8Array): boolean =>
    cryptoApi.timingSafeEqual(digest(actual), expectedHash);
  const urlTokenSignature = (input: string, key: Uint8Array): Uint8Array => cryptoApi.hmacSha256(key, input);

  const clients = new Map<string, StoredClient>();
  const bindings = new Map<string, SessionMcpAuthorizationBinding>();
  const grants = new Map<string, SessionMcpGrant>();
  const codes = new Map<string, StoredCode>();
  const accessTokens = new Map<string, StoredAccessToken>();
  const refreshTokens = new Map<string, StoredRefreshToken>();
  const consumedRefreshTokens = new Map<string, ConsumedRefreshToken>();

  const publicClient = ({ secretHash: _secretHash, ...client }: StoredClient): SessionMcpClient => client;

  const recordCount = (): number =>
    grants.size + codes.size + accessTokens.size + refreshTokens.size + consumedRefreshTokens.size;

  const sweep = (): void => {
    const currentTime = now();
    for (const [key, value] of codes) if (value.expiresAt <= currentTime) codes.delete(key);
    for (const [key, value] of accessTokens) if (value.expiresAt <= currentTime) accessTokens.delete(key);
    for (const [key, value] of refreshTokens) if (value.expiresAt <= currentTime) refreshTokens.delete(key);
    for (const [key, value] of consumedRefreshTokens) {
      if (value.expiresAt <= currentTime) consumedRefreshTokens.delete(key);
    }

    const referencedGrants = new Set<string>();
    for (const value of codes.values()) referencedGrants.add(value.grant.id);
    for (const value of accessTokens.values()) referencedGrants.add(value.grant.id);
    for (const value of refreshTokens.values()) referencedGrants.add(value.grant.id);
    for (const value of consumedRefreshTokens.values()) referencedGrants.add(value.grantId);
    for (const grantId of grants.keys()) if (!referencedGrants.has(grantId)) grants.delete(grantId);
  };

  const requireCapacity = (additionalRecords: number): void => {
    sweep();
    if (recordCount() + additionalRecords > maxRecords) {
      throw new SessionMcpOAuthError({ code: 'invalid_request', message: 'The authorization service is at capacity.' });
    }
  };

  const authenticateClient = (clientId: string, clientSecret: string): StoredClient => {
    const client = clients.get(clientId);
    if (client === undefined || !exactSecret(clientSecret, client.secretHash)) {
      throw new SessionMcpOAuthError({ code: 'invalid_client', message: 'Client authentication failed.' });
    }
    return client;
  };

  const revokeGrant = (grantId: string): boolean => {
    if (!grants.delete(grantId)) return false;
    for (const [key, value] of codes) if (value.grant.id === grantId) codes.delete(key);
    for (const [key, value] of accessTokens) if (value.grant.id === grantId) accessTokens.delete(key);
    for (const [key, value] of refreshTokens) if (value.grant.id === grantId) refreshTokens.delete(key);
    return true;
  };

  const revokeFamily = (familyId: string, grantId: string): void => {
    revokeGrant(grantId);
    for (const [key, value] of accessTokens) if (value.familyId === familyId) accessTokens.delete(key);
    for (const [key, value] of refreshTokens) if (value.familyId === familyId) refreshTokens.delete(key);
  };

  const mintTokens = (
    grant: SessionMcpGrant,
    familyId = opaque(GRANT_ID_BYTES),
    familyExpiresAt = now() + refreshTtl,
  ): SessionMcpTokenResponse => {
    const issuedAt = now();
    const accessExpiresAt = Math.min(issuedAt + accessTtl, familyExpiresAt);
    const accessToken = opaque(TOKEN_BYTES);
    const refreshToken = opaque(TOKEN_BYTES);
    accessTokens.set(tokenKey(accessToken), { grant, familyId, expiresAt: accessExpiresAt });
    refreshTokens.set(tokenKey(refreshToken), {
      grant,
      familyId,
      expiresAt: familyExpiresAt,
      familyExpiresAt,
    });
    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: Math.max(0, Math.floor((accessExpiresAt - issuedAt) / 1000)),
      grant,
    };
  };

  return {
    createClient(input) {
      const createdAt = now();
      const clientId = opaque(CLIENT_ID_BYTES);
      const clientSecret = opaque(CLIENT_SECRET_BYTES);
      const urlCredential = input.authMethod === 'url_token';
      const headerCredential = input.authMethod === 'api_key';
      let redirectUri = '';
      if (!urlCredential && !headerCredential) {
        if (typeof input.redirectUri !== 'string') {
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'Redirect URI must be an absolute HTTPS URL.',
          });
        }
        redirectUri = requireHttpsUrl(input.redirectUri, 'Redirect URI', true);
      }
      const client: StoredClient = {
        clientId,
        name: requireName(input.name, 'Client name'),
        redirectUri,
        tokenEndpointAuthMethod: urlCredential ? 'url_token' : headerCredential ? 'api_key' : 'client_secret_post',
        createdAt,
        secretHash: digest(clientSecret),
      };
      clients.set(clientId, client);
      return { ...publicClient(client), clientSecret };
    },
    readClient(clientId) {
      const client = clients.get(clientId);
      return client === undefined ? undefined : publicClient(client);
    },
    listClients() {
      return [...clients.values()].map(publicClient);
    },
    revokeClient(clientId) {
      if (!clients.delete(clientId)) return false;
      bindings.delete(clientId);
      for (const grant of grants.values()) if (grant.clientId === clientId) revokeGrant(grant.id);
      return true;
    },
    createAuthorizationBinding(input) {
      if (!clients.has(input.clientId))
        throw new SessionMcpOAuthError({ code: 'invalid_client', message: 'Unknown local client.' });
      if (bindings.has(input.clientId)) {
        throw new SessionMcpOAuthError({ code: 'invalid_request', message: 'Client authorization is already bound.' });
      }
      if (!Number.isSafeInteger(input.sessionGeneration) || input.sessionGeneration < 0) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Session generation must be a non-negative safe integer.',
        });
      }
      const routing = sessionMcpRouting(input.routing);
      const scope = input.scope ?? 'restricted';
      if (scope !== 'session' && scope !== 'restricted') {
        throw new SessionMcpOAuthError({ code: 'invalid_request', message: 'Authorization scope is not supported.' });
      }
      let tools: readonly string[];
      let skills: readonly string[];
      if (scope === 'session') {
        if (input.tools !== undefined || input.skills !== undefined) {
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'Session scope cannot include capability grants.',
          });
        }
        tools = Object.freeze([] as string[]);
        skills = Object.freeze([] as string[]);
      } else {
        if (!Array.isArray(input.tools) || !Array.isArray(input.skills)) {
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'Restricted scope requires tool and skill grants.',
          });
        }
        tools = exactUniqueGrants(input.tools, 'Tool');
        skills = exactUniqueGrants(input.skills, 'Skill');
      }
      const toolPrefix = sessionMcpToolPrefix(input.toolPrefix);
      const serverId = input.serverId === undefined ? undefined : requireName(input.serverId, 'Server ID');
      if (
        input.bindingRevision !== undefined &&
        (!Number.isSafeInteger(input.bindingRevision) || input.bindingRevision < 1)
      ) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Binding revision must be a positive safe integer.',
        });
      }
      const binding: SessionMcpAuthorizationBinding = Object.freeze({
        clientId: input.clientId,
        sessionId: requireName(input.sessionId, 'Session ID'),
        sessionGeneration: input.sessionGeneration,
        audience: requireHttpsUrl(input.audience, 'Audience', false),
        scope,
        routing,
        tools,
        skills,
        ...(toolPrefix === undefined ? {} : { toolPrefix }),
        ...(serverId === undefined ? {} : { serverId }),
        ...(input.bindingRevision === undefined ? {} : { bindingRevision: input.bindingRevision }),
      });
      bindings.set(input.clientId, binding);
      return binding;
    },
    readAuthorizationBinding(clientId) {
      return bindings.get(clientId);
    },
    persistentRegistration(clientId, workspaceId, verifiedAt) {
      const client = clients.get(clientId);
      const binding = bindings.get(clientId);
      if (client === undefined || binding === undefined || !Number.isSafeInteger(verifiedAt)) return undefined;
      const { sessionGeneration: _sessionGeneration, ...persistentBinding } = binding;
      return {
        client: publicClient(client),
        secretHash: Hex.encode(client.secretHash),
        workspaceId: requireName(workspaceId, 'Workspace ID'),
        binding: persistentBinding,
        verifiedAt,
      };
    },
    restorePersistentRegistration(registration, sessionGeneration) {
      if (
        bindings.has(registration.client.clientId) ||
        !/^[a-f0-9]{64}$/u.test(registration.secretHash) ||
        !Number.isSafeInteger(sessionGeneration) ||
        sessionGeneration < 0 ||
        registration.client.clientId !== registration.binding.clientId
      )
        return false;
      try {
        // Restarting a runtime revokes its binding, not its durable client registration.
        const held = clients.get(registration.client.clientId);
        if (
          held &&
          (held.redirectUri !== registration.client.redirectUri ||
            held.tokenEndpointAuthMethod !== registration.client.tokenEndpointAuthMethod ||
            !cryptoApi.timingSafeEqual(held.secretHash, Result.getOrThrow(Hex.decode(registration.secretHash))))
        )
          return false;
        if (
          (registration.client.tokenEndpointAuthMethod !== 'client_secret_post' &&
            registration.client.tokenEndpointAuthMethod !== 'api_key' &&
            registration.client.tokenEndpointAuthMethod !== 'url_token') ||
          (registration.client.tokenEndpointAuthMethod !== 'client_secret_post' &&
            (registration.client.redirectUri !== '' || registration.binding.scope !== 'session'))
        )
          return false;
        const client: StoredClient = {
          clientId: requireName(registration.client.clientId, 'Client ID'),
          name: requireName(registration.client.name, 'Client name'),
          redirectUri:
            registration.client.tokenEndpointAuthMethod === 'client_secret_post'
              ? requireHttpsUrl(registration.client.redirectUri, 'Redirect URI', true)
              : registration.client.redirectUri,
          tokenEndpointAuthMethod: registration.client.tokenEndpointAuthMethod,
          createdAt: registration.client.createdAt,
          secretHash: Result.getOrThrow(Hex.decode(registration.secretHash)),
        };
        const routing = sessionMcpRouting(registration.binding.routing);
        const toolPrefix = sessionMcpToolPrefix(registration.binding.toolPrefix);
        const scope = registration.binding.scope;
        const tools =
          scope === 'session' ? Object.freeze([] as string[]) : exactUniqueGrants(registration.binding.tools, 'Tool');
        const skills =
          scope === 'session' ? Object.freeze([] as string[]) : exactUniqueGrants(registration.binding.skills, 'Skill');
        if (
          (scope !== 'session' && scope !== 'restricted') ||
          (scope === 'session' && (registration.binding.tools.length !== 0 || registration.binding.skills.length !== 0))
        ) {
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'Stored Session MCP authorization is invalid.',
          });
        }
        const serverId =
          registration.binding.serverId === undefined
            ? undefined
            : requireName(registration.binding.serverId, 'Server ID');
        const bindingRevision = registration.binding.bindingRevision;
        if (bindingRevision !== undefined && (!Number.isSafeInteger(bindingRevision) || bindingRevision < 1)) {
          throw new SessionMcpOAuthError({ code: 'invalid_request', message: 'Stored binding revision is invalid.' });
        }
        clients.set(client.clientId, client);
        bindings.set(
          client.clientId,
          Object.freeze({
            clientId: client.clientId,
            sessionId: requireName(registration.binding.sessionId, 'Session ID'),
            sessionGeneration,
            audience: requireHttpsUrl(registration.binding.audience, 'Audience', false),
            scope,
            routing,
            tools,
            skills,
            ...(toolPrefix === undefined ? {} : { toolPrefix }),
            ...(serverId === undefined ? {} : { serverId }),
            ...(bindingRevision === undefined ? {} : { bindingRevision }),
          }),
        );
        return true;
      } catch {
        clients.delete(registration.client.clientId);
        return false;
      }
    },
    issueAuthorizationCode(input) {
      const client = clients.get(input.clientId);
      if (client === undefined)
        throw new SessionMcpOAuthError({ code: 'invalid_client', message: 'Unknown local client.' });
      const binding = bindings.get(input.clientId);
      if (binding === undefined) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Client authorization has not been preauthorized.',
        });
      }
      if (client.tokenEndpointAuthMethod !== 'client_secret_post') {
        throw new SessionMcpOAuthError({
          code: 'invalid_client',
          message: 'This client does not support OAuth authorization.',
        });
      }
      if (input.redirectUri !== client.redirectUri) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Redirect URI does not exactly match the registered callback.',
        });
      }
      if (input.codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/u.test(input.codeChallenge)) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'A valid S256 PKCE challenge is required.',
        });
      }
      requireCapacity(2);
      const issuedAt = now();
      const grant: SessionMcpGrant = Object.freeze({
        id: opaque(GRANT_ID_BYTES),
        ...binding,
        createdAt: issuedAt,
      });
      const code = opaque(TOKEN_BYTES);
      const expiresAt = issuedAt + codeTtl;
      grants.set(grant.id, grant);
      codes.set(tokenKey(code), {
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        challenge: input.codeChallenge,
        grant,
        expiresAt,
      });
      return { code, grant, expiresAt };
    },
    exchangeToken(request) {
      const client = authenticateClient(request.clientId, request.clientSecret);
      if (client.tokenEndpointAuthMethod !== 'client_secret_post') {
        throw new SessionMcpOAuthError({
          code: 'invalid_client',
          message: 'This client does not support OAuth tokens.',
        });
      }
      sweep();
      if (request.grantType === 'authorization_code') {
        const codeKey = tokenKey(request.code);
        const stored = codes.get(codeKey);
        if (
          stored === undefined ||
          stored.expiresAt <= now() ||
          stored.clientId !== request.clientId ||
          stored.redirectUri !== request.redirectUri ||
          !/^[A-Za-z0-9\-._~]{43,128}$/u.test(request.codeVerifier) ||
          Base64Url.encode(cryptoApi.sha256(request.codeVerifier)) !== stored.challenge ||
          !grants.has(stored.grant.id)
        ) {
          codes.delete(codeKey);
          if (stored !== undefined) revokeGrant(stored.grant.id);
          throw new SessionMcpOAuthError({
            code: 'invalid_grant',
            message: 'Authorization code is invalid or expired.',
          });
        }
        requireCapacity(1);
        codes.delete(codeKey);
        return mintTokens(stored.grant);
      }
      if (request.grantType === 'refresh_token') {
        const refreshKey = tokenKey(request.refreshToken);
        const replayed = consumedRefreshTokens.get(refreshKey);
        if (replayed !== undefined) {
          if (replayed.clientId === request.clientId && replayed.expiresAt > now()) {
            revokeFamily(replayed.familyId, replayed.grantId);
          }
          throw new SessionMcpOAuthError({ code: 'invalid_grant', message: 'Refresh token is invalid or expired.' });
        }
        const stored = refreshTokens.get(refreshKey);
        if (
          stored === undefined ||
          stored.expiresAt <= now() ||
          stored.grant.clientId !== request.clientId ||
          !grants.has(stored.grant.id)
        ) {
          refreshTokens.delete(refreshKey);
          throw new SessionMcpOAuthError({ code: 'invalid_grant', message: 'Refresh token is invalid or expired.' });
        }
        requireCapacity(2);
        refreshTokens.delete(refreshKey);
        consumedRefreshTokens.set(refreshKey, {
          clientId: stored.grant.clientId,
          grantId: stored.grant.id,
          familyId: stored.familyId,
          expiresAt: stored.familyExpiresAt,
        });
        return mintTokens(stored.grant, stored.familyId, stored.familyExpiresAt);
      }
      throw new SessionMcpOAuthError({
        code: 'unsupported_grant_type',
        message: 'Only authorization_code and refresh_token are supported.',
      });
    },
    issueUrlToken(clientId) {
      const client = clients.get(clientId);
      if (client === undefined || client.tokenEndpointAuthMethod !== 'url_token') {
        throw new SessionMcpOAuthError({
          code: 'invalid_client',
          message: 'This client does not support signed MCP URLs.',
        });
      }
      const binding = bindings.get(clientId);
      if (binding === undefined) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Client authorization has not been preauthorized.',
        });
      }
      const payload = Base64Url.encode(
        textEncoder.encode(
          JSON.stringify({
            aud: binding.audience,
            iat: Math.floor(client.createdAt / 1000),
            iss: URL_TOKEN_ISSUER,
            sid: binding.serverId ?? binding.sessionId,
            sub: client.clientId,
          } satisfies SessionMcpUrlTokenClaims),
        ),
      );
      const input = `${URL_TOKEN_HEADER}.${payload}`;
      return `${input}.${Base64Url.encode(urlTokenSignature(input, client.secretHash))}`;
    },
    authenticateUrlToken(token, audience) {
      const parsed = parseUrlToken(token);
      if (parsed === undefined) return undefined;
      const client = clients.get(parsed.claims.sub);
      if (client === undefined || client.tokenEndpointAuthMethod !== 'url_token') return undefined;
      const binding = bindings.get(client.clientId);
      if (
        binding === undefined ||
        binding.audience !== audience ||
        parsed.claims.aud !== audience ||
        parsed.claims.sid !== (binding.serverId ?? binding.sessionId) ||
        parsed.claims.iat !== Math.floor(client.createdAt / 1000)
      )
        return undefined;
      const expected = urlTokenSignature(parsed.input, client.secretHash);
      if (!cryptoApi.timingSafeEqual(expected, parsed.signature)) return undefined;
      return { id: client.clientId, ...binding, createdAt: client.createdAt, expiresAt: Number.MAX_SAFE_INTEGER };
    },
    authenticateAccessToken(token, audience) {
      sweep();
      const key = tokenKey(token);
      // API keys are long-lived credentials, but remain tied to the current binding and audience.
      const presentedHash = digest(token);
      for (const client of clients.values()) {
        if (
          client.tokenEndpointAuthMethod !== 'api_key' ||
          !cryptoApi.timingSafeEqual(presentedHash, client.secretHash)
        )
          continue;
        const binding = bindings.get(client.clientId);
        if (binding === undefined || binding.audience !== audience) return undefined;
        return { id: client.clientId, ...binding, createdAt: client.createdAt, expiresAt: Number.MAX_SAFE_INTEGER };
      }
      const stored = accessTokens.get(key);
      if (stored === undefined) return undefined;
      if (stored.expiresAt <= now() || !grants.has(stored.grant.id)) {
        accessTokens.delete(key);
        return undefined;
      }
      if (stored.grant.audience !== audience) return undefined;
      return { ...stored.grant, expiresAt: stored.expiresAt };
    },
    revokeGrant,
    revokeSessionGeneration(sessionId, sessionGeneration) {
      let revoked = 0;
      for (const grant of grants.values()) {
        if (grant.sessionId === sessionId && grant.sessionGeneration === sessionGeneration && revokeGrant(grant.id)) {
          revoked += 1;
        }
      }
      for (const [clientId, binding] of bindings) {
        if (binding.sessionId === sessionId && binding.sessionGeneration === sessionGeneration)
          bindings.delete(clientId);
      }
      return revoked;
    },
    revokeSession(sessionId) {
      let revoked = 0;
      for (const grant of grants.values()) {
        if (grant.sessionId === sessionId && revokeGrant(grant.id)) revoked += 1;
      }
      for (const [clientId, binding] of bindings) if (binding.sessionId === sessionId) bindings.delete(clientId);
      return revoked;
    },
    rebindServerClients(serverId, targetSessionId, targetGeneration, bindingRevision) {
      const nextSessionId = requireName(targetSessionId, 'Session ID');
      if (!Number.isSafeInteger(targetGeneration) || targetGeneration < 0) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Session generation must be a non-negative safe integer.',
        });
      }
      if (!Number.isSafeInteger(bindingRevision) || bindingRevision < 1) {
        throw new SessionMcpOAuthError({
          code: 'invalid_request',
          message: 'Binding revision must be a positive safe integer.',
        });
      }
      const affected: string[] = [];
      for (const [clientId, binding] of bindings) {
        if (binding.serverId !== serverId) continue;
        affected.push(clientId);
        // Always invalidate existing OAuth grants/codes/tokens on a server move so OAuth clients sign in again.
        for (const grant of grants.values()) {
          if (grant.clientId === clientId) revokeGrant(grant.id);
        }
        bindings.set(
          clientId,
          Object.freeze({
            ...binding,
            sessionId: nextSessionId,
            sessionGeneration: targetGeneration,
            bindingRevision,
          }),
        );
      }
      return affected;
    },
    revokeServerClients(serverId) {
      const revoked: string[] = [];
      for (const [clientId, binding] of bindings) {
        if (binding.serverId !== serverId) continue;
        revoked.push(clientId);
        clients.delete(clientId);
        bindings.delete(clientId);
        for (const grant of grants.values()) {
          if (grant.clientId === clientId) revokeGrant(grant.id);
        }
      }
      return revoked;
    },
  };
}

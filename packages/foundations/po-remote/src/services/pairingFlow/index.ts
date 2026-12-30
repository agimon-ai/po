/**
 * Pairing a device, as a state machine over injected randomness and time.
 *
 *   code (120s) --claim--> pending (180s) --approve--> approved --consume--> consumed
 *                             |                 \
 *                             +----- deny -------+--> denied
 *
 * The host approval step is the point. A scanned code proves someone is
 * standing where the screen is, but a screen is visible over a shoulder and in
 * a screenshare, so the code alone is a single factor for a credential that
 * ends in shell access. Approving on the machine is the second.
 *
 * Randomness and hashing arrive as functions so this file stays free of
 * node:crypto and testable with a counter.
 */

import type { AuthPairingIdentity } from '@agimon-ai/po-core';

import { PAIRING_CODE_TTL_MS, PAIRING_REQUEST_TTL_MS } from '../../constants/remoteContract';
import type { PairingCorrelation, PairingRequestView, PairingStatus } from '../../types/remoteContract';
import { sanitizeEdgeIp, sanitizeUserAgent } from '../deviceSessions';

/** Failed claims allowed per source inside one window before the endpoint starts refusing. */
const ATTEMPT_LIMIT = 10;
const ATTEMPT_WINDOW_MS = 60_000;
/** Caps throttle state even if many distinct peers reach the listener. */
const SOURCE_LIMIT = 1024;
/** How long a settled request stays readable, so a late approval is still collectable. */
const PAIRING_REQUEST_RETENTION_MS = PAIRING_REQUEST_TTL_MS * 2;

export interface PairingRequest {
  id: string;
  approvalRef: string;
  invitationGeneration: number;
  commitment?: string;
  accountProofStatus: NonNullable<PairingRequestView['accountProofStatus']>;
  refusals: number;
  correlation?: PairingCorrelation;
  pairingId?: string;
  trustedDeviceId?: string;
  retainUntil?: number;
  grant?: { pairedAt: number; expiresAt: number };
  userAgent: string;
  edgeIp: string;
  createdAt: number;
  status: PairingStatus;
  /** This claimant must prove its signed-in account before the host can approve it. */
  accountRequired?: boolean;
  account?: AuthPairingIdentity;
}

export type ClaimOutcome = { ok: true; requestId: string } | { ok: false; code: 'unknown_code' | 'rate_limited' };

export interface PairingFlowOptions {
  approvalRef?: () => string;
  /** Returns a fresh high-entropy token carried only by the QR fragment. */
  randomToken: () => string;
  /** Returns a short numeric code intended for manual entry. */
  randomManualCode: () => string;
  /** One-way digest of a token; only the digest is retained. */
  digest: (token: string) => string;
  now: () => number;
  onNotice?: (message: string) => void;
}

export interface PairingFlow {
  /** Mints a QR token and a separate manual code. Replaces the previous pair. */
  mintCode(): { code: string; manualCode: string; expiresAt: number };
  claim(input: {
    clientCommitment?: string;
    code: string;
    userAgent: string | undefined;
    edgeIp: string | undefined;
    /** Source normalized by the adapter from trusted proxy metadata or the socket peer. */
    sourceAddress: string | undefined;
    accountRequired?: boolean;
  }): ClaimOutcome;
  generation(): number;
  find(requestId: string): PairingRequest | undefined;
  byRef(ref: string): PairingRequest | undefined;
  byDevice(deviceId: string): PairingRequest | undefined;
  correlations(): PairingCorrelation[];
  proofFailed(requestId: string, unavailable: boolean): boolean;
  status(requestId: string): PairingStatus | undefined;
  /** Internal only: the adapter resolves the issuer's one-use proof before calling this. */
  bindAccount(requestId: string, account: AuthPairingIdentity): boolean;
  approve(requestId: string): 'approved' | 'unknown' | 'expired' | 'settled' | 'account-required';
  deny(requestId: string): 'denied' | 'unknown' | 'settled';
  /** Takes an approved request exactly once, returning what the device record needs. */
  consume(requestId: string): { userAgent: string; account?: AuthPairingIdentity } | undefined;
  pending(): readonly PairingRequest[];
  /** Drops what has aged out. Only reclaims memory; expiry is derived, not scheduled. */
  sweep(): void;
  clear(): void;
}

export function createPairingFlow(options: PairingFlowOptions): PairingFlow {
  /** Only the newest code pair is live, so minting another retires both old codes. */
  let liveCode: { hashes: readonly [string, string]; expiresAt: number } | undefined;
  let generation = 0;
  const requests = new Map<string, PairingRequest>();
  const attemptsBySource = new Map<string, { windowStartedAt: number; failures: number }>();

  const notice = options.onNotice ?? ((): void => {});

  const isExpired = (request: PairingRequest, now: number): boolean =>
    request.status === 'pending' && now - request.createdAt >= PAIRING_REQUEST_TTL_MS;

  /** Derived rather than scheduled, so a stopped clock cannot leave a request live. */
  const statusOf = (request: PairingRequest, now: number): PairingStatus =>
    isExpired(request, now) ? 'expired' : request.status;

  const countFailure = (sourceAddress: string | undefined, now: number): 'ok' | 'rate_limited' => {
    const source = sourceAddress ?? 'unknown';
    let attempts = attemptsBySource.get(source);
    if (attempts === undefined || now - attempts.windowStartedAt >= ATTEMPT_WINDOW_MS) {
      if (attempts === undefined && attemptsBySource.size >= SOURCE_LIMIT) {
        const oldest = attemptsBySource.keys().next().value as string | undefined;
        if (oldest !== undefined) attemptsBySource.delete(oldest);
      }
      attempts = { windowStartedAt: now, failures: 0 };
      attemptsBySource.set(source, attempts);
    }
    attempts.failures += 1;
    if (attempts.failures === ATTEMPT_LIMIT + 1) {
      notice(`pairing claim abuse detected from ${source}; throttling invalid attempts`);
    }
    return attempts.failures > ATTEMPT_LIMIT ? 'rate_limited' : 'ok';
  };

  return {
    mintCode() {
      generation++;
      const code = options.randomToken();
      const manualCode = options.randomManualCode();
      const expiresAt = options.now() + PAIRING_CODE_TTL_MS;
      liveCode = { hashes: [options.digest(code), options.digest(manualCode)], expiresAt };
      return { code, manualCode, expiresAt };
    },

    claim(input) {
      const now = options.now();
      const presented = options.digest(input.code);
      // The QR token and manual code are one logical credential. A successful
      // claim retires both so neither representation can be replayed.
      if (liveCode === undefined || now >= liveCode.expiresAt || !liveCode.hashes.includes(presented)) {
        const limit = countFailure(input.sourceAddress, now);
        if (limit !== 'ok') return { ok: false, code: limit };
        const reason =
          liveCode === undefined ? 'no live code' : now >= liveCode.expiresAt ? 'code expired' : 'code mismatch';
        notice(`pairing claim refused: ${reason} from ${input.sourceAddress ?? 'unknown'}`);
        return { ok: false, code: 'unknown_code' };
      }
      liveCode = undefined;
      const request: PairingRequest = {
        id: options.randomToken(),
        approvalRef: options.approvalRef?.() ?? String(generation),
        invitationGeneration: generation,
        commitment: input.clientCommitment,
        refusals: 0,
        accountProofStatus: input.accountRequired ? 'pending' : 'not_required',
        userAgent: sanitizeUserAgent(input.userAgent),
        edgeIp: sanitizeEdgeIp(input.edgeIp),
        createdAt: now,
        status: 'pending',
        ...(input.accountRequired ? { accountRequired: true } : {}),
      };
      requests.set(request.id, request);
      notice(`pairing requested from ${request.userAgent} via ${request.edgeIp}`);
      return { ok: true, requestId: request.id };
    },

    generation: () => generation,
    find: (id) => requests.get(id),
    byRef(ref) {
      const matches = [...requests.values()].filter((r) => r.approvalRef === ref);
      return matches.length === 1 ? matches[0] : undefined;
    },
    byDevice: (id) => [...requests.values()].find((r) => r.pairingId === id || r.trustedDeviceId === id),
    correlations: () => [...requests.values()].flatMap((r) => (r.correlation ? [{ ...r.correlation }] : [])),
    proofFailed(id, unavailable) {
      const request = requests.get(id);
      if (
        !request?.accountRequired ||
        request.account ||
        request.accountProofStatus === 'proof_failed' ||
        statusOf(request, options.now()) !== 'pending'
      )
        return false;
      request.accountProofStatus = unavailable
        ? 'unavailable'
        : ++request.refusals >= 3
          ? 'proof_failed'
          : 'proof_retrying';
      return true;
    },
    status(requestId) {
      const request = requests.get(requestId);
      return request === undefined ? undefined : statusOf(request, options.now());
    },

    bindAccount(requestId, account) {
      const request = requests.get(requestId);
      if (
        !request ||
        statusOf(request, options.now()) !== 'pending' ||
        !request.accountRequired ||
        request.account ||
        request.accountProofStatus === 'proof_failed'
      )
        return false;
      request.account = { issuer: account.issuer, org: account.org, subject: account.subject };
      request.accountProofStatus = 'verified';
      return true;
    },

    approve(requestId) {
      const request = requests.get(requestId);
      if (request === undefined) return 'unknown';
      const now = options.now();
      if (isExpired(request, now)) return 'expired';
      if (request.status !== 'pending') return 'settled';
      if (request.accountRequired && !request.account) return 'account-required';
      request.status = 'approved';
      request.correlation = { approvalRef: request.approvalRef, stage: 'approved', federationStatus: 'not_requested' };
      notice(`pairing approved for ${request.userAgent}`);
      return 'approved';
    },

    deny(requestId) {
      const request = requests.get(requestId);
      if (request === undefined) return 'unknown';
      if (request.status !== 'pending') return 'settled';
      request.status = 'denied';
      notice(`pairing denied for ${request.userAgent}`);
      return 'denied';
    },

    consume(requestId) {
      const request = requests.get(requestId);
      if (request === undefined || request.status !== 'approved') return undefined;
      // Single use with no grace window. If the response is lost in flight the
      // user rescans, which costs five seconds and removes any question about
      // who else might be holding this id.
      request.status = 'consumed';
      if (request.correlation) request.correlation.stage = 'redeemed';
      if (request.commitment) request.retainUntil = options.now() + 180_000;
      return { userAgent: request.userAgent, ...(request.account ? { account: { ...request.account } } : {}) };
    },

    pending() {
      const now = options.now();
      return [...requests.values()].filter((request) => statusOf(request, now) === 'pending');
    },

    sweep() {
      const now = options.now();
      for (const [id, request] of requests) {
        // A settled request is kept well past its window rather than dropped on
        // sight: an approval landing in the last second still has to be
        // collected by the phone's next poll, and a denied one should read as
        // denied rather than decay into "no such request".
        if (now - request.createdAt >= PAIRING_REQUEST_RETENTION_MS && now >= (request.retainUntil ?? 0))
          requests.delete(id);
      }
      if (liveCode !== undefined && now >= liveCode.expiresAt) liveCode = undefined;
      for (const [source, attempts] of attemptsBySource) {
        if (now - attempts.windowStartedAt >= ATTEMPT_WINDOW_MS) attemptsBySource.delete(source);
      }
    },

    clear() {
      requests.clear();
      liveCode = undefined;
      attemptsBySource.clear();
    },
  };
}

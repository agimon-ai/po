import type {
  IntelligenceAuthorityContext,
  IntelligenceConstituency,
  IntelligenceLane,
  PoIntelligenceAuthorityService,
} from '@agimon-ai/po-core/intelligence';
import type { SessionShare } from '@agimon-ai/po-core/packageApi';
import {
  buildIntelligenceAuthorityContext,
  IntelligenceAuthorityError,
  type IntelligenceHostPartitionInput,
  type IntelligenceHostPrincipalInput,
  type IntelligenceHostSeatBinding,
} from '@agimon-ai/po-intelligence';

import { migrateSessionSharing, namedShare, type SessionSharing } from './sessionSharing';

export interface CloudPermittedDestinationsTarget {
  readonly sessionId: string;
  readonly lane: IntelligenceLane;
  readonly constituency: IntelligenceConstituency;
  readonly partitionKey: string;
  readonly trustedAssistant: boolean;
  readonly sessionAudience: 'private' | 'shared';
  readonly seatBinding?: IntelligenceHostSeatBinding;
}

export interface DeriveCloudSelfOnlyDestinationsInput extends CloudPermittedDestinationsTarget {
  readonly selfWakeAuthorized: boolean;
}

/**
 * Derives the narrowest same-session/self-only wake destination for a verified Cloudflare
 * intelligence authority context. Fails closed (`[]`) unless the exact lane, audience,
 * verified seat binding (for organizational lane), and current self-wake authority hold.
 */
export function deriveCloudSelfOnlyDestinations(input: DeriveCloudSelfOnlyDestinationsInput): readonly string[] {
  if (!input.selfWakeAuthorized || !isNonEmpty(input.sessionId) || !isNonEmpty(input.partitionKey)) {
    return Object.freeze([]);
  }
  if (input.lane === 'private') {
    if (!input.trustedAssistant || input.sessionAudience !== 'private') {
      return Object.freeze([]);
    }
    return Object.freeze([`private:${input.partitionKey}`]);
  }
  if (
    input.lane === 'organizational' &&
    input.constituency === 'org-seat' &&
    input.seatBinding?.verified === true &&
    isNonEmpty(input.seatBinding.seatId)
  ) {
    return Object.freeze([`seat:${input.seatBinding.seatId}`]);
  }
  return Object.freeze([]);
}

/**
 * Returns true when a session share widens audience beyond the starter, or when share metadata
 * is malformed and cannot be proven private.
 */
export function isSharedSessionShare(share: SessionShare | undefined): boolean {
  if (share === undefined) return false;
  if (share.visibility !== 'private') return true;
  if (share.view !== undefined && (!Array.isArray(share.view) || share.view.length > 0)) return true;
  if (!Array.isArray(share.interact) || share.interact.length > 0) return true;
  return false;
}

/**
 * Checks a Durable Object `SESSION_SHARING` record (plus its recorded starter) and fails closed
 * (`true`, i.e., shared audience) when the record is malformed or grants access to anyone else.
 */
export function isSharedSessionSharing(starter: unknown, stored: SessionSharing | undefined): boolean {
  if (stored === undefined) return false;
  const record = migrateSessionSharing(starter, stored);
  if (record === undefined) return true;
  return isSharedSessionShare(namedShare(record));
}

export interface CreateCloudIntelligenceAuthorityServiceOptions {
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly isCurrent: () => boolean;
  readonly environmentKind: () => 'local' | 'hosted';
  /** Verified principal from the host/gateway. Never inferred in hosted mode. */
  readonly principal: () => IntelligenceHostPrincipalInput | undefined;
  /** Explicit local owner principal used only when `environmentKind() === 'local'`. */
  readonly localOwner?: () => IntelligenceHostPrincipalInput;
  readonly workspaceId?: () => string | undefined;
  readonly allowsWorkspace?: (workspaceId: string) => boolean;
  readonly partition?: () => IntelligenceHostPartitionInput;
  readonly constituency?: () => IntelligenceConstituency;
  readonly lane?: () => IntelligenceLane;
  readonly trustedAssistant: () => boolean;
  readonly selfWakeAuthorized?: () => boolean;
  readonly seatBinding?: () => IntelligenceHostSeatBinding | undefined;
  readonly sessionAudience?: () => 'private' | 'shared';
  readonly grants?: () => readonly string[];
  readonly permittedDestinations?: (target: CloudPermittedDestinationsTarget) => readonly string[];
}

/**
 * Creates a fail-closed, host-verified `PoIntelligenceAuthorityService` for Cloudflare
 * Durable Object sessions without Node-only imports or caller-supplied credentials.
 */
export function createCloudIntelligenceAuthorityService(
  options: CreateCloudIntelligenceAuthorityServiceOptions,
): PoIntelligenceAuthorityService {
  return {
    resolve(): IntelligenceAuthorityContext {
      if (!options.isCurrent()) {
        throw new IntelligenceAuthorityError({
          code: 'revoked-authority',
          message: 'Intelligence authority is no longer current.',
        });
      }

      const environmentKind = options.environmentKind();
      const principal =
        environmentKind === 'hosted' ? options.principal() : (options.principal() ?? options.localOwner?.());

      if (environmentKind === 'hosted') {
        if (
          principal === undefined ||
          principal.identityKind !== 'hosted' ||
          !isNonEmpty(principal.issuer) ||
          !isNonEmpty(principal.subject)
        ) {
          throw new IntelligenceAuthorityError({
            code: 'missing-hosted-credentials',
            message:
              'Hosted intelligence authority requires verified hosted principal credentials; local-owner fallback is forbidden.',
          });
        }
      }

      const workspaceId = options.workspaceId?.();
      const workspaceAdmission =
        workspaceId !== undefined
          ? {
              workspaceId,
              admitted: options.allowsWorkspace ? options.allowsWorkspace(workspaceId) : true,
            }
          : undefined;

      const seatBinding = options.seatBinding?.();
      const sessionAudience = options.sessionAudience?.() ?? 'private';
      const trustedAssistant = options.trustedAssistant();
      const constituency: IntelligenceConstituency = options.constituency?.() ?? 'personal';
      const lane: IntelligenceLane = options.lane?.() ?? (constituency === 'org-seat' ? 'organizational' : 'private');
      const partition: IntelligenceHostPartitionInput =
        options.partition?.() ??
        (workspaceId !== undefined ? { kind: 'workspace', workspaceId } : { kind: 'personal' });

      const base = buildIntelligenceAuthorityContext({
        environmentKind,
        ...(principal !== undefined ? { principal } : {}),
        ...(workspaceAdmission !== undefined ? { workspaceAdmission } : {}),
        partition,
        constituency,
        lane,
        sessionId: options.sessionId,
        sessionGeneration: options.sessionGeneration,
        trustedAssistant,
        ...(seatBinding !== undefined ? { seatBinding } : {}),
        grants: options.grants?.() ?? [],
        permittedDestinations: [],
      });

      const target: CloudPermittedDestinationsTarget = {
        sessionId: base.sessionId,
        lane: base.lane,
        constituency: base.constituency,
        partitionKey: base.partitionKey,
        trustedAssistant: base.trustedAssistant,
        sessionAudience,
        ...(seatBinding !== undefined ? { seatBinding } : {}),
      };

      const permittedDestinations = options.permittedDestinations
        ? options.permittedDestinations(target)
        : deriveCloudSelfOnlyDestinations({
            ...target,
            selfWakeAuthorized: options.selfWakeAuthorized?.() ?? false,
          });

      return buildIntelligenceAuthorityContext({
        environmentKind,
        ...(principal !== undefined ? { principal } : {}),
        ...(workspaceAdmission !== undefined ? { workspaceAdmission } : {}),
        partition,
        constituency,
        lane,
        sessionId: options.sessionId,
        sessionGeneration: options.sessionGeneration,
        trustedAssistant,
        ...(seatBinding !== undefined ? { seatBinding } : {}),
        grants: options.grants?.() ?? [],
        permittedDestinations,
      });
    },
  };
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

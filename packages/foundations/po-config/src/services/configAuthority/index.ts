import type { ConfigLayerName } from '../../types/config';
import { configLayersOf, isSessionConfigKey } from '../configPolicy';
import type { ConfigEditDecision, ConfigEditPolicyRequest, ConfigStoreLevel } from './type';

function dotted(keyPath: readonly string[]): string {
  return keyPath.join('.');
}

/** The scope that owns each writable layer; `global` belongs to the member and any mount may route a write there. */
const LAYER_OWNER: Readonly<Record<ConfigLayerName, ConfigStoreLevel | undefined>> = {
  global: undefined,
  host: 'host',
  workspace: 'workspace',
  session: 'session',
};

/**
 * Throws when `layer` may not declare `keyPath`: host-only keys outside the host file, workspace-only keys outside
 * the workspace file, non-portable keys in global settings, and anything off the session allowlist in the journal.
 */
export function assertLayerMayDeclare(layer: ConfigLayerName, keyPath: readonly string[]): void {
  const decision = decideKey(layer, keyPath, true);
  if (!decision.allowed) throw new Error(decision.message);
}

function decideKey(
  layer: ConfigLayerName,
  keyPath: readonly string[],
  reviewFeaturesTrusted: boolean,
): ConfigEditDecision {
  const key = dotted(keyPath);
  if (keyPath.length === 0)
    return { allowed: false, reason: 'layer-scope', message: 'A config edit needs a key path.', keyPath: key };
  if (layer === 'session' && !isSessionConfigKey(keyPath))
    return {
      allowed: false,
      reason: 'session-allowlist',
      message: `${key} cannot be overridden for one session; set it in the workspace or host config.`,
      keyPath: key,
    };
  if (!configLayersOf(keyPath).includes(layer))
    return {
      allowed: false,
      reason: 'layer-scope',
      message: `${key} may not be set in the ${layer} layer; it belongs in ${configLayersOf(keyPath).join(' or ')}.`,
      keyPath: key,
    };
  if (layer === 'workspace' && keyPath[0] === 'review' && keyPath[1] === 'features' && !reviewFeaturesTrusted)
    return {
      allowed: false,
      reason: 'review-trust',
      message: `${key} needs a trusted workspace before it can change paid review.`,
      keyPath: key,
    };
  return { allowed: true };
}

/**
 * The one policy check every config write passes before any I/O. A mount writes its own layer, a session may also
 * route allowlisted keys to its journal, and any mount may route portable keys to global. Writing a layer owned
 * by another scope needs a person's approval for that exact layer.
 */
export function authorizeConfigEdit(
  mountLevel: ConfigStoreLevel,
  request: ConfigEditPolicyRequest,
): ConfigEditDecision {
  const owner = LAYER_OWNER[request.layer];
  if (owner !== undefined && owner !== mountLevel && request.approval?.layer !== request.layer) {
    // A session journal belongs to that session alone; no approval lets another scope write it.
    const reason = request.layer === 'session' ? 'the session itself' : `the ${owner} scope or a person's approval`;
    return {
      allowed: false,
      reason: 'mount-scope',
      message: `A ${mountLevel} plugin cannot write the ${request.layer} config without ${reason}.`,
    };
  }
  if (request.layer === 'session' && mountLevel !== 'session')
    return {
      allowed: false,
      reason: 'mount-scope',
      message: `A ${mountLevel} plugin cannot write a session's config overrides.`,
    };
  if (owner === 'workspace' && mountLevel === 'host')
    return { allowed: false, reason: 'mount-scope', message: 'The host scope has no workspace config to write.' };
  for (const keyPath of request.keyPaths) {
    const decision = decideKey(request.layer, keyPath, request.reviewFeaturesTrusted === true);
    if (!decision.allowed) return decision;
  }
  return { allowed: true };
}

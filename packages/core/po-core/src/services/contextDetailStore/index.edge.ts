import { CONTEXT_DETAIL_VERSION } from '../../constants/contextApi';
import type { PoPlatform } from '../../schemas/platform';
import type { ContextDetailFile, ContextItemDetail, ContextItemKind } from '../../types/contextApi';
import type { ContextProjection } from '../contextProjection';
import { sessionEnvironmentScope } from '../sessionFiles';

/**
 * The edge keeps context detail in memory, scoped to each host/session environment via a WeakMap
 * rather than a module-level Map, so co-located Durable Objects never share or overwrite each
 * other's entries and evicted environments are reclaimed automatically. Keys inside each scope
 * use the raw sessionId so ids like `a/b` and `a_b` never collide. The edge has no host disk, so every
 * call ignores the `PoPrivateDocuments` the Node build writes through.
 */
const scopedDetails = new WeakMap<object, Map<string, ContextDetailFile>>();

type Environment = Readonly<Record<string, string | undefined>>;

function scopeMap(environment: Environment, create: true): Map<string, ContextDetailFile>;
function scopeMap(environment: Environment, create: false): Map<string, ContextDetailFile> | undefined;
function scopeMap(environment: Environment, create: boolean): Map<string, ContextDetailFile> | undefined {
  const scope = sessionEnvironmentScope(environment);
  let map = scopedDetails.get(scope);
  if (!map && create) {
    map = new Map<string, ContextDetailFile>();
    scopedDetails.set(scope, map);
  }
  return map;
}

export { safeName } from '@agimon-ai/po-contract/sessionFiles';

export function writeContextDetail(
  _platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  revision: number,
  items: readonly ContextItemDetail[],
  environment: Environment,
  projection?: ContextProjection,
): boolean {
  scopeMap(environment, true).set(sessionId, {
    version: CONTEXT_DETAIL_VERSION,
    revision,
    items,
    ...(projection === undefined ? {} : { projection }),
  });
  return true;
}

export function removeContextDetail(
  _platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Environment,
): boolean {
  scopeMap(environment, false)?.delete(sessionId);
  return true;
}

export function readContextDetail(
  _platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Environment,
): ContextDetailFile | undefined {
  return scopeMap(environment, false)?.get(sessionId);
}

export async function readContextDetailAsync(
  _platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Environment,
): Promise<ContextDetailFile | undefined> {
  return scopeMap(environment, false)?.get(sessionId);
}

export function findContextItem(
  file: ContextDetailFile,
  itemKind: ContextItemKind,
  name: string,
): ContextItemDetail | undefined {
  return file.items.find((item) => item.itemKind === itemKind && item.name === name);
}

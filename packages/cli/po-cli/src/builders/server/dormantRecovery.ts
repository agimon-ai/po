import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import {
  PO_CONTEXT_ENTRY_TYPE,
  readProjectedSelection,
  type ContextProjection,
} from '@agimon-ai/po-core/contextProjection';
import type {
  PoSessionRecoveryBlocker,
  PoSessionRecoveryChange,
  PoSessionRecoveryCheckResult,
} from '@agimon-ai/po-core/hubChannel';
import { findNewestDurableEntry } from '@agimon-ai/po-core/piExtensionSupport';
import type { PoSessionStorageService } from '@agimon-ai/po-core/platform';
import { DurableNavigationDoc } from '@agimon-ai/po-persist';

import { DormantRecoveryError } from '../../dataTypes/dormantRecoveryErrors';

export interface DormantRecoveryCatalog {
  readonly profiles: readonly string[];
  readonly presets: readonly string[];
  readonly domains: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Ensures a parsed recovery apply request has no duplicate (kind, missing) entries. */
export function assertUniqueRecoveryChanges(changes: readonly PoSessionRecoveryChange[]): void {
  const seen = new Set<string>();
  for (const change of changes) {
    const key = `${change.kind}\0${change.missing}`;
    if (seen.has(key)) {
      throw new DormantRecoveryError({
        status: 400,
        message: `Duplicate recovery change for ${change.kind} '${change.missing}'.`,
      });
    }
    seen.add(key);
  }
}

export function buildDormantRecoveryBlockers(
  selection: ContextProjection['selection'] | undefined,
  catalog: DormantRecoveryCatalog,
  staleProfileName?: string,
): PoSessionRecoveryCheckResult {
  if (!selection) return { blockers: [] };
  const blockers: PoSessionRecoveryBlocker[] = [];
  const profileName = selection.profile ?? selection.requestedProfile;
  if (typeof profileName === 'string') {
    const profileSet = new Set(catalog.profiles);
    if (!profileSet.has(profileName) || staleProfileName === profileName) {
      const choices =
        staleProfileName === profileName
          ? catalog.profiles.filter((name) => name !== profileName)
          : [...catalog.profiles];
      blockers.push({
        kind: 'profile',
        missing: profileName,
        choices,
        allowNone: true,
      });
    }
  }
  if (catalog.presets.length > 0 && !catalog.presets.includes(selection.preset)) {
    blockers.push({
      kind: 'preset',
      missing: selection.preset,
      choices: [...catalog.presets],
      allowNone: false,
    });
  }
  if (catalog.domains.length > 0) {
    const domainSet = new Set(catalog.domains);
    const seen = new Set<string>();
    for (const domain of selection.domains) {
      if (domainSet.has(domain) || seen.has(domain)) continue;
      seen.add(domain);
      blockers.push({
        kind: 'domain',
        missing: domain,
        choices: [...catalog.domains],
        allowNone: true,
      });
    }
  }
  return { blockers };
}

/**
 * Applies validated recovery replacements to a dormant session's saved selection.
 * Validates against the exact current blockers (including staleProfileName), rejects
 * empty, stale, non-missing, or partial change sets before returning any update.
 */
export function applyDormantSelectionChanges(
  current: ContextProjection['selection'],
  changes: readonly PoSessionRecoveryChange[],
  catalog: DormantRecoveryCatalog,
  staleProfileName?: string,
): { readonly selection: ContextProjection['selection']; readonly profileChanged: boolean } {
  if (changes.length === 0) {
    throw new DormantRecoveryError({ status: 400, message: 'Recovery apply requires at least one change.' });
  }
  assertUniqueRecoveryChanges(changes);
  const { blockers } = buildDormantRecoveryBlockers(current, catalog, staleProfileName);
  const blockerByKey = new Map<string, PoSessionRecoveryBlocker>();
  for (const blocker of blockers) {
    blockerByKey.set(`${blocker.kind}\0${blocker.missing}`, blocker);
  }
  const covered = new Set<string>();
  for (const change of changes) {
    const key = `${change.kind}\0${change.missing}`;
    const blocker = blockerByKey.get(key);
    if (!blocker) {
      if (change.kind === 'mode' || change.kind === 'model') {
        throw new DormantRecoveryError({
          status: 422,
          message: `Recovery replacement for '${change.kind}' is not supported for dormant sessions.`,
        });
      }
      throw new DormantRecoveryError({
        status: 409,
        message: `Saved ${change.kind} '${change.missing}' is no longer a blocker. Check again before applying.`,
      });
    }
    if (change.replacement === null) {
      if (!blocker.allowNone) {
        throw new DormantRecoveryError({
          status: 422,
          message: `${change.kind} '${change.missing}' cannot be cleared to none.`,
        });
      }
    } else if (!blocker.choices.includes(change.replacement)) {
      throw new DormantRecoveryError({
        status: 422,
        message: `Replacement ${change.kind} '${change.replacement}' is not available.`,
      });
    }
    covered.add(key);
  }
  if (covered.size !== blockerByKey.size) {
    throw new DormantRecoveryError({
      status: 409,
      message: 'All current recovery blockers must be resolved before waking.',
    });
  }

  let preset = current.preset;
  let domains = [...current.domains];
  let profile = current.profile;
  let requestedProfile = current.requestedProfile;
  let profileChanged = false;

  for (const change of changes) {
    if (change.kind === 'profile') {
      if (change.replacement === null) {
        profile = undefined;
        requestedProfile = null;
        profileChanged = true;
      } else {
        profile = undefined;
        requestedProfile = change.replacement;
        profileChanged = true;
      }
      continue;
    }
    if (change.kind === 'preset') {
      if (change.replacement === null) {
        throw new DormantRecoveryError({ status: 422, message: 'Preset cannot be cleared to none.' });
      }
      preset = change.replacement;
      continue;
    }
    if (change.kind === 'domain') {
      if (change.replacement === null) {
        domains = domains.filter((entry) => entry !== change.missing);
      } else {
        const replaced: string[] = [];
        for (const entry of domains) {
          const next = entry === change.missing ? change.replacement : entry;
          if (!replaced.includes(next)) replaced.push(next);
        }
        domains = replaced;
      }
      continue;
    }
    throw new DormantRecoveryError({
      status: 422,
      message: `Recovery replacement for '${change.kind}' is not supported for dormant sessions.`,
    });
  }

  const nextSelection: {
    preset: string;
    domains: string[];
    profile?: string;
    requestedProfile?: string | null;
    state?: Readonly<Record<string, readonly string[]>>;
  } = {
    preset,
    domains,
    ...(profile === undefined ? {} : { profile }),
    ...(requestedProfile === undefined ? {} : { requestedProfile }),
    ...(current.state === undefined ? {} : { state: structuredClone(current.state) }),
  };

  return { selection: nextSelection, profileChanged };
}

/**
 * Atomically verifies the latest persisted selection in the dormant session's active conversation
 * against the exact current blockers and appends a new `po-context` entry with the repaired selection.
 */
export async function persistDormantSelection(
  sessions: PoSessionStorageService,
  sessionId: string,
  changes: readonly PoSessionRecoveryChange[],
  catalog: DormantRecoveryCatalog,
  staleProfileName?: string,
): Promise<{ readonly profileChanged: boolean; readonly selection: ContextProjection['selection'] }> {
  if (changes.length === 0) {
    throw new DormantRecoveryError({ status: 400, message: 'Recovery apply requires at least one change.' });
  }
  assertUniqueRecoveryChanges(changes);
  const writer = await sessions.open({ sessionId, existing: true }, BACKGROUND_CONTEXT);
  try {
    await writer.assertWritable();
    const navigationRecord = await writer.storage.findDocument(
      { scope: { kind: 'session' }, kind: DurableNavigationDoc.definition.kind },
      'current',
      BACKGROUND_CONTEXT,
    );
    const navigationDoc = navigationRecord
      ? await writer.storage.document(navigationRecord.id, 'current', BACKGROUND_CONTEXT)
      : undefined;
    const conversationId =
      navigationDoc && isPlainObject(navigationDoc.value)
        ? (navigationDoc.value['activeConversationId'] as Parameters<
            typeof writer.storage.scanEntries
          >[0]['conversationId'])
        : undefined;
    if (conversationId === null || conversationId === undefined) {
      throw new DormantRecoveryError({
        status: 409,
        message: 'The dormant session has no active conversation to repair.',
      });
    }
    const projected = await findNewestDurableEntry(
      (query, limit, cursor, scanContext) =>
        writer.storage.scanEntries({ conversationId, ...query }, limit, cursor, scanContext),
      BACKGROUND_CONTEXT,
      (entry) =>
        entry.type === 'custom' &&
        entry.customType === PO_CONTEXT_ENTRY_TYPE &&
        readProjectedSelection(entry.data) !== undefined,
    );
    if (projected?.type !== 'custom' || !isPlainObject(projected.data)) {
      throw new DormantRecoveryError({ status: 409, message: 'The dormant session has no saved selection to repair.' });
    }
    const currentSelection = readProjectedSelection(projected.data);
    if (!currentSelection) {
      throw new DormantRecoveryError({ status: 409, message: 'The dormant session has no readable saved selection.' });
    }
    const { selection, profileChanged } = applyDormantSelectionChanges(
      currentSelection,
      changes,
      catalog,
      staleProfileName,
    );
    const previousRevision = typeof projected.data['revision'] === 'number' ? projected.data['revision'] : 0;
    const nextData = {
      ...projected.data,
      revision: previousRevision + 1,
      selection,
    };
    const entryId = await writer.storage.mintId();
    const result = await writer.storage.commit(
      [
        [
          {
            type: 'entry',
            value: {
              id: entryId,
              conversationId,
              kind: PO_CONTEXT_ENTRY_TYPE,
              data: nextData,
            } as unknown as Extract<
              Parameters<typeof writer.storage.commit>[0][number][number],
              { readonly type: 'entry' }
            >['value'],
          },
        ],
      ],
      () => {},
      BACKGROUND_CONTEXT,
    );
    if (result.kind === 'refused') {
      throw new DormantRecoveryError({
        status: 409,
        message: 'The dormant session changed while saving recovery.',
        cause: result.refused,
      });
    }
    return { profileChanged, selection };
  } finally {
    await writer.release(BACKGROUND_CONTEXT);
  }
}
